import assert from 'node:assert/strict';
import test from 'node:test';
import {seed,ok,browserDesk,artifact,rp,matches} from './helpers.mjs';
// Deliberately synthetic read-only response codes exercise presentation only.
// Actual business guard/refund/price refusal tests live in the other suites.
const messages={
 B02_REQUIRED:'当前数据库版本不支持在住变更，请联系系统管理员。',
 INVALID_STAY_CHANGE:'请核对变更类型、目标房间、日期及报价参数。',
 RESERVATION_NOT_AVAILABLE:'原单不存在或不属于当前门店，请刷新后核对。',
 RESERVATION_TERMINAL:'本单已终结，不可再次入住、变更或收退款。',
 CANCELLATION_NOT_AVAILABLE:'仅已确认且未入住的预订可取消或标记未到。',
 NO_SHOW_BEFORE_ARRIVAL:'尚未到订单到店营业日，不能标记未到。',
 HOURLY_RESCHEDULE_NOT_SUPPORTED:'钟点单不办理跨天改期或续住，请核对转全天或退房重开。',
 STAY_CHANGE_NOT_AVAILABLE:'当前订单状态不允许此变更，请重新读取原单。',
 HOURLY_RECALCULATE_NOT_SUPPORTED:'钟点换房仅保留原冻结钟点价，不办理过夜房价重算。',
 INVALID_STAY_DATES:'请核对到离店日期，过夜住期须有效且不超过允许范围。',
 EXTENSION_MUST_LENGTHEN:'在住续住只能延后离店日；提前离店请走提前退房。',
 STAY_CHANGE_CONFLICT:'原单或房态已变化，请重新预览后办理。',
 ROOM_LOCK_CONFIRMATION_REQUIRED:'原单已锁房，须明确确认解锁改排及目标锁房状态。',
 STAY_CHANGE_QUOTE_CHANGED:'变更报价或订单已失效，请重新预览并核对金额。',
 BOOKING_DEPOSIT_DISPOSITION_MISMATCH:'原路退款与扣留合计必须恰好等于原单在押预订定金。',
 BOOKING_DEPOSIT_REFUND_MISMATCH:'请核对预订定金原流水、原渠道及剩余可退金额。',
 NIGHT_PRICE_VERSION_CONFLICT:'房晚价格版本已变化，请重新预览。',
 POSTED_NIGHT_IMMUTABLE:'已夜审房晚不可失效或重算，请保留历史账并重新核对变更。',
};
test('B02 Chinese error presentation: every new code is explicit (read-only response fixtures, no business write)',{timeout:120000},async t=>{
 const f=await seed(t,{bootstrapEvidence:false}),[s]=f.stores,a=s.admin,room=await s.makeRoom('102'),id=await s.book();const {context,page}=await browserDesk(f,s);const writes=[];
 try{await page.getByTestId('c09-room-101').click();await page.getByTestId('b02-move-open').click();const form=page.getByTestId('b02-stay-change');await form.getByLabel('换房目标房号',{exact:true}).selectOption(room);
 page.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/move'))writes.push(r.url());});
 for(const [code,message]of Object.entries(messages)){
  await page.route('**/'+rp(id,'change-preview'),route=>route.fulfill({status:409,json:{code}}),{times:1});
  const [response]=await Promise.all([page.waitForResponse(r=>matches(r,'POST','/'+rp(id,'change-preview'))),form.getByTestId('b02-preview').click()]);assert.equal(response.status(),409);await form.getByRole('alert').getByText(message,{exact:true}).waitFor();assert.equal(await form.getByTestId('b02-change-submit').isDisabled(),true);
 }
 assert.deepEqual(writes,[]);await artifact('B02-error-presentations.json',{fixture:'UI-only injected read-only error responses; not evidence of business refusal',messages,writeRequests:writes});
 }finally{await page.unrouteAll({behavior:'wait'});await context.close();}
});
