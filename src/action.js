import { appendFileSync, readFileSync } from 'node:fs';
import { analyze } from './analyze.js';
import { GitHub, GitHubError } from './github.js';
import { DEFAULT_NAMING, parseLocations, parseMigration } from './migrations.js';
import { COMMENT_MARKER, RESOLVED_COMMENT, commentOf, linesOf, safe, statusOf, summaryOf, toJson } from './render.js';

const MAX_ROUNDS = 5;
const MANY_WRITES = 10;

/** Runs the action. Resolves to the exit code. */
export async function run(env, { sleep, log = console.log } = {}) {
  const config = readConfig(env);
  const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};
  if (env.GITHUB_EVENT_NAME === 'push' && event.deleted) return 0;

  const github = new GitHub({
    token: config.token,
    repository: env.GITHUB_REPOSITORY,
    apiUrl: env.GITHUB_API_URL,
    graphqlUrl: env.GITHUB_GRAPHQL_URL,
    sleep,
  });
  const branch = config.baseBranch || baseBranchOf(event) || (await github.defaultBranch());
  const publisher = new Publisher({ github, config, branch, env, event, sleep, log });

  let result;
  for (let round = 1; ; round++) {
    result = await inspect(github, branch, config);
    log(headline(result, branch));
    for (const line of linesOf(result.report, branch)) log(`  ${line}`);
    if (config.dryRun) break;
    await publisher.publish(result);
    // A result is only as good as the base branch it was computed from. If that moved while this
    // run was working, a green status written just now may already be wrong, so look again.
    if (round === MAX_ROUNDS || (await github.branchSha(branch)) === result.sha) break;
    log(`${branch} moved in the meantime, checking again.`);
  }

  warnAbout(result, branch, config, log);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summaryOf(result.report, branch));
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `report=${JSON.stringify(toJson(result.report, { branch, sha: result.sha }))}\n`);
  return publisher.exitCode(result);
}

/** Reads the repository and decides, without writing anything. */
export async function inspect(github, branch, { locations, naming, outOfOrder, statusContext }) {
  const { sha, viewer, baseFiles, pullRequests } = await github.snapshot({
    branch,
    statusContext,
    folders: [...new Set(locations.flat())],
    isMigration: (path) => parseMigration(path, naming) !== null,
  });
  return { sha, viewer, report: analyze({ baseFiles, pullRequests, naming, locations, outOfOrder }), openPullRequests: pullRequests.length };
}

export function headline({ sha, report, openPullRequests }, branch) {
  const adding = report.pullRequests.filter((pullRequest) => pullRequest.added.length > 0).length;
  return `${branch} at ${sha.slice(0, 7)} has ${report.baseMigrations} versioned migrations. Pull requests: ${openPullRequests} open, ${adding} with new migrations.`;
}

/** Writes the result to the pull requests, and only what changed since the last run. */
class Publisher {
  #readOnly = false;
  #writes = 0;

  constructor({ github, config, branch, env, event, log, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
    this.github = github;
    this.config = config;
    this.branch = branch;
    this.event = event;
    this.log = log;
    this.sleep = sleep;
    this.runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
    // A manual or scheduled run reports on every open pull request, also those without migrations,
    // so that the status can be made required on a repository that already has open pull requests.
    this.reportAll = ['workflow_dispatch', 'schedule'].includes(env.GITHUB_EVENT_NAME);
    // GitHub gives this event a read-only token on forks, whatever permissions the workflow asks for.
    this.mayBeReadOnly = env.GITHUB_EVENT_NAME === 'pull_request' && event.pull_request.head.repo?.full_name !== env.GITHUB_REPOSITORY;
  }

  async publish({ report, viewer }) {
    for (const pullRequest of report.pullRequests) {
      const due = this.#isDue(pullRequest);
      if (due) await this.#setStatus(pullRequest);
      if (this.#readOnly) return;
      if (this.config.comment && (due || this.#mayHaveOldComment(pullRequest))) await this.#comment(pullRequest, viewer);
    }
  }

  #isDue(pullRequest) {
    const wanted = statusOf(pullRequest, this.branch);
    const { status } = pullRequest;
    if (status?.state === wanted.state && status.description === wanted.description) return false;
    return (
      pullRequest.added.length > 0 ||
      pullRequest.verdict === 'unchecked' ||
      status !== null ||
      this.#startedThisRun(pullRequest) ||
      this.reportAll
    );
  }

  /**
   * A comment can be out of date when the status is not. The version it suggests depends on all the
   * others, and a branch can go back to a commit that already has the right status.
   */
  #mayHaveOldComment(pullRequest) {
    return ['blocked', 'overlapping'].includes(pullRequest.verdict) || this.#startedThisRun(pullRequest);
  }

  /** GitHub asks for a second between writes when there are many of them. */
  async #pace() {
    this.#writes++;
    if (this.#writes > MANY_WRITES) await this.sleep(1000);
  }

  /** Whether the run was started by the pull request itself, or by another workflow that ran on it. */
  #startedThisRun({ number, headSha }) {
    return number === this.event.pull_request?.number || headSha === this.event.workflow_run?.head_sha;
  }

  async #setStatus(pullRequest) {
    await this.#pace();
    try {
      await this.github.setStatus(pullRequest.headSha, {
        ...statusOf(pullRequest, this.branch),
        context: this.config.statusContext,
        target_url: this.runUrl,
      });
    } catch (error) {
      if (error.status !== 403 || error.rateLimited) throw error;
      if (!this.mayBeReadOnly) {
        throw new Error(`The token cannot write commit statuses. Give the workflow "permissions: statuses: write". (${error.message})`);
      }
      this.#readOnly = true;
      this.log('This token cannot write commit statuses, which is normal for a pull request from a fork. The job itself reports the result.');
    }
  }

