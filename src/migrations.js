// How Flyway reads migration file names. test/flyway runs the same names through Flyway itself
// and fails when the two disagree.

/** Flyway's defaults, under Flyway's own setting names. */
export const DEFAULT_NAMING = Object.freeze({
  sqlMigrationPrefix: 'V',
  sqlMigrationSeparator: '__',
  sqlMigrationSuffixes: ['.sql'],
});

// Flyway 10 and later run these as versioned migrations too, with the SQL prefix and separator.
const SCRIPT_SUFFIXES = ['.sh', '.bash', '.cmd', '.bat', '.ps1', '.py'];

// Class-based migrations always use V and __, whatever the SQL settings say.
const CLASS_SUFFIXES = ['.java', '.kt', '.groovy', '.scala'];

/** @returns {{path: string, name: string, version: Version, label: string} | null} null when Flyway would not run the file as a versioned migration. */
export function parseMigration(path, naming = DEFAULT_NAMING) {
  const { sqlMigrationPrefix: prefix, sqlMigrationSeparator: separator, sqlMigrationSuffixes: suffixes } = naming;
  const name = path.slice(path.lastIndexOf('/') + 1);

  // Flyway accepts V1.sql, V1.sh and a class named V1. Only the SQL form is accepted here: files
  // such as V1.java are common outside Flyway, and nothing in the name tells them apart.
  const script = readVersion(name, suffixes, prefix, separator, true) ?? readVersion(name, SCRIPT_SUFFIXES, prefix, separator, false);
  const version = script ?? readVersion(name, CLASS_SUFFIXES, 'V', '__', false);

  return version && { path, name, version, label: `${script ? prefix : 'V'}${version.text}` };
}

function readVersion(name, suffixes, prefix, separator, separatorOptional) {
  const lowerCaseName = name.toLowerCase();
  const suffix = suffixes.find((candidate) => lowerCaseName.endsWith(candidate.toLowerCase()));
  if (suffix === undefined || !name.startsWith(prefix)) return null;

  const stem = name.slice(prefix.length, name.length - suffix.length);
  const end = stem.indexOf(separator);
  if (end >= 0) return parseVersion(stem.slice(0, end));
  return separatorOptional ? parseVersion(stem) : null;
}

/**
 * @typedef {{text: string, parts: bigint[], key: string}} Version
 * `key` is equal for versions Flyway treats as equal: 1, 1.0, 1_0 and 01.
 */

/** @returns {Version | null} */
export function parseVersion(text) {
  if (!/^\d+([._]\d+)*$/.test(text)) return null;
  const parts = text.split(/[._]/).map(BigInt);
  while (parts.length > 1 && parts.at(-1) === 0n) parts.pop();
  return { text: text.replaceAll('_', '.'), parts, key: parts.join('.') };
}

export function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
    const left = a.parts[i] ?? 0n;
    const right = b.parts[i] ?? 0n;
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

/**
 * Flyway keeps one schema history per set of locations, and versions only collide inside one
 * history. Returns the histories a file belongs to.
 *
 * With `locations`, every entry is one history and Flyway scans its folders recursively.
 * Without it, every folder is its own history, so mysql/V9 and postgresql/V9 do not collide.
 */
export function historiesOf(path, locations = []) {
  if (locations.length > 0) {
    return locations.flatMap((folders, index) =>
      folders.some((folder) => folder === '' || path.startsWith(`${folder}/`)) ? [`#${index}`] : [],
    );
  }
  const folder = path.slice(0, path.lastIndexOf('/') + 1);
  // src/main/java/db/migration and src/main/resources/db/migration are one classpath location.
  return [folder.replace(/(^|\/)src\/([^/]+)\/(java|kotlin|groovy|scala|resources)\//, '$1src/$2/*/')];
}

/**
 * One line per schema history; the folders one Flyway instance scans together are separated by commas.
 * @returns {string[][]}
 */
export function parseLocations(text) {
  return text
    .split('\n')
    .map((line) => line.split(',').map(normalizeFolder).filter((folder) => folder !== null))
    .filter((folders) => folders.length > 0);
}

function normalizeFolder(text) {
  const folder = text.trim();
  if (folder === '') return null;
  if (/^[a-z0-9]+:/i.test(folder)) {
    throw new Error(
      `locations: "${folder}" is a Flyway location. Give the folder in the repository instead, such as src/main/resources/db/migration.`,
    );
  }
  if (/[*?]/.test(folder)) {
    throw new Error(`locations: "${folder}" has a wildcard. List the folders one by one, or leave locations empty.`);
  }
  return folder.replace(/^(\.?\/)+/, '').replace(/^\.$/, '').replace(/\/+$/, '');
}
