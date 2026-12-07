import type { Actor,State } from '../core/model.js';
import { manager } from '../core/access.js';
import { found } from '../core/validate.js';
import { unbilledTrading } from '../finance/merchant.js';
import { loanDueAt, marketCloseAt } from './schedule.js';

export function closingDesk(state:State,who:Actor,marketId:string) {
  manager(who);
  const market=found(state.markets,marketId,'市集');
  const relevant=<T extends {marketId:string}>(records:Record<string,T>)=>
    Object.values(records).filter(row=>row.marketId===marketId);
  const loans=relevant(state.loans).filter(row=>row.status==='open');
  const orders=relevant(state.orders).filter(row=>row.status==='paid');
  const transfers=relevant(state.transfers).filter(row=>row.status==='pending');
  const washes=relevant(state.washes).filter(row=>row.status==='washing');
  const incidents=relevant(state.incidents).filter(row=>row.state==='open');
  const recalls=relevant(state.recalls).filter(row=>row.state==='open');
  const closed=new Set(relevant(state.closings).flatMap(row=>row.payments));
  const payments=relevant(state.payments).filter(row=>!closed.has(row.id));
  const trading=relevant(state.stations).filter(row=>row.kind==='vendor')
    .flatMap(row=>unbilledTrading(state,row.id));
  const mayClose=market.status==='open'&&state.clock>=marketCloseAt(state,market)&&
    [loans,orders,transfers,washes,incidents,recalls,payments,trading].every(rows=>!rows.length);
  const extension=state.extensions[market.id];
  return {
    market,
    clock:state.clock,
    originalEnds:market.ends,
    effectiveEnds:marketCloseAt(state,market),
    extension:extension?{id:extension.id,revision:extension.revision,endsAt:extension.endsAt,
      stationIds:extension.stationIds,history:extension.history}:null,
    mayClose,
    physical:{
      loans:loans.map(row=>({loanId:row.id,cupId:row.cupId,deadline:loanDueAt(state,row),originalDeadline:row.dueAt})),
      orders:orders.map(row=>({orderId:row.id,stationId:row.vendorId})),
      transfers:transfers.map(row=>({transferId:row.id,target:row.target,count:row.items.length})),
      washing:washes.map(row=>({batchId:row.id,stationId:row.stationId})),
      incidents:incidents.map(row=>({incidentId:row.id,cupId:row.cupId})),
      recalls:recalls.map(row=>({recallId:row.id,lotId:row.lotId,vendorId:row.vendorId}))
    },
    financial:{
      deposits:payments.map(row=>({stationId:row.stationId,paymentId:row.id,kind:row.kind})),
      sales:trading.map(row=>({orderId:row.orderId,reference:row.reference,kind:row.kind}))
    }
  };
}
