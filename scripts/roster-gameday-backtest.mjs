/**
 * 战绩修正「按交手当天阵容」回测：赛果只修正球队偏差，不再用今天的阵容先验解释以前的比赛。
 *
 *   node scripts/roster-gameday-backtest.mjs     # 纯离线，只读 data/，不改线上
 *
 * 现算法（对照）：m − 主场 ~ N(r主 − r客)，r ~ N(今天先验, σ²/K)。等价写法 r = 今天先验 + d，d ~ N(0, σ²/K)，
 *   而单场信号减去的是「今天」两队的先验差。
 * 新算法：单场信号减去「交手当天」两队的先验差：m − 主场 − (q主 − q客) ~ N(d主 − d客)，评分 = 今天先验 + d。
 *   q = 今天先验 + λ·(当天先验 − 今天先验)；λ=0 即现算法（脚本启动时数值核对）。
 *
 * 预注册（写于首次运行之前）：
 *   · 当天先验两种口径：report = 当天赛前伤病状态下的先验；played = 赛后已知的实际出场名单（分钟仍用赛前预计，
 *     不用实际分钟）。played 只用于更早日期、已打完的比赛；被预测的那一场一律用 report，所以不泄漏。
 *   · 候选：{report, played} × λ {0.5, 1} × K 网格（与 roster-results-backtest 相同），近期加权固定 0.4^(天/60)，共 64 组
 *   · 对照：现算法同一 K 网格，同样留一赛季选 K（公平比较，各自选参）
 *   · 主检验：★（64 组一起按训练季 log loss 选）− 对照，4920 场；按比赛日分块 bootstrap 95% 区间
 *   · 采纳规则：留一赛季区间上界 < 0，且最终留出 2025-26（2022-25 选参）点估计 ≤ 0。否则不采纳
 *   · 2025-26 已被以前的实验反复用过，不是干净留出；通过也只意味着值得影子运行。分族、分阶段、子集只作描述
 * 盘口不参与。
 *
 * 第二轮（写于首轮结果之后、本轮运行之前）：线上可行版 status
 *   评价旧比赛时名单、预计分钟、球员价值都用「今天」的，只把伤病状态换成交手当天 22:00 的官方报告；
 *   某人今天或当天在伤病名单上，轮换概率都按「在名单上」处理；当天没有报告的队·场沿用今天先验（即旧算法）。
 *   λ 固定 1，只选 K；对照与采纳规则同首轮。动机：线上球员价值随本季更新，用当时存下的先验分会与赛果修正重复计分。
 *
 * 补充（看过前两轮结果后加，只检查不变差）：status+late = status，但上午报告里该队未交名单时，改用比赛日傍晚（06:30 北京）那份。
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DATA_DIR, readJsonAuto } from '../server/nbaClient.mjs';
import { computeApm } from '../server/rapm.mjs';
import { labValuesUpto } from '../server/impFallbackLab.mjs';
import { replaySeason, eloStartFor, teamGamesFromStints, leagueCenter, logLoss } from '../server/continuityLab.mjs';
import { expand, score } from '../server/lab.mjs';
import { resultsUpdate, gamePred, RESULTS } from '../server/rosterResults.mjs';
import { matcher, teamStatuses } from '../server/gamedayInjuries.mjs';
import { minutesLab, newRows, impactRow } from '../server/minutesLab.mjs';
import { rotationMinutes, playProbability } from '../server/rotationMinutes.mjs';
import { projectExpectedRotation, rosterRating } from '../server/rosterProjection.mjs';

const HISTORY = path.join(DATA_DIR, 'history');
const P = { k: 20, carryKeep: 0.75, homeAdv: 1.6, restWeight: 1.8 };
const SEASONS = ['2022-23', '2023-24', '2024-25', '2025-26'];
const ALL_SEASONS = ['2021-22', ...SEASONS];
const SD = 12;
const KS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 60, 100];

// ---------------------------------------------------------------- 特征（同 roster-results-backtest 的 batch1 / shrunk）
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const dataset = read(path.join(DATA_DIR, 'backtest.json'));
const players = {}; const lineups = {}; const stints = {};
for (const s of ALL_SEASONS) {
  players[s] = read(path.join(HISTORY, `impact_${s}.json`)).players.map((p) => ({ ...p, season: s }));
  lineups[s] = read(path.join(HISTORY, `lineups_${s}.json`)).rows;
  stints[s] = readJsonAuto(path.join(HISTORY, `stints_${s}.json.gz`));
  assert.ok(stints[s], `缺 stints_${s}`);
}
const apmBySeason = new Map(ALL_SEASONS.map((s) => [s, computeApm(lineups[s], { lambda: 6000 })]));
const lab = minutesLab({ dataset, teams: read(path.join(DATA_DIR, 'teams.json')), players, stints,
  injDir: path.join(HISTORY, 'injury-reports'), allSeasons: ALL_SEASONS });
const injDir = path.join(HISTORY, 'injury-reports');
const injPicks = read(path.join(injDir, 'index.json')).picks_lag15;
const teamMap = new Map(read(path.join(DATA_DIR, 'teams.json')).map((t) => [t.teamId, t]));
const everyone = new Map(); for (const s of ALL_SEASONS) for (const p of players[s]) if (!everyone.has(p.playerId)) everyone.set(p.playerId, { playerId: p.playerId, name: p.name });
const anyone = matcher([...everyone.values()]);
const lateCache = new Map();
/** 比赛日傍晚那份报告里该队的状态（该队未交 / 没有报告 → null） */
function lateStatuses(g, teamId) {
  const name = injPicks[`${g.date}|0630`];
  if (!name) return null;
  if (!lateCache.has(name)) lateCache.set(name, { name, ...read(path.join(injDir, 'json', `${name}.json`)) });
  const r = teamStatuses({ game: { date: g.date, homeId: g.home.teamId, awayId: g.away.teamId }, teamId, reports: [lateCache.get(name)], teams: teamMap, match: (n) => anyone(n, null) });
  return r && new Map(Object.entries(r.statuses).map(([k, v]) => [Number(k), v]));
}
const stats = { noAm: 0, lateFilled: 0, sides: 0, failed: 0, carried: 0, fallback: 0, absShift: 0 };

