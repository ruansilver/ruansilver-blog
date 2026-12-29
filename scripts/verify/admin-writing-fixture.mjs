// S017's in-memory GitHub model, with versioned files, media and a strict network boundary.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const ORIGIN = 'http://127.0.0.1:43127';
const USER = { backendName: 'github', token: 'offline-only', id: 27, name: 'Fixture', login: 'fixture', email: 'fixture@example.test', avatarURL: '', profileURL: '', bot: false };
export const SAMPLE = 'bilibilicapture';
export const POST = 'src/content/posts/simple.mdoc';
const NOTE = 'src/content/notes/simple-note.mdoc';
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const oid = bytes => createHash('sha1').update(bytes).digest('hex');
const API = 'https://api.github.com';
const REPO = '/repos/ruansilver/ruansilver';
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.yml': 'text/yaml', '.png': 'image/png', '.jpg': 'image/jpeg' };

export async function createRepository() {
  const files = new Map([
    [POST, '---\ntitle: Simple Post\ndescription: 旧摘要\ncategory: Test\ntags: []\ncover: /img/avatar.jpg\ndate: 2026-11-19\nupdated: 2026-11-20\nparent: ""\norder: 0\ndraft: false\n---\n普通正文。\n'],
    [NOTE, '---\nslug: simple-note\ntitle: Simple Note\ndate: 2026-11-19\nimages:\n  - /img/avatar.jpg\ntags: []\ndraft: false\n---\n随心正文。\n'],
    ['src/content/posts/long.mdoc', '---\ntitle: Long Post\ncategory: Test\ncover: /img/avatar.jpg\ndate: 2026-01-31\ndraft: false\n---\n' + '一段较长的正文。\n\n'.repeat(500)],
  ]);
  for (const name of ['home', 'immersive-pages', 'focus-defaults', 'clock-defaults']) {
    const path = 'src/data/' + name + '.json';
    files.set(path, await readFile(path, 'utf8'));
  }
  const sample = 'src/content/posts/' + SAMPLE + '.mdoc';
  files.set(sample, await readFile(sample, 'utf8'));
  for (const path of ['public/img/avatar.jpg', 'public/img/covers/bilibilicapture/cover.png', 'public/img/content/bilibilicapture/QQ20260609-100547.png']) {
    files.set(path, await readFile(path));
  }
  const repo = { files, head: oid('initial'), writes: [], attempts: 0, requests: [], errors: [], loaded: {}, blocked: [] };
  // Keep previously advertised objects available to in-flight CMS reads after a branch change.
  const objects = new Map();
  const info = ([path, bytes]) => {
    const sha = oid(bytes);
    objects.set(sha, bytes);
    return { path, type: 'blob', sha, size: Buffer.byteLength(bytes) };
  };

  function graphql({ query, variables }) {
    if (/^\s*mutation/.test(query)) {
      repo.attempts++;
      const { expectedHeadOid, fileChanges: { additions, deletions } } = variables.input;
      if (repo.conflict) repo.head = oid('concurrent');
      if (expectedHeadOid !== repo.head) return { errors: [{ type: 'STALE_DATA', message: 'Branch head changed' }] };
      assert.equal(deletions?.length ?? 0, 0);
      for (const { path, contents } of additions) {
        assert.match(path, /^(src\/content\/(notes|posts)\/[\w-]+\.mdoc|public\/img\/[\w./-]+)$/);
        assert.ok(!path.includes('..') && !path.includes(SAMPLE));
        const bytes = Buffer.from(contents, 'base64');
        objects.set(oid(bytes), bytes);
        files.set(path, path.endsWith('.mdoc') ? bytes.toString() : bytes);
      }
      repo.writes.push(additions.map(item => item.path));
      repo.head = oid(repo.head + JSON.stringify(additions));
      const commit = { oid: repo.head, committedDate: new Date().toISOString() };
      for (const [, index, path] of query.matchAll(/file_(\d+): file\(path: "([^"]+)"\)/g)) commit['file_' + index] = { oid: oid(files.get(path)) };
      return { data: { createCommitOnBranch: { commit } } };
    }
    const repository = { ref: { target: { oid: repo.head, history: { nodes: [{ oid: repo.head, message: 'fixture' }] } } } };
    for (const [, index, sha] of query.matchAll(/content_(\d+): object\(oid: "([^"]+)"\)/g)) {
      assert.ok(objects.has(sha), 'CMS requested an unknown object');
      repository['content_' + index] = { text: objects.get(sha).toString() };
    }
    for (const [, index] of query.matchAll(/commit_(\d+):/g)) {
      const author = { name: USER.name, email: USER.email, user: { databaseId: USER.id, login: USER.login } };
      repository['commit_' + index] = { target: { history: { nodes: [{ author, committedDate: '2026-11-19T00:00:00Z' }] } } };
    }
    return { data: { repository } };
  }

  repo.respond = async (url, method, body, snapshot = files) => {
    if (url.origin === API && url.pathname === '/graphql' && method === 'POST') return { json: graphql(body) };
    assert.equal(method, 'GET');
    if (url.origin === 'https://unpkg.com') return { json: { version: '0.182.0' } };
    if (url.origin === 'https://cdn.jsdelivr.net') return { status: 204 };
    if (url.origin === 'https://www.githubstatus.com') return { json: { status: { indicator: 'none' } } };
    assert.equal(url.origin, API);
    const path = decodeURIComponent(url.pathname);
    if (path === '/user') return { json: { id: USER.id, login: USER.login, name: USER.name, email: USER.email, type: 'User' } };
    if (path === REPO || path === REPO + '/collaborators/fixture') return { json: { full_name: REPO.slice(7), default_branch: 'main', permissions: { pull: true, push: true } } };
    if (path === REPO + '/branches/main') return { json: { commit: { id: repo.head, sha: repo.head, message: 'fixture' } } };
    if (path === REPO + '/git/ref/heads/main') return { json: { ref: 'refs/heads/main', object: { sha: repo.head } } };
    if (path.startsWith(REPO + '/git/trees/')) return { json: { tree: [...files].map(info), truncated: false } };
    if (path.startsWith(REPO + '/git/blobs/')) {
      const bytes = objects.get(path.split('/').at(-1));
      return { json: { content: Buffer.from(bytes).toString('base64'), encoding: 'base64' } };
    }
    if (path.startsWith(REPO + '/contents/')) {
      const name = path.slice((REPO + '/contents/').length);
      const item = file => ({ ...info([file, snapshot.get(file)]), name: file.split('/').at(-1), type: 'file' });
      if (snapshot.has(name)) return { json: { ...item(name), content: Buffer.from(snapshot.get(name)).toString('base64'), encoding: 'base64' } };
      const children = [...snapshot.keys()].filter(file => file.startsWith(name + '/') && !file.slice(name.length + 1).includes('/'));
      return children.length ? { json: children.map(item) } : { status: 404 };
    }
    throw Error('Unmapped fixture route ' + path);
  };
  return repo;
}

async function serveAsset(root, pathname, transform) {
  const path = resolve(root, '.' + pathname + (pathname.endsWith('/') ? 'index.html' : ''));
  assert.ok(path.startsWith(resolve(root) + sep));
  const type = MIME[extname(path)];
  if (!type) return { status: 404 };
  const bytes = await readFile(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!bytes) return { status: 404 };
  const body = transform?.(pathname, bytes) ?? bytes;
  return { body, contentType: type + (type.startsWith('text/') ? '; charset=utf-8' : '') };
}

export async function openWorkspace(browser, repo, { zone = 'Asia/Singapore', mixed = false, mobile = false, transform, root = process.env.ADMIN_ROOT || 'public' } = {}) {
  const context = await browser.newContext({ timezoneId: zone, serviceWorkers: 'block', hasTouch: mobile,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 960 } });
  context.setDefaultTimeout(6000);
  await context.addInitScript(({ user, mixed, origin }) => {
    if (location.origin !== origin || window !== window.top) return;
    localStorage.setItem('sveltia-cms.user', JSON.stringify(user));
    if (mixed) {
      for (const key of ['FullYear', 'Month', 'Date', 'Day', 'Hours', 'Minutes', 'Seconds', 'Milliseconds']) {
        Date.prototype['get' + key] = Date.prototype['getUTC' + key];
      }
      Date.prototype.getTimezoneOffset = () => 0;
    }
  }, { user: USER, mixed, origin: ORIGIN });
  context.on('weberror', error => repo.errors.push(error.error().message));
  // No passthrough, even for loopback. The browser never contacts a live GitHub repository.
  await context.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    try {
      if (url.origin === ORIGIN) {
        assert.equal(req.method(), 'GET');
        const response = await serveAsset(root, url.pathname, transform);
        if (response.body && url.pathname.startsWith('/admin/')) repo.loaded[url.pathname] = sha256(response.body);
        return await route.fulfill(response);
      }
      const path = url.pathname;
      const started = performance.now();
      const body = req.postDataJSON();
      const mode = /^\s*mutation/.test(body?.query) ? 'write' : 'read';
      const gate = repo.gate?.(path, mode);
      if (gate?.waitMs) await delay(gate.waitMs);
      const response = gate?.status ? { status: gate.status } : await repo.respond(url, req.method(), body);
      repo.requests.push({ path, mode, status: response.status || 200, ms: Math.round(performance.now() - started) });
      if (response.abort) return await route.abort();
      await route.fulfill(response);
    } catch (error) {
      repo.blocked.push([url.origin, url.pathname, error.message]);
      await route.abort().catch(() => {});
      await context.close();
    }
  });
  return context;
}
