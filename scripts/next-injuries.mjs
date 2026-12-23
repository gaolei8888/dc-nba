/**
 * 各队「下一场」的 NBA 官方伤病名单 → data/next-injuries.json（格式与用法见 server/staleInjuries.mjs）。
 *
 *   node scripts/next-injuries.mjs
 *
 * 只取最新的一份官方报告（每 15 分钟一份，从现在往回找，最多 MAX_BACK 个文件名）。
 * 报告里有某队的下一场、且该队已经交了名单，才写这个队；没交（NOT YET SUBMITTED）或下一场不在报告里的队不写，
 * 榜单对它们照用 ESPN。抓不到就不写文件、退出码 1：旧文件里的条目只要还对得上下一场就照用，对不上自然失效。
 * 走 politeFetch（间隔、上限、熔断）。需要 pdftotext。
 */
import { readJson, writeJson } from '../server/nbaClient.mjs';
import { asPdf, injuryClient, pdfText } from '../server/injuryFetch.mjs';
import { REPORT_BASE, candidates, isS3Missing, parseReportText } from '../server/injuryReport.mjs';
import { matcher, teamStatuses } from '../server/gamedayInjuries.mjs';
import { nextGames } from '../server/staleInjuries.mjs';

const FILE = 'next-injuries.json';
const MAX_BACK = 8;   // 2 小时内的报告
const now = new Date();

const players = readJson('players.json');
const teamList = readJson('teams.json');
const teams = new Map(teamList.map((t) => [t.teamId, t]));
const games = readJson('schedule.json').games;
const http = injuryClient({ maxPerRun: MAX_BACK + 2, maxPerDay: 200 });

let hit = null; let requests = 0; let error = null;
try {
  for (const c of candidates(now.getTime(), 'minute', MAX_BACK)) {
    requests += 1;
    const bytes = await http.get(`${REPORT_BASE}${c.name}.pdf`, { notFoundOk: isS3Missing, parse: asPdf });
    if (!bytes) continue;
    const parsed = parseReportText(pdfText(bytes));
    if (!parsed.rows.length && !parsed.notSubmitted.length) throw new Error(`报告 ${c.name} 解析不出任何行`);
    hit = { name: c.name, ...parsed };
    break;
  }
} catch (e) { error = e.message; }

if (!hit) {
  console.log(`官方伤病（下一场）：没拿到报告；请求 ${requests} 次${error ? `；${error.slice(0, 160)}` : ''}`);
  process.exit(1);
}

const match = matcher(players);
const next = nextGames(games, now);
const out = { fetchedAt: now.toISOString(), report: hit.name, asOf: hit.asOf, teams: {} };
for (const t of teamList) {
  const g = next.get(t.teamId);
  if (!g) continue;
  const s = teamStatuses({ game: g, teamId: t.teamId, reports: [hit], teams, match });
  if (s) out.teams[t.teamId] = { gameId: g.gameId, date: g.date, statuses: s.statuses };
}
// 认不出的名字（通常是不在我们名单上的双向合同 / 新签球员）不影响阵容分，只记数
const byFull = new Map(teamList.map((t) => [t.full, t.teamId]));
const unmatched = hit.rows.filter((r) => !match(r.player, byFull.get(r.team))).map((r) => `${r.team}: ${r.player}`);
out.unmatched = unmatched;
writeJson(FILE, out);
const n = Object.keys(out.teams).length;
console.log(`官方伤病（下一场）：报告 ${hit.name}，${n}/30 队已交名单；认不出 ${unmatched.length} 人；请求 ${requests} 次`);
