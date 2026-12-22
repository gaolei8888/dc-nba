/**
 * ESPN 伤病名单里「上一场留下来的」缺阵条目。
 *
 * ESPN 的条目针对某一场比赛：球员轮休或短伤缺一场，条目登记在赛前，回归日写成下一场比赛日。
 * 比赛打完后，条目一直挂到下一场的报告出来为止，这期间榜单会把他当成下一场也缺阵。
 * 2026-12-22：马刺文班亚马 21 日轮休（Rest，回归日 23 日），实力分被全额扣掉，马刺从第 1 掉到第 7；
 * 全联盟同时有 35 条这样的条目。
 *
 * 判定（同时满足）：状态是 out；登记之后本队已经打完一场（开赛 3.5 小时后算打完）；回归日不晚于本队下一场的比赛日。
 * 这种条目只说明上一场缺阵，下一场是否出战还不知道：
 *   轮休（type = Rest）→ Probable；其他 → dayToDay（与「出战成疑」同一出场概率）。
 * 长期伤（回归日在下一场之后）、登记后还没打过比赛的条目、没有回归日的条目，一律照旧。
 */
/** 开赛后多久算打完（NBA 一场约 2.5 小时） */
const FINISHED_MS = 3.5 * 3600e3;

export function staleOutStatus(entry, games, now = new Date()) {
  if (entry?.status !== 'out' || !entry.since || !entry.returnDate) return null;
  const since = Date.parse(entry.since);
  const t = now.getTime();
  if (!Number.isFinite(since)) return null;
  const mine = games.filter((g) => g.homeId === entry.teamId || g.awayId === entry.teamId)
    .map((g) => ({ date: g.date, start: Date.parse(g.dateTimeUtc) }))
    .filter((g) => Number.isFinite(g.start));
  const playedSince = mine.some((g) => g.start > since && g.start + FINISHED_MS <= t);
  if (!playedSince) return null;
  const next = mine.filter((g) => g.start > t).sort((a, b) => a.start - b.start)[0];
  if (!next || entry.returnDate > next.date) return null;
  return /^rest$/i.test(entry.type ?? '') ? 'Probable' : 'dayToDay';
}

/** playerId → 榜单用的状态（旧条目已降级）；返回 { status: Map, downgraded: [...] } */
export function boardInjuryStatuses(players, games, now = new Date()) {
  const status = new Map();
  const downgraded = [];
  for (const p of players ?? []) {
    const s = staleOutStatus(p, games ?? [], now);
    if (s) downgraded.push({ playerId: p.playerId, teamId: p.teamId, name: p.name, from: p.status, to: s, type: p.type, returnDate: p.returnDate });
    status.set(p.playerId, s ?? p.status);
  }
  return { status, downgraded };
}
