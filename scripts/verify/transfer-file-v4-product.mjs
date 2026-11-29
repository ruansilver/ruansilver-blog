import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { build } from 'esbuild';

// Keep the whole committed frontend graph: importing today's protocol into a
// historical controller would silently turn a mixed-version test into new/new.
export const FILE_V4_PRODUCT_REVISION = '6fd70186e632b76315c05ef6310878578d1d96a7';
export async function buildFileV4Product(directory, { observe = false, contentCounters = false } = {}) {
  assert.ok(!contentCounters || observe, 'Content counters require read-only observation');
  const execute = promisify(execFile);
  const { stdout: lockfile } = await execute('git', ['show', `${FILE_V4_PRODUCT_REVISION}:package-lock.json`], { maxBuffer: 4 * 1024 * 1024 });
  const lockfileSha256 = createHash('sha256').update(lockfile).digest('hex');
  assert.equal(createHash('sha256').update(await readFile('package-lock.json')).digest('hex'), lockfileSha256,
    'Pinned v4 dependency lock changed; use its matching dependency checkout for this fixture');
  const { stdout: listing } = await execute('git', ['ls-tree', '-r', '--name-only', FILE_V4_PRODUCT_REVISION, 'src/lib/transfer']);
  const inputs = [];
  for (const file of [...listing.trim().split('\n'), 'src/lib/immersive-pages/screen-wake-lock.ts', 'src/pages/transfer.astro']) {
    const { stdout } = await execute('git', ['show', `${FILE_V4_PRODUCT_REVISION}:${file}`], { maxBuffer: 4 * 1024 * 1024 });
    const target = path.join(directory, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, stdout);
    inputs.push({ path: file, sha256: createHash('sha256').update(stdout).digest('hex') });
  }
  const source = await readFile(path.join(directory, 'src/pages/transfer.astro'), 'utf8');
  const bundle = await build({ stdin: { contents: source.match(/<script>([\s\S]*?)<\/script>/)[1]
      + (observe ? '\nimport { fileResources } from "../lib/transfer/file-resources"; window.__catalogResources = fileResources;' : ''),
    resolveDir: path.resolve(directory, 'src/pages'), loader: 'ts' }, bundle: true, write: false, format: 'esm',
    platform: 'browser', metafile: true, plugins: observe ? [{ name: 'observe-frozen-file-owners', setup(build) {
      build.onLoad({ filter: contentCounters ? /(?:transfer-controller|file-protocol|file-download)\.ts$/ : /transfer-controller\.ts$/ }, async args => {
        const contents = await readFile(args.path, 'utf8');
        if (args.path.endsWith('file-protocol.ts')) {
          const anchor = 'export function createFileIntegrity(sizeBytes: number) {';
          assert.equal(contents.split(anchor).length, 2);
          return { loader: 'ts', contents: contents.replace(anchor, anchor + '\nwindow.__catalogCounters.integrity++;') };
        }
        if (args.path.endsWith('file-download.ts')) {
          const anchor = 'export async function openFileDownload(suggestedName: string, sizeBytes: number, signal: AbortSignal): Promise<FileDownload> {';
          assert.equal(contents.split(anchor).length, 2);
          return { loader: 'ts', contents: contents.replace(anchor, anchor + '\nwindow.__catalogCounters.sinks++;') };
        }
        const anchor = 'const notices = createComposerNotices(root);';
        assert.equal(contents.split(anchor).length, 2);
        return { loader: 'ts', contents: contents.replace(anchor, anchor
          + '\nwindow.__catalogOwner = () => ({ view, fileDraft, fileDispatch, fileRequests, fileSources, fileCapabilities });') };
      });
    } }] : [] });
  const dependencies = Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<'));
  for (const file of dependencies) assert.ok(file.startsWith('node_modules/')
    || path.resolve(file).startsWith(path.resolve(directory) + path.sep), `Historical graph escaped: ${file}`);
  const bundledDependencies = await Promise.all(dependencies.filter(file => file.startsWith('node_modules/')).map(async file => ({
    path: file, sha256: createHash('sha256').update(await readFile(file)).digest('hex'),
  })));
  return { script: bundle.outputFiles[0].text, manifest: { revision: FILE_V4_PRODUCT_REVISION, inputs, dependencies,
    lockfileSha256, bundledDependencies,
    scriptSha256: createHash('sha256').update(bundle.outputFiles[0].text).digest('hex'),
    observer: observe ? 'Read-only closure access; no production source edits or synthetic state callbacks.' : 'none', contentCounters } };
}
