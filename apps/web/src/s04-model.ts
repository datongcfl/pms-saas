export const actions=['room_status','shift_guidance','night_audit_guidance'] as const;
export type Action=typeof actions[number];
export const actionLabel:Record<Action,string>={room_status:'房态操作帮助',shift_guidance:'交班核对帮助',night_audit_guidance:'夜审核对帮助'};
const answerCodes={room_status:'room_status_help',shift_guidance:'shift_help',night_audit_guidance:'night_audit_help'} as const;
type AnswerCode=typeof answerCodes[Action];
export type Config={enabled:boolean;endpointId:'local-synthetic'|null;dailyLimit:number;version:number;configured:boolean;secretRef:'synthetic-local'|null};
export type ModelStatus={enabled:boolean;available:number;configured:boolean;version:number};
export type Usage={businessDate:string;used:number;held:number;limit:number;attempted:number;success:number;failed:number;timedOut:number;unresolved:number};
export type Reply={requestId:string;status:'ok'|'timeout'|'unavailable'|'quota'|'disabled'|'pending'|'unknown'|'invalid_response';answer?:{answerCode:AnswerCode}};
const uuid=(v:unknown)=>typeof v==='string'&&/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(v);
const count=(x:unknown)=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
const quota=(x:unknown)=>count(x)&&Number(x)<=100000;
export const limitValid=(v:string)=>/^\d{1,6}$/.test(v)&&quota(Number(v));
export function configValid(r:Config){
 return !!r&&typeof r.enabled==='boolean'&&(r.endpointId===null||r.endpointId==='local-synthetic')&&quota(r.dailyLimit)&&count(r.version)
  &&typeof r.configured==='boolean'&&(r.secretRef===null||r.secretRef==='synthetic-local')&&(!r.enabled||r.endpointId==='local-synthetic');
}
export function statusValid(r:ModelStatus){return !!r&&typeof r.enabled==='boolean'&&typeof r.configured==='boolean'&&quota(r.available)&&count(r.version);}
export function usageValid(r:Usage){
 return !!r&&typeof r.businessDate==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(r.businessDate)&&Number.isFinite(Date.parse(r.businessDate+'T00:00:00Z'))
  &&quota(r.limit)&&count(r.used)&&count(r.held)&&count(r.attempted)&&count(r.success)&&count(r.failed)&&count(r.timedOut)&&count(r.unresolved)&&r.attempted===r.used+r.held&&r.used===r.success+r.failed+r.timedOut+r.unresolved;
}
export function replyValid(r:Reply,id:string,action:Action){
 return !!r&&uuid(r.requestId)&&r.requestId===id&&['ok','timeout','unavailable','quota','disabled','pending','unknown','invalid_response'].includes(r.status)
  &&(r.status==='ok'?!!r.answer&&r.answer.answerCode===answerCodes[action]:r.answer===undefined);
}
// Render local fixed text only; never render arbitrary model payload or error strings.
export function answerText(r:Reply){
 if(r.status==='ok'){
  switch(r.answer?.answerCode){
   case 'room_status_help':return '请在房态页核对房间与订单，确认实际占用后按人工流程办理。';
   case 'shift_help':return '请在交班页核对该班各支付渠道实收与待处理项目，确认后人工交班。';
   case 'night_audit_help':return '请核对营业日、夜审预览及缺价提醒，确认账务无误后人工办理。';
   default:return '无法确认模拟结果，请继续人工操作。';
  }
 }
 return ({timeout:'模拟模型超时。',unavailable:'当前模拟模型不可用。',quota:'当日模型额度已用完。',disabled:'本店模型已关闭。',pending:'本次请求仍待核对，请使用原操作号。',unknown:'本次调用实际结果未知，已保留用量。请使用原操作号核对，不能换号重做。',invalid_response:'模型结果格式未通过校验。'} as const)[r.status]+' 人工营业照常。';
}
