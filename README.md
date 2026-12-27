# Flyway PR Guard

A GitHub Action that tells you when two pull requests use the same Flyway version, before merging one of them breaks the other.

Two branches both add version 31:

```
main           V31__add_index.sql       merged an hour ago
pull request   V31__create_coupons.sql  all checks green, no conflicts
```

Git sees two different files, so there is no conflict. The checks on the pull request are green because they ran before the other `V31` reached `main`. After the merge, Flyway stops with `Found more than one migration with version 31`.

This action looks at all open pull requests again whenever the base branch or one of them changes, and sets a commit status on each one that adds a migration:

| Status | What it means |
|---|---|
| ❌ `V31 is already on main: V31__add_index.sql` | Merging now breaks Flyway. |
| ❌ `V30 is lower than V31, which is already on main` | A database that has run `V31` refuses `V30`. Tests that start from an empty database pass, so they do not show it. |
| ✅ `V32 is also added by #168. Whichever merges second must renumber` | Fine to merge now. Turns red if #168 is merged first. |
| ✅ `V33 is free on main` | Nothing else uses this version. |

## Do you need it?

Probably not, if you use a merge queue or require branches to be up to date before merging, and your checks run the migrations. Those checks find the first case. They miss the second one if they start from an empty database.

## Try it on your repository

This prints what the action would report. It reads file names and writes nothing.

```sh
GITHUB_TOKEN=$(gh auth token) npx --yes github:lee-dohyun/flyway-pr-guard owner/repository
```

```
main at fdab891 has 3 versioned migrations. Pull requests: 4 open, 3 with new migrations.
  ✗ #4  V3 is already on main: V3__add_delivery_date.sql
  ! #5  V4 is also added by #6. Whichever merges second must renumber
  ! #6  V4 is also added by #5. Whichever merges second must renumber
```

This is the output for a [demo in this repository](https://github.com/lee-dohyun/flyway-pr-guard/pulls?q=is%3Apr+label%3Ademo). [#4](https://github.com/lee-dohyun/flyway-pr-guard/pull/4) had to be renumbered because its version was taken, and [#7](https://github.com/lee-dohyun/flyway-pr-guard/pull/7) is red because a higher version was merged first.

## Setup

```yaml
# .github/workflows/flyway-version.yml
name: Flyway version
on:
  push:
    branches: [main]
  pull_request:
    types: [opened, reopened, synchronize, edited, closed]
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: read
  statuses: write

jobs:
  compare:
    runs-on: ubuntu-latest
    steps:
      - uses: lee-dohyun/flyway-pr-guard@v0.1.0
```

There is no checkout step, and with Flyway's default naming there is nothing to configure: migrations are found by their file names.

**To make it a required check**, run the workflow once by hand, so that pull requests that are already open get a status too. Then require `Flyway version`. If you take pull requests from forks, read the next section first. Do not require it on a branch with a merge queue: merge groups do not get the status, so the queue would wait for it.

### Pull requests from forks

GitHub gives runs for a pull request from a fork a token that cannot set a status. If there is a collision, the job itself fails instead. The status follows with the next push to `main`.

To set it right away, also start the action after a workflow of yours that runs on pull requests, such as your tests. GitHub gives that run a token that can write.

```yaml
on:
  # ... as above, and:
  workflow_run:
    workflows: [CI]
    types: [requested]
```

## Inputs

All of them are optional.

| Input | Default | |
|---|---|---|
| `locations` | every folder is its own history | Folders that hold migrations. See below. |
| `out-of-order` | `false` | Set to `true` if you run Flyway with `outOfOrder=true`. Lower versions are then fine. |
| `comment` | `false` | Also explain a collision in a comment. The action keeps one comment per pull request up to date. Needs `pull-requests: write`. |
| `status-context` | `Flyway version` | Name of the commit status. |
| `base-branch` | the pushed branch, or the base of the pull request | Branch to compare with. After another workflow, it is the default branch. |
| `sql-migration-prefix`, `sql-migration-separator`, `sql-migration-suffixes` | `V`, `__`, `.sql` | The same as Flyway's settings with these names. |
| `dry-run` | `false` | Print the result, write nothing. |
| `github-token` | the token of the workflow | |

The output `report` holds the result as JSON. It contains file names from pull requests, so pass it to scripts through `env`, not inside `run`.

### Which files can collide

Versions only collide inside one schema history. Without `locations`, every folder counts as one, so `mysql/V9__a.sql` and `postgresql/V9__b.sql` are fine. `src/main/resources/db/migration` and `src/main/java/db/migration` count as the same folder, because Flyway finds both under `classpath:db/migration`.

Set `locations` when one Flyway instance reads several folders, or when migrations are sorted into subfolders. Write one line per schema history, with its folders separated by commas. Subfolders are included, as in Flyway.

```yaml
      - uses: lee-dohyun/flyway-pr-guard@v0.1.0
        with:
          locations: |
            db/common, db/mysql
            db/common, db/postgresql
```

### Which versions are equal

The ones Flyway treats as equal: `V1`, `V1_0`, `V1.0` and `V01` are the same version, `V1_1` is a different one. SQL files, Kotlin and Java classes, and script migrations share one sequence. [`recorded.tsv`](test/flyway/recorded.tsv) lists what Flyway itself answers for dozens of file names and combinations, and the tests compare the action with that list. CI asks Flyway 9 to 13 again on every change.

## Limits

- The status changes when the job has run. In the demo that was 10 to 12 seconds after a merge, and it takes longer when runners are busy. Two merges within that time can still collide. Only a merge queue or up-to-date branches close that gap.
- Only versioned migrations are compared. Repeatable (`R__`), undo (`U`) and baseline (`B`) migrations are ignored.
- Class-based migrations are recognized by a file name such as `V5__Backfill.java`. A class that returns its version from code is not.
- A commit has one status per name. If you open the same branch against two base branches, give each base branch its own `status-context`.
- Not tested yet: a pull request from a real fork, private repositories, and GitHub Enterprise Server.

## Security

The action reads names of files, branches and pull requests, and writes the status and the optional comment. It does not check out, download or run anything from a pull request, so a pull request from a fork cannot make use of the token. Characters in file names that could end up as workflow commands or markup are replaced.

It has no dependencies and no build step. What you read in [`src`](src) is what runs. To be sure it stays what you have read, pin it to a commit: `uses: lee-dohyun/flyway-pr-guard@<commit SHA> # v0.1.0`.

## Development

```sh
npm test
```

Needs Node 20 or later and no installation. To ask Flyway the recorded questions again, see the `flyway` job in [`ci.yml`](.github/workflows/ci.yml).

The first version was a [shell script](https://github.com/lee-dohyun/product.api/blob/877ae9405cddbc198a390a5fa6f179ecfeb2f785/scripts/ci/flyway-open-pr-guard.sh) in one of my own services, written after two pull requests that both added `V17` had broken its build.

## License

[Apache License 2.0](LICENSE). Flyway is a registered trademark of Boxfuse GmbH, owned by Red Gate Software Ltd. This project is not affiliated with them.
