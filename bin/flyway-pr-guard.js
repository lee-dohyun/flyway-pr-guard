#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { headline, inspect, readConfig } from '../src/action.js';
import { GitHub } from '../src/github.js';
import { parseLocations } from '../src/migrations.js';
import { linesOf, toJson } from '../src/render.js';

const USAGE = `Usage: flyway-pr-guard <owner/repository> [options]

Shows what the action would report for the open pull requests of a repository. Writes nothing.

  --base <branch>       branch to compare with (default: the default branch)
  --location <folders>  folders of one schema history, separated by commas; repeat for more histories
  --out-of-order        Flyway runs with outOfOrder=true
  --json                print the report as JSON

Needs a GitHub token in GITHUB_TOKEN or GH_TOKEN. Read access is enough.`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: 'string' },
      location: { type: 'string', multiple: true, default: [] },
      'out-of-order': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help || positionals.length !== 1) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token) throw new Error('Set GITHUB_TOKEN, for example: GITHUB_TOKEN=$(gh auth token)');

  const github = new GitHub({ token, repository: positionals[0] });
  const branch = values.base ?? (await github.defaultBranch());
  const config = { ...readConfig({}), locations: parseLocations(values.location.join('\n')), outOfOrder: values['out-of-order'] };
  const result = await inspect(github, branch, config);

  if (values.json) {
    console.log(JSON.stringify(toJson(result.report, { branch, sha: result.sha }), null, 2));
  } else {
    console.log(headline(result, branch));
    for (const line of linesOf(result.report, branch)) console.log(`  ${line}`);
  }
  return 0;
}

main().then(
  (exitCode) => {
    process.exitCode = exitCode;
  },
  (error) => {
    console.error(error.message);
    process.exitCode = 1;
  },
);
