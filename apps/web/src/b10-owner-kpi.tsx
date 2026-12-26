import React, { useState } from 'react';
import type { IdentityView } from './identity-client.js';
import { useC09Read } from './c09-operations.js';

export type B10RoomStats = { total: number; occupied: number; available: number; dirty: number };
type OverviewKpi = { businessDay: string; arrivalsCount: number; departuresCount: number; activeTotal:number; pendingRefundTotal:number; unsettledTotal: number };
const count=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;

export function B10OwnerKpi({view, role, day, stats, refresh}:{view:IdentityView;role:'admin'|'manager';day:string;stats:B10RoomStats;refresh:number}) {
  const [retry, setRetry] = useState(0);
  const read = useC09Read<OverviewKpi>(view,
    '/shifts/overview?role=' + encodeURIComponent(role) + '&day=' + encodeURIComponent(day)+'&summary=1',
    String(refresh) + ':' + retry,false,false);
  const raw = read.data;
  const data = raw&&raw.businessDay===day&&[raw.arrivalsCount,raw.departuresCount,raw.activeTotal,raw.pendingRefundTotal,raw.unsettledTotal].every(count)&&
    raw.activeTotal+raw.pendingRefundTotal===raw.unsettledTotal?raw:null;
  const error=read.error||(!read.pending&&!data?'经营概览未确认。':'');
  const n = (value: number | undefined) => value === undefined ? '—' : value.toLocaleString('zh-CN');
  const metric = (label:string, value:string, unit:string, detail?:string) => <div className="c09-kpi-item">
    <span className="c09-kpi-label">{label}</span>
    <div className="c09-kpi-value"><strong>{value}</strong><small>{unit}</small></div>
    {detail&&<small>{detail}</small>}
  </div>;
  return <section className="c09-kpi" data-testid="c10-owner-kpi" aria-label="老板与经理经营概览">
    {metric('在住 / 总房', n(stats.occupied) + ' / ' + n(stats.total), '间')}
    {metric('空净 / 空脏', n(stats.available) + ' / ' + n(stats.dirty), '间')}
    {metric('今日入住', n(data?.arrivalsCount), '笔')}
    {metric('今日退房', n(data?.departuresCount), '笔')}
    {metric('未结清订单', n(data?.unsettledTotal), '单',data&&data.pendingRefundTotal>0?'其中待退款 '+n(data.pendingRefundTotal)+' 单':undefined)}
    {read.pending && !data && <p role="status" className="c09-kpi-status">正在读取今日经营概览…</p>}
    {error && <p role="alert" className="c09-kpi-status">经营概览读取失败。 <button type="button" onClick={() => setRetry(value => value + 1)}>重试</button></p>}
  </section>;
}
