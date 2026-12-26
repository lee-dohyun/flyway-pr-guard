import { compareVersions, historiesOf, parseMigration } from './migrations.js';

/**
 * Decides what merging each open pull request right now would do to the base branch.
 *
 * - blocked: Flyway would refuse to run on the base branch after the merge.
 * - overlapping: fine to merge now, but another open pull request adds the same version, so
 *   whichever merges second becomes blocked.
 * - unchecked: the changed files could not be read.
 * - clear: none of the above.
 *
 * @param {{
 *   baseFiles: string[],
 *   pullRequests: {number: number, files: ChangedFile[], checked?: boolean}[],
 *   naming?: object, locations?: string[][], outOfOrder?: boolean,
 * }} input
 * @typedef {{path: string, status: string, previousPath?: string}} ChangedFile
 */
export function analyze({ baseFiles, pullRequests, naming, locations, outOfOrder = false }) {
  const read = (path) => {
    const migration = parseMigration(path, naming);
    if (!migration) return null;
    const histories = historiesOf(path, locations);
    return histories.length > 0 ? { ...migration, histories } : null;
  };

  const basePaths = new Set(baseFiles);
  const base = new MigrationIndex(baseFiles.map(read).filter(Boolean));

  const results = pullRequests.map((pullRequest) => {
    const { added, gone } = changesOf(pullRequest.files, basePaths, read);
    const own = new MigrationIndex(added);
    const problems = [];
    for (const migration of added) {
      const onBase = base.sameVersion(migration);
      const staying = onBase.filter((other) => !gone.has(other.path));
      const inPullRequest = own.sameVersion(migration);
      const highest = base.highest(migration);
      if (staying.length > 0) {
        problems.push({ reason: 'duplicate', migration, other: staying[0] });
      } else if (inPullRequest.length > 0) {
        problems.push({ reason: 'duplicate-in-pull-request', migration, other: inPullRequest[0] });
      } else if (!outOfOrder && onBase.length === 0 && highest && compareVersions(migration.version, highest.version) < 0) {
        // onBase is not empty when the pull request renames or replaces a migration under the same
        // version. That version has its place in the order already.
        problems.push({ reason: 'out-of-order', migration, other: highest });
      }
    }
    return { ...pullRequest, added, problems, overlaps: [] };
  });

  findOverlaps(results);

  const everything = new MigrationIndex([...base.all, ...results.flatMap((result) => result.added)]);
  return {
    baseMigrations: base.all.length,
    baseDuplicates: base.duplicates(),
    pullRequests: results.map((result) => ({
      ...result,
      verdict: verdictOf(result),
      nextVersion: result.problems.length > 0 ? everything.nextVersion(result.problems.map((p) => p.migration)) : null,
    })),
  };
}

function changesOf(files, basePaths, read) {
  const added = [];
  const gone = new Set();
  for (const file of files) {
    if (file.status === 'removed') gone.add(file.path);
    if (file.status === 'renamed' && file.previousPath) gone.add(file.previousPath);
    // A path the base branch already has is the same file, not a second one.
    if (!['added', 'renamed', 'copied'].includes(file.status) || basePaths.has(file.path)) continue;
    const migration = read(file.path);
    if (migration) added.push(migration);
  }
  return { added, gone };
}

function findOverlaps(results) {
  // A migration that has to be renumbered anyway no longer claims its version.
  const claims = results.flatMap((result) => {
    const renumbered = new Set(result.problems.map((problem) => problem.migration));
    return result.added
      .filter((migration) => !renumbered.has(migration))
      .map((migration) => ({ ...migration, result, claimed: migration }));
  });
  const index = new MigrationIndex(claims);
  for (const claim of claims) {
    // Two files of one pull request never meet here, because both would have a problem.
    const others = new Map(index.sameVersion(claim).map((other) => [other.result.number, other.claimed]));
    if (others.size > 0) {
      claim.result.overlaps.push({
        migration: claim.claimed,
        others: [...others].map(([number, migration]) => ({ number, migration })).sort((a, b) => a.number - b.number),
      });
    }
  }
}

function verdictOf({ checked = true, problems, overlaps }) {
  if (!checked) return 'unchecked';
  if (problems.length > 0) return 'blocked';
  return overlaps.length > 0 ? 'overlapping' : 'clear';
}

/** Migrations by schema history and version. */
class MigrationIndex {
  #histories = new Map();

  constructor(migrations) {
    this.all = migrations;
    for (const migration of migrations) {
      for (const history of migration.histories) {
        if (!this.#histories.has(history)) this.#histories.set(history, new Map());
        const versions = this.#histories.get(history);
        if (!versions.has(migration.version.key)) versions.set(migration.version.key, []);
        versions.get(migration.version.key).push(migration);
      }
    }
  }

  /** Other files with an equal version in the same history. The same path is the same file. */
  sameVersion(migration) {
    return migration.histories.flatMap((history) =>
      (this.#histories.get(history)?.get(migration.version.key) ?? []).filter((other) => other.path !== migration.path),
    );
  }

  /** The highest version in the histories the migration belongs to. */
  highest(migration) {
    return migration.histories
      .flatMap((history) => [...(this.#histories.get(history)?.values() ?? [])].flat())
      .reduce((top, other) => (top && compareVersions(top.version, other.version) >= 0 ? top : other), null);
  }

  duplicates() {
    const found = new Map();
    for (const versions of this.#histories.values()) {
      for (const migrations of versions.values()) {
        const paths = [...new Set(migrations.map((migration) => migration.path))].sort();
        if (paths.length > 1) found.set(paths.join('\n'), { version: migrations[0].version, paths });
      }
    }
    return [...found.values()];
  }

  /** The next whole number that is free in every history involved, or null when versions are dotted or timestamps. */
  nextVersion(migrations) {
    const tops = migrations.map((migration) => this.highest(migration).version);
    const top = tops.reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b));
    if (top.parts.length > 1 || top.text.includes('.') || top.parts[0] >= 100_000n) return null;
    return String(top.parts[0] + 1n).padStart(top.text.length, '0');
  }
}
