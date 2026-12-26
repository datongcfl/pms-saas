import React, { useState } from 'react';
import type { IdentityView } from './identity-client.js';
import {
  type Account, Amount, type Entry, Load, MethodPicker, Pair, refundableEntries, useC09Read,
} from './c09-operations.js';
import {
  categories, centsText, c09BatchWarning, c09ScopeKey, groupCheckoutOversize, methods, isCollectionMethod, splitCents, useC09Command, yuan, yuanToCents,
  type Category, type GroupCheckoutInput, type Method, type Refund,
} from './c09-finance.js';

export type C09MemberOption = { id:string; label:string; revision?:number; departure?:string };
type Quote = { id:string; kind?:'overnight'|'hourly'; businessDay:string; departure:string; miscNetCents?:number; chargedCents:number; roomCents:number; depositCents:number;
  balanceCents:number; quoteVersion:string; missingNights:boolean };
type GroupQuote = { quoteVersion:string; quotes:Quote[] };
type Txn = { id:string; category:Category; cents:string; method:Method; originalTransactionId:string|null; businessDay:string|null;
  allocations:{reservationId:string;cents:string;entryId:string}[] };
type Member = { reservationId:string; status:string; roomId:string|null; typeId:string };
type Group = { group:{id:string;payer_reservation_id:string}; members:Member[]; transactions:Txn[] };
const rpath=(id:string)=>'/reservations/'+encodeURIComponent(id);
const gpath=(id:string)=>'/linked-groups/'+encodeURIComponent(id);
const memberStatus:Record<string,string>={confirmed:'已预订',checked_in:'在住',checked_out:'已退房',cancelled:'已取消',no_show:'未到'};
const sum=(values:number[])=>values.reduce((acc,value)=>acc+BigInt(value),0n);
type Entries=Record<string, Entry[]>;

type CheckoutProps={
  view:IdentityView; ids:string[]; entries:Entries; roomLabels:Record<string,string>; groupId?:string; hourly?:boolean; basis?:string; sourceReady?:boolean;
  onDirty:(dirty:boolean)=>void; onChange:()=>void;
};
export function C09Checkout({view,ids,entries,roomLabels,groupId,hourly,basis,sourceReady=true,onDirty,onChange}:CheckoutProps) {
  const [reload,setReload]=useState(0),[reviewedBasis,setReviewedBasis]=useState(basis);
  const stale=basis!==reviewedBasis, renew=()=>{setReviewedBasis(basis);setReload(v=>v+1);};
  const pre=useC09Read<GroupQuote|Quote>(view,groupId ?
    gpath(groupId)+'/checkout-preview?reservationIds='+encodeURIComponent(ids.join(',')) : rpath(ids[0])+'/checkout-preview',reload,basis!==undefined);
  if (!pre.data) return <section className="c09-op-card"><h3>{groupId?'合并退房预览':'退房预览'}</h3><Load results={[pre]} />
    {pre.error&&<button type="button" onClick={renew}>重新预览</button>}</section>;
  const quotes='quotes' in pre.data?pre.data.quotes:[pre.data];
  return <CheckoutForm key={basis===undefined?pre.data.quoteVersion:JSON.stringify([groupId,ids])} quoteReady={sourceReady&&!stale&&!pre.pending&&!pre.error} stale={stale} readError={pre.error} confirmToken={JSON.stringify([pre.data.quoteVersion,reload,reviewedBasis])} view={view} ids={ids} entries={entries} roomLabels={roomLabels}
    quoteVersion={pre.data.quoteVersion} quotes={quotes} groupId={groupId} hourly={hourly}
    onDirty={onDirty} onChange={onChange} refresh={renew} />;
}

