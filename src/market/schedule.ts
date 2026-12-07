import type { Loan, Market, State, Station } from '../core/model.js';
import { check } from '../core/validate.js';

export interface ExtensionRevision {
  revision: number;
  at: number;
  endsAt: number;
  stationIds: string[];
  reason: string;
}

export interface Extension {
  id: string;
  marketId: string;
  endsAt: number;
  stationIds: string[];
  revision: number;
  history: ExtensionRevision[];
}

/** 当前生效的延时决定；没有延时或市集已结束时返回空。 */
export function activeExtension(state: State, marketId: string): Extension | undefined {
  return state.extensions[marketId];
}

/** 市集延时后的统一承诺截止时间；未延时则为原结束时间。 */
export function effectiveEnds(state: State, marketId: string): number {
  return activeExtension(state,marketId)?.endsAt ?? state.markets[marketId].ends;
}

/** 站点当前可承诺到的营业截止时间：获准延时的站点用延时，其余保持原时段。 */
export function stationEnds(state: State, station: Station): number {
  const extension = activeExtension(state,station.marketId);
  if (extension && extension.stationIds.includes(station.id)) return extension.endsAt;
  return state.markets[station.marketId].ends;
}

/** 站点在某时刻是否仍可办理新销售、新借用或取货。 */
export function stationSelling(state: State, station: Station, at: number): void {
  const market = state.markets[station.marketId];
  check(market.status === 'open' && at >= market.starts && at < stationEnds(state,station),
    'station_closed','该站点未获准延时或已到时，当前不办理新业务');
}

function graceMinutes(state: State, loan: Loan): number {
  const plan = state.plans[loan.planId];
  check(plan,'missing_plan','借用缺少适用押金规则',500);
  return plan.graceMinutes;
}

/**
 * 借用在当前决定下实际可用的退杯时限。
 * 原时限始终保留；延时只对仍开放的借用向后放宽，不重新打开已结清的借用。
 */
export function loanDueAt(state: State, loan: Loan): number {
  const extension = activeExtension(state,loan.marketId);
  if (!extension) return loan.dueAt;
  return Math.max(loan.dueAt, extension.endsAt + graceMinutes(state,loan));
}

/** 主管工作台判断闭场时使用的市集截止时间。 */
export function marketCloseAt(state: State, market: Market): number {
  return Math.max(market.ends, effectiveEnds(state,market.id));
}
