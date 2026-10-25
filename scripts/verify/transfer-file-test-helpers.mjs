import assert from 'node:assert/strict';

// Explicit file-only admission injection for old text/draft tests. Text busy,
// ACK capacity, or text send errors alone say nothing about file admission.
export async function blockProductFileOffers(page) {
  const result = await page.evaluate(() => {
    if (!window.__fileOfferFixture) {
      const descriptor = Object.getOwnPropertyDescriptor(RTCDataChannel.prototype, 'bufferedAmount');
      Object.defineProperty(RTCDataChannel.prototype, 'bufferedAmount', { ...descriptor, get() {
        return this.label === 'transfer-file-v1' && this.protocol === 'transfer-file-v1' ? 999999 : descriptor.get.call(this);
      } });
      window.__fileOfferFixture = { method: 'Injected file-only bufferedAmount getter; includes replacement channels', textGetterUnchanged: true };
    }
    return window.__fileOfferFixture;
  });
  assert.equal(result.textGetterUnchanged, true);
  return result;
}
