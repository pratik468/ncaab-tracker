'use strict';
/* Run: node tests/run-tests.js [path-to-saved-espn-scoreboard.json] */
const assert = require('assert');
const fs = require('fs');
const app = require('../app.js');

// possessions: halftime example 32 FGA, 10 FTA, 6 ORB, 5 TOV = 35.4 -> pace 70.8
assert.strictEqual(Math.round(app.possessions(32, 10, 6, 5) * 10) / 10, 35.4);
assert.deepStrictEqual(app.gameMinutes(1, '0:00'), { elapsed: 20, remaining: 20 });
assert.deepStrictEqual(app.gameMinutes(2, '3:39'), { elapsed: 36.35, remaining: 3.65 });

// play classification
assert.strictEqual(app.classifyPlay({ type: { text: 'Jump Shot' }, text: 'X made Jump Shot.' }), 'fga');
assert.strictEqual(app.classifyPlay({ type: { text: 'Free Throw - 1 of 2' }, text: '' }), 'fta');
assert.strictEqual(app.classifyPlay({ type: { text: 'Offensive Rebound' }, text: '' }), 'orb');
assert.strictEqual(app.classifyPlay({ type: { text: 'Turnover' }, text: '' }), 'tov');
assert.strictEqual(app.classifyPlay({ type: { text: 'Defensive Rebound' }, text: '' }), null);

// recent window: 3 min before 36:00 elapsed, home outscores away 8-3
const plays = [
  { period: { number: 2 }, clock: { displayValue: '7:30' }, homeScore: 60, awayScore: 55, type: { text: 'Jump Shot' }, team: { id: 'H' } },
  { period: { number: 2 }, clock: { displayValue: '6:30' }, homeScore: 62, awayScore: 55, type: { text: 'Layup Shot' }, team: { id: 'H' } },
  { period: { number: 2 }, clock: { displayValue: '6:00' }, homeScore: 62, awayScore: 58, type: { text: 'Three Point Jumper' }, team: { id: 'A' } },
  { period: { number: 2 }, clock: { displayValue: '5:00' }, homeScore: 65, awayScore: 58, type: { text: 'Three Point Jumper' }, team: { id: 'H' } },
  { period: { number: 2 }, clock: { displayValue: '4:30' }, homeScore: 68, awayScore: 58, type: { text: 'Jump Shot' }, team: { id: 'H' } }
];
const rw = app.recentWindow(plays, 36, 3, 'H', 'A', 68, 58);
assert.strictEqual(rw.pts, 11); // 8 home + 3 away since 33:00 elapsed
assert.strictEqual(rw.marginDelta, 5);
assert.ok(rw.pace > 0);

// projections + stale guard
assert.ok(app.projectTotal(70, 20, 20, 70, 140) > 130 && app.projectTotal(70, 20, 20, 70, 140) < 150);
assert.strictEqual(app.projectMargin(10, 40, 0, -5.5), 10);
assert.strictEqual(app.isStale(156.5, 156.5, -17.5, -5.5, 140, 25.6), true); // UNC case
assert.strictEqual(app.isStale(150.5, 156.5, -17.5, -5.5, 140, 25.6), false);

// box score parsing
const box = app.parseBoxTeam([
  { name: 'fieldGoalsMade-fieldGoalsAttempted', displayValue: '25-60' },
  { name: 'freeThrowsMade-freeThrowsAttempted', displayValue: '10-14' },
  { name: 'offensiveRebounds', displayValue: '9' },
  { name: 'turnovers', displayValue: '12' }
]);
assert.deepStrictEqual([box.fga, box.fta, box.orb, box.tov], [60, 14, 9, 12]);

// optional: parse a saved real ESPN scoreboard payload
if (process.argv[2]) {
  const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const games = app.parseScoreboard(data);
  assert.ok(games.length > 0, 'no games parsed');
  const withOdds = games.filter(g => g.odds);
  console.log('saved payload: ' + games.length + ' games, ' + withOdds.length + ' with odds; sample: ' +
    games[0].away.name + ' at ' + games[0].home.name);
}
console.log('All tests passed.');
