import { InventoryError } from './inventory.js';

type ChannelScope={paymentChannelsReady?:boolean};
const legacy=['cash','wechat','alipay','card'] as const;
const newChannels=['pos_card','bank_transfer'] as const;
export type PaymentMethod=typeof legacy[number]|typeof newChannels[number];

// Old fixed schema fixtures retain the historical method contract. On 0024
// card remains a recognized reference so refunds and original receipt replays
// keep exactly the same method and serialized command.
export function isPaymentMethod(s:ChannelScope,value:unknown):value is PaymentMethod {
 return typeof value==='string'&&((legacy as readonly string[]).includes(value)
   ||s.paymentChannelsReady===true&&(newChannels as readonly string[]).includes(value));
}
export function parsePaymentMethod(s:ChannelScope,value:unknown):PaymentMethod {
 if(!isPaymentMethod(s,value))throw new InventoryError(422,'INVALID_METHOD');
 return value;
}
// Run only inside the fresh operation's execute path, after the receipt claim.
// Existing positive card payments are never reclassified or re-executed.
export function requireCollectionMethod(s:ChannelScope,value:unknown) {
 if(s.paymentChannelsReady===true&&value==='card')throw new InventoryError(422,'INVALID_METHOD');
}
