import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { analyze } from '../src/analyze.js';
import { compareVersions, parseLocations, parseMigration } from '../src/migrations.js';

// test/flyway/recorded.tsv holds answers given by Flyway itself (see AskFlyway.java). CI asks
// several Flyway releases again and fails when an answer changes.
const recorded = readFileSync(new URL('flyway/recorded.tsv', import.meta.url), 'utf8')
  .trimEnd()
  .split('\n')
  .map((line) => line.split('\t'));

const oneHistory = parseLocations('db/migration');
const paths = (names) => names.split(' ').map((name) => `db/migration/${name}`);

function versions(names) {
  const found = names
    .split(' ')
    .map((name) => parseMigration(name)?.version)
    .filter(Boolean)
    .sort(compareVersions);
  if (found.some((version, i) => i > 0 && version.key === found[i - 1].key)) return 'duplicate';
  return found.map((version) => version.text).join(',') || '-';
}

function order(question) {
  const [before, after] = question.replace(' outOfOrder', '').split(' + ');
  const { pullRequests } = analyze({
    baseFiles: paths(before),
    pullRequests: [{ number: 1, files: paths(after).map((path) => ({ path, status: 'added' })) }],
    locations: oneHistory,
    outOfOrder: question.endsWith(' outOfOrder'),
  });
  return pullRequests[0].verdict === 'blocked' ? 'refused' : 'runs';
}

test('gives the answers Flyway gives', () => {
  assert.ok(recorded.length > 50);
  for (const [question, answer] of recorded) {
    assert.equal(question.includes(' + ') ? order(question) : versions(question), answer, question);
  }
});

test('leaves out names that Flyway accepts but that nobody means as a version', () => {
  for (const name of ['V1.java', 'V2.kt', 'V1.sh', 'V-1__a.sql', 'V+1__a.sql', 'V\uff11__a.sql']) {
    assert.equal(parseMigration(name), null, name);
  }
});

test('locations: tidies folders, and refuses what is not one', () => {
  assert.deepEqual(parseLocations('\n ./app/db/ ,app/java/db\r\n\n/lib/db\n.\n'), [['app/db', 'app/java/db'], ['lib/db'], ['']]);
  assert.throws(() => parseLocations('filesystem:db'), /is a Flyway location/);
  assert.throws(() => parseLocations('db/*'), /wildcard/);
});
