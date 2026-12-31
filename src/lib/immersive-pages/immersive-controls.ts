import {
  DARK_TEXT_COLOR,
  LIGHT_TEXT_COLOR,
  MAX_LOCAL_OVERLAY,
  decideImmersiveReadability,
  type ReadabilityTone,
} from './readability';
import { ScreenWakeLockController } from './screen-wake-lock';
import { mountImmersiveCursor } from './immersive-cursor';
import { mountBackgroundGallery, type ApplyBackgroundOptions } from './background-gallery';
import { BackgroundTransition } from './background-layer-transition';
import type { ClockPreferences } from './immersive-preferences';
import { cleanupImmersiveDialogs, mountImmersiveSettings } from './immersive-dialog';
import type { BackgroundManifestEntry } from '../immersive-backgrounds/manifest';

type ControlPreferences = Omit<ClockPreferences, 'showSeconds'>;

export function mountImmersiveControls(
  mode: 'clock' | 'focus',
  app: HTMLElement,
  signal: AbortSignal,
  preferences: ControlPreferences,
  persist: (changes: Partial<ControlPreferences>) => void,
) {
  const query = <T extends Element>(selector: string) => app.querySelector<T>(selector);
  const fullscreenButton = query<HTMLButtonElement>(`[data-${mode}-fullscreen]`);
  const customCursorToggle = query<HTMLInputElement>('[data-immersive-custom-cursor]');
  const cursor = query<HTMLElement>('[data-immersive-cursor]');
  const toneSelect = query<HTMLSelectElement>('[data-immersive-text-tone]');
  const overlayControl = query<HTMLElement>('[data-immersive-overlay-control]');
  const overlayRange = query<HTMLInputElement>('[data-immersive-overlay]');
  const overlayOutput = query<HTMLOutputElement>('[data-immersive-overlay-output]');
  const overlayAutoButton = query<HTMLButtonElement>('[data-immersive-overlay-auto]');
  const overlayStatus = query<HTMLOutputElement>('[data-immersive-overlay-status]');
  const wakeToggle = query<HTMLInputElement>('[data-immersive-wake-lock]');
  const wakeStatus = query<HTMLOutputElement>('[data-immersive-wake-status]');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const defaultSolidBackground = app.dataset.defaultSolidBackground === 'true';
  let solidBackground = preferences.solidBackground;
  let selectedTone = preferences.textTone;
  let manualOverlay = preferences.overlayPercent === null ? null : preferences.overlayPercent / 100;
  let transition: BackgroundTransition | undefined;

  const wakeLock = new ScreenWakeLockController(wakeToggle, wakeStatus);
  const immersiveCursor = mountImmersiveCursor(app, cursor, preferences.customCursor, signal);
  mountImmersiveSettings(app, signal);

  function isImageBackgroundActive(): boolean {
    return app.classList.contains('has-background-image') && !solidBackground;
  }

  function currentTheme(): 'dark' | 'light' {
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  }

  function automaticDecision(prefix: 'time' | 'micro'): {
    tone: ReadabilityTone;
    overlay: number;
    shadow: boolean;
  } {
    const capitalized = `${prefix[0].toUpperCase()}${prefix.slice(1)}`;
    const tone = app.dataset[`auto${capitalized}Tone`] as ReadabilityTone;
    const overlay = Number(app.dataset[`auto${capitalized}Overlay`]);
    return {
      tone: tone === 'dark' ? 'dark' : 'light',
      overlay: Number.isFinite(overlay) ? Math.min(MAX_LOCAL_OVERLAY, Math.max(0, overlay)) : 0.42,
      shadow: app.dataset[`auto${capitalized}Shadow`] === 'true',
    };
  }

  function applyReadability(): void {
    const imageBackground = isImageBackgroundActive();
    const themeTone: ReadabilityTone = currentTheme() === 'light' ? 'dark' : 'light';
    for (const prefix of ['time', 'micro'] as const) {
      const automatic = automaticDecision(prefix);
      const tone = selectedTone === 'auto'
        ? (imageBackground ? automatic.tone : themeTone)
        : selectedTone;
      const overlay = imageBackground ? (manualOverlay ?? automatic.overlay) : 0;
      app.style.setProperty(`--${mode}-${prefix}-color`, tone === 'light' ? LIGHT_TEXT_COLOR : DARK_TEXT_COLOR);
      app.style.setProperty(`--${mode}-${prefix}-overlay-rgb`, tone === 'light' ? '0 0 0' : '255 255 255');
      app.style.setProperty(`--${mode}-${prefix}-overlay`, String(overlay));
      app.dataset[`${prefix}Tone`] = tone;
      app.dataset[`${prefix}Shadow`] = String(imageBackground && (automatic.shadow || selectedTone !== 'auto'));
    }
  }

  function automaticOverlayPercent(): number {
    return Math.round(Math.max(
      automaticDecision('time').overlay,
      automaticDecision('micro').overlay,
    ) * 100);
  }

  function syncOverlayControl(): void {
    const imageBackground = isImageBackgroundActive();
    const percent = manualOverlay === null ? automaticOverlayPercent() : Math.round(manualOverlay * 100);
    if (overlayRange) {
      overlayRange.value = String(percent);
      overlayRange.disabled = !imageBackground;
    }
    if (overlayOutput) overlayOutput.value = `${percent}%`;
    if (overlayAutoButton) overlayAutoButton.disabled = !imageBackground || manualOverlay === null;
    overlayControl?.classList.toggle('is-disabled', !imageBackground);
    if (overlayStatus) {
      if (imageBackground) {
        overlayStatus.value = '';
      } else if (solidBackground) {
        overlayStatus.value = manualOverlay !== null
          ? `纯色背景不启用局部蒙层，已保留 ${percent}% 设置，切回图片背景后自动恢复。`
          : '纯色背景不启用局部蒙层，切回图片背景后可继续调节。';
      } else {
        overlayStatus.value = manualOverlay !== null
          ? `当前无图片背景，已保留 ${percent}% 设置，选择图片背景后自动恢复。`
          : '当前无图片背景，选择图片背景后可调节局部蒙层。';
      }
    }
  }

  function setSolidBackground(nextSolid: boolean, nextTheme?: 'dark' | 'light'): void {
    solidBackground = nextSolid;
    app.classList.toggle('is-solid', solidBackground);
    if (nextTheme) {
      document.documentElement.dataset.theme = nextTheme;
      try { localStorage.setItem('rs-theme', nextTheme); } catch {}
    }
    persist({ solidBackground });
    syncOverlayControl();
    applyReadability();
  }

  function fullscreenSupported(): boolean {
    return Boolean(document.fullscreenEnabled && document.documentElement.requestFullscreen);
  }

  function syncFullscreen(): void {
    if (!fullscreenButton) return;
    const active = Boolean(document.fullscreenElement);
    fullscreenButton.hidden = !fullscreenSupported();
    fullscreenButton.setAttribute('aria-pressed', String(active));
    fullscreenButton.setAttribute('aria-label', active ? '退出全屏' : '进入全屏');
  }

  async function toggleFullscreen(): Promise<void> {
    if (!fullscreenSupported()) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      // 用户拒绝或浏览器取消时保持页面可用。
    } finally {
      if (!signal.aborted) syncFullscreen();
    }
  }

  function setAutomaticData(entry: BackgroundManifestEntry): void {
    const decision = decideImmersiveReadability(entry.readability.center, entry.readability.lowerThird);
    for (const [prefix, value] of [['time', decision.time], ['micro', decision.microcopy]] as const) {
      const capitalized = `${prefix[0].toUpperCase()}${prefix.slice(1)}`;
      app.dataset[`auto${capitalized}Tone`] = value.tone;
      app.dataset[`auto${capitalized}Overlay`] = String(value.overlayOpacity);
      app.dataset[`auto${capitalized}Shadow`] = String(value.shadow);
    }
  }

  function cancelBackground(): void {
    transition?.cancel();
    transition = undefined;
    app.querySelector('[data-background-layer-container]')?.classList.remove('is-crossfading');
  }

  async function applyBackground(
    entry: BackgroundManifestEntry | null,
    { immediate, action }: ApplyBackgroundOptions,
  ): Promise<boolean> {
    const change = new BackgroundTransition();
    transition = change;
    if (!entry) {
      app.querySelector<HTMLElement>('[data-background-layer-container]')?.remove();
      app.classList.remove('has-background-image');
      if (action === 'default') {
        solidBackground = defaultSolidBackground;
        app.classList.toggle('is-solid', solidBackground);
        persist({ solidBackground });
      }
      syncOverlayControl();
      applyReadability();
      return true;
    }
    let picture = app.querySelector<HTMLElement>('[data-background-layer-container]');
    if (!picture) {
      picture = document.createElement('picture');
      picture.className = `${mode}-background`;
      picture.dataset.backgroundLayerContainer = 'true';
      picture.setAttribute('aria-hidden', 'true');
      picture.innerHTML = '<img data-background-layer="front" alt="" decoding="async"><img data-background-layer="back" alt="" decoding="async">';
    }
    const front = picture.querySelector<HTMLImageElement>('[data-background-layer="front"]');
    let back = picture.querySelector<HTMLImageElement>('[data-background-layer="back"]');
    if (!front) return false;
    if (!back) {
      back = document.createElement('img');
      back.dataset.backgroundLayer = 'back';
      back.alt = '';
      back.decoding = 'async';
      picture.append(back);
    }
    const changed = await change.apply(picture, entry, {
      immediate: immediate || solidBackground || !front.currentSrc,
      reducedMotion: reducedMotion.matches,
    });
    if (!changed || signal.aborted || change !== transition) return false;
    if (!picture.isConnected) app.prepend(picture);
    app.classList.add('has-background-image');
    if ((action === 'select' || action === 'default') && solidBackground) {
      solidBackground = false;
      app.classList.remove('is-solid');
      persist({ solidBackground: false });
    }
    setAutomaticData(entry);
    syncOverlayControl();
    applyReadability();
    return true;
  }

  const destroyGallery = mountBackgroundGallery({
    mode,
    defaultSrc: app.dataset.defaultBackgroundSrc,
    defaultSolid: defaultSolidBackground,
    isSolidMode: () => solidBackground,
    isSolidSurface: () => !isImageBackgroundActive(),
    currentTheme,
    selectSolid: (theme) => setSolidBackground(true, theme),
    restoreDefaultSolid: () => setSolidBackground(true),
    applyBackground,
    cancelBackground,
  });

  document.addEventListener('fullscreenchange', syncFullscreen, { signal });
  document.addEventListener('visibilitychange', () => wakeLock.handleVisibilityChange(), { signal });
  window.addEventListener('pagehide', () => void wakeLock.release(), { signal });
  window.addEventListener('pageshow', event => {
    if (event.persisted) wakeLock.handleVisibilityChange();
  }, { signal });
  window.addEventListener('pointerdown', () => wakeLock.activateAfterUserGesture(), { passive: true, signal });
  document.addEventListener('keydown', () => wakeLock.activateAfterUserGesture(), { signal });
  fullscreenButton?.addEventListener('click', () => void toggleFullscreen(), { signal });
  customCursorToggle?.addEventListener('change', () => {
    const customCursor = customCursorToggle.checked;
    immersiveCursor.setEnabled(customCursor);
    persist({ customCursor });
  }, { signal });
  toneSelect?.addEventListener('change', () => {
    selectedTone = toneSelect.value === 'light' || toneSelect.value === 'dark'
      ? toneSelect.value
      : 'auto';
    persist({ textTone: selectedTone });
    applyReadability();
  }, { signal });
  overlayRange?.addEventListener('input', () => {
    if (!isImageBackgroundActive()) return;
    manualOverlay = Math.min(MAX_LOCAL_OVERLAY, Math.max(0, Number(overlayRange.value) / 100));
    persist({ overlayPercent: Math.round(manualOverlay * 100) });
    syncOverlayControl();
    applyReadability();
  }, { signal });
  overlayAutoButton?.addEventListener('click', () => {
    if (!isImageBackgroundActive()) return;
    manualOverlay = null;
    persist({ overlayPercent: null });
    syncOverlayControl();
    applyReadability();
  }, { signal });
  wakeToggle?.addEventListener('change', () => {
    wakeLock.setDesired(wakeToggle.checked);
    persist({ wakeLock: wakeToggle.checked });
  }, { signal });

  if (customCursorToggle) customCursorToggle.checked = preferences.customCursor;
  if (toneSelect) toneSelect.value = selectedTone;
  app.classList.toggle('is-solid', solidBackground);
  syncOverlayControl();
  applyReadability();
  syncFullscreen();
  wakeLock.initialize();
  wakeLock.restoreDesired(preferences.wakeLock);

  signal.addEventListener('abort', () => {
    transition?.cancel();
    destroyGallery();
    cleanupImmersiveDialogs(app);
    if (app.isConnected) document.documentElement.classList.remove('rs-page-hidden');
    void wakeLock.destroy();
  }, { once: true });
  return { toggleFullscreen, immersiveCursor, reducedMotion };
}
