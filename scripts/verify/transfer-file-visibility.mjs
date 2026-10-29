// Browser-only observation shared by the pre-click and synchronous picker probes.
// It never changes product layout, scroll position, focus or the accept chain.
export function installFileVisibilityProbe() {
  window.__fileVisibility = (node) => {
    const rect = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
    const viewport = window.visualViewport;
    const bounds = { left: viewport?.offsetLeft ?? 0, top: viewport?.offsetTop ?? 0,
      right: (viewport?.offsetLeft ?? 0) + (viewport?.width ?? innerWidth),
      bottom: (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight) };
    const reasons = [], ancestors = [], hits = [];
    if (!node?.isConnected) return { visible: false, reasons: ['disconnected'] };
    const box = node.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0)) reasons.push('zero-rect');
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), r = parent.getBoundingClientRect();
      const record = { tag: parent.tagName, hidden: parent.hidden, display: style.display,
        visibility: style.visibility, opacity: style.opacity, overflowX: style.overflowX, overflowY: style.overflowY,
        rect: rect(r), scrollTop: parent.scrollTop, scrollLeft: parent.scrollLeft };
      ancestors.push(record);
      if (parent.hidden || style.display === 'none') reasons.push('hidden');
      if (style.visibility !== 'visible') reasons.push('visibility');
      if (Number(style.opacity) === 0) reasons.push('transparent');
      if (parent !== node) {
        const clips = (value) => /^(auto|scroll|hidden|clip)$/.test(value);
        if (clips(style.overflowX)) {
          bounds.left = Math.max(bounds.left, r.left + parent.clientLeft);
          bounds.right = Math.min(bounds.right, r.left + parent.clientLeft + parent.clientWidth);
        }
        if (clips(style.overflowY)) {
          bounds.top = Math.max(bounds.top, r.top + parent.clientTop);
          bounds.bottom = Math.min(bounds.bottom, r.top + parent.clientTop + parent.clientHeight);
        }
      }
    }
    // Inspect each rendered text fragment, including all wrapped warning lines.
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT), fragments = [];
    while (walker.nextNode()) if (walker.currentNode.textContent.trim()) {
      const range = document.createRange(); range.selectNodeContents(walker.currentNode);
      fragments.push(...[...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0));
    }
    if (!fragments.length || node.matches('button')) fragments.push(box);
    // The product drop overlay deliberately ignores pointer hit testing.
    // Check its painted bounds separately without changing pointer-events.
    const covers = [...document.querySelectorAll('[data-drop-overlay]:not([hidden])')].filter((cover) => {
      const style = getComputedStyle(cover);
      return style.display !== 'none' && style.visibility === 'visible' && Number(style.opacity) > 0;
    }).map((cover) => cover.getBoundingClientRect());
    for (const r of fragments) {
      if (covers.some((c) => c.left < r.right && c.right > r.left && c.top < r.bottom && c.bottom > r.top)) reasons.push('product-overlay');
      if (r.left < bounds.left - 0.5 || r.right > bounds.right + 0.5 || r.top < bounds.top - 0.5 || r.bottom > bounds.bottom + 0.5) reasons.push('clipped');
      const inset = r === box && node.matches('button') ? Math.max(1, parseFloat(getComputedStyle(node).borderRadius) || 0) : 1;
      for (const x of [r.left + Math.min(inset, r.width / 4), (r.left + r.right) / 2, r.right - Math.min(inset, r.width / 4)]) {
        for (const y of [r.top + Math.min(inset, r.height / 4), (r.top + r.bottom) / 2, r.bottom - Math.min(inset, r.height / 4)]) {
          const hit = document.elementFromPoint(x, y);
          const clear = Boolean(hit && (node.contains(hit) || hit === node));
          hits.push({ x, y, clear, tag: hit?.tagName, action: hit?.dataset?.action });
          if (!clear) reasons.push('occluded');
        }
      }
    }
    return { visible: reasons.length === 0, reasons: [...new Set(reasons)], rect: rect(box), bounds,
      fragments: fragments.map(rect), ancestors, hits, atMs: Date.now() };
  };
}
