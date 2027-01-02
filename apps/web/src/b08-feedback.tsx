import React, { useEffect, useRef, useState, type FormEvent } from 'react';
import { boundary } from './session-boundary.js';
import { ClientIdentityError, type IdentityView } from './identity-client.js';
import { c09Request, operationMessage } from './c09-finance.js';
import { downloadArchive, downloadAttachment, readFileBase64, type Attachment, type FeedbackItem, type FeedbackPage } from './b08-client.js';

declare const __PMS_BUILD__: string;
type Props = { view: IdentityView; role: string; sourcePage?: string };
type PendingFeedback = { op: string; appVersion?: string; description: string; pageName: string; relatedRef: string; lastError: string; attachmentIds: string[] };
const statuses: Record<string, string> = { pending: '待处理', in_progress: '处理中', resolved: '已解决' };
const message = (value: unknown) => operationMessage(value);
const definiteRejection = (value: unknown) => value instanceof ClientIdentityError
  && [400, 401, 403, 404, 409, 413, 422].includes(value.status)
  && !['STORE_SELECTION_CHANGED', 'OPERATION_CONFLICT', 'REQUEST_FAILED'].includes(value.code);

function FeedbackRow({ item, view, role, onChanged, onMessage }: { item: FeedbackItem; view: IdentityView; role: string; onChanged: () => void; onMessage: (value: string) => void }) {
  const admin = role === 'admin';
  const [status, setStatus] = useState(item.status), [note, setNote] = useState(item.adminNote);
  const [busy, setBusy] = useState(false);
  async function download(attachment: Attachment) {
    setBusy(true); onMessage('');
    try { await downloadAttachment(view, role, attachment); onMessage('下载已开始：' + attachment.originalName); }
    catch (error) { onMessage(message(error)); } finally { setBusy(false); }
  }
  async function deleteAttachment(attachment: Attachment) {
    setBusy(true); onMessage('');
    try { await c09Request(view, '/attachments/' + encodeURIComponent(attachment.id) + '/deletion-requests', { body: { role } }); onMessage('已登记删除任务，等待后台处理：' + attachment.originalName); onChanged(); }
    catch (error) { onMessage(message(error)); } finally { setBusy(false); }
  }
  async function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); onMessage('');
    try { await c09Request(view, '/feedback/' + encodeURIComponent(item.id) + '/status', { body: { role, status, adminNote: note }, op: crypto.randomUUID() }); onMessage('处理状态已保存。'); onChanged(); }
    catch (error) { onMessage(message(error)); } finally { setBusy(false); }
  }
  return <li data-testid={'b08-feedback-' + item.id}>
    <p><b>{statuses[item.status] ?? item.status}</b> · {item.pageName} · {item.appVersion} · {item.createdAt.slice(0, 16).replace('T', ' ')}</p>
    <p>{item.description}</p>
    {item.relatedRef && <small>关联：{item.relatedRef}</small>}
    {item.lastError && <small>页面错误：{item.lastError}</small>}
    {item.adminNote && <p>处理备注：{item.adminNote}</p>}
    {item.attachments.length > 0 && <div className="c09-row">{item.attachments.map(attachment =>
      <span key={attachment.id} className="c09-row">
        <button type="button" disabled={busy || !!attachment.deletedAt} data-testid={'b08-download-' + attachment.id} onClick={() => void download(attachment)}>
          {attachment.deletedAt ? '截图已删除' : '下载 ' + attachment.originalName}
        </button>
        {admin && !attachment.deletedAt && <button type="button" disabled={busy} data-testid={'b08-delete-' + attachment.id} onClick={() => void deleteAttachment(attachment)}>申请删除</button>}
      </span>)}
    </div>}
    {admin && <form className="c09-row" onSubmit={update} aria-label="处理反馈">
      <label>状态 <select aria-label="处理状态" value={status} onChange={e => setStatus(e.target.value as FeedbackItem['status'])}>
        {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>处理备注 <input aria-label="处理备注" value={note} maxLength={500} onChange={e => setNote(e.target.value)} /></label>
      <button type="submit" disabled={busy} data-testid={'b08-save-status-' + item.id}>{busy ? '保存中…' : '保存处理'}</button>
    </form>}
  </li>;
}

