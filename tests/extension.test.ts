import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bread,chief,drink,other,products,refund,returns,setup,vendor,wash } from './setup.js';
import { extensionDesk,loanStatus,stationInventory } from '../src/market/queries.js';
import { pickupDesk } from '../src/sales/queries.js';
import { washDesk } from '../src/fulfillment/queue.js';
import { closingDesk } from '../src/market/handover.js';

function lot(h:ReturnType<typeof setup>,lotId:string,expiresAt:number,quantity=2,at=6) {
  h.send('receive-lot',{lotId,productId:'tea',quantity,expiresAt},at,vendor);
}

test('延时决定带版本，只让获准站点在原时段后继续营业',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  // 未获准延时的 vendor-b 用自己的商品尝试，原时段后被营业窗口挡住
  h.send('add-product',{productId:'bun',stationId:'vendor-b',name:'点心',cents:300,cupKind:null},4,other);
  h.send('receive-lot',{lotId:'bun-a',productId:'bun',quantity:5,expiresAt:130},5,other);
  assert.throws(()=>h.send('decide-extension',
    {extensionId:'ext',marketId:'market',endsAt:120,stationIds:['vendor-a'],reason:'强降雪'},99,vendor),
    {code:'forbidden'});
  assert.throws(()=>h.send('decide-extension',
    {extensionId:'ext',marketId:'market',endsAt:90,stationIds:['vendor-a'],reason:'强降雪'},99),
    {code:'invalid_number'});
  h.send('decide-extension',
    {extensionId:'ext',marketId:'market',endsAt:120,stationIds:['vendor-a'],reason:'强降雪'},99);
  assert.throws(()=>h.send('pay-order',
    {orderId:'late-b',stationId:'vendor-b',customerRef:'customer-late-b',saleRef:'sale-late-b',
      paidCents:300,lines:[{productId:'bun',revision:1,quantity:1}],cups:[]},101,other),
    {code:'station_closed'});
  // 获准延时的 vendor-a 可按新承诺时段销售：用延时段仍有效的新批次
  h.send('receive-lot',{lotId:'roll-snow',productId:'roll',quantity:2,expiresAt:130},100,vendor);
  h.send('pay-order',bread('late-a',1),101,vendor);
  assert.equal(h.store.snapshot().orders['late-a'].lines[0].lots[0].lotId,'roll-snow');
  assert.equal(h.store.snapshot().orders['late-a'].status,'paid');
  // 第二版必须带当前版本，且只能继续延长
  assert.throws(()=>h.send('decide-extension',
    {extensionId:'ext',marketId:'market',revision:1,endsAt:110,stationIds:['vendor-a'],reason:'再调整'},102),
    {code:'extension_shrink'});
  assert.throws(()=>h.send('decide-extension',
    {extensionId:'ext',marketId:'market',revision:9,endsAt:130,stationIds:['vendor-a'],reason:'再调整'},102),
    {code:'stale_revision'});
  h.send('decide-extension',
    {extensionId:'ext',marketId:'market',revision:1,endsAt:130,stationIds:['vendor-a'],reason:'再调整'},102);
  const desk=extensionDesk(h.store.snapshot(),chief,'market');
  assert.equal(desk.extension?.revision,2);
  assert.deepEqual(desk.extension?.history.map(x=>x.revision),[1,2]);
  assert.equal(desk.stations.find(x=>x.stationId==='vendor-a')?.serviceEnds,130);
  assert.equal(desk.stations.find(x=>x.stationId==='vendor-b')?.serviceEnds,100);
  assert.equal(stationInventory(h.store.snapshot(),vendor,'vendor-a').serviceEnds,130);
  assert.equal(washDesk(h.store.snapshot(),wash,'wash-a').serviceEnds,100);
});

