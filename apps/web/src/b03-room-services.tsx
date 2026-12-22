import React,{useEffect,useRef,useState} from 'react';
import {type IdentityView} from './identity-client.js';
import {useC09Command,type C09CommandName} from './c09-finance.js';
import {useC09Read} from './c09-operations.js';
import {hotelInput,hotelMinute} from './b01-time.js';

export type B03Role='frontdesk'|'admin'|'manager'|'housekeeping';
export type B03Fault={id:string;roomId:string;impact:'blocking'|'advisory';status:'open';summary:string};
export type B03Period={id:string;roomId:string;begin:string;end:string};
export type B03Cleaning={id:string;roomId:string;roomNo:string;assignedTo?:string|null;assignedLabel?:string|null};
type Room={id:string;room_no:string;maintenance_locked:boolean;revision?:number};
type Staff={userId:string;label:string;role:string};
const classify=(impact:B03Fault['impact'])=>impact==='blocking'?'影响入住':'仅提醒';
const id=encodeURIComponent;
function printable(value:string){
  const text=value.normalize('NFKC').trim();
  return text.length>0 && [...value].length<=120 && [...text].length<=120 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) && !/(?:\d[\s().+\-]*){7,}|\S+@\S+/u.test(text);
}
const noteHint='只写设备、位置和处理情况，不要填写住客姓名、电话、证件号或邮箱。';
function isStaffList(value:unknown):value is {staff:Staff[]} {
  if (!value || typeof value!=='object' || !('staff' in value)||!Array.isArray(value.staff))return false;
  return value.staff.every((s:Staff|null)=>s && typeof s.userId==='string' && typeof s.label==='string' && typeof s.role==='string');
}
type Fields={busy:boolean;change:(draft?:string)=>void;send:(path:string,command:C09CommandName,body:Record<string,unknown>,draft?:string)=>Promise<boolean>};
function Assignment({view,role,task,busy,send,change}:{view:IdentityView;role:B03Role;task:B03Cleaning}&Fields){
  const [assignee,setAssignee]=useState('');
  const [refresh,setRefresh]=useState(0);
  const list=useC09Read<unknown>(view,'/housekeeping/staff?role='+role,refresh);
  const entries=isStaffList(list.data)?list.data.staff:null;
  // The employee ID, not a display label, is the control value. Keep the current
  // assignment visible even when its employee has left the active directory.
  const assign=(value:string|null)=>send('/cleaning-orders/'+id(task.id)+'/assign','b03.cleaning_assign',{assignedTo:value});
  return <section className="b03-section"><h3>清扫派单</h3>
    <p>当前：{task.assignedTo?(task.assignedLabel||'原指派员工'):'未指派'}</p>
    {list.pending?<small>正在核对本店人员…</small>:!entries?<p role="alert">人员目录未确认。<button type="button" onClick={()=>setRefresh(n=>n+1)}>重试读取</button></p>:null}
    <div className="c09-row"><label>指派给 <select data-testid="b03-assignee" value={assignee} disabled={busy||!entries} onChange={e=>{setAssignee(e.target.value);change();}}>
      <option value="">选择本店员工</option>{entries?.map(s=><option key={s.userId} value={s.userId}>{s.label}</option>)}</select></label>
      <button type="button" data-testid="b03-assign" disabled={busy||assignee===task.assignedTo||!entries?.some(s=>s.userId===assignee)} onClick={()=>void assign(assignee)}>{task.assignedTo?'确认改派':'确认指派'}</button>
      {task.assignedTo&&<button type="button" data-testid="b03-unassign" disabled={busy} onClick={()=>void assign(null)}>取消指派</button>}
    </div>
  </section>;
}
function Resolve({fault,busy,send,change}:Fields&{fault:B03Fault}){
  const [note,setNote]=useState('');
  return <form onSubmit={e=>{e.preventDefault();if(printable(note))void send('/room-faults/'+id(fault.id)+'/resolve','b03.fault_resolve',{resolutionNote:note.trim()},fault.id);}}>
    <label>处理结果 <input data-testid={'b03-resolution-'+fault.id} value={note} maxLength={120} autoComplete="off" placeholder="如：已更换门锁电池" onChange={e=>{setNote(e.target.value);change(fault.id);}}/></label>
    {note&&!printable(note)&&<small role="status">{noteHint}</small>}
    <button data-testid={'b03-resolve-'+fault.id} disabled={busy||!printable(note)}>确认已解决</button>
  </form>;
}
function Faults({room,role,faults,busy,send,change}:Fields&{room:Room;role:B03Role;faults:B03Fault[]}){
  const [impact,setImpact]=useState<B03Fault['impact']|''>('');
  const [summary,setSummary]=useState('');
  const canRelease=role==='admin'||role==='manager';
  return <section className="b03-section"><h3>房间故障</h3>
    {faults.length?<ul className="c09-list">{faults.map(f=><li key={f.id} className="b03-incident" data-testid={'b03-fault-'+f.id}>
      <strong>{classify(f.impact)} · 待解决</strong>{role!=='housekeeping'&&<p>{f.summary}</p>}
      {canRelease&&<Resolve fault={f} busy={busy} change={change} send={send}/>}
    </li>)}</ul>:<p><small>暂无待处理故障。</small></p>}
    <form onSubmit={async e=>{e.preventDefault();if(impact&&printable(summary)&&await send('/rooms/'+id(room.id)+'/faults','b03.fault_report',{impact,summary:summary.trim()})){setSummary('');setImpact('');}}}>
      <label>故障影响 <select data-testid="b03-fault-impact" value={impact} onChange={e=>{setImpact(e.target.value as typeof impact);change();}}>
        <option value="">请选择影响</option><option value="advisory">仅提醒，不影响入住</option><option value="blocking">影响入住，解决前不可接待下一位</option>
      </select></label>
      {impact==='blocking'&&<small>在住客人仍可正常退房，不自动换房；确认清扫不能代替故障处理。</small>}
      <label>故障说明 <input data-testid="b03-fault-summary" value={summary} maxLength={120} autoComplete="off" placeholder="如：门锁无法闭合" onChange={e=>{setSummary(e.target.value);change();}}/></label>
      <small>{noteHint}</small>
      <button data-testid="b03-fault-report" disabled={busy||!impact||!printable(summary)}>登记故障</button>
    </form>
  </section>;
}
function Maintenance({view,role,room,busy,send,change}:Fields&{view:IdentityView;role:B03Role;room:Room}){
  // The board only covers the visible calendar window. This room-scoped list
  // can also recover and release a future period created outside that window.
  const [cursor,setCursor]=useState<string|null>(null),[retry,setRetry]=useState(0);
  const path='/rooms/'+id(room.id)+'/maintenance?role='+role+(cursor?'&cursor='+id(cursor):'');
  const list=useC09Read<{periods:B03Period[];nextCursor:string|null}>(view,path,retry);
  const periods=Array.isArray(list.data?.periods)?list.data.periods.filter(p=>p.roomId===room.id):null;
  const [begin,setBegin]=useState(''),[end,setEnd]=useState('');
  const b=hotelInput(begin), e=hotelInput(end),span=b&&e?Date.parse(e)-Date.parse(b):NaN;
  const valid=span>0&&span<=31*86400000;
  return <section className="b03-section"><h3>维修锁房</h3>
    <p>固定维修锁：{room.maintenance_locked?'已开启':'未开启'} <button type="button" data-testid="b03-maintenance-toggle" disabled={busy||!Number.isInteger(room.revision)}
      onClick={()=>void send('/rooms/'+id(room.id)+'/maintenance-lock','catalog.room.maintenance',{locked:!room.maintenance_locked,revision:room.revision},'static-lock')}>{room.maintenance_locked?'解除固定锁':'开启固定锁'}</button></p>
    <h4>维修时段</h4>
    {!periods?(list.pending?<p role="status">正在读取维修时段…</p>:<p role="alert">维修时段未确认。<button type="button" onClick={()=>setRetry(n=>n+1)}>重试</button></p>):periods.length?<ul className="c09-list">{periods.map(p=><li key={p.id}>{hotelMinute(p.begin)} 至 {hotelMinute(p.end)}
      <button type="button" data-testid={'b03-maintenance-release-'+p.id} disabled={busy} onClick={()=>void send('/maintenance/'+id(p.id)+'/release','b03.maintenance_release',{},p.id)}>解除此时段</button></li>)}</ul>:<p><small>此页无未解除的维修时段。</small></p>}
    {(cursor||list.data?.nextCursor)&&<div className="c09-row">{cursor&&<button type="button" onClick={()=>setCursor(null)}>返回首批时段</button>}{list.data?.nextCursor&&<button type="button" onClick={()=>setCursor(list.data!.nextCursor)}>下一批时段</button>}</div>}
    <form onSubmit={async ev=>{ev.preventDefault();if(valid&&await send('/maintenance','inventory.maintenance',{roomId:room.id,begin,end})){setBegin('');setEnd('');}}}>
      <label>开始时间 <input data-testid="b03-maintenance-begin" type="datetime-local" value={begin} onChange={ev=>{setBegin(ev.target.value);change();}}/></label>
      <label>结束时间 <input data-testid="b03-maintenance-end" type="datetime-local" value={end} onChange={ev=>{setEnd(ev.target.value);change();}}/></label>
      <small>{begin&&end&&!valid?'结束须晚于开始，单个时段不得超过 31 天。':'按门店时间录入；已有预订或在住占用时不能锁房。'}</small>
      <button data-testid="b03-maintenance-create" disabled={busy||!valid}>创建维修时段</button>
    </form>
  </section>;
}
export function B03RoomServices({view,room,role,task,faults,onDirty,onChange}:{
  view:IdentityView;room:Room;role:B03Role;task:B03Cleaning|undefined;faults:B03Fault[];
  onDirty:(value:boolean)=>void;onChange:()=>void;
}){
  const cmd=useC09Command(view,onChange);
  const dirty=useRef(new Set<string>());
  useEffect(()=>()=>{dirty.current.clear();onDirty(false);},[onDirty]);
  const group=(part:string):Fields=>({
    busy:cmd.busy||!!cmd.pending||cmd.storageUnavailable,
    change:(draft='')=>{dirty.current.add(part+':'+draft);onDirty(true);},
    send:async(path,command,body,draft='')=>{
      const ok=await cmd.submit(path,command,{...body,role});
      if(ok){dirty.current.delete(part+':'+draft);onDirty(dirty.current.size>0);}
      return ok;
    },
  });
  return <section className="b03-services" data-testid="b03-room-ops">
    {role!=='housekeeping'&&task&&<Assignment key={task.id+':'+(task.assignedTo??'')} view={view} role={role} task={task} {...group('assignment')}/>}
    <Faults room={room} role={role} faults={faults} {...group('faults')}/>
    {(role==='admin'||role==='manager')&&<Maintenance view={view} role={role} room={room} {...group('maintenance')}/>}
    {cmd.message&&<p role="status" className="c09-op-notice" data-testid="b03-result">{cmd.message}</p>}
  </section>;
}
