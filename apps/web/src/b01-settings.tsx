import React,{useRef,useState} from 'react';
import {type IdentityView} from './identity-client.js';
import {Amount,Load,Pair,useC09Read} from './c09-operations.js';
import {useC09Command,yuan,yuanToCents} from './c09-finance.js';
import {minutesValue} from './b01-time.js';

type Rule={roomTypeId:string;baseMinutes:number;bufferMinutes:number;graceMinutes:number;cents:number;revision:number};
type Role='frontdesk'|'manager';
type Limit={role:Role;limitCents:number;revision:number};
type RoomType={id:string;display_name:string};
type Props={view:IdentityView;roomTypes:RoomType[];onDirty:(dirty:boolean)=>void;onChange:()=>void};
const value=(cents:number)=>yuan(cents).replace(/[¥,]/g,'');
const week=['周日','周一','周二','周三','周四','周五','周六'];
const daysBetween=(begin:string,end:string)=>{
  const a=Date.parse(begin+'T00:00:00Z'),b=Date.parse(end+'T00:00:00Z');
  return Number.isFinite(a)&&Number.isFinite(b)&&b>a&&b-a<=366*86400000;
};
export function B01Settings(props:Props) {
  const {view,roomTypes}=props;
  const dirty=useRef(false);
  const onDirty=(value:boolean)=>{dirty.current=value;props.onDirty(value);};
  const [type,setType]=useState(roomTypes[0]?.id??'');
  const [reload,setReload]=useState(0);
  const rules=useC09Read<{rules:Rule[]}>(view,'/hourly-rules',reload);
  const limits=useC09Read<{limits:Limit[]}>(view,'/price-limits',reload);
  const [role,setRole]=useState<Role>('frontdesk');
  const saved=rules.data?.rules.find(r=>r.roomTypeId===type), limit=limits.data?.limits.find(r=>r.role===role);
  if (!view.selected?.roles.includes('admin')) return null;
  const discard=()=>!dirty.current||window.confirm('切换配置对象会清空本表未保存录入。继续？');
  return <div className="c09-op-stack" data-testid="b01-settings">
    <Load results={[rules,limits]}/><button type="button" onClick={()=>{if(discard()){onDirty(false);setReload(x=>x+1);}}}>重新读取配置</button>
    <label>配置房型<select value={type} onChange={e=>{if(discard()){onDirty(false);setType(e.target.value);}}}>{roomTypes.map(r=><option key={r.id} value={r.id}>{r.display_name}</option>)}</select></label>
    {type&&rules.data&&<Hourly key={type+':'+(saved?.revision??0)} {...props} onDirty={onDirty} type={type} saved={saved}/>}
    {type&&<Daily key={type} {...props} onDirty={onDirty} type={type}/>}
    <label>改价岗位<select value={role} onChange={e=>{if(discard()){onDirty(false);setRole(e.target.value as Role);}}}><option value="frontdesk">前台</option><option value="manager">值班经理</option></select></label>
    {limits.data&&<Limits key={role+':'+(limit?.revision??0)} {...props} onDirty={onDirty} role={role} saved={limit}/>}
  </div>;
}
function Hourly({view,type,saved,onDirty,onChange}:Props&{type:string;saved?:Rule}) {
  const [base,setBase]=useState(saved?String(saved.baseMinutes):''), [buffer,setBuffer]=useState(saved?String(saved.bufferMinutes):''),
    [grace,setGrace]=useState(saved?String(saved.graceMinutes):''), [price,setPrice]=useState(saved?value(saved.cents):'');
  const command=useC09Command(view,()=>{onDirty(false);onChange();});
  const baseMinutes=minutesValue(base,1),bufferMinutes=minutesValue(buffer,0),graceMinutes=minutesValue(grace,0),cents=yuanToCents(price);
  const valid=[baseMinutes,bufferMinutes,graceMinutes,cents].every(v=>v!==null);
  return <form data-testid="b01-hourly-rule" className="c09-op-card" onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault();if(valid)void command.submit('/hourly-rules','b01.hourly_rule',{roomTypeId:type,baseMinutes,bufferMinutes,graceMinutes,cents,revision:saved?.revision??null});}}>
    <h3>钟点房规则</h3><p>{saved?'当前版本 '+saved.revision:'未配置。保存前不能预订该房型的钟点房。'}</p>
    <label>基准时长（分钟）<input inputMode="numeric" value={base} onChange={e=>setBase(e.target.value)}/></label>
    <label>清扫缓冲（分钟）<input inputMode="numeric" value={buffer} onChange={e=>setBuffer(e.target.value)}/></label>
    <label>超时宽限（分钟）<input inputMode="numeric" value={grace} onChange={e=>setGrace(e.target.value)}/></label>
    <Amount label="钟点基准价（元）" value={price} set={setPrice}/>
    <button disabled={!valid||command.busy||!!command.pending}>保存钟点规则</button><p role="status">{command.message}</p>
  </form>;
}
function Limits({view,role,saved,onDirty,onChange}:Props&{role:Role;saved?:Limit}) {
  const [price,setPrice]=useState(saved?value(saved.limitCents):'');
  const cmd=useC09Command(view,()=>{onDirty(false);onChange();});
  const limitCents=yuanToCents(price);
  return <form data-testid="b01-price-limit" className="c09-op-card" onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault();if(limitCents!==null)void cmd.submit('/price-limits','b01.price_limit',{role,limitCents,revision:saved?.revision??null});}}>
    <h3>单笔订单累计免批额度</h3><p>{saved?'当前版本 '+saved.revision:'未授权，免批额度为 0 元。'}</p><Amount label="免批额度（元）" value={price} set={setPrice}/>
    <button disabled={limitCents===null||cmd.busy||!!cmd.pending}>保存改价额度</button><p role="status">{cmd.message}</p>
  </form>;
}
type Cell={date:string;revision:number|null;cents:number|null};
function Daily({view,type,onDirty,onChange}:Props&{type:string}) {
  const [begin,setBegin]=useState(''),[end,setEnd]=useState(''),[price,setPrice]=useState(''),[filter,setFilter]=useState<number[]>([]),[revise,setRevise]=useState(0);
  const q=new URLSearchParams({kind:'overnight',roomTypeId:type,begin,end});
  const read=useC09Read<{nights:Cell[]}>(view,daysBetween(begin,end)?'/price-preview?'+q:null,revise);
  const cents=yuanToCents(price);
  const affected=read.data?.nights.filter(d=>!filter.length||filter.includes(new Date(d.date+'T00:00:00Z').getUTCDay()))??[];
  const cmd=useC09Command(view,()=>{onDirty(false);onChange();});
  return <form data-testid="b01-daily-rate-range" className="c09-op-card" onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault();if(affected.length&&cents!==null)void cmd.submit('/daily-rates/range','b01.daily_range',{roomTypeId:type,begin,end,cents,expectedRevisions:Object.fromEntries(affected.map(d=>[d.date,d.revision])),...(filter.length?{weekdays:filter}:{})});}}>
    <h3>日历区间覆盖</h3><p>止日不含在区间内；不选星期表示每天。不会修改已经冻结的订单房价。</p>
    <label>起日<input type="date" value={begin} onChange={e=>setBegin(e.target.value)}/></label>
    <label>止日<input type="date" value={end} onChange={e=>setEnd(e.target.value)}/></label>
    <fieldset><legend>只覆盖所选星期</legend>{week.map((w,i)=><label key={w} className="c09-op-check"><input type="checkbox" checked={filter.includes(i)} onChange={e=>setFilter(a=>e.target.checked?[...a,i]:a.filter(x=>x!==i))}/>{w}</label>)}</fieldset>
    <Amount label="门市价（元）" value={price} set={setPrice}/><Load results={[read]}/>
    <Pair label="将覆盖日期数" value={affected.length}/>
    {affected.length>0&&<details><summary>核对受影响日期及原价</summary><ul>{affected.map(d=><li key={d.date}>{d.date} · {d.cents===null?'未配置':yuan(d.cents)}</li>)}</ul></details>}
    <button type="button" onClick={()=>setRevise(v=>v+1)}>重新读取日历版本</button>
    <button disabled={!affected.length||cents===null||cmd.busy||!!cmd.pending}>确认覆盖门市价</button><p role="status">{cmd.message}</p>
  </form>;
}