/** 每场 pr = 赛前先验 [主, 客]；pl = 实际出场名单口径的先验（缺则同 pr） */
const rowsBy = {};
for (const s of SEASONS) {
  const prev = ALL_SEASONS[ALL_SEASONS.indexOf(s) - 1];
  const v = labValuesUpto({ seasons: ALL_SEASONS, players, lineups, apmBySeason, box: null }, prev, { fallback: null });
  const c = leagueCenter(v.minutes, v.shrunk);
  const { rows } = replaySeason(expand(dataset.seasons[s]), eloStartFor(dataset, s, P), P, {
    stints: new Map(Object.entries(stints[s].games)), prevGames: teamGamesFromStints(stints[prev]),
    priorMpg: v.priorMpg, values: new Map([['shrunk', v.shrunk]]), center: new Map([['shrunk', c]]), window: 82,
  });
  const feat = new Map();
  for (const g of lab.buildContexts(s)) for (const side of [g.home, g.away]) {
    stats.sides += 1;
    const rate = (mode) => { try { return rosterRating(projectExpectedRotation(newRows(side, mode, v.shrunk))) - c; } catch { stats.failed += 1; return null; } };
    const listed = (st) => st != null && st !== 'Available';
    const st = side.hasReport ? new Map(side.rows.map((r) => [r.pid, r.status])) : null;
    /** 今天的名单 × 某一天的伤病 → 先验；那天没报告返回 null */
    const on = (day) => {
      if (!day) return null;
      return rosterRating(projectExpectedRotation(side.rows.map((r) => {
        const rm = rotationMinutes({ priorMpg: r.priorMpg, curMpg: r.curMpg, n: r.n, teamGames: side.T, listed: listed(r.status) || listed(day.get(r.pid)) });
        return { ...impactRow(r, v.shrunk), projectedMinutes: rm.minutes, rotation: rm.rotation, availability: playProbability(day.get(r.pid) ?? null) };
      }))) - c;
    };
    const late = st ?? lateStatuses(g, side.teamId);
    if (!st) { stats.noAm += 1; if (late) stats.lateFilled += 1; }
    feat.set(`${g.gameId}|${side.teamId}`, { report: rate('report'), played: rate('oracle'), st, late, on });
  }
  const last = new Map();
  rowsBy[s] = rows.map((r) => {
    const one = (id, t) => {
      const f = feat.get(`${r.gameId}|${id}`);
      let report = f?.report ?? null;
      if (report === null && last.has(id)) { report = last.get(id); stats.carried += 1; }
      if (report === null) { report = t.roster.shrunk ?? t.elo; stats.fallback += 1; }
      last.set(id, report);
      const played = f?.played ?? report;
      stats.absShift += Math.abs(played - report);
      return { report, played, st: f?.st ?? null, late: f?.late ?? null, on: f?.on ?? null };
    };
    return { ...r, season: s, hp: one(r.homeId, r.home), ap: one(r.awayId, r.away) };
  });
}

