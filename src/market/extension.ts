import { result } from '../core/model.js';
import type { Command, State } from '../core/model.js';
import { manager } from '../core/access.js';
import { check, found, id, ids, number, only, string, version } from '../core/validate.js';
import type { Extension, ExtensionRevision } from './schedule.js';

/**
 * 签发有版本的延时决定。
 * 决定不直接改动任何既有订单或借用：只声明哪些确认能继续的站点可以营业到新的承诺时段。
 * 重复决定按新版本覆盖站点清单和截止时间，全部版本留在 history 中可复核。
 */
export function decideExtension(state: State, cmd: Command) {
  manager(cmd.actor);
  const data = cmd.data;
  only(data,['extensionId','marketId','revision','endsAt','stationIds','reason']);
  const market = found(state.markets,id(data.marketId,'市集'),'市集');
  check(market.status === 'open','market_state','只有进行中的市集可以签发延时决定');
  const extensionId = id(data.extensionId,'延时决定');
  const reason = string(data.reason,'延时依据');
  const stationIds = ids(data.stationIds,'延时站点');
  for (const stationId of stationIds) {
    const station = found(state.stations,stationId,'站点');
    check(station.marketId === market.id,'cross_market','延时站点必须属于该市集');
    check(station.active && station.kind === 'vendor','station_unavailable',
      '只有仍在经营且能继续履约的经营站可以单独延时');
  }
  const previous = Object.values(state.extensions).find(row => row.id === extensionId);
  const endsAt = number(data.endsAt,'延时截止时间',market.ends + 1);
  let extension: Extension;
  if (previous) {
    check(previous.marketId === market.id,'cross_market','延时决定属于另一市集');
    version(data.revision,previous.revision);
    check(endsAt > previous.endsAt,'extension_shrink','后续版本只能延长、不能缩短已公布的截止时间');
    previous.endsAt = endsAt;
    previous.stationIds = stationIds;
    previous.revision += 1;
    const entry: ExtensionRevision = {
      revision:previous.revision, at:cmd.at, endsAt, stationIds:[...stationIds], reason
    };
    previous.history.push(entry);
    extension = previous;
  } else {
    check(!Object.hasOwn(state.extensions,market.id),'duplicate_id','该市集已有延时决定，请在原决定上更新版本');
    check(data.revision === undefined || data.revision === 1,'stale_revision','首个版本应为 1');
    extension = {
      id:extensionId, marketId:market.id, endsAt, stationIds, revision:1,
      history:[{revision:1, at:cmd.at, endsAt, stationIds:[...stationIds], reason}]
    };
    state.extensions[market.id] = extension;
  }
  return result(extension.id,extension);
}

/** 站点提前停办：保留实物和账目，只停止再受理新业务。 */
export function stopStation(state: State, cmd: Command) {
  manager(cmd.actor);
  const data = cmd.data;
  only(data,['stationId','reason']);
  const station = found(state.stations,id(data.stationId,'站点'),'站点');
  check(station.active,'inactive_station','站点已经停办');
  const reason = string(data.reason,'停办依据');
  station.active = false;
  const extension = state.extensions[station.marketId];
  if (extension) {
    extension.stationIds = extension.stationIds.filter(stationId => stationId !== station.id);
    extension.revision += 1;
    extension.history.push({
      revision:extension.revision, at:cmd.at, endsAt:extension.endsAt,
      stationIds:[...extension.stationIds], reason:'站点停办移出延时清单：'+reason
    });
  }
  return result(station.id,{station,reason});
}
