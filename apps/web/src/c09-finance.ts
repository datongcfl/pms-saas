import { useEffect, useRef, useState } from 'react';
import { API_ROOT } from '../../../packages/contracts/src/platform-health.js';
import { type IdentityView, ClientIdentityError } from './identity-client.js';
import { boundary } from './session-boundary.js';
import { subscriptionFailureMessage } from './s01-feedback.js';

export * from './c09-math.js';
const oversize = '超出单次退房上限，请减少勾选房间，逐批预览并确认。';
export function operationMessage(error: unknown): string {
  if (!(error instanceof ClientIdentityError)) return '连接或回执未确认，请先查原操作号，勿重新收款。';
  const subscription=subscriptionFailureMessage(error.code);
  if(subscription)return subscription;
  const messages: Record<string, string> = {
    APPROVAL_PREVIEW_STALE:'该审批预览已失效，没有执行业务。请从原单或夜审页重新核对、申请。',
    APPROVAL_ALREADY_DECIDED:'此申请已经处理，请刷新审批记录，勿重复办理。',
    SELF_APPROVAL_FORBIDDEN:'申请人不能审批自己的申请。',
    NIGHT_AUDIT_NOT_READY:'当日夜审条件尚未满足。请核对待处理订单和缺价房晚。',
    APPROVAL_REQUESTER_BUSY:'申请人正在切换门店或办理其他操作。本次未执行，请刷新后重核。',
    APPROVAL_REQUESTER_STALE:'申请人的门店权限已改变，本申请不能执行。',
    INVALID_APPROVAL_PREVIEW:'无法核实审批预览，请重新核对。',
    INVALID_CHANNEL_REPORT_INPUT:'未登记。请核对渠道代码、原单号、日期、回款凭据和金额。',
    CHANNEL_STATEMENT_ALREADY_RECORDED:'这笔平台凭据已登记。本次没有重复计入。',
    CHANNEL_EXPECTATION_ALREADY_RECORDED:'这张原单已有预计回款，不能重复登记或覆盖。',
    CHANNEL_ORDER_NO_REQUIRED:'这笔预订没有渠道原单号，无法登记结算约定。',
    REPORT_ROLE_REQUIRED:'当前岗位无权查看或登记本店经营报表。',
    REPORT_AMOUNT_OUT_OF_RANGE:'合计超出可核对范围，本次未登记。',
    SHIFT_AMOUNT_OUT_OF_RANGE:'本次未办理，原账未变。班次累计或备用金与现金合计超出可记录范围，请先核对实际备用金与班次收退，不要重复收款。',
    SHIFT_PREVIEW_STALE:'这张交班单已过期，未办理。请重新核对最新的班次和收退款，再确认。',
    SHIFT_SUCCESSOR_AVAILABLE:'本店仍有可接班员工，不能封班。请重新核对后交给接班人。',
    SHIFT_SUCCESSOR_UNAVAILABLE:'所选员工不再具备本店接班资格，请重新核对候选人员。',
    SHIFT_TAKEOVER_CONFIRMATION_REQUIRED:'当前当班资格已变化。请重新核对原当班人和实际经办人，确认是否有权接管。',
    SHIFT_NOT_OPEN:'当前已无在办班次，请重新核对交班状态。',
    SHIFT_NOT_FOUND:'找不到该班次记录，或当前账号无权查看该班。',
    SHIFT_ALREADY_OPEN:'本店已开班，请重新核对当前当班人，不要重复开班。',
    SHIFT_NOT_OWNER:'只有本班当班人可以交班或封班。',
    SHIFT_SUCCESSOR_CONFIRMATION_REQUIRED:'接班人身份未确认，请由所选员工本人重新核对并输入密码。',
    SHIFT_VARIANCE_REASON_REQUIRED:'现金有长短款，请选择与差额相符的原因。',
    INVALID_SHIFT_INPUT:'未提交。请核对班次、人员、备用金及现金实点金额。',
    DAY_NOT_ARCHIVED:'此营业日没有已归档的日账，请核对日期。',
    INVALID_MISC_REASON:'请选择与本次调整对应的原因。',
    INVALID_MISC_INPUT:'请核对杂费项目、金额及原流水。项目不能含联系方式、证件或控制字符。',
    STALE_BUSINESS_DAY:'营业日已改变，请刷新房态再核对本单。',
    STAY_NOT_ACTIVE:'不可执行本次操作。已退房订单只允许跨日调减已审原杂费。',
    MISC_ORIGINAL_NOT_FOUND:'找不到本单的原手工杂费，不能调整自动费用或其他订单。',
    MISC_VOID_NOT_ALLOWED:'仅本营业日未经冲销的原手工杂费可以全额冲销。',
    MISC_REDUCTION_NOT_ALLOWED:'仅已过夜审的原手工杂费可在今天调减。',
    MISC_AMOUNT_EXCEEDS_REMAINING:'调减金额超过原杂费的可调余额，请刷新核对。',
    INVENTORY_ROLE_REQUIRED: '当前岗位无权办理库存或原单变更。',
    CLEAN_TASK_NOT_PENDING: '该清扫任务已完成或不再待扫，请刷新待办。',
    CLEAN_CONFIRM_PERMISSION_REQUIRED: '当前员工未获确认清扫权限，请联系本店授权负责人。',
    ROOM_FAULT_BLOCKED: '房间有影响入住的故障，请先处理故障；仅确认清扫不能放行入住。',
    INVALID_FAULT_INPUT: '请核对故障等级及简短说明，不要填写住客电话、证件号或邮箱。',
    FAULT_NOT_OPEN: '故障已处理或不属于当前门店，请刷新。',
    CLEAN_ASSIGNEE_UNAVAILABLE: '该员工不在本店有效人员目录，请重新选择。',
    CLEAN_TASK_ASSIGNED_ELSEWHERE: '该任务已指派给其他员工，不可由当前员工确认。',
    MAINTENANCE_NOT_ACTIVE: '该维修时段已解除或不属于本店，请刷新。',
    ROOM_HAS_OCCUPANCY: '房间有预订或实际在住，不能开启维修锁。',
    ROOM_NOT_AVAILABLE_OR_CHANGED: '房态或版本已变化，请刷新后重新核对。',
    INVALID_INVENTORY_INPUT: '房态或时段参数无效，请核对房间、日期与时间。',
    INVALID_CATALOG_INPUT: '房间或版本无效，请重新读取房态。',
    SCOPE_DENIED: '当前岗位或门店无权办理此操作。',
    B02_REQUIRED: '当前数据库版本不支持在住变更，请联系系统管理员。',
    INVALID_STAY_CHANGE: '请核对变更类型、目标房间、日期及报价参数。',
    RESERVATION_TERMINAL: '本单已终结，不可再次入住、变更或收退款。',
    CANCELLATION_NOT_AVAILABLE: '仅已确认且未入住的预订可取消或标记未到。',
    NO_SHOW_BEFORE_ARRIVAL: '尚未到订单到店营业日，不能标记未到。',
    HOURLY_RESCHEDULE_NOT_SUPPORTED: '钟点单不办理跨天改期或续住，请核对转全天或退房重开。',
    STAY_CHANGE_NOT_AVAILABLE: '当前订单状态不允许此变更，请重新读取原单。',
    HOURLY_RECALCULATE_NOT_SUPPORTED: '钟点换房仅保留原冻结钟点价，不办理过夜房价重算。',
    INVALID_STAY_DATES: '请核对到离店日期，过夜住期须有效且不超过允许范围。',
    EXTENSION_MUST_LENGTHEN: '在住续住只能延后离店日；提前离店请走提前退房。',
    STAY_CHANGE_CONFLICT: '原单或房态已变化，请重新预览后办理。',
    ROOM_LOCK_CONFIRMATION_REQUIRED: '原单已锁房，须明确确认解锁改排及目标锁房状态。',
    STAY_CHANGE_QUOTE_CHANGED: '变更报价或订单已失效，请重新预览并核对金额。',
    BOOKING_DEPOSIT_DISPOSITION_MISMATCH: '原路退款与扣留合计必须恰好等于原单在押预订定金。',
    BOOKING_DEPOSIT_REFUND_MISMATCH: '请核对预订定金原流水、原渠道及剩余可退金额。',
    NIGHT_PRICE_VERSION_CONFLICT: '房晚价格版本已变化，请重新预览。',
    POSTED_NIGHT_IMMUTABLE: '已夜审房晚不可失效或重算，请保留历史账并重新核对变更。',
    HOURLY_RULE_VERSION_CONFLICT: '钟点房规则已变更，请重新读取配置或重新核价。',
    PRICE_LIMIT_VERSION_CONFLICT: '免批额度已被修改，请重新读取后办理。',
    PRICE_ADJUSTMENT_NOT_AVAILABLE: '当前订单状态不允许手工改价，请核对原单。',
    INVALID_B01_INPUT: '请核对钟点规则、金额、日期或版本。',
    HOURLY_RATE_NOT_CONFIGURED: '本店此房型未设置钟点房规则，请联系本店管理员。',
    PRICE_APPROVAL_REQUIRED: '累计手工改价超过免批额度，请本店有权限的负责人核对后办理。',
    UNSETTLED_HOURLY_STAYS: '还有未结账且未转全天的钟点单，不能推进营业日。',
    HOURLY_CONVERSION_NOT_DUE: '未达到本单冻结的超时转全天时点。',
    LINKED_HOURLY_NOT_SUPPORTED: '钟点房不可建立联房组，请单独办理钟点房。',
    HOURLY_STAY_NOT_ACTIVE: '该单不再是有效在住钟点单，请重新读取原单。',
    PRICE_ALLOCATION_WEIGHTS_MISSING: '请核对所有原冻结房晚；仅在房晚原价全部为零且明确确认后才可均分。',
    INVALID_ZERO_WEIGHT_CONFIRMATION: '本单不适用零权重均分确认，请重新核价。',
    INVALID_PRICING_INPUT: '价格或房晚日期无效，请核对输入。',
    PRICE_TOTAL_OUT_OF_RANGE: '价格合计超出有效金额范围，请核对输入。',
    AMOUNT_OUT_OF_RANGE: '金额超出有效范围，请核对后重试。',
    B01_REQUIRED: '当前数据库版本不支持此钟点房操作，请联系系统管理员。',
    ROOM_TYPE_NOT_FOUND: '本店未找到该房型，请重新选择。',
    RESERVATION_NOT_AVAILABLE: '原单不存在或不属于当前门店，请刷新后核对。',
    RESERVATION_NOT_FOUND: '本店未找到该订单，请重新读取原单。',
    STORE_ROLE_REQUIRED: '当前岗位无权办理该业务。',
    ROOM_UNAVAILABLE: '当前房间不可用，请重新核对房态。',
    DATABASE_WRITE_VERSION_MISMATCH: '系统正在升级，写入未执行，请核对后重试。',
    ATTACHMENT_TOO_LARGE: '每张截图不能超过 5 MiB，请压缩后重试。',
    INVOICE_RECORD_CHANGED:'其他员工已更新本单开票记录，请重读原单后核对。',
    INVOICE_ALREADY_RECORDED:'原单已标为已开票，请勿重复登记。',
    INVOICE_CORRECTION_PERMISSION_REQUIRED:'本店管理员尚未授权开票误标更正，或权限已失效。',
    INVOICE_NOT_ISSUED:'本单未标为已开票，不需要更正。',
    INVALID_INVOICE_PERMISSION:'请核对员工与授权选择。',
    INVOICE_EMPLOYEE_NOT_FOUND:'员工不属于当前门店、已停用或不是可授权岗位。',
    INVALID_INVOICE_RECORD:'请明确选择已开或未开，并核对开票资料的长度和格式。',
    INVALID_ATTACHMENT_TYPE: '只支持 PNG、JPEG、GIF 或 WebP 图片。',
    INVALID_ATTACHMENT: '附件格式或内容无效，请重新选择。',
    INVALID_ATTACHMENT_NAME: '文件名无效，请重命名后重试。',
    ATTACHMENT_NOT_FOUND: '附件不存在、已删除或不属于当前门店。',
    ATTACHMENT_TICKET_INVALID: '下载链接已失效或已使用，请重新点击下载。',
    INVALID_FEEDBACK: '请填写问题描述、所在页面和有效内容。',
    INVALID_FEEDBACK_ATTACHMENTS: '最多上传 5 张截图，且不能重复。',
    FEEDBACK_ATTACHMENT_UNAVAILABLE: '截图已失效或不属于当前账号，请重新选择。',
    INVALID_FEEDBACK_STATUS: '请选择有效的处理状态和备注。',
    INVALID_FEEDBACK_QUERY: '反馈分页参数无效，请刷新列表。',
    FEEDBACK_NOT_FOUND: '反馈不存在或不属于当前门店，请刷新列表。',
    EXPORT_TOO_LARGE: '导出文件超过 5 MiB，请缩小日期范围。',
    REPORT_EMPTY: '所选日期没有可导出的经营记录。',
    INVALID_REPORT_RANGE: '报表日期区间无效，请核对起止日期（最多 366 天）。',
    INVALID_REPORT_DATE: '报表日期无效，请重新选择。',
    CHANNEL_EXPORT_TOO_LARGE: '渠道核账明细过多，请缩小日期范围。',
    STORE_MAINTENANCE_ACTIVE: '本店维护中，新增营业写入已暂停。本次操作未办理；可按原操作号核对历史回执。',
    MAINTENANCE_VERSION_CONFLICT: '本店维护状态版本已变化，请刷新核对后再确认。',
    MAINTENANCE_BUSY: '本店正在处理其他业务，请稍候刷新维护状态，重新确认。',
    REQUEST_TIMEOUT: '本次请求处理超时，结果尚未确认。若为收款、退款或其他写操作，请先用原操作号查回；不要换号重做。',

    BODY_TOO_LARGE: oversize, INVALID_COMMAND: '命令参数不正确，请核对后重新预览。',
    INVALID_LINKED_MEMBERS: '请核对所选成员，不可重复选择。', INVALID_REFUNDS: '请核对退款的原流水、金额和渠道。',
    INVALID_EARLY_FEE: '请核对每间早退房的违约金（可为 0 元）。', INVALID_CENTS: '金额须为有效整数分。',
    CHECKOUT_RECONCILIATION_REQUIRED: '请核对已审房晚、应收、原路退款及押金抵扣后再退房。',
    FOLIO_CONFLICT: '房态、金额或原交易额度已变化，请核对原单。',
    QUOTE_CHANGED: '价格或订单已变更，请重新查询后再确认。', RATE_VERSION_CONFLICT: '门市价已变化，请重新核价。',
    RATE_NOT_CONFIGURED: '有房晚未配置门市价，请先补齐配置后重新办理。', INVENTORY_CONFLICT: '房间已被占用或锁定，请重新核对可售。', STALE_CHECKOUT_QUOTE: '报价已失效，请重新预览。',
    STALE_AUDIT: '夜审内容已变化，请重新预览。', NIGHT_PRICE_FROZEN_MISSING: '仍有房晚缺价，补锁后才能日结。',
    ROOM_DIRTY: '房间尚未确认清扫，无法办理入住。', ROOM_OCCUPANCY_CONFLICT: '该房已有其他占用或维修，未完成操作。',
    ARRIVAL_BUSINESS_DAY_MISMATCH: '订单到店日与当前营业日不一致，本次操作未执行。',
    DEPOSIT_WAIVER_CONFLICT: '免押不能与新收押金或可转定金同时选用。',
    STORE_SELECTION_CHANGED: '门店或岗位已切换，旧操作结果未覆盖当前页面。',
    BUSINESS_DAY_UNSET: '该店尚未设置营业日。', DEPOSIT_REQUIRED: '请收押金或显式选择免押。',
    OPERATION_CONFLICT: '此操作号的业务内容不一致，请查原操作号。',
  };
  return messages[error.code] ?? (error.status === 403 ? '当前岗位无权办理。' : '未完成，请核对原单和输入。');
}

