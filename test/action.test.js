import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { run } from '../src/action.js';
import { FakeGitHub } from './fake-github.js';

const servers = [];
const folders = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

async function github(world) {
  const server = await new FakeGitHub(world).start();
  servers.push(server);
  return server;
}

const PUSH = { name: 'push', payload: { ref: 'refs/heads/main', after: 'x' } };
const MANUAL = { name: 'workflow_dispatch', payload: { ref: 'refs/heads/main' } };
const pullRequestEvent = (number, { from = 'acme/shop', name = 'pull_request' } = {}) => ({
  name,
  payload: { pull_request: { number, base: { ref: 'main' }, head: { repo: { full_name: from } } } },
});
/** Another workflow ran on the pull request. The payload does not name it when it comes from a fork. */
const afterWorkflowOn = (server, number) => ({
  name: 'workflow_run',
  payload: { workflow_run: { head_sha: server.open.get(number).head, pull_requests: [] }, repository: { default_branch: 'main' } },
});

function environment(server, event, inputs = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'guard-'));
  folders.push(folder);
  const file = (name, content) => {
    writeFileSync(join(folder, name), content);
    return join(folder, name);
  };
  return {
    GITHUB_API_URL: server.url,
    GITHUB_GRAPHQL_URL: `${server.url}/graphql`,
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_REPOSITORY: server.repository,
    GITHUB_RUN_ID: '42',
    GITHUB_EVENT_NAME: event.name,
    GITHUB_EVENT_PATH: file('event.json', JSON.stringify(event.payload)),
    GITHUB_STEP_SUMMARY: file('summary.md', ''),
    GITHUB_OUTPUT: file('output', ''),
    'INPUT_GITHUB-TOKEN': 'secret',
    ...Object.fromEntries(Object.entries(inputs).map(([name, value]) => [`INPUT_${name.toUpperCase()}`, value])),
  };
}

async function guard(server, event, inputs) {
  const env = environment(server, event, inputs);
  const log = [];
  server.writes = [];
  server.requests = [];
  server.slept = 0;
  const exitCode = await run(env, { sleep: async (ms) => void (server.slept += ms), log: (line) => log.push(line) });
  const report = JSON.parse(readFileSync(env.GITHUB_OUTPUT, 'utf8').replace(/^report=/, ''));
  return { exitCode, log: log.join('\n'), summary: readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), report };
}