function CheckoutForm({view,ids,entries,roomLabels,groupId,hourly,quotes,quoteVersion,onDirty,onChange,refresh,quoteReady,stale,readError,confirmToken}:CheckoutProps & {
  quotes:Quote[];quoteVersion:string;refresh:()=>void;quoteReady:boolean;stale:boolean;readError:string;confirmToken:string;
}) {
  const [fees,setFees]=useState<Record<string,string>>({});
  const [refundEnabled,setRefundEnabled]=useState<Record<string,boolean>>({});
  const [amounts,setAmounts]=useState<Record<string,string>>({});
  const [confirmFor,setConfirmFor]=useState<string|null>(null);
  const confirmed=quoteReady&&confirmFor===confirmToken;
  const command=useC09Command(view,()=>{onDirty(false);onChange();});
  const rowInputs=quotes.map(q=>{
    const isHourly=q.kind===undefined?!!hourly:q.kind==='hourly';
    const early=!isHourly&&q.businessDay<q.departure;
    const fee=early?yuanToCents(fees[q.id]??''):0;
    const refundable=refundableEntries(entries[q.id]??[],['room_payment','stay_deposit']);
    const choices=refundable.map(f=>({source:f, chosen:refundEnabled[f.id]===true, amount:yuanToCents(amounts[f.id]??'')}));
    const valid=choices.every(c=>!c.chosen||(c.amount!==null&&c.amount>0&&c.amount<=c.source.left));
    const refunds=choices.flatMap(c=>c.chosen&&c.amount!==null&&c.amount>0?[{
      category: c.source.category as Refund['category'], originalId:c.source.id,method:c.source.method,cents:c.amount,
    }]:[]);
    const netRoom=BigInt(q.roomCents)-sum(refunds.filter(f=>f.category==='room_payment').map(f=>f.cents));
    const netDeposit=BigInt(q.depositCents)-sum(refunds.filter(f=>f.category==='stay_deposit').map(f=>f.cents));
    const outstanding=BigInt(q.chargedCents)+BigInt(fee??0)-netRoom;
    const after=outstanding-netDeposit;
    return {q,isHourly,early,fee,choices,valid,refunds,netRoom,netDeposit,outstanding,after};
  });
  const linedRefunds=rowInputs.flatMap(r=>r.refunds.map(f=>({...f,reservationId:r.q.id})));
  const earlyCheckoutFees=rowInputs.flatMap(r=>r.early&&r.fee!==null?[{reservationId:r.q.id,cents:r.fee}]:[]);
  const groupBody:GroupCheckoutInput={reservationIds:ids,quoteVersion,refunds:linedRefunds,earlyCheckoutFees};
  const oversized=groupId!==undefined&&groupCheckoutOversize(groupId,groupBody,view.selectionVersion);
  const valid=rowInputs.every(r=>r.valid&&r.fee!==null&&!r.q.missingNights&&r.after===0n&&r.netDeposit>=0n) &&
    (!groupId?rowInputs[0].refunds.length<=30:true);
  const note=()=>{setConfirmFor(null);onDirty(true);};
  function send() {
    if(!valid||!quoteReady||oversized||!confirmed)return;
    if(groupId)void command.submit(gpath(groupId)+'/checkout','linked.checkout',groupBody);
    else {
      const row=rowInputs[0];
      void command.submit(rpath(row.q.id)+'/check-out','stay.checkout',{
        quoteVersion, refunds:row.refunds, ...(row.early?{earlyCheckoutFeeCents:row.fee}:{}),
      });
    }
  }
  return <form data-testid={groupId?'c09-group-checkout':'c09-checkout'} className="c09-op-stack"
    onSubmit={e=>{e.preventDefault();send();}}>
    <h3>{groupId?'本批合并退房核对':'原单退房核对'}</h3>
    {groupId && <p className="c09-op-notice">{c09BatchWarning}</p>}
    <p>这里只登记退款，请在原渠道实际退还后再确认。</p>
    {stale&&<p role="alert" data-testid="b07-checkout-quote-stale">本单账务或营业日已变化，旧报价不能提交。已保留录入，请重新预览结账并核对。</p>}
    {readError&&<p role="alert">{readError}，请重新预览结账。</p>}
    <button type="button" onClick={()=>{setConfirmFor(null);refresh();}}>重新预览结账</button>
    {rowInputs.map(({q,isHourly,early,fee,choices,refunds,netRoom,netDeposit,outstanding,after})=><section key={q.id} className="c09-op-card">
      <h4>{roomLabels[q.id]} 房 · {isHourly?'钟点退房':early?'提前离店':'到期退房'}</h4>
      <p>营业日 {q.businessDay} · 原计划离店 {q.departure}</p>
      {q.missingNights&&<p className="c09-op-notice" role="alert">有已住房晚未完成夜审，暂不退房。</p>}
      {q.miscNetCents!==undefined?<><Pair label="已发生应收（含杂费）" value={yuan(q.chargedCents)} /><Pair label="其中：手工杂费净额" value={yuan(q.miscNetCents)} /></>:<Pair label="已审房费" value={yuan(q.chargedCents)} />}<Pair label="预收房款" value={yuan(q.roomCents)} />
      <Pair label="当前在押" value={yuan(q.depositCents)} />
      {early&&<Amount label="提前退房违约金（元，可填 0）" value={fees[q.id]??''} set={v=>{note();setFees({...fees,[q.id]:v});}} />}
      {choices.length>0 && <fieldset><legend>按原渠道退款</legend>
        {choices.map(({source,chosen})=><div key={source.id}>
          <label className="c09-op-check"><input type="checkbox" checked={chosen} onChange={e=>{note();setRefundEnabled({...refundEnabled,[source.id]:e.target.checked});}} />
            原路退{categories[source.category]} · {methods[source.method]} · 可退 {yuan(source.left)} · {source.id.slice(0,8)}
          </label>
          {chosen&&<Amount label={'退款金额（元） '+source.id.slice(0,8)} value={amounts[source.id]??''} set={v=>{note();setAmounts({...amounts,[source.id]:v});}} />}
        </div>)}
      </fieldset>}
      <Pair label="退后净房款" value={yuan(netRoom.toString())} /><Pair label="拟抵扣押金（不重复计收）" value={yuan(netDeposit.toString())} />
      <Pair label="另退预收房款" value={yuan(sum(refunds.filter(f=>f.category==='room_payment').map(f=>f.cents)).toString())} />
      <Pair label="另退押金" value={yuan(sum(refunds.filter(f=>f.category==='stay_deposit').map(f=>f.cents)).toString())} />
      <Pair label="本单已发生应收" value={fee===null?'请先填违约金':yuan((BigInt(q.chargedCents)+BigInt(fee)).toString())} />
      <Pair label="结账仍待补 / 待退" value={after>=0n?yuan(after.toString())+' / '+yuan(0):yuan(0)+' / '+yuan((-after).toString())} />
      {outstanding<0n&&<p className="c09-op-notice">预收房款多于应收，请按原流水核对退款。</p>}
    </section>)}
    {oversized&&<p role="alert" className="c09-op-notice">超出单次退房上限，请减少勾选房间后重新预览，不会自动拆分。</p>}
    <label className="c09-op-check"><input type="checkbox" disabled={!quoteReady||!valid||oversized} checked={confirmed}
      onChange={e=>{onDirty(true);setConfirmFor(e.target.checked?confirmToken:null);}} /> 确认本次收退已核对，退房后房间转待清扫</label>
    <button disabled={!valid||!confirmed||oversized||command.busy||!!command.pending}>{groupId?'确认本批退房':'确认退房'}</button>
    <p role="status">{command.message}</p>
  </form>;
}

