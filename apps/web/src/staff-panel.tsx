import React, { useEffect, useState, type FormEvent } from 'react';
import { identityMessage, identityRequest, roleLabel, type Staff } from './identity-client.js';

export function StaffPanel({ selectionVersion }: { selectionVersion: number }) {
  const [staff, setStaff] = useState<Staff[]>([]);
  const [account, setAccount] = useState('');
  const [role, setRole] = useState('frontdesk');
  const [code, setCode] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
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
    <section aria-label="本店员工">
      <h2>本店员工</h2>
      <form onSubmit={invite}>
        <label>邀请账号 <input name="inviteAccount" value={account} onChange={e => setAccount(e.target.value)} required /></label>
        <label>邀请岗位 <select value={role} onChange={e => setRole(e.target.value)}>
          {Object.entries(roleLabel).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <button type="submit">生成邀请码</button>
      </form>
      <p aria-live="polite">{notice}</p>
      {code && <output aria-label="本次邀请码">{code}</output>}
      <ul>{staff.map(user => <li key={user.user_id}>
        {user.account_name} · {user.roles.map(r => roleLabel[r]).join('、')} · {user.enabled ? '已启用' : '已停用'}
        {' '}<button type="button" aria-label={(user.enabled ? '停用 ' : '启用 ') + user.account_name}
          onClick={() => void change(user)}>{user.enabled ? '停用' : '启用'}</button>
      </li>)}</ul>
    </section>
  );
}