export type C09CommandName = 'inventory.book' | 'inventory.assign' | 'folio.check_in' | 'folio.post' |
  'stay.checkout' | 'linked.create' | 'linked.post' | 'linked.checkout' | 'day.audit' |
  'night.price_lock' | 'cleaning.confirm' | 'cleaning.permission' | 'day.initialize' | 'b01.hourly_rule' | 'b01.price_limit' | 'b01.daily_range' | 'b01.price_adjust' | 'hourly.convert' | 'b02.move' | 'b02.reschedule' | 'b02.extend' | 'b02.cancel' | 'b02.no_show' | 'misc.charge' | 'misc.void' | 'misc.reduce' | 'b03.cleaning_assign' | 'b03.fault_report' | 'b03.fault_resolve' | 'inventory.maintenance' | 'b03.maintenance_release' | 'catalog.room.maintenance' | 'shift.open' | 'shift.handover' | 'shift.seal' | 'report.channel_expected' | 'report.channel_actual' | 'approval.request' | 'approval.approve' | 'approval.reject' | 'invoice.record' | 'invoice.correct' | 'invoice.permission';
export type C09Pending = { id: string; command: C09CommandName };
const commandNames: readonly C09CommandName[] = ['inventory.book','inventory.assign','folio.check_in','folio.post','stay.checkout',
  'linked.create','linked.post','linked.checkout','day.audit','night.price_lock','cleaning.confirm','cleaning.permission','day.initialize','b01.hourly_rule','b01.price_limit','b01.daily_range','b01.price_adjust','hourly.convert','b02.move','b02.reschedule','b02.extend','b02.cancel','b02.no_show','misc.charge','misc.void','misc.reduce','b03.cleaning_assign','b03.fault_report','b03.fault_resolve','inventory.maintenance','b03.maintenance_release','catalog.room.maintenance','shift.open','shift.handover','shift.seal','report.channel_expected','report.channel_actual','approval.request','approval.approve','approval.reject','invoice.record','invoice.correct','invoice.permission'];
