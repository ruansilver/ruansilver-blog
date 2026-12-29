import { parsePostSource, updateFrontmatter } from './content-tree-model.js';

const REPO = 'ruansilver/ruansilver';
const BRANCH = 'main';
const ROOT = 'src/content/posts';
const API = 'https://api.github.com/repos/' + REPO;
const READ_CONCURRENCY = 4;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function conflict() {
  return new Error('版本冲突，内容或同级顺序已变化');
}

function headers(token) {
  return {
    Authorization: 'Bearer ' + token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

async function get(task, path) {
  task.check();
  const response = await fetch(API + path, { headers: headers(task.token), signal: task.signal, cache: 'no-store' });
  if (!response.ok) {
    if ([401, 403].includes(response.status)) throw new Error('请检查 GitHub 登录和仓库权限');
    throw new Error('GitHub 请求失败（' + response.status + '）');
  }
  return response.json();
}

async function readHead(task) {
  const ref = await get(task, '/git/ref/heads/' + BRANCH);
  if (ref?.ref !== 'refs/heads/' + BRANCH || !/^[a-f0-9]{40}$/.test(ref.object?.sha)) throw new Error('无法确认 GitHub 分支版本');
  return ref.object.sha;
}

function parseFile(bytes, path) {
  try {
    return parsePostSource(decoder.decode(bytes), path);
  } catch {
    throw new Error('无法安全解析 ' + path + '，请检查编码和文章头部');
  }
}

export async function readGitHub(task) {
  const head = await readHead(task);
  const contents = path => get(task, '/contents/' + path.split('/').map(encodeURIComponent).join('/') + '?ref=' + encodeURIComponent(head));
  const paths = [];
  async function walk(directory) {
    const items = await contents(directory);
    // Contents may truncate a listing at 1,000 entries. Never save a partial tree.
    if (!Array.isArray(items) || items.length >= 1000) throw new Error('无法确认目录完整性');
    for (const item of items) {
      if (item.path !== directory + '/' + item.name || /^(?:\.{1,2})$|[\\/]/.test(item.name)) throw new Error('目录路径异常');
      if (item.type === 'dir') await walk(item.path);
      else if (/\.(mdoc|md)$/i.test(item.name)) {
        if (item.type !== 'file') throw new Error('内容必须是普通文件');
        paths.push(item.path);
      }
    }
  }
  await walk(ROOT);
  const entries = [];
  const queue = paths.entries();
  async function worker() {
    for (const [i, path] of queue) {
      const value = await contents(path);
      if (value.path !== path || value.encoding !== 'base64' || !value.content || value.target) {
        throw new Error('无法取得完整文章 ' + path);
      }
      const bytes = Uint8Array.from(atob(value.content), c => c.charCodeAt(0));
      if (bytes.length !== value.size) throw new Error('文章内容不完整 ' + path);
      entries[i] = parseFile(bytes, path);
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, paths.length) }, worker));
  return { entries, head };
}

export function prepareChanges(move) {
  // Parse all outputs before the first write, including renumbered siblings.
  return move.updates.map(({ id, path, parentId, order }) => {
    const entry = move.tree.byId.get(id);
    const source = updateFrontmatter(entry.source, parentId, order);
    return parsePostSource(source, path);
  });
}

function encodeBase64(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export async function commitGitHub(task, head, changes) {
  if (await readHead(task) !== head) throw conflict();
  const input = {
    branch: { repositoryNameWithOwner: REPO, branchName: BRANCH },
    expectedHeadOid: head,
    message: { headline: '调整博客内容树层级' },
    fileChanges: { additions: changes.map(entry => ({ path: entry.path, contents: encodeBase64(entry.source) })) },
  };
  const body = JSON.stringify({
    query: 'mutation MoveContentTree($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } ref { target { ... on Commit { oid } } } } }',
    variables: { input },
  });
  task.check();
  task.sent = true;
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST', headers: { ...headers(task.token), 'content-type': 'application/json' }, body, signal: task.signal,
  });
  if ([400, 401, 403, 404, 422].includes(response.status)) {
    task.sent = false;
    throw new Error('GitHub 拒绝提交（' + response.status + '）');
  }
  const result = await response.json();
  const receipt = result?.data?.createCommitOnBranch;
  const oid = receipt?.commit?.oid;
  if (!receipt && result?.errors?.some(error => ['STALE_DATA', 'FORBIDDEN', 'UNPROCESSABLE'].includes(error.type))) {
    task.sent = false;
    if (result.errors.some(error => error.type === 'STALE_DATA')) throw conflict();
    throw new Error('GitHub 拒绝提交，请检查权限和分支状态');
  }
  if (!response.ok || result?.errors?.length || !/^[a-f0-9]{40}$/.test(oid) || oid === head || oid !== receipt.ref?.target?.oid) {
    throw new Error('未取得可靠提交回执');
  }
  return oid;
}

export async function readLocal(task, root) {
  const entries = [];
  async function walk(directory, prefix) {
    for await (const [name, handle] of directory.entries()) {
      task.check();
      const path = prefix + '/' + name;
      if (handle.kind === 'directory') await walk(handle, path);
      else if (/\.(mdoc|md)$/i.test(name)) {
        const file = await handle.getFile();
        entries.push(parseFile(await file.arrayBuffer(), path));
      }
    }
  }
  let posts = root;
  for (const part of ROOT.split('/')) posts = await posts.getDirectoryHandle(part);
  await walk(posts, ROOT);
  return { entries, head: null };
}

export function matchesSnapshot(entries, snapshot) {
  return entries.length === snapshot.size && entries.every(entry => entry.source === snapshot.get(entry.path));
}

export async function saveLocal(task, root, entries, changes) {
  const expected = new Map(entries.map(entry => [entry.path, entry.source]));
  async function verify() {
    const current = await readLocal(task, root);
    if (!matchesSnapshot(current.entries, expected)) throw conflict();
    task.check();
  }
  await verify();
  for (const change of changes) {
    const parts = change.path.split('/');
    const name = parts.pop();
    let directory = root;
    for (const part of parts) directory = await directory.getDirectoryHandle(part);
    const handle = await directory.getFileHandle(name);
    task.check();
    const writer = await handle.createWritable({ mode: 'exclusive' });
    try {
      task.check();
      await writer.write(change.source);
      // The staged file is not visible until close. Check even siblings that need no patch.
      await verify();
      task.closing = change.id;
      await writer.close();
      task.done.push(change.id);
      task.closing = null;
      expected.set(change.path, change.source);
    } finally {
      if (!task.done.includes(change.id)) await writer.abort().catch(() => {});
    }
  }
  await verify();
}
