import React, { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ClientIdentityError, identityMessage, identityRequest, roleLabel, type IdentityView } from './identity-client.js';
import { C09Workbench } from './c09-workbench.js';
import { StaffPanel } from './staff-panel.js';
import { beginLogout, boundary, hasSharedBoundaryStorage, publishIdentity, watchBoundary } from './session-boundary.js';

const value = (form: FormData, name: string) => String(form.get(name) ?? '');

export function IdentityPanel() {
  const [enabled, setEnabled] = useState(false);
  const [locked, setLocked] = useState(false);
  const [reauth, setReauth] = useState(false);
  const [view, setView] = useState<IdentityView | null>(null);
  const [notice, setNotice] = useState('');
  const [activeRole,setActiveRole] = useState<string|null>(null);
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  const seen = useRef<string | null>(null);
  const dirty = useRef(false);
  const reportDirty = useCallback((next: boolean) => { dirty.current = next; }, []);
  const discard = () => !dirty.current || window.confirm('当前有未提交草稿。放弃草稿后再切换？已提交或结果未定的操作保留原操作号。');

  const refresh = useCallback(async (generation: number) => {
    try {
      const current = await identityRequest<IdentityView>('/me/properties');
      if (generation === epoch.current) { setEnabled(true); setView(current); }
    } catch (error) {
      if (generation !== epoch.current) return;
      if (error instanceof ClientIdentityError && error.status === 401) { setEnabled(true); setView(null); }
      else if (!(error instanceof ClientIdentityError && error.status === 404)) setNotice(identityMessage(error));
    }
  }, []);

  const sync = useCallback((force = false) => {
    const current = boundary();
    if (!force && seen.current === current.stamp) return;
    seen.current = current.stamp;
    const generation = ++epoch.current;
    setView(null); setReauth(false); setActiveRole(null);
    if (current.pending) { setEnabled(true); setLocked(true); return; }
    setLocked(false);
    if (current.phase === 'signed-out') { setEnabled(true); return; }
    void refresh(generation);
  }, [refresh]);

  useEffect(() => {
    if (!hasSharedBoundaryStorage() && !boundary().pending) {
      // Without a shared persistence carrier, don't silently resume a session.
      seen.current = boundary().stamp;
      setEnabled(true); setLocked(true);
      setNotice('浏览器无法保存会话边界。请明确重新认证。');
    } else sync(true);
    const unsubscribe = watchBoundary(() => sync());
    return () => { ++epoch.current; unsubscribe(); };
  }, [sync]);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const generation = ++epoch.current;
    const lock = boundary().pending;
    setBusy(true); setNotice('');
    try {
      await identityRequest('/auth/login', { account: value(fields, 'account'), password: value(fields, 'password') });
      if (generation === epoch.current && publishIdentity('refresh', lock)) sync();
    } catch (error) { if (generation === epoch.current) setNotice(identityMessage(error)); }
    finally { setBusy(false); }
  }

  async function signOut() {
    if (!discard()) return;
    const lock = beginLogout();
    sync();
    const generation = epoch.current;
    setView(null); setLocked(true); setReauth(false); setBusy(true); setNotice('');
    try {
      await identityRequest('/auth/logout', {});
      if (generation === epoch.current && publishIdentity('signed-out', lock)) sync();
    } catch { if (generation === epoch.current) setNotice('退出尚未确认。已锁屏，请重试退出或重新认证。'); }
    finally { setBusy(false); }
  }

  async function select(tenantId: string, propertyId: string) {
    if (boundary().pending) { sync(); return; }
    if (!discard()) return;
    const generation = ++epoch.current;
    setActiveRole(null);
    setView(current => current ? { ...current, selected: null } : null);
    setBusy(true); setNotice('');
    try {
      await identityRequest('/me/properties/select', { tenantId, propertyId });
      if (generation === epoch.current && publishIdentity('refresh', null)) sync();
    } catch (error) { if (generation === epoch.current) setNotice(identityMessage(error)); }
    finally { setBusy(false); }
  }

  async function claim(event: FormEvent<HTMLFormElement>, recovery: boolean) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const generation = ++epoch.current;
    setBusy(true); setNotice('');
    try {
      await identityRequest(recovery ? '/auth/recovery/claim' : '/auth/invitations/claim', {
        code: value(fields, 'code'), password: value(fields, 'password'),
      });
      if (generation !== epoch.current || !publishIdentity(recovery ? 'signed-out' : 'refresh', null)) return;
      form.reset(); sync();
      setNotice(recovery ? '密码已重设，请重新登录。' : '邀请已领取，可登录或重新选店。');
    } catch (error) { if (generation === epoch.current) setNotice(identityMessage(error)); }
    finally { setBusy(false); }
  }

  const reloadScope = useCallback(() => sync(true), [sync]);

  if (!enabled) return null;
  const workbenchActive = !locked && !!view?.selected && view.selected.roles.some(r => ['frontdesk', 'manager', 'admin', 'housekeeping'].includes(r));
  const inviteClaim = <details className="c09-invite-claim">
    <summary>领取员工邀请</summary>
    <form aria-label="领取员工邀请" onSubmit={event => void claim(event, false)}>
      <label>邀请码 <input name="code" autoComplete="off" required /></label>
      <label>新账号密码 <input type="password" name="password" autoComplete="new-password" /></label>
      <p>已有账号须以对应账号登录后领取，不替换密码。</p>
      <button disabled={busy} type="submit">领取邀请</button>
    </form>
  </details>;
  return (
    <>
    {workbenchActive && view?.selected && <C09Workbench key={[view.id,view.selected.tenant_id,view.selected.property_id,view.selectionVersion,view.selected.roles.join(',')].join(':')}
      view={view} onActiveRole={setActiveRole} onDirty={reportDirty} onScopeChanged={reloadScope} onSignOut={() => void signOut()}
      onSelect={(tenantId, propertyId) => void select(tenantId,propertyId)}
      identityNotice={notice}
      staffPanel={activeRole==='admin' && view.selected.roles.includes('admin') ? <StaffPanel key={view.id + ':' + view.selectionVersion} selectionVersion={view.selectionVersion} view={view} /> : null}
      inviteClaim={inviteClaim} />}
    {!workbenchActive && <section className="pms-identity" aria-label="员工身份">
      <p role="alert">{notice}</p>
      {locked && <section aria-label="退出未确认">
        <h2>退出未确认，已锁屏</h2>
        <button disabled={busy} type="button" onClick={() => void signOut()}>重试退出</button>
        <button disabled={busy} type="button" onClick={() => setReauth(true)}>重新认证</button>
      </section>}
      {(!locked || reauth) && !view && <form onSubmit={signIn} aria-label="员工登录">
        <label>账号 <input name="account" autoComplete="username" required /></label>
        <label>密码 <input type="password" name="password" autoComplete="current-password" required /></label>
        <button disabled={busy} type="submit">登录</button>
      </form>}
      {!locked && view && <>
        <p>当前账号：{view.account}</p>
        {!view.selected && <button disabled={busy} type="button" onClick={() => void signOut()}>退出登录</button>}
        {!view.selected && <><h2>选择门店</h2>
        <ul>{view.properties.map(p => <li key={p.tenant_id + ':' + p.property_id}>
          <button type="button" disabled={busy} onClick={() => void select(p.tenant_id, p.property_id)}>{p.display_name}</button>
        </li>)}</ul></>}
        {view.selected && <>
          <p aria-label="当前门店和岗位">{view.selected.display_name} · {view.selected.roles.map(r => roleLabel[r]).join('、')}</p>
          {activeRole==='admin' && view.selected.roles.includes('admin') && <StaffPanel key={view.id + ':' + view.selectionVersion} selectionVersion={view.selectionVersion} view={view} />}
        </>}
      </>}
      {!locked && inviteClaim}
      {!locked && !view && <details>
        <summary>使用找回码重设密码</summary>
        <form aria-label="找回密码" onSubmit={event => void claim(event, true)}>
          <label>找回码 <input name="code" autoComplete="off" required /></label>
          <label>新密码 <input type="password" name="password" autoComplete="new-password" required /></label>
          <button disabled={busy} type="submit">重设密码</button>
        </form>
      </details>}
    </section>}
    </>
  );
}
