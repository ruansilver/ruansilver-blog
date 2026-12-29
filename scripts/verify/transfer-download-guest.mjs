import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { hostname } from 'node:os';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';

// One private forwarded Unix socket, one request in flight. No path, shell
// command, file payload or user identity is sent to the guest helper.
export async function connectDownloadGuest(socket, base, sizeBytes, sending) {
  const client = createConnection(socket);
  client.setTimeout(120000, () => client.destroy());
  await once(client, 'connect');
  const lines = createInterface({ input: client })[Symbol.asyncIterator]();
  let busy = false;
  async function call(action, args) {
    assert.ok(!busy && !client.destroyed);
    busy = true;
    try {
      client.write(JSON.stringify({ action, args }) + '\n');
      const { done, value } = await lines.next();
      assert.ok(!done && value.length < 1024 * 1024, 'Guest response unavailable or oversized');
      return JSON.parse(value);
    } finally { busy = false; }
  }
  let browser;
  const close = async () => {
    try {
      await browser?.close();
      return await call('close');
    } finally { client.destroy(); }
  };
  try {
    const origin = new URL(base);
    assert.equal(origin.hostname, '127.0.0.1');
    const guest = await call('start', { port: origin.port, sizeBytes, sending });
    assert.notEqual(guest.host, hostname(), 'Expected a second host');
    assert.ok(Number.isInteger(guest.port) && guest.port > 0 && guest.port <= 65535);
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + guest.port, { noDefaults: true });
    assert.equal(browser.version(), guest.version);
    return { ...guest, browser, context: browser.contexts()[0], close,
      sample: progress => call('sample', progress),
      inspect: (name, digest) => call('inspect', { name, digest }) };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

// setInputFiles would resolve this path on the driver host. Ask the guest
// browser to select the file that was generated in its own private directory.
export async function selectGuestFile(endpoint, name) {
  const session = await endpoint.context.newCDPSession(endpoint.page);
  try {
    const { root } = await session.send('DOM.getDocument');
    const { nodeIds } = await session.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '#transfer-app input[data-file-input=file]' });
    assert.equal(nodeIds.length, 1);
    await session.send('DOM.setFileInputFiles', { nodeId: nodeIds[0], files: [endpoint.data + '/' + name] });
  } finally { await session.detach(); }
}
