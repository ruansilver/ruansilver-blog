import assert from 'node:assert/strict';
import { waitForProductObservation as until } from './transfer-file-product-inputs.mjs';

// Hold only the production Google Fonts CSS request. Releasing it lets the
// site's existing preload/onload path apply the original stylesheet to this room.
export async function holdQueueFontStylesheet(page, result) {
  const network = result.fontNetwork = { held: [], responses: [], failures: [] };
  const hosts = /^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  page.on('response', response => {
    if (hosts.test(response.url())) network.responses.push({ url: response.url(), status: response.status(), type: response.request().resourceType() });
  });
  page.on('requestfailed', request => {
    if (hosts.test(request.url())) network.failures.push({ url: request.url(), error: request.failure()?.errorText });
  });
  await page.route(hosts, async route => {
    const request = route.request();
    if (new URL(request.url()).hostname === 'fonts.googleapis.com') {
      network.held.push(request.url());
      await gate;
    }
    const headers = { ...request.headers() };
    delete headers['cf-access-jwt-assertion'];
    await route.continue({ headers });
  });
  return { release };
}

export async function observeQueueGlyphs(page, selectors) {
  const session = await page.context().newCDPSession(page);
  await session.send('DOM.enable');
  await session.send('CSS.enable');
  const { root } = await session.send('DOM.getDocument');
  const nodes = {};
  for (const [role, selector] of Object.entries(selectors)) {
    const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    assert.ok(nodeId, selector);
    nodes[role] = nodeId;
  }
  return {
    async read() {
      const entries = await Promise.all(Object.entries(nodes).map(async ([role, nodeId]) => {
        const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId });
        assert.ok(fonts.some(font => font.glyphCount > 0), `Rendered glyphs for ${role}`);
        return [role, fonts];
      }));
      return Object.fromEntries(entries);
    },
    close: () => session.detach(),
  };
}

export function hasQueueWebGlyphs(roles) {
  return Object.entries(roles).every(([role, fonts]) => fonts.some(font => font.isCustomFont && font.glyphCount > 0
    && (role === 'roomCode' ? /IBM Plex Mono/i : /Noto Sans SC/i).test(font.familyName)));
}

export async function waitForQueueWebFonts(read, glyphs) {
  await until(() => read(() => document.querySelector('link[href*="fonts.googleapis.com/css2"]')?.rel === 'stylesheet'), 'original font stylesheet applied');
  await until(async () => await read(() => document.fonts.status === 'loaded') && hasQueueWebGlyphs(await glyphs.read()), 'actual Noto Sans SC and IBM Plex Mono glyphs', 60000);
}
