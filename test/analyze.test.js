import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze } from '../src/analyze.js';
import { parseLocations } from '../src/migrations.js';

const DIR = 'src/main/resources/db/migration';
const add = (...paths) => paths.map((path) => ({ path: path.includes('/') ? path : `${DIR}/${path}`, status: 'added' }));
const pr = (number, files) => ({ number, files });
const base = (...names) => names.map((name) => (name.includes('/') ? name : `${DIR}/${name}`));

/** "12 blocked duplicate V3" style lines, so a whole report reads at a glance. */
function verdicts(input) {
  return analyze(input).pullRequests.map((result) => {
    const problems = result.problems.map((p) => ` ${p.reason} ${p.migration.name} ~ ${p.other.name}`);
    const overlaps = result.overlaps.map((o) => ` ${o.migration.name} ~ ${o.others.map((other) => `#${other.number}`).join(',')}`);
    return `#${result.number} ${result.verdict}${[...problems, ...overlaps].join(';')}`;
  });
}

test('a version the base branch already has blocks the pull request', () => {
  assert.deepEqual(
    verdicts({ baseFiles: base('V1__init.sql', 'V2__users.sql'), pullRequests: [pr(7, add('V2__orders.sql')), pr(8, add('V3__orders.sql'))] }),
    ['#7 blocked duplicate V2__orders.sql ~ V2__users.sql', '#8 clear'],
  );
});

test('versions are compared the way Flyway does, not as text', () => {
  assert.deepEqual(
    verdicts({ baseFiles: base('V2__users.sql'), pullRequests: [pr(1, add('V2_0__a.sql')), pr(2, add('V02__b.sql')), pr(3, add('V2.0.1__c.sql'))] }),
    ['#1 blocked duplicate V2_0__a.sql ~ V2__users.sql', '#2 blocked duplicate V02__b.sql ~ V2__users.sql', '#3 clear'],
  );
  assert.deepEqual(verdicts({ baseFiles: base('V9__a.sql'), pullRequests: [pr(1, add('V10__b.sql'))] }), ['#1 clear']);
});

test('a version below the highest one on the base branch blocks, unless Flyway runs out of order', () => {
  const input = { baseFiles: base('V1__a.sql', 'V3__c.sql'), pullRequests: [pr(5, add('V2__b.sql'))] };
  assert.deepEqual(verdicts(input), ['#5 blocked out-of-order V2__b.sql ~ V3__c.sql']);
  assert.deepEqual(verdicts({ ...input, outOfOrder: true }), ['#5 clear']);
});

test('outOfOrder does not excuse a duplicate', () => {
  assert.deepEqual(
    verdicts({ baseFiles: base('V2__a.sql', 'V3__c.sql'), pullRequests: [pr(5, add('V2__b.sql'))], outOfOrder: true }),
    ['#5 blocked duplicate V2__b.sql ~ V2__a.sql'],
  );
});

test('open pull requests that add the same version name each other but stay mergeable', () => {
  assert.deepEqual(
    verdicts({ baseFiles: base('V1__a.sql'), pullRequests: [pr(1, add('V2__x.sql')), pr(2, add('V2__y.sql')), pr(3, add('V2_0__z.sql')), pr(4, add('V3__w.sql'))] }),
    ['#1 overlapping V2__x.sql ~ #2,#3', '#2 overlapping V2__y.sql ~ #1,#3', '#3 overlapping V2_0__z.sql ~ #1,#2', '#4 clear'],
  );
});

test('once one of them is merged, only the other is blocked', () => {
  assert.deepEqual(
    verdicts({ baseFiles: base('V1__a.sql', 'V2__x.sql'), pullRequests: [pr(2, add('V2__y.sql'))] }),
    ['#2 blocked duplicate V2__y.sql ~ V2__x.sql'],
  );
});

test('a pull request that must renumber anyway is not reported as an overlap', () => {
  assert.deepEqual(
    verdicts({ baseFiles: base('V2__a.sql'), pullRequests: [pr(1, add('V2__x.sql')), pr(2, add('V2__y.sql'))] }),
    ['#1 blocked duplicate V2__x.sql ~ V2__a.sql', '#2 blocked duplicate V2__y.sql ~ V2__a.sql'],
  );
});

test('stacked pull requests that carry the same file do not collide', () => {
  assert.deepEqual(
    verdicts({ baseFiles: base('V1__a.sql'), pullRequests: [pr(1, add('V2__x.sql')), pr(2, add('V2__x.sql', 'V3__y.sql')), pr(3, add('V2__z.sql'))] }),
    ['#1 overlapping V2__x.sql ~ #3', '#2 overlapping V2__x.sql ~ #3', '#3 overlapping V2__z.sql ~ #1,#2'],
  );
});

test('a file the base branch already has under the same path is the same file', () => {
  assert.deepEqual(verdicts({ baseFiles: base('V1__a.sql', 'V2__x.sql', 'V3__y.sql'), pullRequests: [pr(1, add('V2__x.sql'))] }), ['#1 clear']);
});

test('one version twice inside a pull request', () => {
  assert.deepEqual(verdicts({ baseFiles: base('V1__a.sql'), pullRequests: [pr(1, add('V2__x.sql', 'V2__y.sql'))] }), [
    '#1 blocked duplicate-in-pull-request V2__x.sql ~ V2__y.sql; duplicate-in-pull-request V2__y.sql ~ V2__x.sql',
  ]);
});

test('renaming or replacing a migration does not collide with the file it replaces', () => {
  const baseFiles = base('V1__a.sql', 'V2__b.sql', 'V3__c.sql');
  const rename = (from, to) => ({ path: `${DIR}/${to}`, status: 'renamed', previousPath: `${DIR}/${from}` });
  const remove = (name) => ({ path: `${DIR}/${name}`, status: 'removed' });
  assert.deepEqual(
    verdicts({
      baseFiles,
      pullRequests: [
        pr(1, [rename('V2__b.sql', 'V2__better_name.sql')]),
        pr(2, [remove('V3__c.sql'), ...add('V3__other.sql')]),
        pr(3, [rename('V2__b.sql', 'V3__b.sql')]),
      ],
    }),
    ['#1 clear', '#2 clear', '#3 blocked duplicate V3__b.sql ~ V3__c.sql'],
  );
});

test('a pull request that repairs a duplicate on the base branch is clear, and unrelated ones are not blamed for it', () => {
  const baseFiles = base('V1__a.sql', 'V2__b.sql', 'V2__c.sql');
  const repair = [{ path: `${DIR}/V3__c.sql`, status: 'renamed', previousPath: `${DIR}/V2__c.sql` }];
  const report = analyze({ baseFiles, pullRequests: [pr(1, repair), pr(2, add('V4__d.sql'))] });
  assert.deepEqual(report.pullRequests.map((result) => result.verdict), ['clear', 'clear']);
  assert.deepEqual(report.baseDuplicates.map(({ version, paths }) => [version.text, ...paths]), [['2', ...base('V2__b.sql', 'V2__c.sql')]]);
});

test('folders are separate histories, so database vendors do not collide', () => {
  assert.deepEqual(
    verdicts({ baseFiles: ['db/mysql/V1__a.sql', 'db/oracle/V1__a.sql', 'db/oracle/V2__b.sql'], pullRequests: [pr(1, add('db/mysql/V2__c.sql'))] }),
    ['#1 clear'],
  );
});

test('Java and SQL migrations in one package share a history', () => {
  assert.deepEqual(
    verdicts({ baseFiles: base('V5__a.sql'), pullRequests: [pr(1, add('src/main/java/db/migration/V5__Backfill.java')), pr(2, add('other/src/main/java/db/migration/V5__Backfill.java'))] }),
    ['#1 blocked duplicate V5__Backfill.java ~ V5__a.sql', '#2 clear'],
  );
});

test('locations: folders on one line are one history, scanned recursively', () => {
  const input = {
    baseFiles: ['db/common/V1__a.sql', 'db/mysql/V2__b.sql', 'db/oracle/V2__b.sql', 'elsewhere/V9__z.sql'],
    locations: parseLocations('db/common, db/mysql\ndb/common, db/oracle\n'),
  };
  assert.deepEqual(
    verdicts({ ...input, pullRequests: [pr(1, add('db/common/2026/V2__c.sql')), pr(2, add('db/mysql/V3__d.sql')), pr(3, add('db/oracle/V3__e.sql')), pr(4, add('elsewhere/V9__y.sql'))] }),
    ['#1 blocked duplicate V2__c.sql ~ V2__b.sql', '#2 clear', '#3 clear', '#4 clear'],
  );
});

test('locations: a folder does not include its neighbours', () => {
  assert.deepEqual(
    verdicts({ baseFiles: ['db/V2__a.sql'], locations: parseLocations('db'), pullRequests: [pr(1, add('db-old/V2__x.sql')), pr(2, add('db/old/V2__x.sql'))] }),
    ['#1 clear', '#2 blocked duplicate V2__x.sql ~ V2__a.sql'],
  );
});

test('suggests the next number that neither the base branch nor an open pull request uses', () => {
  const next = (baseFiles, ...pullRequests) => analyze({ baseFiles, pullRequests }).pullRequests[0].nextVersion;
  assert.equal(next(base('V2__a.sql'), pr(1, add('V2__x.sql')), pr(2, add('V3__y.sql'))), '4');
  assert.equal(next(base('V099__a.sql'), pr(1, add('V099__x.sql'))), '100');
  assert.equal(next(base('V007__a.sql'), pr(1, add('V007__x.sql'))), '008');
  assert.equal(next(base('V1.2__a.sql'), pr(1, add('V1.2__x.sql'))), null, 'dotted versions follow a convention only the team knows');
  assert.equal(next(base('V20260101__a.sql'), pr(1, add('V20260101__x.sql'))), null, 'timestamps are not counted up');
  assert.equal(next(base('V1__a.sql'), pr(1, add('V2__x.sql'))), null, 'nothing to renumber');
});

test('a pull request whose changes could not be read is never reported as clear', () => {
  assert.deepEqual(verdicts({ baseFiles: base('V1__a.sql'), pullRequests: [{ number: 1, files: [], checked: false }] }), ['#1 unchecked']);
});