test('原时限内符合条件的退杯资格不因延时或站点停办而丧失，已结清借用不重开',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  h.send('pay-order',drink('a'),12,vendor);
  h.send('pay-order',drink('b','cup-b'),13,vendor);
  h.send('return-cup',refund('a'),105,returns);
  // 原退杯时限为 110，105 已在原时限内合规结清
  h.send('decide-extension',
    {extensionId:'ext',marketId:'market',endsAt:130,stationIds:['vendor-a'],reason:'强降雪'},108);
  const settled=h.store.snapshot().loans['loan-a'];
  assert.equal(settled.status,'returned');
  // 延时不重新打开已结清借用，也不能重复退押（归还后版本已前进）
  assert.throws(()=>h.send('return-cup',refund('a'),109,returns),{code:'stale_revision'});
  // 归还站提前停办，不影响另一开放借用按延长后的时限退杯
  h.send('stop-station',{stationId:'return-a',reason:'人员撤离'},109);
  const loan=h.store.snapshot().loans['loan-b'];
  assert.equal(loan.dueAt,110); // 原时限保留在借用记录上
  assert.equal(loanStatus(h.store.snapshot(),chief,'loan-b','customer-b').dueAt,140);
  assert.throws(()=>h.send('forfeit-loan',
    {loanId:'loan-b',revision:1,paymentId:'forfeit-b',reference:'proof-b',reason:'逾期'},111),
    {code:'forfeit_early'});
  // 归还点已停，主管核验后在延长期满再没收结清
  h.send('forfeit-loan',
    {loanId:'loan-b',revision:1,paymentId:'forfeit-b',reference:'proof-b',reason:'无有效归还点'},141);
  assert.equal(h.store.snapshot().loans['loan-b'].status,'forfeited');
});

test('延时不自动改批：所选时间前原批失效时只能替代或原款退回',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  // 撤掉 tea-late，使替代时唯一有效批次为新到的 tea-snow
  h.send('withdraw-lot',{lotId:'tea-late',revision:1,quantity:3,reason:'雪情暂不上架'},8,vendor);
  lot(h,'tea-snow',130,2,9);
  h.send('pay-order',drink('old','cup-b'),12,vendor); // 分配到最早到期的 tea-early(30)
  const orderId='old';
  assert.equal(h.store.snapshot().orders[orderId].lines[0].lots[0].lotId,'tea-early');
  h.send('decide-extension',
    {extensionId:'ext',marketId:'market',endsAt:120,stationIds:['vendor-a'],reason:'强降雪'},99);
  // 顾客约定 104 取货，但原批 30 已失效
  assert.throws(()=>h.send('choose-pickup',
    {orderId,revision:1,customerRef:'customer-old',pickupAt:104},100,vendor),
    {code:'batch_expires_before_pickup'});
  // 原批到期后，柜台以有效批次替代，再受理延后取货
  h.send('substitute-order',{orderId,revision:1,reason:'原批到期改供新批'},100,vendor);
  const sub=h.store.snapshot().orders[orderId];
  assert.equal(sub.lines[0].lots[0].lotId,'tea-snow');
  assert.equal(sub.substitutions?.[0].fromLotId,'tea-early');
  assert.equal(sub.revision,2);
  h.send('choose-pickup',
    {orderId,revision:2,customerRef:'customer-old',pickupAt:104},101,vendor);
  assert.equal(h.store.snapshot().orders[orderId].pickupAt,104);
  h.send('collect-order',{orderId,revision:3,customerRef:'customer-old'},104,vendor);
  assert.equal(h.store.snapshot().orders[orderId].status,'collected');
});

test('柜台无法继续履约时先退杯再取消原款退回，旧订单优先占有效库存',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  lot(h,'tea-snow',130,1);
  h.send('pay-order',drink('keep','cup-b'),12,vendor);
  h.send('decide-extension',
    {extensionId:'ext',marketId:'market',endsAt:120,stationIds:['vendor-a'],reason:'强降雪'},99);
  h.send('stop-station',{stationId:'vendor-a',reason:'顶棚积雪'},100);
  // 停用后本站职员不能再办理解除，须主管办理
  assert.throws(()=>h.send('cancel-order',
    {orderId:'keep',revision:1,refundRef:'money-keep',reason:'停办'},101,vendor),{code:'inactive_station'});
  h.send('return-cup',refund('keep','cup-b'),101,returns);
  h.send('cancel-order',
    {orderId:'keep',revision:1,refundRef:'money-keep',reason:'柜台停办原款退回'},102);
  const state=h.store.snapshot();
  assert.equal(state.orders.keep.status,'cancelled');
  // 过期批退回进入撤下账，不回到可售
  assert.equal(state.lots['tea-early'].withdrawn,1);
  assert.equal(state.lots['tea-snow'].remaining,1);
  // 停办站点移出延时清单
  assert.equal(extensionDesk(state,chief,'market').extension?.stationIds.includes('vendor-a'),false);
});