test('two pull requests take the same version, and one of them is merged', async () => {
  const server = await github({ main: ['db/V1__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] }, 2: { adds: ['db/V2__y.sql'] }, 3: { adds: ['README.md'] } } });

  await guard(server, pullRequestEvent(2));
  assert.equal(server.statusOf(1), 'success: V2 is also added by #2. Whichever merges second must renumber');
  assert.equal(server.statusOf(2), 'success: V2 is also added by #1. Whichever merges second must renumber');
  assert.equal(server.statusOf(3), null, 'pull requests without migrations are left alone');

  server.merge(1);
  const { exitCode, summary, report } = await guard(server, PUSH);
  assert.equal(server.statusOf(2), 'failure: V2 is already on main: V2__x.sql');
  assert.equal(server.statuses.get(server.open.get(2).head).target_url, 'https://github.com/acme/shop/actions/runs/42');
  assert.equal(exitCode, 0, 'the status carries the result, the job on main stays green');
  assert.match(summary, /\| \[#2\]\(https:\/\/github\.com\/acme\/shop\/pull\/2\) \| V2 \| ❌ V2 is already on main: `V2__x\.sql`\. Next free version: 3 \|/);
  assert.deepEqual(report.pullRequests, [
    {
      number: 2,
      url: 'https://github.com/acme/shop/pull/2',
      verdict: 'blocked',
      migrations: [{ path: 'db/V2__y.sql', version: '2' }],
      problems: [{ reason: 'duplicate', path: 'db/V2__y.sql', otherPath: 'db/V2__x.sql' }],
      overlaps: [],
      nextVersion: '3',
    },
  ]);

  server.push(2, { adds: ['db/V3__y.sql'] });
  await guard(server, pullRequestEvent(2));
  assert.equal(server.statusOf(2), 'success: V3 is free on main');
});

test('running again without a change writes nothing', async () => {
  const server = await github({ main: ['db/V2__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] }, 2: { adds: ['db/V3__y.sql'] }, 3: { adds: ['README.md'] } } });
  await guard(server, MANUAL, { comment: 'true' });
  assert.deepEqual(server.writes, ['status #1 failure', 'comment 1', 'status #2 success', 'status #3 success']);
  await guard(server, MANUAL, { comment: 'true' });
  assert.deepEqual(server.writes, []);
});

test('a red status turns green when the base branch gives the version back', async () => {
  const server = await github({ main: ['db/V1__a.sql', 'db/V2__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] }, 2: { removes: ['db/V2__a.sql'] } } });
  await guard(server, PUSH);
  assert.equal(server.statusOf(1), 'failure: V2 is already on main: V2__a.sql');
  server.merge(2);
  await guard(server, PUSH);
  assert.equal(server.statusOf(1), 'success: V2 is free on main');
});

test('a status is corrected when the migration itself has reached the base branch another way', async () => {
  const server = await github({ main: ['db/V1__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] }, 2: { adds: ['db/V2__x.sql'] }, 3: { adds: ['db/V2__z.sql'] } } });
  await guard(server, PUSH);
  assert.equal(server.statusOf(2), 'success: V2 is also added by #3. Whichever merges second must renumber');
  server.merge(1);
  await guard(server, PUSH);
  assert.equal(server.statusOf(2), 'success: No new Flyway migration');
  assert.equal(server.statusOf(3), 'failure: V2 is already on main: V2__x.sql');
});

test('the pull request that triggered the run always gets a status, so it can be a required check', async () => {
  const server = await github({ pullRequests: { 1: { adds: ['README.md'] }, 2: { adds: ['LICENSE'] } } });
  await guard(server, pullRequestEvent(1));
  assert.equal(server.statusOf(1), 'success: No new Flyway migration');
  assert.equal(server.statusOf(2), null);
  await guard(server, MANUAL);
  assert.equal(server.statusOf(2), 'success: No new Flyway migration', 'a manual run covers the rest');
});

test('a merge that lands while a run is working does not leave a stale green status', async () => {
  const server = await github({ main: ['db/V1__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] }, 2: { adds: ['db/V2__y.sql'] } } });
  server.intercept = ({ method, path }) => {
    if (method === 'POST' && path.includes('/statuses/') && server.open.has(1)) server.merge(1);
  };
  const { log } = await guard(server, pullRequestEvent(2));
  assert.match(log, /main moved in the meantime/);
  assert.equal(server.statusOf(2), 'failure: V2 is already on main: V2__x.sql');
});

test('a read-only token on a pull request from a fork: the job reports the result instead', async () => {
  const server = await github({ main: ['db/V2__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] }, 2: { adds: ['db/V3__y.sql'] } } });
  server.intercept = ({ method, path }) =>
    method === 'POST' && path.includes('/statuses/') ? { status: 403, body: { message: 'Resource not accessible by integration' } } : undefined;

  const blocked = await guard(server, pullRequestEvent(1, { from: 'someone/shop' }), { comment: 'true' });
  assert.equal(blocked.exitCode, 1);
  assert.deepEqual(server.writes, [], 'and does not try to comment');
  assert.match(blocked.log, /^::error::V2 is already on main: V2__a\.sql$/m);
  assert.equal((await guard(server, pullRequestEvent(2, { from: 'someone/shop' }))).exitCode, 0);

  // Anywhere else a read-only token is a mistake in the workflow.
  for (const event of [PUSH, pullRequestEvent(1), pullRequestEvent(1, { from: 'someone/shop', name: 'pull_request_target' }), afterWorkflowOn(server, 1)]) {
    await assert.rejects(guard(server, event), /permissions: statuses: write/);
  }
});

test('a run started after another workflow gives a pull request from a fork its status', async () => {
  const server = await github({ main: ['db/V2__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] }, 2: { adds: ['README.md'] }, 3: { adds: ['LICENSE'] } } });
  await guard(server, afterWorkflowOn(server, 2));
  assert.equal(server.statusOf(1), 'failure: V2 is already on main: V2__a.sql');
  assert.equal(server.statusOf(2), 'success: No new Flyway migration', 'also without a migration, so it can be a required check');
  assert.equal(server.statusOf(3), null);
});

test('rate limits are waited out when short, and not mistaken for missing permissions when long', async () => {
  const server = await github({ main: ['db/V2__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] } } });
  let refusals = 2;
  server.intercept = ({ path }) =>
    path.includes('/statuses/') && refusals-- > 0 ? { status: 403, headers: { 'retry-after': '1' }, body: { message: 'You have exceeded a secondary rate limit' } } : undefined;
  await guard(server, PUSH);
  assert.equal(server.statusOf(1), 'failure: V2 is already on main: V2__a.sql');
  assert.equal(server.slept, 2000);

  server.statuses.clear();
  server.intercept = ({ path }) =>
    path.includes('/statuses/') ? { status: 403, headers: { 'retry-after': '3600' }, body: { message: 'You have exceeded a secondary rate limit' } } : undefined;
  await assert.rejects(guard(server, PUSH), /secondary rate limit$/);
  assert.equal(server.slept, 0, 'an hour is too long to wait');
});

test('comments: one per pull request, kept up to date, and never someone else’s', async () => {
  const server = await github({ main: ['db/V1__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] }, 2: { adds: ['db/V2__y.sql'] }, 3: { adds: ['db/V3__z.sql'] } } });
  const quoted = { id: 900, user: { login: 'someone' }, body: '> <!-- flyway-pr-guard -->\nwhat is this?' };
  server.comments.set(2, [quoted]);

  await guard(server, PUSH, { comment: 'true' });
  assert.match(server.comments.get(2)[1].body, /Another open pull request adds the same Flyway version[^]*`V2__y\.sql` here, `V2__x\.sql` in #1/);
  assert.equal(server.comments.has(3), false, 'nothing to say about #3');

  server.merge(1);
  await guard(server, PUSH, { comment: 'true' });
  assert.equal(server.comments.get(2).length, 2);
  assert.match(server.comments.get(2)[1].body, /would break Flyway on `main`[^]*`V2__y\.sql` has the same version as `V2__x\.sql` on `main`[^]*version 4/);

  server.push(2, { adds: ['db/V4__y.sql'] });
  await guard(server, pullRequestEvent(2), { comment: 'true' });
  assert.equal(server.comments.get(2).length, 2);
  assert.match(server.comments.get(2)[1].body, /no longer collide/);
  assert.equal(server.comments.get(2)[0], quoted);

  server.push(2, { adds: ['db/V5__y.sql'] });
  await guard(server, pullRequestEvent(2), { comment: 'true' });
  assert.deepEqual(server.writes, ['status #2 success'], 'a comment that already says so is not edited');
});

test('a comment is corrected when the branch goes back to a commit that already has the right status', async () => {
  const server = await github({ main: ['db/V2__a.sql'], pullRequests: { 1: { adds: ['README.md'] } } });
  await guard(server, pullRequestEvent(1), { comment: 'true' });
  const before = server.open.get(1);
  server.push(1, { adds: ['db/V2__x.sql'] });
  await guard(server, pullRequestEvent(1), { comment: 'true' });
  assert.match(server.comments.get(1)[0].body, /would break Flyway/);

  server.open.set(1, before);
  await guard(server, pullRequestEvent(1), { comment: 'true' });
  assert.deepEqual(server.writes, ['edit comment 1']);
  assert.match(server.comments.get(1)[0].body, /no longer collide/);
});

test('a comment is kept up to date while the status stays the same', async () => {
  const server = await github({ main: ['db/V2__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] }, 2: { adds: ['db/V3__y.sql'] }, 3: { adds: ['db/V3__z.sql'] } } });
  await guard(server, PUSH, { comment: 'true' });
  assert.match(server.comments.get(1)[0].body, /to version 4,/);
  assert.match(server.comments.get(2)[0].body, /`V3__z\.sql` in #3/);

  server.push(3, { adds: ['db/V3__renamed.sql'] });
  await guard(server, pullRequestEvent(3), { comment: 'true' });
  assert.match(server.comments.get(2)[0].body, /`V3__renamed\.sql` in #3/);

  server.main = server.commit(['db/V2__a.sql', 'db/V4__b.sql']);
  await guard(server, PUSH, { comment: 'true' });
  assert.equal(server.statusOf(1), 'failure: V2 is already on main: V2__a.sql');
  assert.match(server.comments.get(1)[0].body, /to version 5,/);
});

test('many writes are spread out, a few are not', async () => {
  const adding = (count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [i + 1, { adds: [`db/V${i + 2}__x.sql`] }]));
  const few = await github({ main: ['db/V1__a.sql'], pullRequests: adding(10) });
  await guard(few, PUSH);
  assert.equal(few.slept, 0);
  const many = await github({ main: ['db/V1__a.sql'], pullRequests: adding(13) });
  await guard(many, PUSH);
  assert.equal(many.slept, 3000);
});

test('two runs at the same moment leave one comment, with the latest text', async () => {
  const server = await github({ main: ['db/V2__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] } } });
  server.intercept = ({ method, path }) => {
    if (method !== 'POST' || !path.endsWith('/comments')) return;
    server.intercept = () => undefined;
    server.comments.set(1, [{ id: 1, user: { login: server.viewer }, body: '<!-- flyway-pr-guard -->\nfrom the other run' }]);
  };
  await guard(server, PUSH, { comment: 'true' });
  assert.deepEqual(server.writes, ['status #1 failure', 'comment 1', 'delete comment 1', 'edit comment 1']);
  assert.equal(server.comments.get(1).length, 1);
  assert.match(server.comments.get(1)[0].body, /would break Flyway/);
});

test('a comment that cannot be written does not keep the status from being set', async () => {
  const server = await github({ main: ['db/V2__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] } } });
  server.intercept = ({ method, path }) => (method === 'POST' && path.endsWith('/comments') ? { status: 403, body: { message: 'Conversation is locked' } } : undefined);
  const { log } = await guard(server, PUSH, { comment: 'true' });
  assert.equal(server.statusOf(1), 'failure: V2 is already on main: V2__a.sql');
  assert.match(log, /^::warning::Could not comment on #1: .*Conversation is locked$/m);
});

test('changes beyond the first hundred files, and the old names of renamed files, are found', async () => {
  const main = ['db/V1__a.sql', 'db/V2__b.sql'];
  const server = await github({
    main,
    pullRequests: { 1: { adds: ['db/V2__x.sql'], unlisted: 2500 }, 2: { renames: { 'db/V2__b.sql': 'db/V2__better.sql' } }, 3: { adds: ['db/V3__c.sql'], unlisted: 100 } },
  });
  await guard(server, PUSH);
  assert.equal(server.statusOf(1), 'failure: V2 is already on main: V2__b.sql');
  assert.equal(server.statusOf(2), 'success: V2 is free on main');
  assert.equal(server.statusOf(3), 'success: V3 is free on main');
});

test('a pull request that cannot be read is reported as not checked, and the others still are', async () => {
  const server = await github({ main: ['db/V2__b.sql'], pullRequests: { 1: { adds: ['db/V3__x.sql'], unlisted: 200 }, 2: { adds: ['db/V2__y.sql'] } } });
  server.intercept = ({ path }) => (path.includes('/compare/') ? { status: 404, body: { message: 'No common ancestor' } } : undefined);
  const { log } = await guard(server, PUSH);
  assert.equal(server.statusOf(1), 'error: Not checked: the changed files could not be read');
  assert.equal(server.statusOf(2), 'failure: V2 is already on main: V2__b.sql');
  assert.match(log, /::warning::#1 was not checked: .*No common ancestor/);
});

test('a pull request that cannot be read is not called resolved, and not passed on a fork', async () => {
  const server = await github({ main: ['db/V2__b.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'], unlisted: 200 } } });
  await guard(server, PUSH, { comment: 'true' });
  const [{ body }] = server.comments.get(1);
  assert.match(body, /would break Flyway/);

  const unreadable = ({ path }) => (path.includes('/compare/') ? { status: 404, body: { message: 'No common ancestor' } } : undefined);
  server.intercept = unreadable;
  await guard(server, PUSH, { comment: 'true' });
  assert.match(server.statusOf(1), /^error: Not checked/);
  assert.equal(server.comments.get(1)[0].body, body);

  server.push(1, { adds: ['db/V2__x.sql'], unlisted: 200 });
  server.intercept = (request) => unreadable(request) ?? (request.path.includes('/statuses/') ? { status: 403, body: { message: 'Resource not accessible by integration' } } : undefined);
  assert.equal((await guard(server, pullRequestEvent(1, { from: 'someone/shop' }))).exitCode, 1);
});

test('a file list GitHub cut short is an error, not a clean result', async () => {
  const server = await github({ main: ['db/V2__b.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] } } });
  server.intercept = ({ path }) => (path.includes('/git/trees/') ? { body: { truncated: true, tree: [] } } : undefined);
  await assert.rejects(guard(server, PUSH), /Set locations to the folders that hold migrations/);
  assert.deepEqual(server.writes, []);
});

test('all pages are read, in smaller pages when GitHub runs out of time', async () => {
  const pullRequests = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [i + 1, { adds: [`db/V${i + 10}__x.sql`] }]));
  const server = await github({ main: ['db/V129__a.sql'], pullRequests });
  const sizes = [];
  server.intercept = ({ path, body }) => {
    if (path !== '/graphql') return undefined;
    sizes.push(body.variables.size);
    return body.variables.size > 20 ? { status: 502, body: { message: 'Bad gateway' } } : undefined;
  };
  const { report } = await guard(server, PUSH, { 'out-of-order': 'true' });
  assert.equal(report.migrationsOnBase, 1, 'folders are not files, whatever their name');
  assert.equal(report.pullRequests.length, 120);
  assert.deepEqual(report.pullRequests.filter((pullRequest) => pullRequest.verdict === 'blocked').map(({ number }) => number), [120]);
  assert.deepEqual([...new Set(sizes)], [50, 13]);
});

test('names from a pull request cannot inject workflow commands or markdown', async () => {
  const hostile = 'db/V2__x\n::error::owned\n`|[link](x)<img>##[error]\u202e.sql';
  const server = await github({ main: ['db/V2__a.sql'], pullRequests: { 1: { adds: [hostile] }, 2: { adds: ['db/V2__b.sql'] } } });
  const { log, summary, report } = await guard(server, PUSH, { comment: 'true' });
  assert.doesNotMatch(log, /^\s*::/m);
  assert.doesNotMatch(log, /##\[/);
  assert.equal(summary.split('\n').filter((line) => /^\| \[#\d\].* \| V2 \| .* \|$/.test(line)).length, 2);
  assert.match(server.comments.get(1)[0].body, /^- `V2__x\?::error::owned\?{4}link\?\(x\)\?img\?##\?error\?\?\.sql` has the same version/m);
  assert.equal(report.pullRequests[0].migrations[0].path, hostile);

  server.merge(1);
  await guard(server, PUSH);
  assert.doesNotMatch(server.statusOf(2), /\n/);
});

test('locations: only those folders are read, and a folder without migrations is pointed out', async () => {
  const server = await github({ main: ['app/db/V2__a.sql', 'lib/db/V2__a.sql'], pullRequests: { 1: { adds: ['app/db/sub/V2__x.sql'] }, 2: { adds: ['lib/db/V2__x.sql'] } } });
  await guard(server, PUSH, { locations: 'app/db' });
  assert.equal(server.statusOf(1), 'failure: V2 is already on main: V2__a.sql');
  assert.equal(server.statusOf(2), null);
  assert.deepEqual(server.requests.filter((request) => request.includes('/trees/')), [`GET /repos/acme/shop/git/trees/${server.main}:app/db?recursive=1`]);

  const { log } = await guard(server, PUSH, { locations: 'app/typo' });
  assert.match(log, /::warning::No versioned migration found on main\. Check the locations input/);
});

test('the summary lists every problem, the status the first one', async () => {
  const server = await github({ main: ['db/V2__a.sql', 'db/V5__b.sql', 'other/V2__c.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql', 'db/V3__y.sql', 'other/V2__x.sql'] } } });
  const { summary } = await guard(server, PUSH, { comment: 'true' });
  assert.equal(server.statusOf(1), 'failure: V2 is already on main: V2__a.sql (+1 more)');
  assert.match(summary, /❌ V2 is already on main: `V2__a\.sql`<br>V3 is lower than V5, which is already on main\. Next free version: 6 \|/);
  assert.match(server.comments.get(1)[0].body, /`V2__a\.sql` on `main` \(in 2 folders\)\n- `V3__y\.sql` is lower than `V5__b\.sql`[^]*empty database[^]*Renumber the migrations, for example from version 6, and push\./);
});

test('dry run writes nothing', async () => {
  const server = await github({ main: ['db/V2__a.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql'] } } });
  const { log } = await guard(server, PUSH, { 'dry-run': 'true', comment: 'true' });
  assert.match(log, /✗ #1 {2}V2 is already on main: V2__a\.sql/);
  assert.deepEqual(server.writes, []);
});

test('mistakes in the inputs stop the run', async () => {
  const server = await github();
  await assert.rejects(guard(server, PUSH, { 'out-of-order': 'yes' }), /out-of-order must be true or false/);
  await assert.rejects(guard(server, PUSH, { locations: 'classpath:db/migration' }), /Give the folder in the repository/);
  await assert.rejects(guard(server, PUSH, { locations: 'app/*/db' }), /wildcard/);
  await assert.rejects(guard(server, PUSH, { 'base-branch': 'nope' }), /has no branch named "nope"/);
});

test('descriptions fit the length GitHub allows', async () => {
  const long = `${'주문_'.repeat(80)}.sql`;
  const server = await github({ main: [`db/V2__${long}`, 'db/V3__b.sql'], pullRequests: { 1: { adds: ['db/V2__x.sql', 'db/V3__y.sql'] } } });
  await guard(server, PUSH);
  assert.match(server.statusOf(1), /^failure: V2 is already on main: V2__주문_.*… \(\+1 more\)$/);
});

test('a pull request that moves a whole folder gets a readable description', async () => {
  const names = ['V10__j.sql', 'V2__b.sql', 'V1__a.sql', 'V1__a.sql', 'V3__c.sql', 'V4__d.sql'].map((name, i) => `${i === 3 ? 'new/other' : 'new'}/${name}`);
  const server = await github({ main: ['old/V1__a.sql'], pullRequests: { 1: { adds: names }, 2: { adds: ['old/V3__c.sql', 'old/V2__b.sql'] } } });
  await guard(server, PUSH);
  assert.equal(server.statusOf(1), 'success: V1, V2, V3 and 2 more are free on main');
  assert.equal(server.statusOf(2), 'success: V2, V3 are free on main');
});

test('Flyway naming settings are honoured', async () => {
  const server = await github({ main: ['db/M1-a.sql', 'db/M2-b.ddl'], pullRequests: { 1: { adds: ['db/M2-x.sql'] }, 2: { adds: ['db/V2__y.sql'] } } });
  await guard(server, PUSH, { 'sql-migration-prefix': 'M', 'sql-migration-separator': '-', 'sql-migration-suffixes': '.sql, .ddl' });
  assert.equal(server.statusOf(1), 'failure: M2 is already on main: M2-b.ddl');
  assert.equal(server.statusOf(2), null);
});

test('the entry point turns a failure into an error annotation and exit code 1', async () => {
  const server = await github();
  const env = { ...environment(server, PUSH, { 'github-token': '' }), PATH: process.env.PATH };
  const child = spawn(process.execPath, [new URL('../src/main.js', import.meta.url).pathname], { env });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  const exitCode = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(exitCode, 1);
  assert.match(output, /^::error::A GitHub token is required\.$/m);
});
