import test from 'node:test';
import assert from 'node:assert/strict';
import {subscriptionFailureMessage,catalogSubscriptionRejection} from '../../apps/web/src/s01-feedback.ts';

test('restricted sales explains new nights and preserves original fulfillment and accounting',()=>{
  const message=subscriptionFailureMessage('SUBSCRIPTION_SALES_RESTRICTED');
  assert.match(message,/新增订单或房晚（含续住）/);
  assert.match(message,/原有效预订履约、退房、退款、交班和核账仍按原岗位权限办理/);
});
test('catalog only releases its newly rejected operation for a definitive subscription 409',()=>{
  for(const code of ['SUBSCRIPTION_QUOTA_REACHED','SUBSCRIPTION_SALES_RESTRICTED']) {
    assert.equal(catalogSubscriptionRejection(409,code,false),subscriptionFailureMessage(code));
    assert.equal(catalogSubscriptionRejection(409,code,true),undefined);
    for(const status of [408,500,503])assert.equal(catalogSubscriptionRejection(status,code,false),undefined);
  }
  assert.match(subscriptionFailureMessage('SUBSCRIPTION_QUOTA_REACHED'),/额度不足/);
  for(const code of ['REQUEST_FAILED','OPERATION_CONFLICT','STORE_SELECTION_CHANGED'])assert.equal(catalogSubscriptionRejection(409,code,false),undefined);
});
