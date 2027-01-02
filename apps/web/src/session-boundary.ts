const key = 'pms.c03.boundary.v2';
type Slot = 'lock' | 'state';
type Phase = 'lock' | 'signed-out' | 'refresh';
type Marker = { id: string; at: number; phase: Phase; confirms?: string };
const observed: Partial<Record<Slot, Marker>> = {};
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(key);
const cookieName = (slot: Slot | 'probe') => 'pms_c03_ui_' + (location.port || (location.protocol === 'https:' ? '443' : '80')) + '_' + slot;

function readCookie(name: string): string | null {
  try {
    const part = document.cookie.split('; ').find(item => item.startsWith(name + '='));
    return part ? decodeURIComponent(part.slice(name.length + 1)) : null;
  } catch { return null; }
}
function writeCookie(name: string, value: string, age = 86400): void {
  try {
    document.cookie = name + '=' + encodeURIComponent(value) + '; Max-Age=' + age
      + '; Path=/; SameSite=Strict' + (location.protocol === 'https:' ? '; Secure' : '');
  } catch { /* cookie storage can also be denied; retain a restrictive tab lock */ }
}
function parse(raw: unknown, slot: Slot): Marker | undefined {
  try {
    const m = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Marker | undefined;
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if (m && uuid.test(m.id) && Number.isSafeInteger(m.at) && m.at > 0
      && (m.confirms === undefined || uuid.test(m.confirms))
      && (slot === 'lock' ? m.phase === 'lock' : ['refresh', 'signed-out'].includes(m.phase))) return m;
  } catch { /* malformed markers never confirm a lock */ }
  return undefined;
}
function later(a: Marker | undefined, b: Marker | undefined): Marker | undefined {
  if (!a || !b) return a ?? b;
  return b.at > a.at || (b.at === a.at && b.id > a.id) ? b : a;
}
function readStorage(which: 'localStorage' | 'sessionStorage', slot: Slot): string | null {
  try { return window[which].getItem(key + '.' + slot); } catch { return null; }
}
function latest(slot: Slot): Marker | undefined {
  return [readStorage('localStorage', slot), readStorage('sessionStorage', slot), readCookie(cookieName(slot))]
    .reduce<Marker | undefined>((value, raw) => later(value, parse(raw, slot)), observed[slot]);
}
function remember(slot: Slot, marker: Marker, publish: boolean): void {
  observed[slot] = later(observed[slot], marker);
  const text = JSON.stringify(marker);
  try { sessionStorage.setItem(key + '.' + slot, text); } catch { /* memory still applies */ }
  if (!publish) return;
  try { localStorage.setItem(key + '.' + slot, text); } catch { /* use independent cookie carrier */ }
  writeCookie(cookieName(slot), text);
  try { channel?.postMessage({ slot, marker }); } catch { /* read carriers on focus and poll */ }
}
function next(phase: Phase, confirms?: string): Marker {
  const at = Math.max(Date.now(), (latest('lock')?.at ?? 0) + 1, (latest('state')?.at ?? 0) + 1);
  return { id: crypto.randomUUID(), at, phase, ...(confirms ? { confirms } : {}) };
}

export function boundary() {
  const lock = latest('lock');
  const state = latest('state');
  const pending = lock && state?.confirms !== lock.id ? lock.id : null;
  return {
    pending,
    lockId: lock?.id ?? null,
    phase: pending ? 'lock' as const : state?.phase ?? 'refresh',
    stamp: (lock?.id ?? '') + ':' + (state?.id ?? ''),
  };
}

export function hasSharedBoundaryStorage(): boolean {
  const probe = key + '.probe';
  try {
    localStorage.setItem(probe, '1'); localStorage.removeItem(probe);
    return true;
  } catch {
    const name = cookieName('probe');
    writeCookie(name, 'ok', 5);
    const ok = readCookie(name) === 'ok';
    writeCookie(name, '', 0);
    return ok;
  }
}

function clearFeedbackDrafts(): void {
  // Feedback recovery drafts contain free text and references for the signed-in
  // employee. A shared front-desk terminal must not keep them after logout.
  try {
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (key?.startsWith('pms.b08.feedback.pending.v1:') || key?.startsWith('pms.s06.maintenance.pending.v1:')) keys.push(key);
    }
    for (const key of keys) sessionStorage.removeItem(key);
  } catch { /* storage unavailable: nothing can be read or retained */ }
}

export function beginLogout(): string {
  clearFeedbackDrafts();
  const existing = boundary().pending;
  if (existing) return existing;
  const marker = next('lock');
  remember('lock', marker, true);
  return marker.id;
}

export function publishIdentity(phase: 'signed-out' | 'refresh', pending: string | null): boolean {
  const current = boundary();
  // A late response from a previous transition can never confirm a newer lock.
  if (current.pending !== pending) return false;
  remember('state', next(phase, current.lockId ?? undefined), true);
  return true;
}

export function watchBoundary(onChange: () => void): () => void {
  // sessionStorage is per tab. A peer may see a confirmed logout before it sees
  // the lock event, so watch the lock ID even when a new login already completed.
  let last = boundary();
  if (last.pending || last.phase === 'signed-out') clearFeedbackDrafts();
  const callback = () => {
    const current = boundary();
    if ((current.lockId && current.lockId !== last.lockId) ||
        (current.phase === 'signed-out' && current.stamp !== last.stamp)) clearFeedbackDrafts();
    last = current;
    onChange();
  };
  const receive = (event: MessageEvent) => {
    const slot = event.data?.slot as Slot | undefined;
    if (slot !== 'lock' && slot !== 'state') return;
    const marker = parse(event.data?.marker, slot);
    if (marker) {
      observed[slot] = later(latest(slot), marker);
      remember(slot, observed[slot]!, false);
      callback();
    }
  };
  const storage = (event: StorageEvent) => { if (event.key === null || event.key?.startsWith(key)) callback(); };
  addEventListener('storage', storage);
  addEventListener('focus', callback);
  channel?.addEventListener('message', receive);
  const poll = setInterval(callback, 500);
  return () => {
    clearInterval(poll); removeEventListener('storage', storage);
    removeEventListener('focus', callback); channel?.removeEventListener('message', receive);
  };
}