const storageEvent = 'pms:c09:pending';
export const approvalFeedbackEvent='pms:b07:local-confirmed';
export const approvalOutcome={
  'approval.request':'申请已提交，尚未执行业务。可在「审批记录」跟进。',
  'approval.approve':'本次批准的业务已经执行。',
  'approval.reject':'申请已拒绝，账务不变。',
} as const;
export const c09CommitEvent = 'pms:c09:committed';
function invalidate(view: IdentityView) {
  dispatchEvent(new CustomEvent(c09CommitEvent, { detail: c09ScopeKey(view) }));
}
export function c09ScopeKey(view: IdentityView): string {
  return [view.id, view.selected?.tenant_id ?? '', view.selected?.property_id ?? ''].join('.');
}
export function c09OperationStorageKey(view: IdentityView): string { return 'pms.c09.pending.v1.' + c09ScopeKey(view); }
const key = c09OperationStorageKey;
function authorized(view: IdentityView, command: C09CommandName): boolean {
  const roles = view.selected?.roles ?? [];
  if(command==='approval.approve'||command==='approval.reject')return roles.some(r=>r==='admin'||r==='manager');
  if (command==='misc.void'||command==='misc.reduce') return roles.includes('admin');
  if (['b03.fault_resolve','inventory.maintenance','b03.maintenance_release','catalog.room.maintenance'].includes(command)) return roles.some(r=>r==='admin'||r==='manager');
  if (command === 'cleaning.confirm'||command === 'b03.fault_report') return roles.some(r => ['housekeeping','frontdesk','manager','admin'].includes(r));
  if (['invoice.permission','day.initialize','cleaning.permission','b01.hourly_rule','b01.price_limit','b01.daily_range'].includes(command)) return roles.includes('admin');
  if (command === 'day.audit' || command === 'night.price_lock' || command === 'report.channel_expected' || command === 'report.channel_actual') return roles.some(r => ['admin','manager'].includes(r));
  return roles.some(r => ['admin','manager','frontdesk'].includes(r));
}
function readPending(view: IdentityView): C09Pending | null {
  const raw = localStorage.getItem(key(view));
  if (raw === null) return null;
  const value = JSON.parse(raw) as Partial<C09Pending>;
  if (!value.id || !/^[0-9a-f-]{36}$/i.test(value.id) || !value.command || !commandNames.includes(value.command))
    throw new Error('Unable to read pending operation');
  return { id: value.id, command: value.command };
}
function writePending(view: IdentityView, value: C09Pending | null): void {
  if (value) localStorage.setItem(key(view), JSON.stringify(value));
  else localStorage.removeItem(key(view));
  dispatchEvent(new Event(storageEvent));
}
function current(view: IdentityView, stamp: string): boolean {
  const now = boundary();
  return now.stamp === stamp && !now.pending && now.phase !== 'signed-out' && view.selected !== null;
}
export async function c09Request<T>(view: IdentityView, path: string, options?: {
  signal?: AbortSignal; body?: Record<string, unknown>; op?: string;
}): Promise<T> {
  const stamp = boundary().stamp;
  if (!current(view, stamp)) throw new ClientIdentityError(409, 'STORE_SELECTION_CHANGED');
  const url = API_ROOT + '/properties/' + encodeURIComponent(view.selected!.property_id) + path;
  const body = options?.body;
  const response = await fetch(body === undefined
    ? url + (url.includes('?') ? '&' : '?') + 'selectionVersion=' + encodeURIComponent(view.selectionVersion)
    : url, { credentials: 'same-origin', cache: 'no-store', signal: options?.signal,
      ...(body === undefined ? {} : { method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(options?.op ? { 'Idempotency-Key': options.op } : {}) },
        body: JSON.stringify({ ...body, selectionVersion: view.selectionVersion }) }) });
  const result: unknown = await response.json();
  if (!current(view, stamp)) throw new ClientIdentityError(409, 'STORE_SELECTION_CHANGED');
  if (!response.ok) throw new ClientIdentityError(response.status,
    result && typeof result === 'object' && 'code' in result && typeof result.code === 'string' ? result.code : 'REQUEST_FAILED');
  return result as T;
}