// ---------------------------------------------------------------- 逐日预测
/** cfg = { K, src: 'report'|'played', lambda }；lambda=0 = 现算法 */
const shiftCache = new Map();
function seasonPreds(rows, cfg) {
  const cur = new Map(); const now = new Map(); const done = []; const out = [];
  for (let i = 0, j; i < rows.length; i = j) {
    const { date } = rows[i];
    for (j = i; j < rows.length && rows[j].date === date; j += 1) {
      now.set(rows[j].homeId, rows[j].hp.report); now.set(rows[j].awayId, rows[j].ap.report);
      for (const [id, sd] of [[rows[j].homeId, rows[j].hp], [rows[j].awayId, rows[j].ap]]) if (sd.on) cur.set(id, { on: sd.on, key: `${rows[j].gameId}|${id}` });
    }
    const zero = new Map([...now.keys()].map((id) => [id, 0]));
    const games = done.map((r) => {
      const q = (id, side) => {
        if (!cfg.src.startsWith('status')) return now.get(id) + cfg.lambda * (side[cfg.src] - now.get(id));
        const c = cur.get(id);
        const day = cfg.src === 'status' ? side.st : side.late;
        if (!c || !day) return now.get(id);
        const k = `${c.key}|${r.gameId}|${day === side.st ? 'am' : 'pm'}`;
        if (!shiftCache.has(k)) shiftCache.set(k, c.on(day));
        return shiftCache.get(k);
      };
      return { homeId: r.homeId, awayId: r.awayId, date: r.date, hca: r.hca,
        margin: r.actual - (q(r.homeId, r.hp) - q(r.awayId, r.ap)) };
    });
    const dev = resultsUpdate(zero, games, cfg.K, { recency: { ...RESULTS.recency, asOf: date }, tol: 1e-6 });
    const rating = (id) => now.get(id) + dev.get(id).rating;
    for (let x = i; x < j; x += 1) {
      const r = rows[x];
      const { margin: pred, p } = gamePred(rating(r.homeId), rating(r.awayId), r.hca, r.restPts, SD);
      out.push({ row: r, p, pred, actual: r.actual, homeWin: r.homeWin });
    }
    for (let x = i; x < j; x += 1) done.push(rows[x]);
  }
  return out;
}

/** λ=0 必须与线上函数直接算的结果一致 */
function checkEquivalence(rows) {
  const K = RESULTS.K; const ps = seasonPreds(rows, { K, src: 'report', lambda: 0 });
  const now = new Map(); const done = []; let max = 0; let n = 0;
  for (let i = 0, j; i < rows.length; i = j) {
    const { date } = rows[i];
    for (j = i; j < rows.length && rows[j].date === date; j += 1) { now.set(rows[j].homeId, rows[j].hp.report); now.set(rows[j].awayId, rows[j].ap.report); }
    const post = resultsUpdate(now, done, K, { recency: { ...RESULTS.recency, asOf: date }, tol: 1e-6 });
    for (let x = i; x < j; x += 1) {
      const r = rows[x];
      max = Math.max(max, Math.abs(ps[x].pred - gamePred(post.get(r.homeId).rating, post.get(r.awayId).rating, r.hca, r.restPts, SD).margin)); n += 1;
    }
    for (let x = i; x < j; x += 1) done.push({ homeId: rows[x].homeId, awayId: rows[x].awayId, margin: rows[x].actual, hca: rows[x].hca, date });
  }
  assert.ok(max < 1e-3, `λ=0 与线上函数不一致：${max}`);
  return { max, n };
}
const eq = checkEquivalence(rowsBy['2025-26']);

