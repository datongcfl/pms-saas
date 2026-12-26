import React from 'react';
import type { IdentityView } from './identity-client.js';
import { Load, useC09Read } from './c09-operations.js';
import { yuan } from './c09-math.js';

type Overview = {
  businessDay: string; arrivalsCount: number; departuresCount: number;
  activeTotal:number; pendingRefundTotal:number; unsettledTotal: number; unsettledTruncated: boolean;
  unsettled: { reservationId: string; roomId: string|null; roomNo: string | null; channelOrderNo: string | null; kind: string;
    status:'checked_in'|'checked_out'; postedBalanceCents: number|null; plannedBalanceCents: number | null;
    settlementClosed: boolean; pendingRefundCents:number }[];
};

export function B09Frontdesk({ view, role, day, refresh=0, onOpen }: { view: IdentityView; role: string; day: string; refresh?:number; onOpen: (reservationId: string, roomId: string|null) => void }) {
  const read = useC09Read<Overview>(view, '/shifts/overview?role=' + encodeURIComponent(role) + '&day=' + encodeURIComponent(day), day+':'+refresh);
  return <section data-testid="b09-frontdesk" aria-label="未结清订单与今日入住退房计数">
    <Load results={[read]} />
    {read.data && <>
      <p data-testid="b09-counts"><b>今日入住 {read.data.arrivalsCount} 笔</b> · <b>今日退房 {read.data.departuresCount} 笔</b></p>
      <p data-testid="b09-unsettled-counts">在住未结账 {read.data.activeTotal} 单 · 已退房待退款 {read.data.pendingRefundTotal} 单</p>
      <p><small>入住按到店日、退房按结账营业日统计；在住未结账不等于欠费。已退房待退款仅是调减后的待处理金额，不代表已退款。</small></p>
      {read.data.unsettledTruncated && <p role="status" data-testid="b09-unsettled-truncated">仅显示前 {read.data.unsettled.length} 条，共 {read.data.unsettledTotal} 条待处理订单（待退款优先）。</p>}
      {read.data.unsettled.length === 0 ? <p data-testid="b09-unsettled-empty">暂无未结清订单。</p> : <ul data-testid="b09-unsettled-list">
        {read.data.unsettled.map(row => <li key={row.reservationId} data-testid={'b09-order-'+row.reservationId}>
          <b>{row.roomNo ?? '未排房'} · {row.channelOrderNo ?? '订单尾段 ' + row.reservationId.slice(-8)}</b>
          {row.settlementClosed ? <span>已退房 · <strong data-testid={'b09-pending-refund-'+row.reservationId}>待退款 {yuan(row.pendingRefundCents)}</strong> · 尚未退款</span> :
            <span>{row.kind === 'hourly' ? '钟点房' : '过夜房'} · 在住未结账 · 已发生未结 {row.postedBalanceCents===null?'—':yuan(row.postedBalanceCents)}
              {row.plannedBalanceCents === null ? '' : ' · 预计未结 ' + yuan(row.plannedBalanceCents)}</span>}
          <button type="button" data-testid={'b09-open-'+row.reservationId} onClick={() => onOpen(row.reservationId, row.roomId)}>打开原单</button>
        </li>)}
      </ul>}
    </>}
  </section>;
}
