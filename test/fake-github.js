import { createServer } from 'node:http';

/**
 * Enough of GitHub to run the action against: commits are lists of files, a branch and pull
 * requests point at them, and statuses and comments are kept so a test can look at the end state.
 */
export class FakeGitHub {
  repository = 'acme/shop';
  viewer = 'github-actions[bot]';
  #commits = new Map();
  #server;
  #count = 0;

  constructor({ main = [], pullRequests = {} } = {}) {
    this.writes = [];
    this.requests = [];
    this.statuses = new Map();
    this.comments = new Map();
    /** Return {status, body, headers} to answer a request differently, or nothing to answer it normally. */
    this.intercept = () => undefined;
    this.main = this.commit(main);
    this.open = new Map();
    for (const [number, change] of Object.entries(pullRequests)) this.push(Number(number), change);
  }

  commit(files) {
    const sha = (++this.#count).toString(16).padStart(40, 'c');
    this.#commits.set(sha, [...files]);
    return sha;
  }

  /** Points a pull request at a new head commit made from the current main. */
  push(number, { adds = [], removes = [], renames = {}, unlisted = 0 }) {
    const removed = new Set([...removes, ...Object.keys(renames)]);
    const files = this.#commits.get(this.main).filter((path) => !removed.has(path));
    const nodes = [
      ...adds.map((path) => ({ path, changeType: 'ADDED' })),
      ...removes.map((path) => ({ path, changeType: 'DELETED' })),
      ...Object.values(renames).map((path) => ({ path, changeType: 'RENAMED' })),
    ];
    const head = this.commit([...files, ...adds, ...Object.values(renames)]);
    // The first `unlisted` files push the real changes out of the first page.
    const filler = Array.from({ length: Math.min(unlisted, 100) }, (_, i) => ({ path: `docs/${i}.md`, changeType: 'ADDED' }));
    this.open.set(number, { number, head, mergeBase: this.main, nodes: [...filler, ...nodes].slice(0, 100), totalCount: unlisted + nodes.length });
  }

  merge(number) {
    const { head, mergeBase } = this.open.get(number);
    const before = new Set(this.#commits.get(mergeBase));
    const after = new Set(this.#commits.get(head));
    const kept = this.#commits.get(this.main).filter((path) => after.has(path) || !before.has(path));
    this.main = this.commit([...kept, ...[...after].filter((path) => !before.has(path))]);
    this.open.delete(number);
  }

  /** "success: V2 is free on main" for the current head of a pull request, or null. */
  statusOf(number) {
    const status = this.statuses.get(this.open.get(number).head);
    return status ? `${status.state}: ${status.description}` : null;
  }

  async start() {
    this.#server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks)) : null;
      const path = decodeURIComponent(request.url);
      this.requests.push(`${request.method} ${path}`);
      const answer = this.intercept({ method: request.method, path, body }) ?? this.#answer(request.method, path, body);
      response.writeHead(answer.status ?? 200, { 'content-type': 'application/json', connection: 'close', ...answer.headers });
      response.end(answer.status === 204 ? undefined : JSON.stringify(answer.body ?? {}));
    });
    await new Promise((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${this.#server.address().port}`;
    return this;
  }

  stop() {
    return new Promise((resolve) => this.#server.close(resolve));
  }

  #answer(method, path, body) {
    if (path === '/graphql') return { body: { data: this.#pullRequests(body.variables) } };
    const route = path.slice(`/repos/${this.repository}`.length);
    let match;
    if (method === 'GET' && route === '') return { body: { default_branch: 'main' } };
    if ((match = route.match(/^\/git\/ref\/heads\/(.+)$/))) return match[1] === 'main' ? { body: { object: { sha: this.main } } } : notFound;
    if ((match = route.match(/^\/git\/trees\/([^:?]+)(?::([^?]+))?\?recursive=1$/))) return this.#tree(match[1], match[2]);
    if ((match = route.match(/^\/compare\/\w+\.\.\.(\w+)\?/))) {
      const pullRequest = [...this.open.values()].find(({ head }) => head === match[1]);
      return { body: { merge_base_commit: { sha: pullRequest.mergeBase } } };
    }
    if (method === 'POST' && (match = route.match(/^\/statuses\/(\w+)$/))) {
      if ([...body.description].length > 140) return { status: 422, body: { message: 'description is too long (maximum is 140 characters)' } };
      this.writes.push(`status ${this.#numberOf(match[1])} ${body.state}`);
      this.statuses.set(match[1], body);
      return { status: 201, body };
    }
    if ((match = route.match(/^\/issues\/(\d+)\/comments/))) {
      const comments = this.comments.get(Number(match[1])) ?? [];
      if (method === 'GET') return { body: comments };
      this.writes.push(`comment ${match[1]}`);
      const comment = { id: ++this.#count, user: { login: this.viewer }, body: body.body };
      this.comments.set(Number(match[1]), [...comments, comment]);
      return { status: 201, body: comment };
    }
    if (method === 'PATCH' && (match = route.match(/^\/issues\/comments\/(\d+)$/))) {
      const comment = [...this.comments.values()].flat().find(({ id }) => id === Number(match[1]));
      this.writes.push(`edit comment ${[...this.comments].find(([, comments]) => comments.includes(comment))[0]}`);
      comment.body = body.body;
      return { body: comment };
    }
    if (method === 'DELETE' && (match = route.match(/^\/issues\/comments\/(\d+)$/))) {
      const [number, comments] = [...this.comments].find(([, list]) => list.some(({ id }) => id === Number(match[1])));
      this.writes.push(`delete comment ${number}`);
      this.comments.set(number, comments.filter(({ id }) => id !== Number(match[1])));
      return { status: 204 };
    }
    return notFound;
  }

  #numberOf(sha) {
    return `#${[...this.open.values()].find(({ head }) => head === sha)?.number}`;
  }

  #tree(sha, folder) {
    const files = this.#commits.get(sha);
    if (!files) return notFound;
    const paths = folder ? files.filter((path) => path.startsWith(`${folder}/`)).map((path) => path.slice(folder.length + 1)) : files;
    if (folder && paths.length === 0) return notFound;
    return { body: { truncated: false, tree: [{ type: 'tree', path: 'V9__folder.sql' }, ...paths.map((path) => ({ type: 'blob', path }))] } };
  }

  #pullRequests({ branch, size, cursor, context }) {
    if (branch !== 'main') return { viewer: { login: this.viewer }, repository: { ref: null, pullRequests: null } };
    const all = [...this.open.values()].sort((a, b) => a.number - b.number);
    const from = Number(cursor ?? 0);
    return {
      viewer: { login: this.viewer },
      repository: {
        ref: { target: { oid: this.main } },
        pullRequests: {
          pageInfo: { hasNextPage: from + size < all.length, endCursor: String(from + size) },
          nodes: all.slice(from, from + size).map(({ number, head, nodes, totalCount }) => {
            const status = this.statuses.get(head);
            const own = status?.context === context ? { state: status.state.toUpperCase(), description: status.description } : null;
            return {
              number,
              url: `https://github.com/${this.repository}/pull/${number}`,
              headRefOid: head,
              files: { totalCount, nodes },
              commits: { nodes: [{ commit: { oid: head, status: status ? { context: own } : null } }] },
            };
          }),
        },
      },
    };
  }
}

const notFound = { status: 404, body: { message: 'Not Found' } };
