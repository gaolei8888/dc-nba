import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { liveRosterRankings, seasonResults, opponentWinPct } from '../server/liveRosterRankings.mjs';
import { resultsUpdate } from '../server/rosterResults.mjs';
import { ranksBy } from '../web/src/lib/rank.js';
import { sosStore, LEGACY, NOW, MODES } from './fixtures/boardSosStore.mjs';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≠ ${b}`);
const byId = (rows) => new Map(rows.map((r) => [r.teamId, r]));
const run = (availability = 'reported', out = {}) => liveRosterRankings(sosStore(), LEGACY, { availability, out, now: NOW });

test('赛程强度只是新增字段：去掉 sos 后与加字段前的输出逐字节相同（三种模式）', () => {
  const baseline = fs.readFileSync(new URL('./fixtures/board-sos-baseline.json', import.meta.url), 'utf8');
  const now = MODES.map(([availability, out]) => run(availability, out).map(({ sos, ...row }) => {
    assert.ok(sos, 'every row carries sos');
    return row;
  }));
  assert.equal(`${JSON.stringify(now)}\n`, baseline);
});

test('对手胜率：每场取对手除去与本队交手后的胜率，按场平均；杯赛决赛与季前赛不计', () => {
  const owp = opponentWinPct(seasonResults(sosStore()));
  // 2 队除去对 1 队：1 胜 2 负；3 队除去对 1 队：2 胜 1 负。1 队打 2 队两场、3 队一场
  close(owp.get(1), (1 / 3 + 1 / 3 + 2 / 3) / 3);
  // 1 队除去对 2 队：1 胜 0 负；3 队除去对 2 队：0 胜 1 负。2 队打 1 队两场、3 队三场
  close(owp.get(2), (1 + 1 + 0 + 0 + 0) / 5);
  close(owp.get(3), (0.5 + 0.5 * 3) / 4);
  assert.equal(owp.get(4), undefined, '没打过比赛的队不在表里');
  // 不排除对本队的比赛时 1 队会是 (2/5·2 + 2/4)/3 ≈ .433——确认确实排除了
  assert.notEqual(Math.round(owp.get(1) * 1000), 433);
});

test('对手胜率：对手除了本队没打过别人，那场不计；全不可计时为 null', () => {
  const owp = opponentWinPct([{ homeId: 1, awayId: 2, margin: 5 }, { homeId: 2, awayId: 1, margin: 3 }]);
  assert.equal(owp.get(1), null);
  assert.equal(owp.get(2), null);
});

test('对手强度 = 战绩修正里对手后验强度的近期加权平均（adjResult 的对手部分）', () => {
  const s = sosStore();
  const games = seasonResults(s);
  const priors = new Map([[1, 3], [2, 1], [3, -2], [4, -2]]);
  const recency = { ratio: 0.4, days: 60, asOf: '2026-11-02' };
  const post = resultsUpdate(priors, games, 12, { recency });
  const w = (d) => 0.4 ** ((Date.parse('2026-11-02') - Date.parse(d)) / 864e5 / 60);
  for (const id of [1, 2, 3]) {
    const mine = games.filter((g) => g.homeId === id || g.awayId === id);
    const W = mine.reduce((a, g) => a + w(g.date), 0);
    const opp = mine.reduce((a, g) => a + w(g.date) * post.get(g.homeId === id ? g.awayId : g.homeId).rating, 0) / W;
    const margin = mine.reduce((a, g) => a + w(g.date) * (g.homeId === id ? g.margin - g.hca : g.hca - g.margin), 0) / W;
    close(post.get(id).oppRating, opp, 1e-6);
    close(post.get(id).adjResult - post.get(id).oppRating, margin, 1e-6);
  }
  assert.equal(post.get(4).oppRating, null, '没打过比赛 → null');
});

test('榜单行带 sos：对手强度用同一张后验榜，0 场为 null；对手胜率与可用性模式无关', () => {
  const reported = byId(run('reported'));
  const healthy = byId(run('healthy'));
  for (const id of [1, 2, 3]) {
    const r = reported.get(id);
    assert.ok(Number.isFinite(r.sos.oppRating));
    assert.equal(r.sos.oppWinPct, healthy.get(id).sos.oppWinPct);
    assert.equal(r.sos.oppRating, Math.round(r.sos.oppRating * 100) / 100);
  }
  assert.deepEqual(reported.get(4).sos, { oppRating: null, oppWinPct: null });
  assert.equal(reported.get(1).sos.oppWinPct, 0.444);
  assert.equal(reported.get(2).sos.oppWinPct, 0.4);
  assert.equal(reported.get(3).sos.oppWinPct, 0.5);
  // 伤病改变 1 队强度 → 对手强度随模式变（2、3 队都打过 1 队）
  assert.notEqual(reported.get(2).sos.oppRating, healthy.get(2).sos.oppRating);
  // 1 队打了 2、3 队，近期加权平均落在两队后验强度之间
  const [lo, hi] = [reported.get(2).total, reported.get(3).total].sort((a, b) => a - b);
  assert.ok(reported.get(1).sos.oppRating > lo - 0.01 && reported.get(1).sos.oppRating < hi + 0.01);
});

test('先验算不出来的队：对手强度 null（与它的比赛模型也不用），对手胜率照算', () => {
  const s = sosStore(); s.teams.find((t) => t.teamId === 3).adv.pace = 0;
  const rows = byId(liveRosterRankings(s, LEGACY, { now: NOW }));
  assert.equal(rows.get(3).total, null);
  assert.equal(rows.get(3).sos.oppRating, null);
  assert.equal(rows.get(3).sos.oppWinPct, 0.5);
  // 1 队与 3 队那场不进战绩修正，对手强度只剩 2 队
  assert.equal(rows.get(1).sos.oppRating, rows.get(2).total);
});

test('ranksBy：数值大者第 1，并列同名次，缺值为 null', () => {
  const rows = [{ id: 'a', v: 0.5 }, { id: 'b', v: null }, { id: 'c', v: 0.6 }, { id: 'd', v: 0.5 }, { id: 'e', v: 0.1 }];
  const r = ranksBy(rows, (x) => x.v, (x) => x.id);
  assert.deepEqual(['a', 'b', 'c', 'd', 'e'].map((k) => r.get(k) ?? null), [2, null, 1, 2, 4]);
});
