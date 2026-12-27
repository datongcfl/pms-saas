import React, { useEffect, useState, type FormEvent } from 'react';
import { identityMessage, identityRequest, roleLabel, type Staff, type IdentityView } from './identity-client.js';

import {useC09Read} from './c09-operations.js';
import {useC09Command} from './c09-finance.js';

export function StaffPanel({ selectionVersion, view }: { selectionVersion: number; view:IdentityView }) {
  const [staff, setStaff] = useState<Staff[]>([]);
  const [account, setAccount] = useState('');
  const [role, setRole] = useState('frontdesk');
  const [code, setCode] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
  const cleaning = useC09Command(view,()=>setReload(n=>n+1));
  const invoice = useC09Command(view,()=>setReload(n=>n+1));
  const grants = useC09Read<{userId:string;enabled:boolean}[]>(view,'/invoice-correction-permissions?role=admin',reload);
  useEffect(() => {
    const controller = new AbortController();
    void identityRequest<Staff[]>('/me/staff?selectionVersion=' + selectionVersion, undefined, controller.signal)
      .then(setStaff).catch(error => { if (!controller.signal.aborted) { setStaff([]); setNotice(identityMessage(error)); } });
    return () => controller.abort();
  }, [selectionVersion, reload]);

  async function invite(event: FormEvent) {
    event.preventDefault(); setCode(''); setNotice('');
    try {
      const result = await identityRequest<{ code: string }>('/me/staff/invite', { selectionVersion, account, role });
      setCode(result.code); setNotice('一次性邀请码仅显示在此处。通过获准渠道交给本人。');
    } catch (error) { setNotice(identityMessage(error)); }
  }

  async function change(user: Staff) {
    setCode(''); setNotice('');
    try {
      await identityRequest('/me/staff/access', { selectionVersion, user: user.user_id, enabled: !user.enabled });
      setReload(n => n + 1);
    } catch (error) { setStaff([]); setNotice(identityMessage(error)); }
  }

  return (
    <section className="c09-staff-card" aria-label="本店员工">
      <div className="c09-staff-head">
        <div>
          <h2>本店员工</h2>
          <small>邀请本店员工、启停账号或调整专项权限</small>
        </div>
      </div>
      <form className="c09-staff-form" onSubmit={invite}>
        <label>邀请账号 <input name="inviteAccount" value={account} onChange={e => setAccount(e.target.value)} required /></label>
        <label>邀请岗位 <select value={role} onChange={e => setRole(e.target.value)}>
          {Object.entries(roleLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <button type="submit" className="c09-primary">生成邀请码</button>
      </form>
      {notice && <p className="c09-note" aria-live="polite">{notice}</p>}
      {invoice.message&&<p className="c09-note" role="status">{invoice.message}</p>}
      {cleaning.message&&<p className="c09-note" role="status">{cleaning.message}</p>}
      {code && <output className="c09-staff-code" aria-label="本次邀请码">{code}</output>}
      <ul className="c09-staff-list">{staff.map(user => <li key={user.user_id} className="c09-staff-row">
        <div className="c09-staff-meta">
          <strong>{user.account_name}</strong>
          <span className="c09-staff-badges">
            {user.roles.map(r => roleLabel[r]).join('、')} · {user.enabled ? '已启用' : '已停用'}
          </span>
        </div>
        <div className="c09-staff-actions">
          <button type="button" aria-label={(user.enabled ? '停用 ' : '启用 ') + user.account_name}
            onClick={() => void change(user)}>{user.enabled ? '停用' : '启用'}</button>
          {user.enabled&&(user.roles.some(r=>r==='frontdesk'||r==='housekeeping')||user.canGrantClean===true)&&<div className="c09-row">{([true,false] as const).map(enabled=>
            <button type="button" key={String(enabled)} disabled={cleaning.busy||!!cleaning.pending} onClick={()=>{
              const label=enabled?'授权':'撤销';
              if(window.confirm(label+' '+user.account_name+' 的本店清扫确认权限？')) void cleaning.submit('/cleaning-confirm-permissions/'+encodeURIComponent(user.user_id),'cleaning.permission',{enabled});
            }}>{enabled?'授权清扫确认':'撤销清扫确认'}</button>)}</div>}
          {grants.data&&user.enabled&&user.roles.some(r=>r==='frontdesk'||r==='manager')&&!user.roles.includes('admin')&&<div className="c09-row">
            <span className="c09-staff-flag">{grants.data.some(g=>g.userId===user.user_id&&g.enabled)?'已授权误标更正':'未授权误标更正'}</span>
            {([true,false] as const).map(enabled=><button type="button" key={'invoice-'+String(enabled)} disabled={invoice.busy||!!invoice.pending}
              onClick={()=>{if(window.confirm((enabled?'授权':'撤销')+' '+user.account_name+' 的本店开票误标更正权限？'))void invoice.submit('/invoice-correction-permissions/'+encodeURIComponent(user.user_id),'invoice.permission',{role:'admin',enabled});}}>
              {enabled?'授权开票更正':'撤销开票更正'}</button>)}
          </div>}
        </div>
      </li>)}</ul>
    </section>
  );
}
