import test from 'node:test';
import assert from 'node:assert/strict';
import { staleOutStatus, boardInjuryStatuses } from '../server/staleInjuries.mjs';

const SAS = 1610612759;
// 21 日主场打雄鹿（美东 19:00 = 22 日 00:00Z），下一场 23 日客场打篮网
const games = [
  { homeId: SAS, awayId: 1, date: '2026-12-21', dateTimeUtc: '2026-12-22T00:00:00Z' },
  { homeId: 2, awayId: SAS, date: '2026-12-23', dateTimeUtc: '2026-12-24T00:30:00Z' },
];
const now = new Date('2026-12-22T07:00:00Z');
const entry = (over) => ({ playerId: 1, teamId: SAS, status: 'out', type: 'Rest', returnDate: '2026-12-23', since: '2026-12-21T18:00Z', ...over });

test('上一场的轮休条目 → Probable', () => {
  assert.equal(staleOutStatus(entry(), games, now), 'Probable');
});

test('上一场的短伤条目（回归日 = 下一场）→ dayToDay', () => {
  assert.equal(staleOutStatus(entry({ type: 'Hip' }), games, now), 'dayToDay');
});

test('长期伤（回归日在下一场之后）照旧', () => {
  assert.equal(staleOutStatus(entry({ type: 'Hamstring', returnDate: '2027-01-06', since: '2026-12-14T17:28Z' }), games, now), null);
});

test('登记后还没打完比赛：照旧（赛前或比赛进行中）', () => {
  assert.equal(staleOutStatus(entry(), games, new Date('2026-12-21T23:00:00Z')), null);
  assert.equal(staleOutStatus(entry(), games, new Date('2026-12-22T02:00:00Z')), null);
});

test('赛后新登记的条目（登记时间晚于上一场开赛）照旧', () => {
  assert.equal(staleOutStatus(entry({ since: '2026-12-22T05:00Z' }), games, now), null);
});

test('非 out、没有回归日、没有下一场：照旧', () => {
  assert.equal(staleOutStatus(entry({ status: 'dayToDay' }), games, now), null);
  assert.equal(staleOutStatus(entry({ returnDate: null }), games, now), null);
  assert.equal(staleOutStatus(entry(), games.slice(0, 1), now), null);
});

test('boardInjuryStatuses：只改旧条目，并列出被降级的人', () => {
  const players = [entry(), entry({ playerId: 2, type: 'Hamstring', returnDate: '2027-01-06', since: '2026-12-14T17:28Z' })];
  const { status, downgraded } = boardInjuryStatuses(players, games, now);
  assert.equal(status.get(1), 'Probable');
  assert.equal(status.get(2), 'out');
  assert.deepEqual(downgraded.map((d) => [d.playerId, d.from, d.to]), [[1, 'out', 'Probable']]);
});
