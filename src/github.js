// The parts of the GitHub API this action needs. It reads names only: no repository content is
// downloaded, and nothing from a pull request is ever executed.

const PULL_REQUESTS_PER_PAGE = 50;
const FILES_PER_PULL_REQUEST = 100;
const ATTEMPTS = 4;
const LONGEST_WAIT_SECONDS = 60;

const PULL_REQUESTS = `
query ($owner: String!, $name: String!, $ref: String!, $branch: String!, $context: String!, $size: Int!, $cursor: String) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) { target { oid } }
    pullRequests(states: OPEN, baseRefName: $branch, first: $size, after: $cursor, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        url
        headRefOid
        files(first: ${FILES_PER_PULL_REQUEST}) { totalCount nodes { path changeType } }
        commits(last: 1) { nodes { commit { oid status { context(name: $context) { state description } } } } }
      }
    }
  }
}`;

export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

export class GitHub {
  #token;
  #api;
  #repositoryUrl;
  #graphqlUrl;
  #sleep;

  constructor({
    token,
    repository,
    apiUrl = 'https://api.github.com',
    graphqlUrl = `${apiUrl}/graphql`,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(repository ?? '')) throw new Error(`"${repository}" is not an owner/repository name.`);
    if (!token) throw new Error('A GitHub token is required.');
    this.repository = repository;
    this.#token = token;
    this.#api = apiUrl;
    this.#repositoryUrl = `${apiUrl}/repos/${repository}`;
    this.#graphqlUrl = graphqlUrl;
    this.#sleep = sleep;
  }

  async defaultBranch() {
    return (await this.#get('')).default_branch;
  }

  async branchSha(branch) {
    const path = branch.split('/').map(encodeURIComponent).join('/');
    return (await this.#get(`/git/ref/heads/${path}`)).object.sha;
  }

  /**
   * The base branch and every open pull request against it, as of one moment.
   *
   * @param {{branch: string, folders: string[], statusContext: string, isMigration: (path: string) => boolean}} options
   *   `folders` limits what is read; empty means the whole repository.
   */
  async snapshot({ branch, folders, statusContext, isMigration }) {
    const { sha, viewer, pullRequests } = await this.#openPullRequests(branch, statusContext);
    const baseFiles = await this.#files(sha, folders);
    for (const pullRequest of pullRequests) {
      if (listIsEnough(pullRequest, isMigration)) continue;
      try {
        pullRequest.files = await this.#changesFromTrees(sha, pullRequest.headSha, folders);
      } catch (error) {
        // One unreadable pull request must not hide the result for the others.
        if (!(error instanceof GitHubError)) throw error;
        pullRequest.checked = false;
        pullRequest.unreadable = error.message;
      }
    }
    return { sha, viewer, baseFiles, pullRequests };
  }

  async #openPullRequests(branch, statusContext) {
    const [owner, name] = this.repository.split('/');
    const variables = { owner, name, branch, ref: `refs/heads/${branch}`, context: statusContext };
    const pullRequests = [];
    let first = null;
    let cursor = null;
    let size = PULL_REQUESTS_PER_PAGE;
    for (;;) {
      let data;
      try {
        data = await this.#graphql(PULL_REQUESTS, { ...variables, size, cursor });
      } catch (error) {
        // GitHub gives up on a query after ten seconds. Pull requests with long file lists need smaller pages.
        if (!(error instanceof GitHubError) || !error.tooMuch || size === 1) throw error;
        size = Math.ceil(size / 4);
        continue;
      }
      if (!data.repository) throw new GitHubError(`${this.repository} does not exist or this token cannot read it.`);
      if (!data.repository.ref) throw new GitHubError(`${this.repository} has no branch named "${branch}".`);
      first ??= { sha: data.repository.ref.target.oid, viewer: data.viewer.login };
      const page = data.repository.pullRequests;
      pullRequests.push(...page.nodes.map(toPullRequest));
      if (!page.pageInfo.hasNextPage) return { ...first, pullRequests };
      cursor = page.pageInfo.endCursor;
    }
  }

  /** Paths of all files at a commit, inside the given folders. */
  async #files(sha, folders) {
    const roots = folders.length > 0 && !folders.includes('') ? folders : [''];
    const lists = await Promise.all(
      roots.map(async (folder) => {
        let tree;
        try {
          tree = await this.#get(`/git/trees/${encodeURIComponent(folder ? `${sha}:${folder}` : sha)}?recursive=1`);
        } catch (error) {
          if (folder && error.status === 404) return [];
          throw error;
        }
        if (tree.truncated) {
          throw new GitHubError(
            folder
              ? `GitHub cannot list all files under "${folder}". Point locations at a smaller folder.`
              : 'This repository has more files than GitHub lists at once. Set locations to the folders that hold migrations.',
          );
        }
        return tree.tree.filter((entry) => entry.type === 'blob').map((entry) => (folder ? `${folder}/${entry.path}` : entry.path));
      }),
    );
    return [...new Set(lists.flat())];
  }

