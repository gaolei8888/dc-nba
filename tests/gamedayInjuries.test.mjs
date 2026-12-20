import test from 'node:test';
import assert from 'node:assert/strict';
import { resultsUpdate } from '../server/rosterResults.mjs';
import { liveRosterRankings } from '../server/liveRosterRankings.mjs';
import { matcher, slotsFor, teamStatuses } from '../server/gamedayInjuries.mjs';
import { sosStore, LEGACY, NOW } from './fixtures/boardSosStore.mjs';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≠ ${b}`);
const P = new Map([[1, 2], [2, 8], [3, -10]]);
const G = { homeId: 1, awayId: 2, margin: 5, hca: 1.6 };
const rate = (extra) => resultsUpdate(P, [{ ...G, ...extra }], 12);

test('当天先验 = 今天先验：与原公式完全相同', () => {
  assert.deepEqual(rate({ dayHome: 2, dayAway: 8 }), rate({}));
});

test('对手当天缺主力：赢他少加分；自己当天缺主力：同样的结果多加分', () => {
  assert.ok(rate({ dayHome: 2, dayAway: 3 }).get(1).rating < rate({}).get(1).rating);
  assert.ok(rate({ dayHome: -2, dayAway: 8 }).get(1).rating > rate({}).get(1).rating);
});

test('单场：偏差的解析解，且仍满足 total = (K·先验 + n·adj)/(K + n)', () => {
  const K = 12; const r = rate({ dayHome: 0, dayAway: 3 });
  // 信号 s = 5 − 1.6 − (0 − 3) = 6.4；d主 = s/(K+2)，d客 = −d主
  close(r.get(1).rating, 2 + 6.4 / (K + 2));
  close(r.get(2).rating, 8 - 6.4 / (K + 2));
  for (const id of [1, 2]) close(r.get(id).rating, (K * P.get(id) + r.get(id).adjResult) / (K + 1));
  close(r.get(1).oppRating, 3 - 6.4 / (K + 2)); // 对手强度 = 当天先验 + 偏差
});

/** 带 gameId 与当天伤病的小联盟；day(gameId, teamId) → statuses | null */
function league(day, injured = [{ teamId: 1, playerId: 100, status: 'out' }]) {
  const s = sosStore(); s.meta.targetSeason = '2026-27'; s.injuries.players = injured;
  s.schedule.games.forEach((g, i) => { g.gameId = `g${i}`; });
  if (day) {
    const games = {};
    for (const g of s.schedule.games) for (const t of [g.homeId, g.awayId]) {
      const st = day(g.gameId, t); if (st) (games[g.gameId] ??= {})[t] = { report: 'x', statuses: st };
    }
    s.gamedayInjuries = { season: '2026-27', games };
  }
  return s;
}
const board = (s, opt = {}) => new Map(liveRosterRankings(s, LEGACY, { now: NOW, ...opt }).map((r) => [r.teamId, r]));
const totals = (b) => [1, 2, 3, 4].map((t) => b.get(t).total);

test('没有数据、赛季不符、gameday=false：都是原算法', () => {
  const base = totals(board(league(null)));
  const other = league(() => ({})); other.gamedayInjuries.season = '2025-26';
  assert.deepEqual(totals(board(other)), base);
  assert.deepEqual(totals(board(league(() => ({})), { gameday: false })), base);
  assert.equal(board(league(null)).get(1).rosterProjection.results.gamedayCoverage, undefined);
});

test('今天才受伤：旧比赛是健康时打的，伤病代价全额计入今天的评分', () => {
  const healthyDay = () => ({});
  const hurt = board(league(healthyDay)); const fit = board(league(healthyDay, []));
  const prior = hurt.get(1).priorTotal - fit.get(1).priorTotal;
  assert.ok(prior < -0.5);
  close(hurt.get(1).total - fit.get(1).total, prior, 0.021);
  close(hurt.get(1).resultsAdj, fit.get(1).resultsAdj, 0.021); // 对旧比赛的评价不变
  assert.equal(hurt.get(1).rosterProjection.results.gamedayCoverage, 1);
});

test('手动缺阵不改写旧比赛：别的队分数不动', () => {
  const s = league(() => ({}));
  const a = board(s); const b = board(s, { out: { 2: [200] } });
  for (const t of [1, 3, 4]) close(a.get(t).total, b.get(t).total, 0.021);
  assert.ok(b.get(2).total < a.get(2).total);
});

test('部分场次缺报告：仍能算出全部球队，覆盖率如实报告，联盟均值为 0', () => {
  const b = board(league((g) => (g === 'g0' ? {} : null)));
  close(totals(b).reduce((x, v) => x + v, 0), 0, 0.03);
  assert.equal(b.get(1).rosterProjection.results.gamedayCoverage, 0.17);
});

const teams = new Map([[1, { abbr: 'AAA', full: 'Team A' }], [2, { abbr: 'BBB', full: 'Team B' }]]);
const game = { date: '2026-11-10', homeId: 1, awayId: 2 };
const row = (team, player, status, gameDate = '2026-11-10') => ({ gameDate, matchup: 'BBB@AAA', team, player, status });
const players = [{ playerId: 11, teamId: 1, name: 'Jo Smith' }, { playerId: 21, teamId: 2, name: 'Al Jones' }];
const match = matcher(players);

test('报告解析：只取该队该日；没人上榜 = 空表；未交名单 → 看下一份；都没有 → null', () => {
  const am = { name: 'am', rows: [row('Team B', 'Jones, Al', 'Out'), row('Team A', 'Smith, Jo', 'Out', '2026-11-11')], notSubmitted: [] };
  const get = (teamId, reports) => teamStatuses({ game, teamId, reports, teams, match });
  assert.deepEqual(get(2, [am]), { report: 'am', statuses: { 21: 'Out' } });
  assert.deepEqual(get(1, [am]), { report: 'am', statuses: {} });
  const ns = { name: 'ns', rows: am.rows, notSubmitted: [row('Team A')] };
  assert.equal(get(1, [ns]), null);
  assert.deepEqual(get(1, [ns, { name: 'pm', rows: [row('Team A', 'Smith, Jo', 'Questionable')], notSubmitted: [] }]),
    { report: 'pm', statuses: { 11: 'Questionable' } });
  assert.equal(get(1, [{ name: 'x', rows: [], notSubmitted: [] }]), null);
});

test('报告时点优先级：当天上午 → 前一天傍晚 → 当天傍晚', () => {
  assert.deepEqual(slotsFor('2026-11-01'), [['2026-11-01', '22'], ['2026-10-31', '0630'], ['2026-11-01', '0630']]);
});
