export const actionNames = {
  trial:'登记试用', activate:'启用服务', grace:'进入宽限', restrict:'限制新销售',
  close:'关闭服务', restore:'恢复服务', renew:'手工续期', limits:'调整额度',
} as const;
export type Action = keyof typeof actionNames;
export const statusNames:Record<string,string> = {trial:'试用中',active:'已启用',grace:'宽限中',restricted:'限制新销售',closed:'已关闭'};
export type Change = {action:Action; expectedVersion:number; reference:string; validUntil?:string|null; graceUntil?:string; maxProperties?:number|null; maxRooms?:number|null};
export const blankFields = {reference:'',validUntil:'',graceUntil:'',maxRooms:'',maxProperties:'',noEnd:false,noRoomLimit:false,noPropertyLimit:false};
export type Fields = typeof blankFields;
const beijing = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false,timeZone:'Asia/Shanghai'});
export const dateText=(s:string|null)=>s===null?'未设期限':Number.isFinite(Date.parse(s))?beijing.format(new Date(s)):'时间未能核对';
function instant(s:string){
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(s))throw new Error('请填写完整的北京时间。');
  const ms=Date.parse(s+':00+08:00');
  if(!Number.isFinite(ms)||new Date(ms+8*3600000).toISOString().slice(0,16)!==s)throw new Error('日期或时间无效。');
  return new Date(ms).toISOString();
}
function limit(s:string,unlimited:boolean,used:number){
  if(unlimited)return null;
  const n=Number(s);
  if(!/^\d+$/.test(s)||!Number.isSafeInteger(n)||n>2147483647||n<used)throw new Error('额度必须是非负整数，不能低于已用数量；不设上限须明确勾选。');
  return n;
}
export function buildChange(action:Action,fields:Fields,current:{version:number;roomCount:number;propertyCount:number}):Change{
  const reference=fields.reference.trim();
  if(!reference||reference.length>160)throw new Error('请填写 1 至 160 字的人工办理凭证编号。');
  const body:Change={action,expectedVersion:current.version,reference};
  if(action==='grace')body.graceUntil=instant(fields.graceUntil);
  if(action==='trial'||action==='renew')body.validUntil=instant(fields.validUntil);
  if(action==='activate'||action==='restore')body.validUntil=fields.noEnd?null:instant(fields.validUntil);
  if(action!=='grace'&&fields.graceUntil&&['trial','activate','restore','renew'].includes(action)){
    if(!body.validUntil)throw new Error('设定宽限截止时间前，需要先设定服务到期时间。');
    body.graceUntil=instant(fields.graceUntil);if(body.graceUntil<body.validUntil)throw new Error('宽限截止不能早于服务到期。');
  }
  if(action==='limits'){body.maxProperties=limit(fields.maxProperties,fields.noPropertyLimit,current.propertyCount);body.maxRooms=limit(fields.maxRooms,fields.noRoomLimit,current.roomCount);}
  return body;
}
