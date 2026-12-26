import { ClientIdentityError, identityMessage } from './identity-client.js';
import type {Action} from './s01-form.js';
export type Summary = {tenantId:string;displayName:string;status:string;salesAllowed:boolean;notice:string|null;validUntil:string|null;graceUntil:string|null;maxProperties:number|null;maxRooms:number|null;propertyCount:number;roomCount:number;version:number};
export type RecordRow = {operationId:string;actorId:string;action:Action;reference:string;createdAt:string;version:number};
export type Detail = Summary & {ledger: RecordRow[];nextBeforeVersion:number|null};
export const customerPath=(id:string)=>'/platform/subscriptions/'+encodeURIComponent(id);
export function subscriptionError(e:unknown){
  if(e instanceof ClientIdentityError){
    const messages:Record<string,string>={PLATFORM_OPERATOR_REQUIRED:'此账号没有平台运营权限，请使用专用运营账号。',INVALID_SUBSCRIPTION_INPUT:'未变更。请核对期限、已用额度及凭证。',SUBSCRIPTION_VERSION_CONFLICT:'该客户状态已变化。请刷新，核对后重新确认。',OPERATION_CONFLICT:'操作号与既有记录不符，未重复办理。',SUBSCRIPTION_TRANSITION_INVALID:'当前服务状态不能执行这项操作，请核对客户状态。',SUBSCRIPTION_RENEWAL_NOT_EXTENDED:'新截止时间必须晚于当前期限，未续期。',SUBSCRIPTION_LIMIT_BELOW_USAGE:'额度不能低于已用数量，请先核对用量。',SUBSCRIPTION_QUOTA_REACHED:'额度不足；不能低于已使用数量。'};
    return messages[e.code]??identityMessage(e);
  }
  return '未能连接，请重试。';
}