  /**
   * What a pull request adds and removes, from the files before and after it. Unlike the list of
   * changed files this has no length limit, and a rename shows up as one file gone and one new.
   */
  async #changesFromTrees(baseSha, headSha, folders) {
    // The first page carries up to 300 patches; the second has the merge base without them.
    const comparison = await this.#get(`/compare/${baseSha}...${headSha}?per_page=1&page=2`);
    const [before, after] = await Promise.all([
      this.#files(comparison.merge_base_commit.sha, folders),
      this.#files(headSha, folders),
    ]);
    const had = new Set(before);
    const has = new Set(after);
    return [
      ...after.filter((path) => !had.has(path)).map((path) => ({ path, status: 'added' })),
      ...before.filter((path) => !has.has(path)).map((path) => ({ path, status: 'removed' })),
    ];
  }

  setStatus(sha, status) {
    return this.#request('POST', `${this.#repositoryUrl}/statuses/${sha}`, status);
  }

  /** The oldest comment by `author` that contains `marker`. */
  async findComment(number, { marker, author }) {
    for (let page = 1; ; page++) {
      const comments = await this.#get(`/issues/${number}/comments?per_page=100&page=${page}`);
      const found = comments.find((comment) => comment.user?.login === author && comment.body?.includes(marker));
      if (found || comments.length < 100) return found ?? null;
    }
  }

  createComment(number, body) {
    // Not retried: a second attempt could leave two comments.
    return this.#request('POST', `${this.#repositoryUrl}/issues/${number}/comments`, { body }, { attempts: 1 });
  }

  updateComment(id, body) {
    return this.#request('PATCH', `${this.#repositoryUrl}/issues/comments/${id}`, { body });
  }

  deleteComment(id) {
    return this.#request('DELETE', `${this.#repositoryUrl}/issues/comments/${id}`);
  }

  #get(path) {
    return this.#request('GET', `${this.#repositoryUrl}${path}`);
  }

  async #graphql(query, variables) {
    let result;
    try {
      result = await this.#request('POST', this.#graphqlUrl, { query, variables }, { attempts: 2 });
    } catch (error) {
      if (error.status >= 500) error.tooMuch = true;
      throw error;
    }
    if (result.errors?.length > 0) {
      const error = new GitHubError(`GitHub: ${result.errors.map((e) => e.message).join('; ')}`);
      error.tooMuch = result.errors.some((e) => /timeout|something went wrong|resource limits/i.test(`${e.type} ${e.message}`));
      // A repository or branch that does not exist gets a clearer message from the caller.
      if (!(result.data && result.errors.every((e) => e.type === 'NOT_FOUND'))) throw error;
    }
    return result.data;
  }

  async #request(method, url, body, { attempts = ATTEMPTS } = {}) {
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await fetch(url, {
          method,
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${this.#token}`,
            'user-agent': 'flyway-pr-guard',
            ...(body && { 'content-type': 'application/json' }),
          },
          body: body && JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
        if (response.ok) return response.status === 204 ? null : await response.json();
      } catch (error) {
        if (attempt >= attempts) throw new GitHubError(`${method} ${this.#relative(url)}: ${error.cause?.message ?? error.message}`, 503);
        await this.#sleep(1000 * attempt);
        continue;
      }
      const seconds = secondsToWait(response, attempt);
      if (attempt >= attempts || seconds === null) {
        const detail = await response.json().then((json) => json.message, () => response.statusText);
        const error = new GitHubError(`${method} ${this.#relative(url)}: ${response.status} ${detail}`, response.status);
        error.rateLimited = response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0';
        throw error;
      }
      await this.#sleep(1000 * seconds);
    }
  }

  #relative(url) {
    return url.replace(this.#api, '');
  }
}

/** Seconds until a failed request is worth repeating, or null when repeating it cannot help. */
function secondsToWait(response, attempt) {
  if (response.status >= 500) return attempt;
  if (response.status !== 403 && response.status !== 429) return null;
  const seconds = Number(response.headers.get('retry-after') ?? NaN);
  return seconds <= LONGEST_WAIT_SECONDS ? seconds : null;
}

function toPullRequest(node) {
  const files = node.files?.nodes ?? [];
  const commit = node.commits.nodes[0]?.commit;
  const status = commit?.oid === node.headRefOid ? commit.status?.context : null;
  return {
    number: node.number,
    url: node.url,
    headSha: node.headRefOid,
    files: files.map((file) => ({ path: file.path, status: file.changeType === 'DELETED' ? 'removed' : file.changeType.toLowerCase() })),
    allFilesListed: node.files !== null && node.files.totalCount <= files.length,
    status: status ? { state: status.state.toLowerCase(), description: status.description } : null,
  };
}

/** The list has neither the old name of a renamed file nor anything past the first hundred files. */
function listIsEnough(pullRequest, isMigration) {
  if (!pullRequest.allFilesListed) return false;
  const renames = pullRequest.files.some((file) => file.status === 'renamed');
  return !renames || !pullRequest.files.some((file) => isMigration(file.path));
}
