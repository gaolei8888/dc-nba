/**
 * 赛程强度测试用的 4 队小联盟（tests/boardSos.test.mjs）。
 * 1–3 队互相打了 6 场常规赛；另有一场杯赛决赛（不计战绩、模型不用）和一场季前赛；4 队一场没打。
 * board-sos-baseline.json 是加赛程强度之前的代码在这份数据上的输出，用来证明分数与名次不变。
 */
const N = 12;
const IMP = { 1: 1.5, 2: 0.5, 3: -0.5, 4: 0 };
const game = (date, homeId, awayId, homeScore, awayScore, extra = {}) => ({
  type: 'regular', date, neutral: false, homeId, awayId, homeScore, awayScore, ...extra,
});

export const GAMES = [
  game('2026-10-21', 2, 1, 110, 100), // 2 胜
  game('2026-10-23', 1, 3, 105, 100), // 1 胜
  game('2026-10-25', 3, 2, 102, 100), // 3 胜
  game('2026-10-27', 2, 3, 108, 100), // 2 胜
  game('2026-10-29', 3, 2, 99, 90), // 3 胜
  game('2026-10-31', 1, 2, 100, 95), // 1 胜
  game('2026-11-01', 1, 2, 140, 80, { type: 'cupFinal', neutral: true }), // 杯赛决赛：不计
  game('2026-10-10', 4, 1, 150, 70, { type: 'preseason' }), // 季前赛：不计
  game('2026-11-08', 4, 3, null, null), // 未开赛
];

export const NOW = new Date('2026-11-02T16:00:00Z');

export function sosStore() {
  return {
    meta: { leagueAvg: { pace: 100 }, fetchedAt: '2026-11-02T15:00:00Z' },
    teams: [1, 2, 3, 4].map((teamId) => ({ teamId, adv: { pace: 100 } })),
    players: [1, 2, 3, 4].flatMap((teamId) => Array.from({ length: N }, (_, i) => ({
      playerId: teamId * 100 + i, teamId, onRoster: true, name: `Player ${teamId}-${i}`,
      gp: 60, min: 20, impact: IMP[teamId] + (i === 0 ? 3 : 0),
      cur: { gp: 3, min: 30 - i, impact: IMP[teamId] + (i === 0 ? 3 : 0) },
    }))),
    // 1 队头号球员报 out：reported 与 healthy 两种模式的分数不同
    injuries: { fetchedAt: '2026-11-02T15:00:00Z', players: [{ teamId: 1, playerId: 100, status: 'out' }] },
    schedule: { games: structuredClone(GAMES) },
  };
}

export const LEGACY = [1, 2, 3, 4].map((teamId, i) => ({
  teamId, elo: 1500 + 10 * i, total: 2 - i, rank: i + 1, turnoverAdj: 0, record: `${i}-0`,
}));

export const MODES = [
  ['reported', {}], ['healthy', {}], ['reported', { 2: [200] }],
];
