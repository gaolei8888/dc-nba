/**
 * 已完赛比赛「交手当天」的官方伤病状态（data/gameday-injuries.json）：战绩修正评价旧比赛时用当天的伤病，不用今天的
 * （server/liveRosterRankings.mjs；回测见 docs/roster-gameday-verdict.md）。纯函数，不发请求；抓取在 scripts/gameday-injuries.mjs。
 *
 * 文件：{ season, updatedAt, games: { gameId: { teamId: { report, statuses: { playerId: 状态 } } } }, tried: { gameId: 次数 } }
 * 时点与回测相同：比赛日北京 22:00 之前 15 分钟能看到的最新一份；某队那份还没交，就用前一天傍晚（北京当天 06:30）那份。
 * 还没有，就用比赛日傍晚（北京次日 06:30）那份——比赛已经打完，用晚一点的报告不泄漏。三份都没有该队 → 不写这个队，榜单对它沿用今天的阵容分。
 */
import { matchName, nameIndex } from './injuryLab.mjs';

const prevDay = (d) => new Date(Date.parse(`${d}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

/** 一场比赛要看的三个时点，按优先级 */
export const slotsFor = (date) => [[date, '22'], [prevDay(date), '0630'], [date, '0630']];

/**
 * 一支球队某场的状态。reports：按优先级排好的 [{ name, rows, notSubmitted }]。
 * 报告里有这场、且该队没标「未交名单」才算数（该队没有人上榜 = 全员健康，返回空表）；否则 null。
 */
export function teamStatuses({ game, teamId, reports, teams, match }) {
  const team = teams.get(teamId); const opp = teams.get(game.homeId === teamId ? game.awayId : game.homeId);
  for (const r of reports) {
    const here = (x) => x.gameDate === game.date && x.matchup && [team.abbr, opp.abbr].every((a) => x.matchup.split('@').includes(a));
    if (![...r.rows, ...r.notSubmitted].some(here)) continue;
    if (r.notSubmitted.some((x) => here(x) && x.team === team.full)) continue;
    const statuses = {};
    for (const row of r.rows) {
      if (!here(row) || row.team !== team.full) continue;
      const id = match(row.player, teamId);
      if (id) statuses[id] = row.status;
    }
    return { report: r.name, statuses };
  }
  return null;
}

/** 球员名 → playerId（先在该队现役名单里找，再全联盟；重名认不出就跳过） */
export function matcher(players) {
  const idx = nameIndex(players.map((p) => ({ id: p.playerId, name: p.name })));
  const names = new Map(players.map((p) => [p.playerId, p.name]));
  const roster = new Map();
  for (const p of players) (roster.get(p.teamId) ?? roster.set(p.teamId, new Set()).get(p.teamId)).add(p.playerId);
  return (name, teamId) => matchName(name, idx, roster.get(teamId) ?? new Set(), (i) => names.get(i));
}
