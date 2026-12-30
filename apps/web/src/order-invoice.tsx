import React,{useLayoutEffect,useRef,useState} from 'react';
import type {IdentityView} from './identity-client.js';
import {useC09Read} from './c09-operations.js';
import {useC09Command,useC09Pending,c09ScopeKey,c09CommitEvent,c09OperationStorageKey,c09Request,type C09CommandName} from './c09-finance.js';
type RecordView={revision:number,status:'issued'|'not_issued'|null,title?:string,taxNumber?:string,note?:string;canCorrect?:boolean;action?:string;correctionReason?:string|null;history?:{revision:number;status:string;action:string;actorId:string;recordedAt:string;correctionReason?:string|null}[];historyTruncated?:boolean};

export function OrderInvoice({view,id,refreshEpoch,originalChecking,originalReadError,onDirty}:{view:IdentityView,id:string,refreshEpoch?:number,originalChecking:boolean,originalReadError:boolean,onDirty:(v:boolean)=>void}){
  const path='/reservations/'+encodeURIComponent(id)+'/invoice-note';
  const role=view.selected?.roles[0];
  const scope=c09ScopeKey(view);
  const [refresh,setRefresh]=useState(0),[notice,setNotice]=useState(''),[stale,setStale]=useState(''),[verifying,setVerifying]=useState(false),[permissionRevoked,setPermissionRevoked]=useState(false),[editorEpoch,setEditorEpoch]=useState(0);
  const dirty=useRef(false),ownOp=useRef<{id:string,command:C09CommandName}|null>(null),revision=useRef<number|null>(null),canCorrect=useRef(false);
  const lastEpoch=useRef(refreshEpoch),reconcileExternal=useRef<(()=>void)|null>(null);
  const notifyDirty=useRef(onDirty);notifyDirty.current=onDirty;
  const pending=useC09Pending(view);
  const markDirty=(v:boolean)=>{dirty.current=v;ownOp.current=null;notifyDirty.current(v);};
  const read=useC09Read<RecordView>(view,role?path+'?role='+encodeURIComponent(role):null,refresh,true,false);
  revision.current=read.data?.revision??null;canCorrect.current=read.data?.status==='issued'&&read.data.canCorrect===true;
  const reload=()=>{markDirty(false);setStale('');setPermissionRevoked(false);setVerifying(false);setEditorEpoch(n=>n+1);setRefresh(n=>n+1);};
  const saved=(message:string)=>{reload();setNotice(message);};
  const started=(id:string,command:C09CommandName)=>{ownOp.current={id,command};};
  useLayoutEffect(()=>{
    const abort=new AbortController();let generation=0;
    const reconcile=async()=>{
      const attempt=++generation;
      if(!dirty.current){setVerifying(false);setRefresh(n=>n+1);return;}
      setVerifying(true);
      const sent=ownOp.current;
      const valid=()=>!abort.signal.aborted&&attempt===generation;
      const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(10000)]);
      try{
        // A pending operation can be cleared in this tab or another one.
        // Recover only the exact operation we actually submitted from this form;
        // another order or an unsubmitted draft must never be cleared.
        if(sent){
          const result=await c09Request<{status:string;result?:{reservationId?:string;actorId?:string}}>(view,
            '/operations/'+encodeURIComponent(sent.id)+'?command='+encodeURIComponent(sent.command)+'&role='+encodeURIComponent(role??''),{signal});
          if(!valid())return;
          if(result.status==='completed'&&result.result?.reservationId===id&&result.result.actorId===view.id&&ownOp.current===sent){
            markDirty(false);setStale('');setPermissionRevoked(false);setEditorEpoch(n=>n+1);setNotice('已查回本单原操作成功回执。');setRefresh(n=>n+1);return;
          }
        }
        const current=await c09Request<RecordView>(view,path+'?role='+encodeURIComponent(role??''),{signal});
        if(valid()&&dirty.current){
          if(current.revision!==revision.current){
            setStale(current.status==='issued'?'原单已标为已开票，请勿重复登记；当前录入已保留。':'原单记录已更新；当前录入已保留。');
          }else if(canCorrect.current&&current.canCorrect!==true){
            setPermissionRevoked(true);
            setStale('本店开票误标更正权限已撤销；当前理由已保留供复制，请重新核对。');
          }
        }
      }catch{if(valid()&&dirty.current)setStale('暂未核实原单当前开票记录；当前录入已保留，请重读核对。');}
      finally{if(valid())setVerifying(false);}
    };
    const commit=(event:Event)=>{if((event as CustomEvent<string>).detail===scope)void reconcile();};
    const storage=(event:StorageEvent)=>{if(!event.newValue&&(event.key===c09OperationStorageKey(view)||event.key===null))void reconcile();};
    // The desk notification may follow another employee's permission change
    // without changing the order revision or the room-board version. Do not
    // infer the outcome of our own in-flight/unknown command from that event.
    reconcileExternal.current=()=>{if(!ownOp.current)void reconcile();};
    addEventListener(c09CommitEvent,commit);addEventListener('storage',storage);
    return ()=>{reconcileExternal.current=null;abort.abort();removeEventListener(c09CommitEvent,commit);removeEventListener('storage',storage);};
  },[scope,view.selectionVersion,role,id]);
  useLayoutEffect(()=>{
    if(lastEpoch.current!==refreshEpoch){lastEpoch.current=refreshEpoch;reconcileExternal.current?.();}
  },[refreshEpoch]);
  if(!read.data)return <section aria-label="原单开票记录"><p role="status">{read.error||'读取开票记录…'}</p>
    {read.error&&<button onClick={()=>setRefresh(v=>v+1)}>重新读取开票记录</button>}</section>;
  const checking=originalChecking||originalReadError||read.pending||!!read.error||!!stale||verifying;
  return <section aria-label="原单开票记录" className="c09-op-card"><h3>开票记录</h3>
    <p>只记录人工核对的结果，不开具发票，不影响账款。</p>
    <p role="status">{read.data.status==='issued'?'已开票，请勿重复索票。':read.data.status==='not_issued'?'已记录：未开票。':'尚未记录，不能据此判断是否已开票。'}</p>
    {read.data.action==='correct'&&<p>已更正人工标记：{read.data.correctionReason}</p>}
    {read.data.history&&<details><summary>人工标记历史</summary>
      <ol>{read.data.history.map(h=><li key={h.revision}>版本 {h.revision} · {h.action==='correct'?'误标更正':h.status==='issued'?'登记已开':'登记未开'} · {new Date(h.recordedAt).toLocaleString()} · 经办人 {h.actorId}{h.correctionReason&&<> · {h.correctionReason}</>}</li>)}</ol>
      {read.data.historyTruncated&&<p>此处显示最近 50 次，完整原记录仍保留。</p>}
    </details>}
    {notice&&<p role="status">{notice}</p>}
    {(read.pending||read.error||verifying)&&<p role="status">{read.error||'正在核对开票记录…'}</p>}
    {stale&&<p role="alert">{stale}</p>}
    {(stale||read.error)&&<button disabled={!!pending.pending||read.pending||verifying} type="button" onClick={()=>{if(!dirty.current||window.confirm('放弃未提交的录入并核对原单最新记录？'))reload();}}>重读最新开票记录</button>}
    {read.data.status==='issued'?<dl><dt>发票抬头</dt><dd>{read.data.title||'未填'}</dd><dt>税号</dt><dd>{read.data.taxNumber||'未填'}</dd><dt>备注</dt><dd>{read.data.note||'未填'}</dd></dl>:
    <InvoiceEditor key={id+':'+read.data.revision+':'+editorEpoch} data={read.data} path={path} view={view} onDirty={markDirty} checking={checking} started={started}
      refresh={reload} saved={()=>saved('已保存本单人工记录。')}/>}
    {read.data.status==='issued'&&read.data.canCorrect&&<CorrectionEditor readBlocked={originalReadError||read.pending||!!read.error||!!stale} permissionRevoked={permissionRevoked} key={id+':'+read.data.revision+':'+editorEpoch} data={read.data} path={path} view={view} onDirty={markDirty} checking={checking} started={started} saved={()=>saved('已更正为未开票；原标记保留。')} refresh={reload}/>}
  </section>;
}
type EditorProps={data:RecordView,path:string,view:IdentityView,onDirty:(v:boolean)=>void,saved:()=>void,refresh:()=>void,checking:boolean,started:(id:string,command:C09CommandName)=>void};
function InvoiceEditor({data,path,view,onDirty,saved,refresh,checking,started}:EditorProps){
  const [title,setTitle]=useState(data.title??''),[taxNumber,setTaxNumber]=useState(data.taxNumber??''),[note,setNote]=useState(data.note??''),[status,setStatus]=useState(data.status??'');
  const command=useC09Command(view,saved),locked=checking||command.busy||!!command.pending;
  return <form onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault();if(locked)return;void command.submit(path,'invoice.record',{role:view.selected?.roles[0],revision:data.revision,status,title,taxNumber,note},id=>started(id,'invoice.record'));}}>
    <label>发票抬头<input aria-label="发票抬头" disabled={locked} maxLength={150} autoComplete="off" value={title} onChange={e=>setTitle(e.target.value)}/></label>
    <label>税号<input aria-label="税号" disabled={locked} maxLength={64} autoComplete="off" value={taxNumber} onChange={e=>setTaxNumber(e.target.value)}/></label>
    <label>开票状态<select aria-label="开票状态" disabled={locked} required value={status} onChange={e=>setStatus(e.target.value)}><option value="">核对后选择</option><option value="not_issued">未开票</option><option value="issued">已开票</option></select></label>
    <label>开票备注<textarea aria-label="开票备注" disabled={locked} maxLength={300} value={note} onChange={e=>setNote(e.target.value)}/></label>
    <button disabled={!status||locked}>保存人工记录</button><p role="status">{command.message}</p>
    {!!command.message&&!command.busy&&!command.pending&&<button type="button" onClick={()=>{if(window.confirm('放弃未保存的输入并重读最新记录？')){onDirty(false);refresh();}}}>重读原单记录</button>}
  </form>;
}

