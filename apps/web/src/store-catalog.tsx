import React, {useEffect, useRef, useState} from 'react';
import {ClientIdentityError, identityRequest, type IdentityView} from './identity-client.js';
import {boundary} from './session-boundary.js';
import {catalogSubscriptionRejection} from './s01-feedback.js';

type Item={id:string;code:string;display_name:string};
type Room={id:string;room_no:string;floor_id:string;room_type_id:string;enabled:boolean};
type Catalog={property:{id:string;display_name:string};floors:Item[];roomTypes:Item[];rooms:Room[]};
const labels={'floor.create':'楼层','room_type.create':'房型','room.create':'房间'} as const;
type Action=keyof typeof labels;
type Pending={id:string;action:Action;digest:string};
type Props={view:IdentityView;onChange:()=>void;onDirty:(value:boolean)=>void};

function readPending(key:string):Pending|null {
  const raw=localStorage.getItem(key);
  if(raw===null)return null;
  const p=JSON.parse(raw);
  if(!p||!Object.hasOwn(labels,p.action)||!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(p.id)||!/^[0-9a-f]{64}$/.test(p.digest))throw Error('invalid local operation');
  return p;
}
async function digest(data:object) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(data)))),x=>x.toString(16).padStart(2,'0')).join('');
}
const textValid=(s:string,max:number)=>s.length>0&&s.length<=max&&!/[\u0000-\u001f\u007f]/.test(s);
export function StoreCatalog(props:Props) {
  const p=props.view.selected;
  if(!p||!p.roles.includes('admin'))return null;
  return <CatalogEditor key={[props.view.id,p.tenant_id,p.property_id,props.view.selectionVersion].join(':')} {...props}/>;
}
function CatalogEditor({view,onDirty,onChange}:Props) {
  const p=view.selected!;
  const key=['pms.catalog.pending.v1',view.id,p.tenant_id,p.property_id,'admin'].join(':');
  const [pending,setPending]=useState<Pending|null>(null),[readable,setReadable]=useState(false);
  const [data,setData]=useState<Catalog|null>(null),[readError,setReadError]=useState(false),[tick,setTick]=useState(0);
  const [action,setAction]=useState<Action>('floor.create'),[code,setCode]=useState(''),[name,setName]=useState('');
  const [floor,setFloor]=useState(''),[type,setType]=useState(''),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
  const running=useRef(false),mounted=useRef(false);
  useEffect(()=>{
    mounted.current=true;
    const sync=()=>{try {const value=readPending(key);setPending(value);if(value)setAction(value.action);setReadable(true);}catch{setReadable(false);}};
    sync();const listener=(e:StorageEvent)=>{if(!e.key||e.key===key)sync();};
    addEventListener('storage',listener);return()=>{mounted.current=false;removeEventListener('storage',listener);};
  },[key]);
  useEffect(()=>{
    const controller=new AbortController();setData(null);setReadError(false);
    void identityRequest<Catalog>('/me/catalog?role=admin&selectionVersion='+view.selectionVersion,undefined,controller.signal)
      .then(value=>{if(controller.signal.aborted)return;if(value.property?.id!==p.property_id||![value.floors,value.roomTypes,value.rooms].every(Array.isArray))throw Error('unexpected catalog');
        setData(value);}).catch(()=>{if(!controller.signal.aborted)setReadError(true);});
    return()=>controller.abort();
  },[tick,p.property_id,view.selectionVersion]);
  const reset=()=>{setCode('');setName('');setFloor('');setType('');onDirty(false);};
  const room=action==='room.create',groups=action==='floor.create'?data?.floors:data?.roomTypes;
  const n=name.trim(),c=code.trim().toUpperCase();
  const valid=room?textValid(n,40)&&!!data?.floors.some(v=>v.id===floor)&&!!data.roomTypes.some(v=>v.id===type):textValid(n,80)&&/^[A-Z0-9][A-Z0-9_-]{0,47}$/.test(c);
  const duplicate=!!data&&(room?data.rooms.some(v=>v.room_no===n):!!groups?.some(v=>v.code===c));
  const occupied=!!pending||busy;
  async function send() {
    if(running.current||!data||!readable||!valid)return;
    if(!navigator.onLine){setMessage('当前离线，未提交。恢复连接后再核对。');return;}
    if(!navigator.locks||!crypto.subtle){setMessage('无法安全保存操作号，请使用安全连接。');return;}
    const stamp=boundary().stamp;
    const active=()=>mounted.current&&stamp===boundary().stamp&&!boundary().pending;
    if(!active())return;
    running.current=true;setBusy(true);
    try {
      await navigator.locks.request(key,async()=>{
        const fields=room?{action,roomNo:n,floorId:floor,roomTypeId:type}:{action,code:c,displayName:n};
        const hash=await digest(fields);if(!active())return;
        const existing=readPending(key);
        if(existing&&(existing.action!==action||existing.digest!==hash)){setPending(existing);setAction(existing.action);setMessage('有未决建档，请填写原来提交的内容，按原号核对。');return;}
        if(!existing&&duplicate){setMessage('本店已有相同编码或房号，未提交。');return;}
        const op=existing??{action,digest:hash,id:crypto.randomUUID()};
        localStorage.setItem(key,JSON.stringify(op));setPending(op);
        let result:{id:string};
        try {
          result=await identityRequest('/me/catalog',{...fields,operationId:op.id,role:'admin',selectionVersion:view.selectionVersion});
          if(!result?.id)throw Error('receipt missing');
        } catch(e) {
          if(!active())return;
          const rejected=e instanceof ClientIdentityError?catalogSubscriptionRejection(e.status,e.code,!!existing):undefined;
          if(rejected){localStorage.removeItem(key);setPending(null);setMessage(rejected);setTick(v=>v+1);}
          else if(e instanceof ClientIdentityError&&['CATALOG_CONFLICT','INVALID_CATALOG_INPUT'].includes(e.code)){
            localStorage.removeItem(key);setPending(null);setMessage(e.code==='CATALOG_CONFLICT'?'未建档：编码、房号已存在或所选资料已变化，请刷新核对。':'未建档：请核对编码和名称。');setTick(v=>v+1);
          }else setMessage('未拿到可确认的回执。保留原操作号，请勿重新建档。');
          return;
        }
        localStorage.removeItem(key);
        if(!active())return;
        setPending(null);setMessage(labels[action]+'已建档：'+n);reset();setTick(v=>v+1);onChange();
      });
    } catch {if(active())setMessage('无法安全保存或核对原操作号。请检查浏览器存储后再试。');}
    finally{running.current=false;if(mounted.current)setBusy(false);}
  }
  return <section data-testid="store-catalog" className="c09-op-stack">
    <div><strong>{p.display_name}</strong><p>先建楼层和房型，再把房号关联到两者。名称由本店填写，不会自动配置价格。</p></div>
    <div className="c09-row" aria-label="建档类别">{(Object.keys(labels) as Action[]).map(k=><button type="button" key={k} disabled={occupied&&k!==action} aria-pressed={action===k} onClick={()=>{if(k!==action){if((code||name||floor||type)&&!window.confirm('放弃本次未提交的录入？'))return;reset();setMessage('');setAction(k);}}}>{labels[k]}{data?' · '+(k==='floor.create'?data.floors.length:k==='room_type.create'?data.roomTypes.length:data.rooms.length):''}</button>)}</div>
    <button type="button" disabled={busy} onClick={()=>setTick(v=>v+1)}>刷新本店档案</button>
    <p role="status">{!readable?'不能读取本机操作号，暂不可提交。':message}</p>
    {pending&&<p>待核对{labels[pending.action]}：<code style={{overflowWrap:'anywhere'}}>{pending.id}</code>。使用相同内容恢复，不会重复创建。</p>}
    {!data?<p role="status">{readError?'本店档案未能核实，请刷新重试。':'正在读取本店档案…'}</p>:<>
    <form className="c09-op-card" onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault();void send();}}>
      <h3>新增{labels[action]}</h3>
      {!room&&<label>本店编码<input disabled={busy} value={code} onChange={e=>setCode(e.target.value)} maxLength={48} autoComplete="off" required/><small>字母或数字开头，可含短横线和下划线；不区分大小写。</small></label>}
      <label>{room?'实体房号':'显示名称'}<input disabled={busy} value={name} onChange={e=>setName(e.target.value)} maxLength={room?40:80} required autoComplete="off"/></label>
      {room&&<>{!data.floors.length||!data.roomTypes.length?<p>请先创建至少一个楼层和一个房型。</p>:null}
        <label>所属楼层<select disabled={busy} value={floor} onChange={e=>setFloor(e.target.value)}><option value="">请选择</option>{data.floors.map(v=><option key={v.id} value={v.id}>{v.display_name}（{v.code}）</option>)}</select></label>
        <label>所属房型<select disabled={busy} value={type} onChange={e=>setType(e.target.value)}><option value="">请选择</option>{data.roomTypes.map(v=><option key={v.id} value={v.id}>{v.display_name}（{v.code}）</option>)}</select></label></>}
      {duplicate&&!pending&&<p role="status">{room?'本店已有该房号；停用也保留原房号。':'本店已有该编码，可直接选择或换一个编码。'}</p>}
      <button disabled={!readable||busy||!valid||(!pending&&duplicate)}>{pending?'按原操作号核对':'保存'+labels[action]}</button>
    </form>
    <section><h3>已建{labels[action]}</h3>{room?<ul className="c09-list">{data.rooms.map(v=><li key={v.id}>{v.room_no} · {data.floors.find(k=>k.id===v.floor_id)?.display_name} / {data.roomTypes.find(k=>k.id===v.room_type_id)?.display_name} · {v.enabled?'启用':'停用'}</li>)}</ul>:
      <ul className="c09-list">{groups?.map(v=><li key={v.id}>{v.display_name} · {v.code}</li>)}</ul>}
      {!(room?data.rooms.length:groups?.length)&&<p>本店还没有{labels[action]}。</p>}</section>
    </>}
  </section>;
}
