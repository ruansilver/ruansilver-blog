type MountTool = (app: HTMLElement, signal: AbortSignal) => () => void;

// Astro 的模块脚本只加载一次。页面级监听随本次挂载释放，保留一个入口供后续软导航使用。
export function registerToolPage(rootId: string, mount: MountTool): void {
  let active: { app: HTMLElement; dispose: () => void } | undefined;

  function enter(): void {
    const app = document.getElementById(rootId);
    if (active?.app === app) return;
    active?.dispose();
    if (!app || app.dataset.controllerReady === 'true') return;

    const controller = new AbortController();
    const { signal } = controller;
    app.dataset.controllerReady = 'true';
    let cleanup: (() => void) | undefined;
    const dispose = (): void => {
      if (signal.aborted) return;
      active = undefined;
      controller.abort();
      delete app.dataset.controllerReady;
      cleanup?.();
    };
    active = { app, dispose };
    document.addEventListener('astro:before-swap', dispose, { signal });
    window.addEventListener('pagehide', event => {
      // 缓存中的文档保留计时状态，暂停和恢复由工具处理。
      if (!event.persisted) dispose();
    }, { signal });
    try {
      cleanup = mount(app, signal);
    } catch (error) {
      dispose();
      throw error;
    }
  }

  document.addEventListener('astro:page-load', enter);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', enter, { once: true });
  else enter();
}