function MemberAccounts({view,member,generation,onLoaded,onFailed}:{view:IdentityView;member:Member;generation:string;onLoaded:(id:string,account:Account,entries:Entry[])=>void;onFailed:()=>void}) {
  const account=useC09Read<Account>(view,rpath(member.reservationId)+'/account',generation);
  const folio=useC09Read<{entries:Entry[]}>(view,rpath(member.reservationId)+'/folio',generation);
  React.useEffect(()=>{
    if(account.error||folio.error)onFailed();
    else if(account.data&&folio.data)onLoaded(member.reservationId,account.data,folio.data.entries);
  },[account.data,folio.data,account.error,folio.error,member.reservationId,generation]);
  return <Load results={[account,folio]} />;
}

function GroupFolio({view,group,accounts,entries,roomLabels,ready,onDirty,onChange,paymentMethodsV2}:{
  view:IdentityView;group:Group;accounts:Record<string,Account>;entries:Entries;roomLabels:Record<string,string>;ready:boolean;paymentMethodsV2?:boolean;
  onDirty:(dirty:boolean)=>void;onChange:()=>void;
}) {
  const [category,setCategory]=useState<Category>('room_payment');
  const [amount,setAmount]=useState(''),[method,setMethod]=useState<Method|''>(''),[original,setOriginal]=useState('');
  const [parts,setParts]=useState<Record<string,string>>({}),[mode,setMode]=useState<'collect'|'refund'>('collect');
  const [draftVersion,setDraftVersion]=useState<string|null>(null);
  const dataVersion=JSON.stringify([group.members.map(m=>[m.reservationId,m.status,accounts[m.reservationId],entries[m.reservationId]]),group.transactions]);
  const dataChanged=!!amount&&draftVersion!==dataVersion;
  const command=useC09Command(view,()=>{setAmount('');setParts({});setDraftVersion(null);onDirty(false);onChange();});
  const total=yuanToCents(amount);
  const transaction=group.transactions.find(t=>t.id===original);
  const transferred=transaction?.category==='booking_deposit'
    && transaction.allocations.some(a=>group.members.some(m=>m.reservationId===a.reservationId&&m.status==='checked_in'));
  const preArrival=transaction?.category==='booking_deposit'
    && transaction.allocations.some(a=>group.members.some(m=>m.reservationId===a.reservationId&&m.status==='confirmed'));
  const eligible=group.members.filter(m=>m.status===(category==='booking_deposit'?'confirmed':'checked_in')&&accounts[m.reservationId]
    && (mode==='collect'||transaction?.allocations.some(a=>a.reservationId===m.reservationId)));
  const weight=(id:string)=>{
    if(category!=='room_payment')return 0;
    const a=accounts[id];
    if(!a)return 0;
    // 0018: use the server's current per-room outstanding amount, including
    // hand-posted charges. Older schemas retain their original allocation.
    if(a.miscNetCents!==undefined)return Math.max(0,a.pendingCollectionCents??0);
    return Math.max(0,a.plannedCents-a.roomPaymentCents);
  };
  function proportional(value:string,equal=false) {
    if(!ready)return;
    setDraftVersion(dataVersion);
    const n=yuanToCents(value);
    const split=n===null||mode==='refund'&&!equal?null:splitCents(n,eligible.map(m=>({reservationId:m.reservationId,dueCents:weight(m.reservationId)})),equal);
    setParts(split?Object.fromEntries(Object.entries(split).map(([key,cents])=>[key,centsText(cents)])):{});
  }
  const refundLeft=(id:string)=>{
    const entryId=transaction?.allocations.find(a=>a.reservationId===id)?.entryId;
    return refundableEntries(entries[id]??[],['room_payment','stay_deposit','booking_deposit']).find(e=>e.id===entryId)?.left??0;
  };
  const allocations=eligible.flatMap(({reservationId})=>{
    const cents=yuanToCents(parts[reservationId]??'');
    return cents!==null&&cents>0?[{reservationId,cents}]:[];
  });
  const allocated=sum(allocations.map(a=>a.cents));
  const valid=ready&&!dataChanged&&total!==null&&total>0&&eligible.length>0&&eligible.every(m=>yuanToCents(parts[m.reservationId]??'')!==null)
    && allocated===BigInt(total) && (mode==='collect' ? isCollectionMethod(method,paymentMethodsV2) : !!transaction&&allocations.every(a=>a.cents<=refundLeft(a.reservationId)));
  return <form className="c09-op-card" data-testid="c09-group-folio" onChange={()=>onDirty(true)}
    onSubmit={e=>{e.preventDefault();if(valid)void command.submit(gpath(group.group.id)+'/folio','linked.post',{
      category,cents:total,method:mode==='collect'?method:transaction!.method,allocations,
      ...(mode==='refund'?{originalTransactionId:transaction!.id}:{}),
    });}}>
    <h4>联房账务分摊</h4>
    {!ready&&<p role="status">正在更新联房账务，确认后才可提交或重新分摊。</p>}
    {ready&&dataChanged&&<p className="c09-op-notice">联房成员账务已变化，原分摊未覆盖。请重新分摊或核对当前分摊。 <button type="button" onClick={()=>{onDirty(true);setDraftVersion(dataVersion);}}>确认沿用当前分摊</button></p>}
    <div className="c09-op-inline">
      <button type="button" aria-pressed={mode==='collect'} onClick={()=>{setMode('collect');setParts({});setAmount('');}}>联房收款</button>
      <button type="button" aria-pressed={mode==='refund'} onClick={()=>{setMode('refund');setParts({});setAmount('');}}>联房原路退款</button>
    </div>
    {mode==='collect'?<>
      <label>联房款项<select aria-label="联房款项" value={category} onChange={e=>{setCategory(e.target.value as Category);setParts({});setAmount('');}}>
        {Object.entries(categories).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select></label>
      <MethodPicker label="联房支付渠道" value={method} set={setMethod} paymentMethodsV2={paymentMethodsV2} />
    </>:<label>联房原交易<select aria-label="联房原交易" value={original} onChange={e=>{
      const txn=group.transactions.find(t=>t.id===e.target.value);
      setOriginal(e.target.value);setAmount('');setParts({});
      if(txn){const moved=txn.category==='booking_deposit'&&txn.allocations.some(a=>group.members.find(m=>m.reservationId===a.reservationId)?.status==='checked_in');
        setCategory(moved?'stay_deposit':txn.category);}
    }}><option value="">选择原联房收款</option>
    {group.transactions.filter(t=>Number(t.cents)>0&&!t.originalTransactionId).map(t=>
      <option key={t.id} value={t.id}>{t.businessDay??''} · {categories[t.category]} · {methods[t.method]} · {yuan(t.cents)} · {t.id.slice(0,8)}</option>)}
    </select></label>}
    {mode==='refund'&&transferred&&preArrival&&<label>按原定金当前归属退款<select aria-label="按原定金当前归属退款" value={category}
      onChange={e=>{setCategory(e.target.value as Category);setParts({});}}>
      <option value="booking_deposit">尚未入住：预订定金</option><option value="stay_deposit">已经入住：转入押金</option>
    </select></label>}
    <Amount label={mode==='collect'?'实收总额（元）':'原路退款总额（元）'} value={amount} set={v=>{setAmount(v);proportional(v);}} />
    {mode==='collect'&&<div className="c09-op-inline">
      <button type="button" disabled={!ready} onClick={()=>{onDirty(true);proportional(amount,true);}}>一键均分</button>
      <button type="button" disabled={!ready} onClick={()=>{onDirty(true);proportional(amount);}}>按待收比例</button>
    </div>}
    {mode==='collect'&&eligible.length>0&&!eligible.some(m=>weight(m.reservationId)>0)&&
      <p>没有可用的待收比例。请手工填分摊或显式点击“一键均分”。</p>}
    {eligible.map(m=><div key={m.reservationId}>
      <Pair label={mode==='collect'?'当前房款待收':'原交易剩余可退'} value={yuan(mode==='collect'?weight(m.reservationId):refundLeft(m.reservationId))}/>
      <Amount label={roomLabels[m.reservationId]+' 房分摊（元）'} value={parts[m.reservationId]??''}
        set={value=>{if(ready)setDraftVersion(dataVersion);setParts({...parts,[m.reservationId]:value});}}/>
    </div>)}
    <Pair label="已填写分摊合计" value={yuan(allocated.toString())} />
    <p>这里只登记实际发生的收退款，不代为向渠道发起交易。</p>
    {!valid&&total!==null&&<p>每间应填写金额（可填 0），合计须等于总额；退款不得超过原分摊余量。</p>}
    <button disabled={!valid||command.busy||!!command.pending}>{mode==='collect'?'确认联房收款':'确认联房原路退款'}</button><p role="status">{command.message}</p>
  </form>;
}

export function C09Linked({view,orderId,groupId,rooms,boardVersion,quoteDay,reservationOptions,onDirty,onChange,paymentMethodsV2}:{
  view:IdentityView;orderId:string;groupId:string|null;boardVersion?:string|null;quoteDay?:string;rooms:{id:string;number:string}[];reservationOptions:C09MemberOption[];paymentMethodsV2?:boolean;
  onDirty:(dirty:boolean)=>void;onChange:()=>void;
}) {
  const [chosenGroup,setChosenGroup]=useState(groupId??'');
  const [revision,bump]=useState(0);
  const generation=revision+':'+(boardVersion??'');
  const read=useC09Read<Group>(view,chosenGroup?gpath(chosenGroup):null,generation);
  const [members,setMembers]=useState([orderId]),[payer,setPayer]=useState(orderId);
  const [selection,setSelection]=useState<string[]>([]),[prepared,setPrepared]=useState<string[]>([]);
  const scopeToken=c09ScopeKey(view)+':'+view.selectionVersion+':'+(view.selected?.roles??[]).join(',');
  type GroupData={group:Group;scopeToken:string;accounts:Record<string,Account>;entries:Entries};
  const [memberData,setMemberData]=useState<GroupData|null>(null);
  const [lastComplete,setLastComplete]=useState<GroupData|null>(null);
  const [memberFailure,setMemberFailure]=useState<Group|null>(null);
  const refresh=()=>{setPrepared([]);setSelection([]);setMemberData(null);bump(v=>v+1);onChange();};
  const command=useC09Command(view,()=>{onDirty(false);refresh();});
  const group=read.data;
  // A fresh group read invalidates every old member total; otherwise a
  // reprice in another drawer/tab can leave stale default allocations live
  // while the member accounts are still being fetched.
  const accounts=memberData&&memberData.group===group&&memberData.scopeToken===scopeToken?memberData.accounts:{};
  const entries=memberData&&memberData.group===group&&memberData.scopeToken===scopeToken?memberData.entries:{};
  const permittedDisplay=boardVersion!==null&&!read.error&&(!group||memberFailure!==group);
  React.useEffect(()=>{
    if(!permittedDisplay||lastComplete&&lastComplete.scopeToken!==scopeToken)setLastComplete(null);
  },[permittedDisplay,scopeToken,lastComplete]);
  const complete=permittedDisplay&&!!group&&!!memberData&&memberData.group===group&&memberData.scopeToken===scopeToken&&group.members.every(m=>accounts[m.reservationId]&&entries[m.reservationId]);
  React.useEffect(()=>{if(complete)setLastComplete(memberData);},[complete,memberData]);
  const displayed=complete?memberData:permittedDisplay&&lastComplete?.group.group.id===chosenGroup&&lastComplete.scopeToken===scopeToken?lastComplete:null;
  const displayedGroup=permittedDisplay?(group??displayed?.group??null):null;
  const eligible=group?.members.filter(m=>m.status==='checked_in')??[];
  const labels=Object.fromEntries((displayedGroup?.members??[]).map(m=>[m.reservationId,rooms.find(r=>r.id===m.roomId)?.number??m.reservationId.slice(0,8)]));
  // Active board rows already contain the reservation revision and departure.
  // If a member is outside this projection, invalidate conservatively instead
  // of issuing an extra order read or assuming its zero-price extension is unchanged.
  const quoteMemberStamp=(id:string)=>{const row=reservationOptions.find(v=>v.id===id);
    return row&&Number.isSafeInteger(row.revision)&&row.departure?[row.revision,row.departure]:['board',boardVersion];};
  return <section className="c09-op-stack" aria-label="联房办理">
    <h3>联房办理</h3><Load results={[read]} />
    {(read.error||(group&&memberFailure===group))&&<div role="alert"><p>联房账务未确认，暂不显示旧账务。</p>
      <button type="button" onClick={refresh}>重新读取联房</button></div>}
    {!groupId&&<form className="c09-op-card" onChange={()=>onDirty(true)} onSubmit={e=>{e.preventDefault();
      if(members.length>=2&&members.includes(payer))void command.submit('/linked-groups','linked.create',{reservationIds:members,payerReservationId:payer});}}>
      <h4>建立同店联房组</h4><label>选择联房订单<select aria-label="选择联房订单" multiple value={members}
        onChange={e=>{const ids=[...new Set([orderId,...Array.from(e.target.selectedOptions).map(o=>o.value)])];setMembers(ids);if(!ids.includes(payer))setPayer(orderId);}}>
        <option value={orderId}>当前原单 · {orderId.slice(0,8)}</option>
        {reservationOptions.filter(o=>o.id!==orderId).map(o=><option key={o.id} value={o.id}>{o.label}</option>)}
      </select></label>
      <label>主付房<select aria-label="主付房" value={payer} onChange={e=>setPayer(e.target.value)}>
        {members.map(id=><option key={id} value={id}>{reservationOptions.find(o=>o.id===id)?.label??id.slice(0,8)}</option>)}
      </select></label>
      {!reservationOptions.some(o=>o.id!==orderId)&&<p>暂无可选的本店订单。</p>}
      <button disabled={members.length<2||members.length>30||command.busy||!!command.pending}>确认建立联房组</button><p role="status">{command.message}</p>
    </form>}
    {!groupId&&<form className="c09-op-card" onSubmit={e=>{e.preventDefault();if(!e.currentTarget.groupCode.value)return;
      setPrepared([]);setSelection([]);setMemberData(null);setLastComplete(null);setChosenGroup(e.currentTarget.groupCode.value.trim());}}>
      <label>按联房组编号查找<input name="groupCode" pattern="[a-fA-F0-9-]{36}" required /></label><button>打开本店联房组</button>
    </form>}
    {displayedGroup&&<><section className="c09-op-card"><h4>成员与原交易</h4>
      <p>主付房 {labels[displayedGroup.group.payer_reservation_id]} · 组号 {displayedGroup.group.id}</p>
      {displayedGroup.members.map(m=><div key={m.reservationId} data-testid={'c09-linked-member-'+m.reservationId}><Pair label={labels[m.reservationId]+' 房'} value={
        memberStatus[m.status]??'状态未确认'}/>
        {group&&<MemberAccounts view={view} member={m} generation={generation} onFailed={()=>setMemberFailure(group)} onLoaded={(id,a,e)=>{setMemberData(current=>{
          const matching=current?.group===group&&current.scopeToken===scopeToken?current:null;
          return {group,scopeToken,accounts:{...matching?.accounts,[id]:a},entries:{...matching?.entries,[id]:e}};
        });}} />}
      </div>)}
      {displayedGroup.transactions.map(t=><Pair key={t.id} label={categories[t.category]+' · '+methods[t.method]} value={yuan(t.cents)} />)}
    </section>
    {displayed&&<GroupFolio key={displayed.group.group.id} ready={complete} view={view} paymentMethodsV2={paymentMethodsV2} group={displayed.group} accounts={displayed.accounts}
      entries={displayed.entries} roomLabels={labels} onDirty={onDirty} onChange={refresh} />}
    {group&&eligible.length>0&&<section className="c09-op-card"><h4>手动选择本批退房</h4><p>{c09BatchWarning}</p>
      {eligible.map(m=><label key={m.reservationId} className="c09-op-check"><input type="checkbox" checked={selection.includes(m.reservationId)}
        onChange={e=>{if(prepared.length&&!window.confirm('改选房间会清除本批预览和已填退款。继续？'))return;
          setPrepared([]);onDirty(true);setSelection(e.target.checked?[...selection,m.reservationId]:selection.filter(id=>id!==m.reservationId));}} />
        {labels[m.reservationId]} 房</label>)}
      {selection.length>30&&<p className="c09-op-notice">超出单次退房成员上限，请减少勾选房间。</p>}
      <button type="button" disabled={!selection.length||selection.length>30||selection.some(id=>!entries[id])}
        onClick={()=>setPrepared([...selection].sort())}>合并退房预览</button>
    </section>}
    {displayed&&prepared.length>0&&<C09Checkout key={JSON.stringify([chosenGroup,prepared])} view={view} ids={prepared} entries={displayed.entries} roomLabels={labels} groupId={chosenGroup}
      sourceReady={complete&&prepared.every(id=>displayed.group.members.some(m=>m.reservationId===id&&m.status==='checked_in'))}
      basis={quoteDay===undefined?undefined:JSON.stringify([quoteDay,prepared.map(id=>[id,quoteMemberStamp(id),displayed.accounts[id],displayed.entries[id],displayed.group.members.find(m=>m.reservationId===id)?.status])])}
      onDirty={onDirty} onChange={refresh} />}
    </>}
  </section>;
}
