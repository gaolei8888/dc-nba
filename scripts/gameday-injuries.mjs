/**
 * 补齐本季已完赛比赛的「交手当天」官方伤病状态 → data/gameday-injuries.json（格式见 server/gamedayInjuries.mjs）。
 *
 *   node scripts/gameday-injuries.mjs
 *
 * 增量：两队都有记录的比赛不再请求；解析过的报告缓存在 data/history/gameday-reports/。每场最多重试 MAX_TRIES 次运行。
 * 每天正常只有 1–2 个请求，首次补全季约 2 个月 × 1–2 个。走 politeFetch（间隔、上限、熔断），一被拦就停，已得到的照常写盘。
 * 需要 pdftotext。任何失败都不影响榜单：缺的比赛沿用今天的阵容分。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, readJson, writeJson } from '../server/nbaClient.mjs';
import { asPdf, injuryClient, pdfText } from '../server/injuryFetch.mjs';
import { REPORT_BASE, candidates, decisionInstant, isS3Missing, parseReportText } from '../server/injuryReport.mjs';
import { matcher, slotsFor, teamStatuses } from '../server/gamedayInjuries.mjs';

const FILE = 'gameday-injuries.json';
const MAX_TRIES = 3;
const LAG_MIN = 15;
const CACHE = path.join(DATA_DIR, 'history/gameday-reports');
fs.mkdirSync(CACHE, { recursive: true });

const meta = readJson('meta.json'); const players = readJson('players.json');
const teams = new Map(readJson('teams.json').map((t) => [t.teamId, t]));
const old = readJson(FILE);
const out = old?.season === meta.targetSeason ? old : { season: meta.targetSeason, games: {}, tried: {} };
const match = matcher(players);
const http = injuryClient({ maxPerRun: 250, maxPerDay: 400, statePath: path.join(CACHE, 'fetch-state.json') });

let blocked = null; let requests = 0;
const picked = new Map(); // 'date|slot' → 报告 | null
async function report(date, slot) {
  const key = `${date}|${slot}`;
  if (picked.has(key)) return picked.get(key);
  let hit = null;
  for (const c of candidates(decisionInstant(date, slot) - LAG_MIN * 60000, 'minute', 12)) {
    const file = path.join(CACHE, `${c.name}.json`);
    if (fs.existsSync(file)) { hit = { name: c.name, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; break; }
    if (blocked) return null;
    let bytes;
    try { requests += 1; bytes = await http.get(`${REPORT_BASE}${c.name}.pdf`, { notFoundOk: isS3Missing, parse: asPdf }); } catch (e) { blocked = e.message; return null; }
    if (!bytes) continue;
    const parsed = parseReportText(pdfText(bytes));
    if (!parsed.rows.length && !parsed.notSubmitted.length) throw new Error(`报告 ${c.name} 解析不出任何行`);
    fs.writeFileSync(file, JSON.stringify(parsed));
    hit = { name: c.name, ...parsed }; break;
  }
  picked.set(key, hit);
  return hit;
}

const done = readJson('schedule.json').games.filter((g) => g.type === 'regular' && Number.isFinite(g.homeScore) && Number.isFinite(g.awayScore));
try {
  for (const g of done) {
    const have = out.games[g.gameId] ?? {};
    const need = [g.homeId, g.awayId].filter((t) => !have[t]);
    if (!need.length || (out.tried[g.gameId] ?? 0) >= MAX_TRIES) continue;
    const reports = [];
    for (const [date, slot] of slotsFor(g.date)) {
      const r = await report(date, slot);
      if (r) reports.push(r);
      for (const t of need) if (!have[t]) { const s = teamStatuses({ game: g, teamId: t, reports, teams, match }); if (s) have[t] = s; }
      if (need.every((t) => have[t])) break;
    }
    if (Object.keys(have).length) out.games[g.gameId] = have;
    if (!need.every((t) => have[t]) && !blocked) out.tried[g.gameId] = (out.tried[g.gameId] ?? 0) + 1;
  }
} catch (e) { blocked ??= e.message; }
out.updatedAt = new Date().toISOString();
// 首次补全就中断：不写半截文件，免得推送时盖掉线上更全的那份（已解析的报告有缓存，下次接着补）
if (!blocked || old?.season === meta.targetSeason) writeJson(FILE, out);
const full = done.filter((g) => out.games[g.gameId]?.[g.homeId] && out.games[g.gameId]?.[g.awayId]).length;
console.log(`当天伤病：已完赛 ${done.length} 场，两队齐全 ${full} 场；请求 ${requests} 次${blocked ? `；提前停止：${String(blocked).slice(0, 160)}` : ''}`);
if (blocked) process.exitCode = 1;
