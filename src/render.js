import { compareVersions } from './migrations.js';

// Turns a report into the texts people read. File names come from pull requests, which anyone can
// open, so every name goes through safe() first.

export const COMMENT_MARKER = '<!-- flyway-pr-guard -->';

const DESCRIPTION_LIMIT = 140; // GitHub rejects longer status descriptions.

/** Drops what could end a code span or table cell, hide text, or read as a workflow command. */
export function safe(text) {
  return text.replace(/[\p{C}`|[\]<>]/gu, '?');
}

const code = (text) => `\`${safe(text)}\``;

/** @returns {{state: 'success' | 'failure' | 'error', description: string}} */
export function statusOf(pullRequest, branch) {
  const [first, ...rest] = findings(pullRequest, branch, safe);
  const more = rest.length > 0 ? ` (+${rest.length} more)` : '';
  return {
    state: { blocked: 'failure', unchecked: 'error', overlapping: 'success', clear: 'success' }[pullRequest.verdict],
    description: shorten(first, DESCRIPTION_LIMIT - more.length) + more,
  };
}

/** One sentence per version there is something to say about. `quote` prepares file names. */
function findings(pullRequest, branch, quote) {
  switch (pullRequest.verdict) {
    case 'unchecked':
      return ['Not checked: the changed files could not be read'];
    case 'blocked':
      return problemsByVersion(pullRequest).map(({ reason, label, other }) => {
        if (reason === 'duplicate') return `${label} is already on ${branch}: ${quote(other.name)}`;
        if (reason === 'duplicate-in-pull-request') return `${label} is used twice in this pull request`;
        return `${label} is lower than ${other.label}, which is already on ${branch}`;
      });
    case 'overlapping':
      return overlapsByVersion(pullRequest).map(
        ({ label, others }) => `${label} is also added by ${others.map((other) => `#${other.number}`).join(', ')}. Whichever merges second must renumber`,
      );
    default: {
      const labels = labelsOf(pullRequest);
      if (labels.length === 0) return ['No new Flyway migration'];
      return [`${listOf(labels)} ${labels.length > 1 ? 'are' : 'is'} free on ${branch}`];
    }
  }
}

function shorten(text, limit) {
  const characters = [...text];
  return characters.length <= limit ? text : `${characters.slice(0, limit - 1).join('')}…`;
}

/** The body of the comment on a pull request, or null when there is nothing to say. */
export function commentOf(pullRequest, branch) {
  if (pullRequest.verdict === 'blocked') {
    const problems = problemsByVersion(pullRequest);
    const reasons = new Set(problems.map((problem) => problem.reason));
    const several = problems.length > 1;
    const next = pullRequest.nextVersion ? `, for example ${several ? 'from' : 'to'} version ${pullRequest.nextVersion}` : '';
    return [
      COMMENT_MARKER,
      `**Merging this now would break Flyway on \`${branch}\`.**`,
      '',
      ...problems.map(({ reason, migration, other, folders }) => {
        const where = folders.size > 1 ? ` (in ${folders.size} folders)` : '';
        if (reason === 'out-of-order') return `- ${code(migration.name)} is lower than ${code(other.name)}, which is already on \`${branch}\`${where}`;
        const place = reason === 'duplicate' ? `on \`${branch}\`` : 'in this pull request';
        return `- ${code(migration.name)} has the same version as ${code(other.name)} ${place}${where}`;
      }),
      '',
      ...(reasons.has('duplicate') || reasons.has('duplicate-in-pull-request')
        ? ['Flyway does not start when two migrations share a version. Git reports no conflict because the file names differ.', '']
        : []),
      ...(reasons.has('out-of-order')
        ? ['Flyway refuses a lower version on a database that has already run the higher one, unless `outOfOrder` is on. Tests on an empty database do not show this.', '']
        : []),
      `Renumber the migration${several ? 's' : ''}${next}, and push.`,
    ].join('\n');
  }
  if (pullRequest.verdict === 'overlapping') {
    return [
      COMMENT_MARKER,
      '**Another open pull request adds the same Flyway version.**',
      '',
      ...overlapsByVersion(pullRequest).map(
        ({ migration, others }) => `- ${code(migration.name)} here, ${others.map((other) => `${code(other.migration.name)} in #${other.number}`).join(', ')}`,
      ),
      '',
      'Nothing to do yet. Whichever is merged second has to renumber, and the status on it turns red when that happens.',
    ].join('\n');
  }
  return null;
}

export const RESOLVED_COMMENT = `${COMMENT_MARKER}\nThe Flyway versions in this pull request no longer collide with anything.`;

/** Plain text, one line per pull request that adds migrations. */
export function linesOf(report, branch) {
  return relevant(report).map((pullRequest) => {
    const mark = { blocked: '✗', overlapping: '!', unchecked: '?', clear: '✓' }[pullRequest.verdict];
    return `${mark} #${pullRequest.number}  ${statusOf(pullRequest, branch).description}`;
  });
}

/** Markdown for the summary page of the workflow run. */
export function summaryOf(report, branch) {
  const rows = relevant(report);
  const lines = [`### Flyway versions against \`${branch}\``, ''];
  for (const { version, paths } of report.baseDuplicates) {
    lines.push(`> \`${branch}\` itself has version ${version.text} more than once: ${paths.map(code).join(', ')}`, '');
  }
  if (rows.length === 0) {
    lines.push('No open pull request adds a Flyway migration.');
  } else {
    lines.push('| Pull request | Adds | Result |', '|---|---|---|');
    for (const pullRequest of rows) {
      const mark = { blocked: '❌', overlapping: '⚠️', unchecked: '❔', clear: '✅' }[pullRequest.verdict];
      const next = pullRequest.nextVersion ? `. Next free version: ${pullRequest.nextVersion}` : '';
      lines.push(
        `| [#${pullRequest.number}](${pullRequest.url}) | ${listOf(labelsOf(pullRequest))} | ${mark} ${findings(pullRequest, branch, code).join('<br>')}${next} |`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

/** The report as data, for the action's output and the --json flag. */
export function toJson(report, { branch, sha }) {
  return {
    branch,
    sha,
    migrationsOnBase: report.baseMigrations,
    duplicatesOnBase: report.baseDuplicates.map(({ version, paths }) => ({ version: version.text, paths })),
    pullRequests: relevant(report).map((pullRequest) => ({
      number: pullRequest.number,
      url: pullRequest.url,
      verdict: pullRequest.verdict,
      migrations: pullRequest.added.map(({ path, version }) => ({ path, version: version.text })),
      problems: pullRequest.problems.map(({ reason, migration, other }) => ({ reason, path: migration.path, otherPath: other.path })),
      overlaps: pullRequest.overlaps.flatMap(({ migration, others }) =>
        others.map((other) => ({ path: migration.path, pullRequest: other.number, otherPath: other.migration.path })),
      ),
      nextVersion: pullRequest.nextVersion,
    })),
  };
}

function relevant(report) {
  return report.pullRequests.filter((pullRequest) => pullRequest.added.length > 0 || pullRequest.verdict === 'unchecked');
}

/** The versions a pull request adds, lowest first. */
function labelsOf({ added }) {
  return [...new Set([...added].sort((a, b) => compareVersions(a.version, b.version)).map((migration) => migration.label))];
}

function listOf(labels) {
  return labels.length <= 4 ? labels.join(', ') : `${labels.slice(0, 3).join(', ')} and ${labels.length - 3} more`;
}

// The same migration is often added once per database vendor. People should read about it once.

function problemsByVersion({ problems }) {
  const found = new Map();
  for (const { reason, migration, other } of problems) {
    const key = `${reason} ${migration.version.key}`;
    if (!found.has(key)) found.set(key, { reason, migration, other, label: migration.label, folders: new Set() });
    found.get(key).folders.add(migration.path.slice(0, -migration.name.length));
  }
  return [...found.values()];
}

function overlapsByVersion({ overlaps }) {
  const found = new Map();
  for (const { migration, others } of overlaps) {
    const key = migration.version.key;
    if (!found.has(key)) found.set(key, { migration, label: migration.label, others: new Map() });
    for (const other of others) found.get(key).others.set(other.number, other);
  }
  return [...found.values()].map((overlap) => ({ ...overlap, others: [...overlap.others.values()].sort((a, b) => a.number - b.number) }));
}
