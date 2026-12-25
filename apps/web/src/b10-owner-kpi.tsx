import React, { useState } from 'react';
import type { IdentityView } from './identity-client.js';
import { useC09Read } from './c09-operations.js';

export type B10RoomStats = { total: number; occupied: number; available: number; dirty: number };
type OverviewKpi = { arrivalsCount: number; departuresCount: number; unsettledTotal: number };

export function B10OwnerKpi({view, role, day, stats, refresh}:{view:IdentityView;role:'admin'|'manager';day:string;stats:B10RoomStats;refresh:number}) {
  const [retry, setRetry] = useState(0);
  const read = useC09Read<OverviewKpi>(view,
    '/shifts/overview?role=' + encodeURIComponent(role) + '&day=' + encodeURIComponent(day),
    String(refresh) + ':' + retry);
  const data = read.data;
  const n = (value: number | undefined) => value === undefined ? '—' : value.toLocaleString('zh-CN');
  const metric = (label:string, value:string, unit:string) => <div className="c09-kpi-item">
    <span className="c09-kpi-label">{label}</span>
    <div className="c09-kpi-value"><strong>{value}</strong><small>{unit}</small></div>
  </div>;
  return <section className="c09-kpi" data-testid="c10-owner-kpi" aria-label="老板与经理经营概览">
    {metric('在住 / 总房', n(stats.occupied) + ' / ' + n(stats.total), '间')}
    {metric('空净 / 空脏', n(stats.available) + ' / ' + n(stats.dirty), '间')}
    {metric('今日入住', n(data?.arrivalsCount), '笔')}
    {metric('今日退房', n(data?.departuresCount), '笔')}
    {metric('未结清订单', n(data?.unsettledTotal), '单')}
    {read.pending && !data && <p role="status" className="c09-kpi-status">正在读取今日经营概览…</p>}
    {read.error && <p role="alert" className="c09-kpi-status">经营概览读取失败。 <button type="button" onClick={() => setRetry(value => value + 1)}>重试</button></p>}
  </section>;
}
