// Subscription decisions are made by the server; these are presentation only.
export function subscriptionFailureMessage(code:string):string|undefined {
  if(code==='SUBSCRIPTION_SALES_RESTRICTED')return '本店新增销售受限：不能新增订单或房晚（含续住）。请联系负责人核对续期。原有效预订履约、退房、退款、交班和核账仍按原岗位权限办理。';
  if(code==='SUBSCRIPTION_QUOTA_REACHED')return '本次未办理：当前服务额度不足，请联系负责人核对门店或房间额度。';
  return undefined;
}
export function catalogSubscriptionRejection(status:number,code:string,previouslyPending:boolean):string|undefined {
  // A freshly rejected request can be edited and submitted again. An earlier
  // unconfirmed request must still be resolved under its original operation ID.
  return status===409&&!previouslyPending?subscriptionFailureMessage(code):undefined;
}
