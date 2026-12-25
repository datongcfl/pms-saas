import React, { useEffect, useRef, useState } from 'react';
import type { IdentityView } from './identity-client.js';
import { c09Request, operationMessage } from './c09-finance.js';
import { downloadAttachment, type ExportItem, type ExportReceipt } from './b08-client.js';

type Props = { view: IdentityView; role: 'admin' | 'manager'; kind: 'operating' | 'channel'; from: string; to: string; scope: 'store' | 'group'; channel?: string };
type ExportPage = { items: ExportItem[] };
const kindName = { operating: '经营报表', channel: '渠道核账' } as const;

export function B08ExportsPanel({ view, role, kind, from, to, scope, channel = '' }: Props) {
  const signature = JSON.stringify([view.id, view.selected?.tenant_id, view.selected?.property_id, view.selectionVersion, role, kind, from, to, scope, channel]);
  const [busySig, setBusySig] = useState<string | null>(null), [notice, setNotice] = useState('');
  const [receipt, setReceipt] = useState<ExportReceipt | null>(null), [reload, setReload] = useState(0);
  const [listed, setListed] = useState<{ key: string; items?: ExportItem[]; error?: boolean }>({ key: '' });
  const pending = useRef<{ signature: string; value: string } | null>(null);
  const request = useRef<AbortController | null>(null), latestSignature = useRef(signature); latestSignature.current = signature;
  const busy = busySig === signature;
  useEffect(() => { request.current?.abort(); request.current = null; setReceipt(null); setNotice(''); setBusySig(null); }, [signature]);
  useEffect(() => {
    const controller = new AbortController(), key = signature + ':' + reload;
    void c09Request<ExportPage>(view, '/exports?role=' + encodeURIComponent(role), { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setListed({ key, items: data.items }); })
      .catch(() => { if (!controller.signal.aborted) setListed({ key, error: true }); });
    return () => controller.abort();
  }, [signature, reload]);
  async function run() {
    if (busy || scope === 'group') return;
    const sig = signature, controller = new AbortController();
    request.current?.abort(); request.current = controller; setBusySig(sig); setNotice('');
    if (pending.current?.signature !== signature) pending.current = { signature, value: crypto.randomUUID() };
    try {
      const result = await c09Request<ExportReceipt>(view, kind === 'operating' ? '/exports/operating' : '/exports/channel', {
        signal: controller.signal, body: { role, from, to, ...(kind === 'channel' && channel ? { channel } : {}) }, op: pending.current.value,
      });
      if (latestSignature.current !== sig) return;
      pending.current = null; setReceipt(result); setNotice('导出文件已生成，请在下方下载。'); setReload(value => value + 1);
    } catch (error) { if (latestSignature.current === sig) setNotice(operationMessage(error)); }
    finally { if (latestSignature.current === sig) setBusySig(null); if (request.current === controller) request.current = null; }
  }
  async function download(attachment: { id: string; originalName: string }) {
    setNotice('');
    try { await downloadAttachment(view, role, attachment); setNotice('下载已开始：' + attachment.originalName); }
    catch (error) { setNotice(operationMessage(error)); }
  }
  const rows = listed.key === signature + ':' + reload ? listed.items : undefined;
  return <section className="c09-op-card" data-testid="b08-export-panel" aria-label={'导出' + kindName[kind]}>
    <h3>导出{kindName[kind]}</h3>
    {scope === 'group'
      ? <p>组级导出尚未开放，请切回当前门店导出。</p>
      : <><p><small>导出当前所选门店的 {from} 至 {to} 数据为 .xlsx；金额以整数分与报表逐分一致。</small></p>
        <button type="button" className="c09-primary" disabled={busy} data-testid="b08-export-submit" onClick={() => void run()}>{busy ? '正在生成…' : '导出当前门店 .xlsx'}</button>
        {busy && <p role="status">正在生成导出文件，请稍候…</p>}
        {receipt && <div className="c09-row" data-testid="b08-export-ready"><span role="status">{receipt.originalName} 已生成</span>
          <button type="button" data-testid="b08-export-download" onClick={() => void download({ id: receipt.attachmentId, originalName: receipt.originalName })}>下载导出文件</button></div>}
      </>}
    {notice && <p role={notice.startsWith('下载已开始') || notice.startsWith('导出文件已生成') ? 'status' : 'alert'} data-testid="b08-export-notice">{notice}</p>}
    <details data-testid="b08-export-history"><summary>最近导出记录</summary>
      {listed.key !== signature + ':' + reload && <p role="status">正在读取导出记录…</p>}
      {listed.key === signature + ':' + reload && listed.error && <p role="alert">导出记录读取失败，请重新查询。</p>}
      {rows && rows.length === 0 && <p>暂无导出记录。</p>}
      {rows && rows.length > 0 && <ul>{rows.slice(0, 20).map(item => <li key={item.id}>
        <span>{kindName[item.kind]} · {item.params.from} 至 {item.params.to} · {item.createdAt.slice(0, 16).replace('T', ' ')}</span>
        <button type="button" onClick={() => void download({ id: item.attachmentId, originalName: kindName[item.kind] + '_' + item.params.from + '_' + item.params.to + '.xlsx' })}>下载</button>
      </li>)}</ul>}
    </details>
  </section>;
}
