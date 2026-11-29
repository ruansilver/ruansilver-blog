import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

// Test-only full product build. Inserts observations at existing operations;
// no deadline, callback decision, response or native timer is replaced.
export async function buildObservedAuthorization(report) {
  const page = await readFile('src/pages/transfer.astro', 'utf8');
  const entry = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  const replacements = [
    ['let authorizationExpiresAtMs = 0;', `let authorizationExpiresAtMs = 0;
      const observation = window.__life;
      const observedSession = ++observation.sessionCount;
      let observedTimer = 0;
      const observeAuthorization = (kind, fields = {}) => observation.recordAuthorization(kind,
        { session: observedSession, deadlineAtMs: authorizationExpiresAtMs, aborted: signal.aborted, ...fields });
      function observeAuthorizationTimer(callback, delayMs) {
        const timer = ++observedTimer;
        observeAuthorization('timer-scheduled', { timer, delayMs });
        return setTimeout(() => {
          observeAuthorization('timer-fired', { timer });
          callback();
        }, delayMs);
      }
      observeAuthorization('created');`],
    ['authorizationTimer = setTimeout(', 'authorizationTimer = observeAuthorizationTimer('],
    ['function fail(reason: RoomFailure): void {', `function fail(reason: RoomFailure): void {
      observeAuthorization('fail', { reason });`],
    ['function dispose(preserveResume = false): void {', `function dispose(preserveResume = false): void {
      observeAuthorization('dispose', { preserveResume });`],
    ['authorizationExpiresAtMs = data.authorizationExpiresAtMs ?? 0;', `authorizationExpiresAtMs = data.authorizationExpiresAtMs ?? 0;
      observeAuthorization('accepted', { type: data.type, memberId: data.memberId,
        rtcGeneration: members.find(member => member.memberId === data.memberId)?.rtcGeneration ?? null });`],
    ['const reason = await httpFailure(response);', `const reason = await httpFailure(response);
      observeAuthorization('http-diagnosis', { status: response.status, reason, current: current() });`],
  ];
  const bundle = await build({ stdin: { contents: entry, resolveDir: path.resolve('src/pages'), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true,
    plugins: [{ name: 'observe-authorization', setup(build) {
      build.onLoad({ filter: /\/room-session\.ts$/ }, async args => {
        let contents = await readFile(args.path, 'utf8');
        for (const [anchor, replacement] of replacements) {
          assert.equal(contents.split(anchor).length, 2, `Unique authorization observation anchor: ${anchor}`);
          contents = contents.replace(anchor, replacement);
        }
        return { contents, loader: 'ts' };
      });
    } }],
  });
  report.authorizationBuild = {
    boundary: 'Complete current transfer entry, with six exact read-only room-session observation seams. Native timeout duration/callback decisions unchanged. No production hook.',
    bundleSha256: createHash('sha256').update(bundle.outputFiles[0].text).digest('hex'),
    inputs: await Promise.all(Object.keys(bundle.metafile.inputs).filter(file => !file.startsWith('<')).map(async file => ({
      file, sha256: createHash('sha256').update(await readFile(file)).digest('hex'),
    }))),
  };
  return bundle.outputFiles[0].text;
}