  async #comment(pullRequest, author) {
    if (pullRequest.verdict === 'unchecked') return; // Whatever the comment says may still be true.
    const { number } = pullRequest;
    const wanted = commentOf(pullRequest, this.branch);
    const find = () => this.github.findComment(number, { marker: COMMENT_MARKER, author });
    try {
      let comment = await find();
      if (!comment) {
        if (!wanted) return;
        await this.#pace();
        const created = await this.github.createComment(number, wanted);
        // Merging a pull request starts two runs at once, and both may get here. The first comment stays.
        comment = (await find()) ?? created;
        if (comment.id !== created.id) await this.github.deleteComment(created.id);
      }
      const body = wanted ?? RESOLVED_COMMENT;
      if (comment.body === body) return;
      await this.#pace();
      await this.github.updateComment(comment.id, body);
    } catch (error) {
      // The status is what matters. A locked conversation, for example, must not keep it from being set.
      if (!(error instanceof GitHubError)) throw error;
      this.log(`::warning::Could not comment on #${number}: ${escapeCommand(error.message)}`);
    }
  }

  /** The status carries the result, so the job stays green, unless the status could not be written. */
  exitCode({ report }) {
    const own = report.pullRequests.find((pullRequest) => this.#startedThisRun(pullRequest));
    if (!this.#readOnly || !['blocked', 'unchecked'].includes(own?.verdict)) return 0;
    this.log(`::error::${escapeCommand(statusOf(own, this.branch).description)}`);
    return 1;
  }
}

function warnAbout({ report }, branch, { locations }, log) {
  for (const { version, paths } of report.baseDuplicates) {
    log(`::warning::${escapeCommand(`${branch} has version ${version.text} more than once: ${paths.map(safe).join(', ')}`)}`);
  }
  for (const pullRequest of report.pullRequests) {
    if (pullRequest.unreadable) log(`::warning::${escapeCommand(`#${pullRequest.number} was not checked: ${pullRequest.unreadable}`)}`);
  }
  if (report.baseMigrations === 0) {
    log(`::warning::No versioned migration found on ${escapeCommand(branch)}${locations.length > 0 ? '. Check the locations input' : ''}.`);
  }
}

function escapeCommand(text) {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function baseBranchOf(event) {
  if (event.pull_request) return event.pull_request.base.ref;
  if (event.ref?.startsWith('refs/heads/')) return event.ref.slice('refs/heads/'.length);
  return event.repository?.default_branch;
}

export function readConfig(env) {
  const input = (name) => (env[`INPUT_${name.toUpperCase()}`] ?? '').trim();
  const flag = (name) => {
    const value = input(name).toLowerCase();
    if (!['', 'true', 'false'].includes(value)) throw new Error(`${name} must be true or false, not "${value}".`);
    return value === 'true';
  };
  const suffixes = input('sql-migration-suffixes').split(',').map((suffix) => suffix.trim()).filter(Boolean);
  return {
    token: input('github-token'),
    baseBranch: input('base-branch'),
    locations: parseLocations(input('locations')),
    outOfOrder: flag('out-of-order'),
    naming: {
      sqlMigrationPrefix: input('sql-migration-prefix') || DEFAULT_NAMING.sqlMigrationPrefix,
      sqlMigrationSeparator: input('sql-migration-separator') || DEFAULT_NAMING.sqlMigrationSeparator,
      sqlMigrationSuffixes: suffixes.length > 0 ? suffixes : DEFAULT_NAMING.sqlMigrationSuffixes,
    },
    statusContext: input('status-context') || 'Flyway version',
    comment: flag('comment'),
    dryRun: flag('dry-run'),
  };
}