export function useC09Pending(view: IdentityView) {
  const scope = key(view);
  const [state, setState] = useState<{ scope: string; pending: C09Pending | null; error: boolean }>({ scope: '', pending: null, error: false });
  useEffect(() => {
    const sync = () => {
      try { setState({ scope, pending: readPending(view), error: false }); }
      catch { setState({ scope, pending: null, error: true }); }
    };
    sync();
    addEventListener(storageEvent, sync); addEventListener('storage', sync);
    return () => { removeEventListener(storageEvent, sync); removeEventListener('storage', sync); };
  }, [scope]);
  const pending = state.scope === scope && state.pending && authorized(view, state.pending.command) ? state.pending : null;
  return { pending, storageUnavailable: state.scope === scope && state.error };
}

export function useC09Command(view: IdentityView, onChange: (receipt?:unknown) => void) {
  const info = useC09Pending(view);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const running = useRef(false);
  const rendered = useRef('');
  const scope = key(view) + ':' + view.selectionVersion + ':' + (view.selected?.roles ?? []).join(',');
  rendered.current = scope;
  useEffect(() => { rendered.current = scope; return () => { rendered.current = ''; }; }, [scope]);
  async function submit(path: string, command: C09CommandName, body: Record<string, unknown>, onStarted?: (id:string)=>void): Promise<boolean> {
    if (!authorized(view, command) || running.current || !navigator.locks) {
      if (!navigator.locks) setMessage('浏览器无法锁定此操作；请通过安全连接打开工作台。');
      return false;
    }
    const stamp = boundary().stamp;
    if (!current(view, stamp)) return false;
    running.current = true; setBusy(true); setMessage('');
    const inScope = () => rendered.current === scope && current(view, stamp);
    try {
      return await navigator.locks.request(key(view), async () => {
        if (!inScope()) return false;
        if (readPending(view)) {
          setMessage('本店有未确认操作，请先按原操作号查回。');
          return false;
        }
        const id = crypto.randomUUID();
        writePending(view, { id, command });
        onStarted?.(id);
        if(Object.hasOwn(approvalOutcome,command))dispatchEvent(new CustomEvent(approvalFeedbackEvent,{
          detail:{scope:c09ScopeKey(view),selection:view.selectionVersion,role:view.selected?.roles[0],message:''}}));
        let receipt:unknown;
        try {
          receipt=await c09Request(view, path, { body, op: id, signal: AbortSignal.timeout(10000) });
        } catch (error) {
          if (!inScope()) return false;
          // Full 4xx replies (except ambiguous timeout or selection change) confirm a rejected command.
          const definite = error instanceof ClientIdentityError && [400,401,403,404,409,413,422].includes(error.status)
            && !['STORE_SELECTION_CHANGED','OPERATION_CONFLICT','REQUEST_FAILED'].includes(error.code);
          if (definite) writePending(view, null);
          setMessage(definite ? operationMessage(error) : '结果未确认，请按原操作号核对，不要重复办理。');
          return false;
        }
        if(current(view,stamp)&&Object.hasOwn(approvalOutcome,command)){
          dispatchEvent(new CustomEvent(approvalFeedbackEvent,{detail:{scope:c09ScopeKey(view),selection:view.selectionVersion,
            role:view.selected?.roles[0],message:approvalOutcome[command as keyof typeof approvalOutcome]}}));
        }
        invalidate(view);
        try { writePending(view, null); }
        catch {
          if (inScope()) { setMessage('办理已成功，但未能清除待核对记录。不要重复办理，请查原操作号。'); onChange(); }
          return true;
        }
        if (!inScope()) return false;
        setMessage('已确认办理成功。'); onChange(receipt);
        return true;
      });
    } catch {
      if (inScope()) setMessage('无法安全保留操作号，未发送新的操作，请检查浏览器保存权限。');
      return false;
    } finally {
      running.current = false;
      if (rendered.current === scope) setBusy(false);
    }
  }
  return { ...info, busy, message, submit };
}

export async function checkC09Pending(view: IdentityView, value: C09Pending): Promise<'completed' | 'unknown' | 'changed'> {
  if (!authorized(view, value.command) || !navigator.locks) return 'changed';
  return navigator.locks.request(key(view), async () => {
    if (readPending(view)?.id !== value.id) return 'changed';
    const response = await c09Request<{status: 'unknown' | 'completed'}>(view,
      '/operations/' + encodeURIComponent(value.id) + '?command=' + encodeURIComponent(value.command)+'&role='+encodeURIComponent(view.selected?.roles?.[0]??''),
      { signal: AbortSignal.timeout(10000) });
    if (response.status === 'completed') {
      invalidate(view);
      try { writePending(view, null); } catch { /* confirmed; keep conservative persistent block */ }
    }
    return response.status;
  });
}
