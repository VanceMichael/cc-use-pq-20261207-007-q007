import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './core/store.js';
import { Service } from './service.js';
import { closingDesk } from './market/handover.js';
import { reconcile } from './finance/reconcile.js';
import { checkSales } from './sales/queries.js';
import { merchantStatement } from './finance/merchant.js';
import { cupTimeline } from './market/audit-item.js';
import { extensionDesk } from './market/queries.js';

const directory=mkdtempSync(join(tmpdir(),'market-cups-'));
const path=join(directory,'event.sqlite');
let store=new Store(path);
let service=new Service(store);
const actor={id:'chief',role:'manager' as const,scope:'all'};
let sequence=0;
function run(action:string,data:Record<string,unknown>,at=0) {
  return service.submit({id:'demo-'+(++sequence),action,data,at,actor});
}
try {
  run('create-market',{marketId:'winter',name:'冬日站台',starts:10,ends:100});
  for(const kind of ['vendor','return','wash']) {
    run('add-station',{marketId:'winter',stationId:kind+'-desk',name:kind,kind,operator:kind+'-staff'});
  }
  run('add-plan',{planId:'mug',marketId:'winter',kind:'mug',deposit:800,graceMinutes:10,washLimit:4});
  run('market-rate',{marketId:'winter',commissionBps:250});
  run('register-cups',{stationId:'vendor-desk',kind:'mug',cupIds:['cup-a','cup-b']});
  run('add-product',{productId:'coffee',stationId:'vendor-desk',name:'热饮',cents:1500,cupKind:'mug'});
  run('receive-lot',{lotId:'pot',productId:'coffee',quantity:4,expiresAt:90});
  run('open-market',{marketId:'winter'});
  run('pay-order',{orderId:'order-a',stationId:'vendor-desk',customerRef:'buyer-a',saleRef:'sale-a',
    paidCents:1500,lines:[{productId:'coffee',revision:1,quantity:1}],
    cups:[{cupId:'cup-a',loanId:'loan-a',paymentId:'dep-a',paymentRef:'paper-a'}]},12);
  run('collect-order',{orderId:'order-a',revision:1,customerRef:'buyer-a'},15);
  const active=store.snapshot();
  store.close();
  store=new Store(path);
  service=new Service(store);
  assert.deepEqual(store.snapshot(),active);
  run('return-cup',{loanId:'loan-a',revision:1,cupId:'cup-a',stationId:'return-desk',customerRef:'buyer-a',
    refundId:'refund-a',refundRef:'paper-b'},45);
  run('start-transfer',{transferId:'trip-a',source:'return-desk',target:'wash-desk',cupIds:['cup-a']},46);
  run('receive-transfer',{transferId:'trip-a',revision:1,cupIds:['cup-a']},50);
  run('start-wash',{batchId:'wash-a',stationId:'wash-desk',cupIds:['cup-a']},51);
  run('finish-wash',{batchId:'wash-a',revision:1,outcomes:[{cupId:'cup-a',result:'clean'}]},56);
  // 强降雪：主管在原退杯时限将到时签发有版本的延时决定，只延长确认能继续的经营站
  run('decide-extension',{extensionId:'snow',marketId:'winter',endsAt:120,
    stationIds:['vendor-desk'],reason:'强降雪晚场延后一小时'},98);
  run('receive-lot',{lotId:'pot-late',productId:'coffee',quantity:2,expiresAt:130},99);
  // 新购买按延时后的可承诺时段办理，使用仍有效的新批次
  run('pay-order',{orderId:'order-b',stationId:'vendor-desk',customerRef:'buyer-b',saleRef:'sale-b',
    paidCents:1500,lines:[{productId:'coffee',revision:1,quantity:1}],
    cups:[{cupId:'cup-b',loanId:'loan-b',paymentId:'dep-b',paymentRef:'paper-c'}]},105);
  run('collect-order',{orderId:'order-b',revision:1,customerRef:'buyer-b'},106);
  // 已在原时限内退押的旧借用保持结清，延时不重开
  assert.equal(store.snapshot().loans['loan-a'].status,'returned');
  assert.equal(extensionDesk(store.snapshot(),actor,'winter').extension?.revision,1);
  // 原时段先签账；延时段新增款项走不重叠的追加账期，原区间与流水不变
  run('return-cup',{loanId:'loan-b',revision:1,cupId:'cup-b',stationId:'return-desk',customerRef:'buyer-b',
    refundId:'refund-b',refundRef:'paper-d'},110);
  run('sign-closing',{closingId:'close-v',stationId:'vendor-desk',from:0,until:100,counted:800,
    expectedPayments:['dep-a']},111);
  run('sign-closing',{closingId:'close-r',stationId:'return-desk',from:0,until:100,counted:-800,
    expectedPayments:['refund-a']},112);
  run('issue-merchant-bill',{billId:'bill-v',stationId:'vendor-desk',from:0,until:100,
    references:['sale-a'],expectedPayable:1463},113);
  run('sign-closing',{closingId:'close-v-late',stationId:'vendor-desk',from:100,until:120,counted:800,
    expectedPayments:['dep-b']},120);
  run('sign-closing',{closingId:'close-r-late',stationId:'return-desk',from:100,until:120,counted:-800,
    expectedPayments:['refund-b']},121);
  run('issue-merchant-bill',{billId:'bill-v-late',stationId:'vendor-desk',from:100,until:120,
    references:['sale-b'],expectedPayable:1463},122);
  const ready=store.snapshot();
  assert.equal(closingDesk(ready,actor,'winter').mayClose,true);
  assert.equal(merchantStatement(ready,actor,'vendor-desk').bills[0].commission,37);
  assert.equal(ready.cups['cup-a'].cycles,1);
  assert.equal(cupTimeline(ready,actor,'cup-a',0,100).entries.length,6);
  assert.equal(checkSales(ready,actor,'winter').consistent,true);
  assert.equal(reconcile(ready,actor,'winter').consistent,true);
  run('close-market',{marketId:'winter'},123);
  const final=store.snapshot();
  assert.deepEqual({ status:final.markets.winter.status,stock:final.lots['pot-late'].remaining,
    loan:final.loans['loan-b'].status },{status:'closed',stock:1,loan:'returned'});
  process.stdout.write(JSON.stringify({market:final.markets.winter,
    extension:final.extensions.winter.endsAt,
    charge:final.merchantBills['bill-v-late'].payable,
    cash:reconcile(final,actor,'winter').ledger})+'\n');
} finally {
  store.close();
  rmSync(directory,{recursive:true,force:true});
}
