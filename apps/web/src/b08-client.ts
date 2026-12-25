import { API_ROOT } from '../../../packages/contracts/src/platform-health.js';
import { boundary } from './session-boundary.js';
import { c09Request } from './c09-finance.js';
import { ClientIdentityError, type IdentityView } from './identity-client.js';

export type Attachment = { id: string; originalName: string; mimeType: string; bytes: number; sha256: string; deletedAt: string | null };
export type FeedbackItem = {
  id: string; reporterId: string; description: string; pageName: string; relatedRef: string | null; lastError: string | null;
  appVersion: string; status: 'pending' | 'in_progress' | 'resolved'; adminNote: string; createdAt: string; updatedAt: string; attachments: Attachment[];
};
export type FeedbackPage = { items: FeedbackItem[]; nextCursor: string | null };
export type ExportReceipt = { exportId: string; attachmentId: string; kind: 'operating' | 'channel'; bytes: number; sha256: string; originalName: string };
export type ExportItem = { id: string; kind: 'operating' | 'channel'; params: Record<string, string>; attachmentId: string; requestedBy: string; createdAt: string };

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob); const link = document.createElement('a');
  link.href = url; link.download = name; link.style.display = 'none';
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
async function errorCode(response: Response): Promise<ClientIdentityError> {
  let code = 'REQUEST_FAILED'; try { const body = await response.json() as { code?: unknown }; if (typeof body?.code === 'string') code = body.code; } catch { /* non-JSON error */ }
  return new ClientIdentityError(response.status, code);
}
async function file(path: string, query: Record<string, string>): Promise<Blob> {
  const stamp = boundary().stamp;
  const response = await fetch(API_ROOT + path + '?' + new URLSearchParams(query), { credentials: 'same-origin', cache: 'no-store' });
  if (!response.ok) throw await errorCode(response);
  const blob = await response.blob();
  if (boundary().stamp !== stamp || boundary().pending) throw new ClientIdentityError(409, 'STORE_SELECTION_CHANGED');
  return blob;
}

export async function downloadAttachment(view: IdentityView, role: string, attachment: { id: string; originalName: string }) {
  const ticket = await c09Request<{ ticket: string }>(view, '/attachments/' + encodeURIComponent(attachment.id) + '/download-tickets', { body: { role } });
  const blob = await file('/properties/' + encodeURIComponent(view.selected!.property_id) + '/attachments/download/' + encodeURIComponent(ticket.ticket),
    { role, selectionVersion: String(view.selectionVersion) });
  save(blob, attachment.originalName);
}
export async function downloadArchive(view: IdentityView, role: string): Promise<number> {
  const stamp = boundary().stamp;
  const response = await fetch(API_ROOT + '/properties/' + encodeURIComponent(view.selected!.property_id) + '/feedback/screenshots/archive?' +
    new URLSearchParams({ role, selectionVersion: String(view.selectionVersion) }), { credentials: 'same-origin', cache: 'no-store' });
  if (!response.ok) throw await errorCode(response);
  const count = Number(response.headers.get('X-Archive-Count'));
  const blob = await response.blob();
  if (boundary().stamp !== stamp || boundary().pending) throw new ClientIdentityError(409, 'STORE_SELECTION_CHANGED');
  save(blob, '反馈截图归档.zip');
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}
export function readFileBase64(input: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('FILE_READ_FAILED'));
    reader.onload = () => { const value = String(reader.result ?? ''); const comma = value.indexOf(','); resolve(comma < 0 ? '' : value.slice(comma + 1)); };
    reader.readAsDataURL(input);
  });
}
export async function downloadShiftCsv(view: IdentityView, role: string, shiftId: string) {
  const blob = await file('/properties/' + encodeURIComponent(view.selected!.property_id) + '/shifts/' + encodeURIComponent(shiftId) + '/export',
    { role, selectionVersion: String(view.selectionVersion) });
  save(blob, 'shift-' + shiftId + '.csv');
}
