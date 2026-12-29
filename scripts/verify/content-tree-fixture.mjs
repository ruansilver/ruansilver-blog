import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createRepository, sha256 } from './admin-writing-fixture.mjs';

export const root = 'src/content/posts/';
export const file = id => root + id + '.mdoc';
export function posts(count = 5) {
  return Array.from({ length: count }, (_, index) => {
    const id = ['one', 'two', 'three', 'four', 'five'][index] || 'item-' + index;
    const header = ['---', 'title: Post ' + id, 'category: Test', 'tags: [tag-' + id + ']',
      'date: 2026-06-09', 'draft: ' + (index === 2), 'order: ' + index, '---'];
    return [file(id), [...header, 'Body ' + id, ''].join('\n')];
  });
}

export async function treeRepository(count, baseline) {
  const repo = await createRepository();
  for (const name of repo.files.keys()) if (name.startsWith(root)) repo.files.delete(name);
  for (const [path, text] of posts(count)) repo.files.set(path, text);
  const respond = repo.respond;
  const snapshots = new Map();
  repo.advance = () => { repo.head = sha256(repo.head).slice(0, 40); };
  const stats = repo.stats = { directories: 0, articles: 0, refs: 0, peak: 0, apiWrites: 0, validVersions: [] };
  let active = 0;
  repo.respond = async (url, method, body) => {
    const path = decodeURIComponent(url.pathname);
    if (path.endsWith('/git/ref/heads/main')) {
      stats.refs++;
      snapshots.set(repo.head, new Map(repo.files));
      assert.equal(method, 'GET');
      return { json: { ref: 'refs/heads/main', object: { sha: repo.head } } };
    }
    if (path.includes('/contents/' + root.slice(0, -1))) {
      const ref = url.searchParams.get('ref');
      if (baseline) assert.equal(ref, 'main');
      else assert.ok(snapshots.has(ref), 'read must use an observed immutable head');
      const directory = path.endsWith('/posts');
      if (directory) stats.directories++;
      else stats.articles++;
      stats.peak = Math.max(stats.peak, ++active);
      try {
        const response = await respond(url, method, body, snapshots.get(ref));
        const gate = repo.read?.(path, directory);
        if (gate?.wait) await gate.wait;
        if (gate?.ms) await delay(gate.ms);
        return gate?.status ? { status: gate.status } : response;
      } finally { active--; }
    }
    if (path === '/graphql' && body?.query.includes('MoveContentTree')) {
      stats.apiWrites++;
      const { branch, expectedHeadOid } = body.variables.input;
      assert.deepEqual(branch, { repositoryNameWithOwner: 'ruansilver/ruansilver', branchName: 'main' });
      assert.equal(method, 'POST');
      if (repo.fault === 'stale') repo.advance();
      stats.validVersions.push(expectedHeadOid === repo.head);
      if (repo.fault === 'offline') return { abort: true };
      if (repo.fault === 'denied') return { json: { errors: [{ type: 'FORBIDDEN', message: 'Denied' }] } };
      const response = await respond(url, method, body);
      if (response.json.errors) return response;
      const payload = response.json.data.createCommitOnBranch;
      payload.ref = { target: { oid: payload.commit.oid, url: 'https://example.test/commit' } };
      if (repo.fault === 'lost') return { abort: true };
      if (repo.fault === 'late') { await repo.receipt; repo.returned = true; }
      if (repo.fault === 'malformed') return { json: { data: {} } };
      return response;
    }
    return respond(url, method, body);
  };
  return repo;
}

// A real origin-private directory in a new, non-persistent Chrome context. Only the picker and fault are simulated.
export async function localDirectory(page, entries) {
  await page.evaluate(async entries => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(crypto.randomUUID(), { create: true });
    let directory = root;
    for (const part of ['src', 'content', 'posts']) directory = await directory.getDirectoryHandle(part, { create: true });
    window.writeSample = async (name, value) => {
      const handle = await directory.getFileHandle(name, { create: true });
      const writer = await handle.createWritable();
      await writer.write(value);
      await writer.close();
    };
    for (const [path, value] of entries) await window.writeSample(path.split('/').at(-1), value);
    window.readSamples = async () => {
      const files = {};
      for await (const [name, handle] of directory.entries()) files[name] = await (await handle.getFile()).text();
      return files;
    };
    window.showDirectoryPicker = async () => root;
    const create = FileSystemFileHandle.prototype.createWritable;
    window.writeCalls = 0;
    FileSystemFileHandle.prototype.createWritable = function (...args) {
      if (++window.writeCalls === window.failAt) throw new DOMException('Fixture write failed', 'NotAllowedError');
      return create.apply(this, args);
    };
  }, entries);
}