const BASE = KS.map((K) => ({ K, src: 'report', lambda: 0 }));
const FAM = {};
for (const src of ['report', 'played']) for (const lambda of [0.5, 1]) FAM[`${src} λ=${lambda}`] = KS.map((K) => ({ K, src, lambda }));
const ALL = Object.values(FAM).flat();
const STATUS = KS.map((K) => ({ K, src: 'status', lambda: 1 }));
const LATE = KS.map((K) => ({ K, src: 'status+late', lambda: 1 }));
const key = (c) => (c.lambda ? `${c.src} λ=${c.lambda} K=${c.K}` : `现算法 K=${c.K}`);
const cache = new Map();
for (const s of SEASONS) for (const c of [...BASE, ...ALL, ...STATUS, ...LATE]) cache.set(`${s}|${key(c)}`, seasonPreds(rowsBy[s], c));
const preds = (s, c) => cache.get(`${s}|${key(c)}`);
const meanLoss = (ps) => ps.reduce((a, x) => a + logLoss(x), 0) / ps.length;
const pick = (train, grid) => grid.map((cfg) => ({ cfg, loss: meanLoss(train.flatMap((s) => preds(s, cfg))) })).reduce((a, b) => (b.loss < a.loss ? b : a));
const heldOut = (held, grid) => {
  const picks = held.map((s) => pick(SEASONS.filter((x) => x !== s), grid).cfg);
  return { picks, sel: held.flatMap((s, i) => preds(s, picks[i])) };
};

/** 按比赛日分块的配对 bootstrap（同一天的预测共用同一张榜，不独立） */
function blockCI(A, B, f, keep = () => true) {
  const days = new Map(); let sum = 0; let n = 0;
  A.forEach((a, i) => {
    if (!keep(a.row)) return;
    const d = days.get(a.row.date) ?? days.set(a.row.date, [0, 0]).get(a.row.date);
    const x = f(a) - f(B[i]); d[0] += x; d[1] += 1; sum += x; n += 1;
  });
  const bl = [...days.values()]; let seed = 7;
  const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const ms = Array.from({ length: 4000 }, () => { let a = 0; let b = 0; for (let k = 0; k < bl.length; k += 1) { const q = bl[Math.floor(rnd() * bl.length)]; a += q[0]; b += q[1]; } return a / b; }).sort((x, y) => x - y);
  return { mean: sum / n, lo: ms[100], hi: ms[3899], n };
}
const fmt = (c, d = 4) => `${c.mean.toFixed(d)} [${c.lo.toFixed(d)}, ${c.hi.toFixed(d)}]`;
const abs = (x) => Math.abs(x.pred - x.actual);

// ---------------------------------------------------------------- 报告
console.log('# 战绩修正「按交手当天阵容」回测\n');
console.log(`λ=0 与线上 resultsUpdate 核对 ${eq.n} 场，预测净胜分最大差 ${eq.max.toExponential(1)}。`);
console.log(`${stats.sides} 个队·场有上下文，计算失败 ${stats.failed}；沿用上次先验 ${stats.carried}，退回旧口径 ${stats.fallback}；played 与 report 先验平均相差 ${(stats.absShift / (2 * SEASONS.reduce((a, s) => a + rowsBy[s].length, 0))).toFixed(2)} 分。\n`);
console.log('## 留一赛季（Δ = 新 − 现算法，< 0 更好）\n');
console.log('| 族 | 各折选中 | log loss | Brier | MAE | Δlog loss [95%] | ΔMAE [95%] |\n|---|---|---:|---:|---:|---|---|');
const base = heldOut(SEASONS, BASE); const star = heldOut(SEASONS, ALL);
const line = (name, r) => { const s = score(r.sel); console.log(`| ${name} | ${r.picks.map(key).join('；')} | ${s.logloss.toFixed(4)} | ${s.brier.toFixed(4)} | ${s.marginMae.toFixed(3)} | ${r === base ? '—' : fmt(blockCI(r.sel, base.sel, logLoss))} | ${r === base ? '—' : fmt(blockCI(r.sel, base.sel, abs), 3)} |`); };
line('现算法', base);
for (const [n, g] of Object.entries(FAM)) line(n, heldOut(SEASONS, g));
line('★ 64 组', star);