function CorrectionEditor({data,path,view,onDirty,saved,refresh,checking,started,permissionRevoked,readBlocked}:EditorProps&{permissionRevoked:boolean;readBlocked:boolean}){
  const [reason,setReason]=useState('');
  // A background projection check gates the POST, not keystrokes in the
  // unsent local draft. Disabling a focused textarea blurs it in Chromium,
  // losing input between the focus and input events. Revocation is read-only
  // (so the reason can still be copied); a submitted operation freezes edits.
  const command=useC09Command(view,saved),submitted=command.busy||!!command.pending;
  const locked=checking||permissionRevoked||submitted;
  return <form onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault();if(locked)return;if(window.confirm('确认此前为误标？仅更正本地记录，不作废任何真实发票。'))void command.submit(path+'/correct','invoice.correct',{role:view.selected?.roles[0],revision:data.revision,reason},id=>started(id,'invoice.correct'));}}>
    <label>误标更正理由<textarea aria-label="误标更正理由" disabled={submitted||(readBlocked&&!permissionRevoked)} readOnly={permissionRevoked} required maxLength={300} value={reason} onChange={e=>setReason(e.target.value)}/></label>
    <button disabled={!reason.trim()||locked}>更正为未开票</button>
    <p role="status">{command.message}</p>
    {!!command.message&&!command.busy&&!command.pending&&<button type="button" onClick={()=>{if(window.confirm('放弃当前更正并重读原单？')){onDirty(false);refresh();}}}>重读原单记录</button>}
  </form>;
}