test('延时段新增款项可在追加账期结算，原签账区间与流水不变',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  lot(h,'tea-snow',130,2);
  h.send('withdraw-lot',{lotId:'tea-late',revision:1,quantity:3,reason:'雪情暂不上架'},8,vendor);
  h.send('pay-order',bread('early',1),12,vendor);
  // 原时段签账与经营方账单
  h.send('sign-closing',{closingId:'cash-1',stationId:'vendor-a',from:0,until:100,counted:0,
    expectedPayments:[]},100);
  h.send('issue-merchant-bill',{billId:'bill-1',stationId:'vendor-a',from:0,until:100,
    references:['sale-early'],expectedPayable:586},100);
  h.send('decide-extension',
    {extensionId:'ext',marketId:'market',endsAt:120,stationIds:['vendor-a'],reason:'强降雪'},100);
  // 延时段再成交（tea-early、tea-late 均已过期，新单使用有效批次 tea-snow）
  h.send('pay-order',drink('night','cup-a'),105,vendor);
  h.send('collect-order',{orderId:'night',revision:1,customerRef:'customer-night'},106,vendor);
  const first=h.store.snapshot().closings['cash-1'];
  assert.deepEqual([first.from,first.until,first.payments],[0,100,[]]);
  // 追加押金账期只覆盖延时段新流水，不与原签账重叠
  h.send('sign-closing',{closingId:'cash-2',stationId:'vendor-a',from:100,until:120,counted:500,
    expectedPayments:['dep-night']},120);
  h.send('issue-merchant-bill',{billId:'bill-2',stationId:'vendor-a',from:100,until:120,
    references:['sale-night'],expectedPayable:1365},120);
  const state=h.store.snapshot();
  assert.deepEqual([state.closings['cash-2'].from,state.closings['cash-2'].until],[100,120]);
  assert.equal(state.merchantBills['bill-1'].until,100);
  // 闭场以延时后的截止时间为准
  assert.equal(closingDesk(state,chief,'market').effectiveEnds,120);
  assert.equal(closingDesk(state,chief,'market').mayClose,false);
});

test('取货台展示延时窗口与按约定时间会失效的订单',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  products(h);
  // 新到一批将在 22 到期的茶，最早到期优先分配给本单
  h.send('receive-lot',{lotId:'tea-soon',productId:'tea',quantity:1,expiresAt:22},8,vendor);
  h.send('pay-order',drink('watch','cup-b'),12,vendor);
  assert.equal(h.store.snapshot().orders.watch.lines[0].lots[0].lotId,'tea-soon');
  // 原批仍有效时，替代请求直接被拒绝
  assert.throws(()=>h.send('substitute-order',
    {orderId:'watch',revision:1,reason:'无失效批'},13,vendor),{code:'substitution_unneeded'});
  h.send('decide-extension',
    {extensionId:'ext',marketId:'market',endsAt:120,stationIds:['vendor-a'],reason:'强降雪'},15);
  // 取货台按约定时间预判：tea-soon 在 22 到期，晚于取货点即提示
  const desk=pickupDesk(h.store.snapshot(),vendor,'vendor-a');
  assert.equal(desk.serviceEnds,120);
  assert.equal(desk.orders[0].willExpire,true);
  // 选择失效后的时间直接被拒绝
  assert.throws(()=>h.send('choose-pickup',
    {orderId:'watch',revision:1,customerRef:'customer-watch',pickupAt:25},16,vendor),
    {code:'batch_expires_before_pickup'});
});
