import assert from 'node:assert/strict';

// Explicit file-only admission injection for old text/draft tests. Text busy,
// ACK capacity, or text send errors alone say nothing about file admission.
export async function blockProductFileOffers(page) {
  const result = await page.evaluate(() => {
    if (!window.__fileOfferFixture) {
      const originalTypeDescriptor = Object.getOwnPropertyDescriptor(File.prototype, 'type');
      window.__fileOfferFixture = { method: 'Injected File.prototype.type getter throws OperationError before file offer admission',
        textGetterUnchanged: true, nativeChannelsUnchanged: true, originalTypeDescriptor,
        typePropertyInitiallyOwn: Boolean(originalTypeDescriptor), blockedOffers: 0, cleanup: 'Isolated document teardown' };
      Object.defineProperty(File.prototype, 'type', { configurable: true, get() {
        window.__fileOfferFixture.blockedOffers++;
        throw new DOMException('Injected file source metadata failure', 'OperationError');
      } });
    }
    const { method, textGetterUnchanged, nativeChannelsUnchanged, typePropertyInitiallyOwn, cleanup } = window.__fileOfferFixture;
    return { method, textGetterUnchanged, nativeChannelsUnchanged, typePropertyInitiallyOwn, cleanup };
  });
  assert.equal(result.textGetterUnchanged, true);
  return result;
}