export function B08Feedback({ view, role, sourcePage = '前台工作台' }: Props) {
  const admin = role === 'admin';
  const [revision, setRevision] = useState(0), [cursor, setCursor] = useState<string | null>(null);
  const [page, setPage] = useState<{ key: string; data?: FeedbackPage; error?: string }>({ key: '' });
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const [description, setDescription] = useState(''), [pageName, setPageName] = useState(sourcePage);
  const [relatedRef, setRelatedRef] = useState(''), [lastError, setLastError] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const op = useRef<{ signature: string; value: string } | null>(null);
  const uploaded = useRef<{ signature: string; ids: string[] } | null>(null);
  const scopeKey = [view.id, view.selected?.tenant_id, view.selected?.property_id, view.selectionVersion, role].join(':');
  const scopeRef = useRef(scopeKey); scopeRef.current = scopeKey;
  const formRef = useRef<HTMLFormElement>(null);
  const pendingKey = 'pms.b08.feedback.pending.v1:' + scopeKey;
  const [pending, setPending] = useState<PendingFeedback | null>(null);
  const key = scopeKey + ':' + (cursor ?? '') + ':' + revision;
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ role, limit: '20' }); if (cursor) query.set('cursor', cursor);
    void c09Request<FeedbackPage>(view, '/feedback?' + query, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setPage({ key, data });
    }).catch(error => { if (!controller.signal.aborted) setPage({ key, error: message(error) }); });
    return () => controller.abort();
  }, [key]);
  useEffect(() => {
    setCursor(null);
    setBusy(false); setNotice(''); setDescription(''); setPageName(sourcePage); setRelatedRef(''); setLastError(''); setFiles([]);
    op.current = null; uploaded.current = null;
    try { const raw = sessionStorage.getItem(pendingKey); const parsed = raw ? JSON.parse(raw) as PendingFeedback : null;
      if (parsed && typeof parsed.op === 'string' && Array.isArray(parsed.attachmentIds)) setPending(parsed); else setPending(null);
    } catch { setPending(null); }
  }, [scopeKey, sourcePage]);
  function clearPending() { try { sessionStorage.removeItem(pendingKey); } catch { /* storage unavailable */ } setPending(null); }
  async function retryPending() {
    if (!pending || busy) return;
    const startScope = scopeKey;
    setBusy(true); setNotice('');
    try {
      // The original version is part of the operation fingerprint, including pre-upgrade receipts.
      await c09Request(view, '/feedback', { body: { role, description: pending.description, pageName: pending.pageName,
        relatedRef: pending.relatedRef, lastError: pending.lastError, appVersion: pending.appVersion ?? 'web-b09', attachmentIds: pending.attachmentIds }, op: pending.op });
      if (scopeRef.current !== startScope) return;
      clearPending(); op.current = null; uploaded.current = null; setRevision(value => value + 1);
      setDescription(''); setRelatedRef(''); setLastError(''); setFiles([]); formRef.current?.reset();
      setNotice('反馈已提交，我们会按本店处理流程跟进。');
    } catch (error) {
      if (scopeRef.current !== startScope) return;
      if (definiteRejection(error)) clearPending();
      setNotice(message(error));
    } finally { if (scopeRef.current === startScope) setBusy(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (busy) return;
    if (!description.trim()) { setNotice('请填写问题描述。'); return; }
    if (files.length > 5) { setNotice('最多上传 5 张截图。'); return; }
    if (files.some(file => file.size > 5 * 1024 * 1024)) { setNotice('每张截图不能超过 5 MiB。'); return; }
    const startScope = scopeKey, started = boundary();
    if (started.pending || started.phase === 'signed-out') return;
    const stillHere = () => scopeRef.current === startScope && started.stamp === boundary().stamp;
    setBusy(true); setNotice('');
    const signature = JSON.stringify([description, pageName, relatedRef, lastError, files.map(file => [file.name, file.size, file.type, file.lastModified])]);
    if (op.current?.signature !== signature) op.current = { signature, value: crypto.randomUUID() };
    if (uploaded.current?.signature !== signature) uploaded.current = { signature, ids: [] };
    try {
      const attachmentIds = uploaded.current.ids;
      for (const [index, file] of files.entries()) {
        if (attachmentIds[index]) continue;
        const dataBase64 = await readFileBase64(file);
        if (!stillHere()) return;
        const attachment = await c09Request<Attachment>(view, '/attachments', { body: { role, originalName: file.name, mimeType: file.type || 'application/octet-stream', dataBase64 } });
        if (!stillHere()) return;
        attachmentIds[index] = attachment.id;
      }
      if (!stillHere()) return;
      const record: PendingFeedback = { op: op.current.value, appVersion: __PMS_BUILD__, description, pageName, relatedRef, lastError, attachmentIds: [...attachmentIds] };
      try { sessionStorage.setItem(pendingKey, JSON.stringify(record)); } catch { /* in-memory pending only if storage is unavailable */ }
      setPending(record);
      await c09Request(view, '/feedback', { body: { role, description, pageName, relatedRef, lastError, appVersion: record.appVersion, attachmentIds }, op: record.op });
      if (scopeRef.current !== startScope) return;
      clearPending();
      op.current = null; uploaded.current = null; setDescription(''); setRelatedRef(''); setLastError(''); setFiles([]);
      form.reset(); setNotice('反馈已提交，我们会按本店处理流程跟进。'); setRevision(value => value + 1);
    } catch (error) {
      if (scopeRef.current !== startScope) return;
      if (definiteRejection(error)) clearPending();
      setNotice(message(error));
    } finally { if (scopeRef.current === startScope) setBusy(false); }
  }
  const rows = page.key === key ? page.data?.items : undefined;
  return <section data-testid="b08-feedback" aria-label="问题反馈">
    <div className="c09-op-card">
      <h3>提交问题反馈</h3>
      <p>当前版本 <code data-testid="feedback-version">{__PMS_BUILD__}</code></p>
      <p><small>反馈仅供本店提交人或店长查看。请先遮挡截图上的住客信息，文字中不要填写电话、证件或支付凭据。</small></p>
      {pending && <div className="c09-note" data-testid="b08-feedback-pending" role="alert">
        <p>有一笔反馈提交结果未确认。为避免重复提交，请先重试查回；也可明确放弃后重新填写。</p>
        <button type="button" data-testid="b08-feedback-retry" disabled={busy} onClick={() => void retryPending()}>重试提交 / 查回</button>
        <button type="button" data-testid="b08-feedback-discard" disabled={busy} onClick={() => { clearPending(); op.current = null; uploaded.current = null; }}>放弃待确认并新填</button>
      </div>}
      <form ref={formRef} onSubmit={submit} aria-label="提交问题反馈">
        <label>问题描述 <textarea aria-label="问题描述" required maxLength={300} value={description} disabled={busy} onChange={e => setDescription(e.target.value)} /></label>
        <label>所在页面 <input aria-label="所在页面" required maxLength={80} value={pageName} disabled={busy} onChange={e => setPageName(e.target.value)} /></label>
        <label>关联订单或房号（可选） <input aria-label="关联订单或房号" maxLength={100} value={relatedRef} disabled={busy} onChange={e => setRelatedRef(e.target.value)} /></label>
        <label>页面错误信息（可选） <input aria-label="页面错误信息" maxLength={200} value={lastError} disabled={busy} onChange={e => setLastError(e.target.value)} /></label>
        <label>截图（最多 5 张，每张 ≤5 MiB） <input aria-label="截图" type="file" multiple accept="image/png,image/jpeg,image/gif,image/webp" disabled={busy} onChange={e => setFiles(Array.from(e.currentTarget.files ?? []))} /></label>
        <button type="submit" className="c09-primary" disabled={busy || !!pending} data-testid="b08-feedback-submit">{busy ? '正在提交…' : '提交反馈'}</button>
        {busy && <p role="status">正在上传截图并提交，请稍候…</p>}
        {notice && <p role={notice.startsWith('反馈已提交') ? 'status' : 'alert'} data-testid="b08-feedback-notice">{notice}</p>}
      </form>
    </div>
    <div className="c09-op-card">
      <div className="c09-row"><h3>{admin ? '本店问题反馈' : '我的问题反馈'}</h3>{admin && <button type="button" data-testid="b08-archive-download" onClick={async () => { try { setNotice(''); const count = await downloadArchive(view, role); setNotice('截图归档已开始下载，共 ' + count + ' 张。'); } catch (error) { setNotice(message(error)); } }}>下载截图归档</button>}</div>
      {page.key !== key && <p role="status">正在读取反馈记录…</p>}
      {page.key === key && page.error && <p role="alert">{page.error} <button type="button" onClick={() => setRevision(value => value + 1)}>重试</button></p>}
      {rows && rows.length === 0 && <p>暂无反馈记录。</p>}
      {rows && rows.length > 0 && <ul>{rows.map(item => <FeedbackRow key={item.id + ':' + item.updatedAt} item={item} view={view} role={role} onMessage={setNotice} onChanged={() => setRevision(value => value + 1)} />)}</ul>}
      {rows && <div className="c09-row">{cursor && <button type="button" onClick={() => setCursor(null)}>回到第一页</button>}
        {page.data?.nextCursor && <button type="button" data-testid="b08-feedback-next" onClick={() => setCursor(page.data!.nextCursor)}>下一页</button>}</div>}
    </div>
  </section>;
}