console.log('\n## ★ 分组（描述）\n\n| 子集 | 场数 | Δlog loss [95%] |\n|---|---:|---|');
for (const [n, keep] of [...SEASONS.map((s) => [s, (r) => r.season === s]), ['已赛 0–9', (r) => r.teamGp < 10], ['已赛 10–19', (r) => r.teamGp >= 10 && r.teamGp < 20], ['已赛 ≥20', (r) => r.teamGp >= 20]]) {
  const c = blockCI(star.sel, base.sel, logLoss, keep); console.log(`| ${n} | ${c.n} | ${fmt(c)} |`);
}
console.log('\n## 同为线上 K=12（描述，四季合并、样本内）\n\n| 配置 | log loss | Δ vs 现算法 [95%] |\n|---|---:|---|');
const b12 = SEASONS.flatMap((s) => preds(s, BASE.find((c) => c.K === 12)));
console.log(`| 现算法 | ${meanLoss(b12).toFixed(4)} | — |`);
for (const [n, g] of Object.entries(FAM)) { const a = SEASONS.flatMap((s) => preds(s, g.find((c) => c.K === 12))); console.log(`| ${n} | ${meanLoss(a).toFixed(4)} | ${fmt(blockCI(a, b12, logLoss))} |`); }

const hb = heldOut(['2025-26'], BASE); const hs = heldOut(['2025-26'], ALL);
const L = blockCI(star.sel, base.sel, logLoss); const H = blockCI(hs.sel, hb.sel, logLoss);
console.log(`\n## 预注册规则\n\n留一赛季 Δ ${fmt(L)}；最终留出 2025-26（${hs.picks.map(key)} 对 ${hb.picks.map(key)}）Δ ${fmt(H)}。`);
console.log(`规则「留一赛季上界 < 0 且留出点估计 ≤ 0」：${L.hi < 0 && H.mean <= 0 ? '通过 → 值得影子运行' : '不通过 → 不采纳'}`);
console.log(`四季合并选出：${key(pick(SEASONS, ALL).cfg)}（${pick(SEASONS, ALL).loss.toFixed(4)}）；现算法 ${key(pick(SEASONS, BASE).cfg)}（${pick(SEASONS, BASE).loss.toFixed(4)}）`);

// ---------------------------------------------------------------- 第二轮
const st = heldOut(SEASONS, STATUS); const sh = heldOut(['2025-26'], STATUS);
const SL = blockCI(st.sel, base.sel, logLoss); const SH = blockCI(sh.sel, hb.sel, logLoss);
console.log('\n## 第二轮：线上可行版 status（今天的名单 × 当天的伤病）\n\n| 族 | 各折选中 | log loss | Brier | MAE | Δlog loss [95%] | ΔMAE [95%] |\n|---|---|---:|---:|---:|---|---|');
line('现算法', base); line('status', st);
for (const s of SEASONS) console.log(`- ${s}：Δ ${fmt(blockCI(st.sel, base.sel, logLoss, (r) => r.season === s))}`);
for (const K of [10, 12, 15]) { const a = SEASONS.flatMap((s) => preds(s, STATUS.find((c) => c.K === K))); console.log(`- 四季合并 K=${K}：${meanLoss(a).toFixed(4)}，对现算法 K=12 Δ ${fmt(blockCI(a, b12, logLoss))}`); }
console.log(`\n最终留出 Δ ${fmt(SH)}。规则：${SL.hi < 0 && SH.mean <= 0 ? '通过' : '不通过'}；四季合并选 ${key(pick(SEASONS, STATUS).cfg)}`);
console.log(`对首轮 ★：Δ ${fmt(blockCI(st.sel, star.sel, logLoss))}`);
const lt = heldOut(SEASONS, LATE); const hl = heldOut(['2025-26'], LATE);
console.log(`\n### 补充：上午未交名单的用傍晚报告补（${stats.noAm} 个队·场缺，补上 ${stats.lateFilled}）\n\n| 族 | 各折选中 | log loss | Brier | MAE | Δlog loss [95%] | ΔMAE [95%] |\n|---|---|---:|---:|---:|---|---|`);
line('status+late', lt);
console.log(`\n对 status：Δ ${fmt(blockCI(lt.sel, st.sel, logLoss))}；最终留出对现算法 Δ ${fmt(blockCI(hl.sel, hb.sel, logLoss))}`);
{ const a = SEASONS.flatMap((s) => preds(s, LATE.find((c) => c.K === 12))); console.log(`四季合并 K=12（线上）：${meanLoss(a).toFixed(4)}，对现算法 K=12 Δ ${fmt(blockCI(a, b12, logLoss))}`); }
