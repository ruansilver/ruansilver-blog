export interface ScreenWakeLockSentinelLike extends EventTarget {
  released?: boolean;
  release: () => Promise<void>;
}

export interface ScreenWakeLockApiLike {
  request: (type: 'screen') => Promise<ScreenWakeLockSentinelLike>;
}

export interface ScreenWakeLockNavigatorLike {
  wakeLock?: ScreenWakeLockApiLike;
}

interface ScreenWakeLockOptions {
  document?: Pick<Document, 'hidden'>;
  navigator?: ScreenWakeLockNavigatorLike;
}

export class ScreenWakeLockController {
  private desired = false;
  private sentinel: ScreenWakeLockSentinelLike | null = null;
  private requestPromise: Promise<void> | null = null;
  private requestGeneration = 0;
  private retryAfterRequest = false;
  private requestAllowed = false;
  private destroyed = false;

  private readonly documentRef: Pick<Document, 'hidden'>;
  private readonly navigatorRef: ScreenWakeLockNavigatorLike;
  private readonly toggle: HTMLInputElement | null;
  private readonly status: HTMLOutputElement | null;

  constructor(
    toggle: HTMLInputElement | null,
    status: HTMLOutputElement | null,
    options: ScreenWakeLockOptions = {},
  ) {
    this.toggle = toggle;
    this.status = status;
    this.documentRef = options.document ?? document;
    this.navigatorRef = options.navigator ?? (navigator as ScreenWakeLockNavigatorLike);
  }

  initialize(): void {
    const supported = Boolean(this.navigatorRef.wakeLock);
    if (this.toggle) {
      this.toggle.disabled = !supported;
      if (!supported) this.toggle.checked = false;
    }
    if (!supported) this.desired = false;
    this.updateStatus();
  }

  setDesired(desired: boolean): void {
    if (this.destroyed) return;
    this.desired = Boolean(desired && this.navigatorRef.wakeLock);
    this.requestAllowed = this.desired;
    if (this.toggle) this.toggle.checked = this.desired;
    if (this.desired) void this.request();
    else void this.release();
  }

  /** Restore the visitor's intent without requesting a lock during cold start.
   * Browsers require a trusted gesture for this API; the page calls
   * activateAfterUserGesture() from its first real pointer/keyboard action. */
  restoreDesired(desired: boolean): void {
    if (this.destroyed) return;
    this.desired = Boolean(desired && this.navigatorRef.wakeLock);
    this.requestAllowed = false;
    if (this.toggle) this.toggle.checked = this.desired;
    if (this.desired) this.updateStatus('等待用户交互后申请');
    else this.updateStatus();
  }

  activateAfterUserGesture(): void {
    this.requestAllowed = true;
    if (this.desired) void this.request();
  }

  handleVisibilityChange(): void {
    if (this.destroyed) return;
    if (this.documentRef.hidden) {
      this.requestGeneration += 1;
      void this.release();
    } else if (this.desired && this.requestAllowed) {
      void this.request();
    } else {
      this.updateStatus();
    }
  }

  async release(): Promise<void> {
    this.requestGeneration += 1;
    const sentinel = this.sentinel;
    this.sentinel = null;
    if (sentinel && !sentinel.released) {
      try { await sentinel.release(); } catch {}
    }
    this.updateStatus();
  }

  async request(): Promise<void> {
    if (this.destroyed
        || !this.desired
        || !this.requestAllowed
        || this.documentRef.hidden
        || !this.navigatorRef.wakeLock
        || this.sentinel) {
      this.updateStatus();
      return this.requestPromise ?? Promise.resolve();
    }
    if (this.requestPromise) {
      this.retryAfterRequest = true;
      return this.requestPromise;
    }

    const generation = ++this.requestGeneration;
    this.requestPromise = (async () => {
      try {
        const sentinel = await this.navigatorRef.wakeLock!.request('screen');
        if (this.destroyed
            || generation !== this.requestGeneration
            || !this.desired
            || this.documentRef.hidden) {
          try { await sentinel.release(); } catch {}
          return;
        }
        this.sentinel = sentinel;
        sentinel.addEventListener('release', () => {
          if (this.sentinel === sentinel) this.sentinel = null;
          this.updateStatus();
        }, { once: true });
        this.updateStatus();
      } catch {
        if (generation === this.requestGeneration && this.desired) {
          this.updateStatus('未能开启，请检查浏览器权限');
        }
      } finally {
        this.requestPromise = null;
        const retry = this.retryAfterRequest;
        this.retryAfterRequest = false;
        if (retry && !this.destroyed && this.desired && !this.documentRef.hidden && !this.sentinel) {
          void this.request();
        }
      }
    })();
    return this.requestPromise;
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.desired = false;
    this.requestAllowed = false;
    if (this.toggle) this.toggle.checked = false;
    await this.release();
  }

  private updateStatus(message?: string): void {
    if (!this.status) return;
    if (message) this.status.value = message;
    else if (!this.navigatorRef.wakeLock) this.status.value = '当前浏览器不支持';
    else if (!this.desired) this.status.value = '关闭';
    else if (!this.requestAllowed) this.status.value = '等待用户交互后申请';
    else if (this.documentRef.hidden) this.status.value = '页面隐藏时已暂停';
    else if (this.sentinel) this.status.value = '已开启';
    else this.status.value = '等待开启';
  }
}
