type CleanupTool = (reason?: 'leave' | 'pagehide') => void;
type MountTool = (app: HTMLElement, signal: AbortSignal) => CleanupTool;

// 直接挂载和页面入口共用同一个标记。旧的清理函数不能释放后来的挂载。
export function mountTool(app: HTMLElement, mount: MountTool) {
  if (app.dataset.controllerReady === 'true') return;
  const controller = new AbortController();
  const { signal } = controller;
  app.dataset.controllerReady = 'true';
  let cleanup: CleanupTool | undefined;
  const dispose: CleanupTool = (reason = 'leave') => {
    if (signal.aborted) return;
    controller.abort();
    delete app.dataset.controllerReady;
    cleanup?.(reason);
  };
  try {
    cleanup = mount(app, signal);
    return { signal, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

// Astro 的模块脚本只加载一次。每次进入页面重新获取根节点，离开时释放本次监听。
export function registerToolPage(rootId: string, mount: MountTool, { remountOnPageShow = false } = {}): void {
  let active: { app: HTMLElement; dispose: CleanupTool } | undefined;

  function enter(): void {
    const app = document.getElementById(rootId);
    if (active?.app === app) return;
    active?.dispose();
    if (!app) return;

    const instance = mountTool(app, mount);
    if (!instance) return;
    const { signal } = instance;
    const dispose: CleanupTool = reason => {
      active = undefined;
      instance.dispose(reason);
    };
    active = { app, dispose };
    document.addEventListener('astro:before-swap', () => dispose('leave'), { signal });
    window.addEventListener('pagehide', event => {
      // 默认保留缓存文档的计时状态。需要关闭连接的页面恢复时重新挂载。
      if (!event.persisted || remountOnPageShow) dispose('pagehide');
    }, { signal });
  }

  if (remountOnPageShow) window.addEventListener('pageshow', enter);
  document.addEventListener('astro:page-load', enter);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', enter, { once: true });
  else enter();
}
