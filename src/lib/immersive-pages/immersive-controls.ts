import {
  DARK_TEXT_COLOR,
  LIGHT_TEXT_COLOR,
  MAX_LOCAL_OVERLAY,
  decideImmersiveReadability,
  type ReadabilityTone,
} from './readability';
import { ScreenWakeLockController } from './screen-wake-lock';
import { mountImmersiveCursor } from './immersive-cursor';
import { fetchBackgroundManifest, mountBackgroundGallery } from './background-gallery';
import { BackgroundTransition } from './background-layer-transition';
import {
  CLOCK_BACKGROUND_KEY,
  FOCUS_BACKGROUND_KEY,
  clearBackgroundPreference,
  readBackgroundPreference,
  type ClockPreferences,
} from './immersive-preferences';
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
  const themeButton = query<HTMLButtonElement>(`[data-${mode}-theme]`);
  const solidBackgroundToggle = query<HTMLInputElement>('[data-immersive-solid-background]');
  const customCursorToggle = query<HTMLInputElement>('[data-immersive-custom-cursor]');
  const cursor = query<HTMLElement>('[data-immersive-cursor]');
  const toneSelect = query<HTMLSelectElement>('[data-immersive-text-tone]');
  const overlayRange = query<HTMLInputElement>('[data-immersive-overlay]');
  const overlayOutput = query<HTMLOutputElement>('[data-immersive-overlay-output]');
  const overlayAutoButton = query<HTMLButtonElement>('[data-immersive-overlay-auto]');
  const wakeToggle = query<HTMLInputElement>('[data-immersive-wake-lock]');
  const wakeStatus = query<HTMLOutputElement>('[data-immersive-wake-status]');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let solidBackground = preferences.solidBackground;
  let selectedTone = preferences.textTone;
  let manualOverlay = preferences.overlayPercent === null ? null : preferences.overlayPercent / 100;
  let transition: BackgroundTransition | undefined;

  const wakeLock = new ScreenWakeLockController(wakeToggle, wakeStatus);
  const immersiveCursor = mountImmersiveCursor(app, cursor, preferences.customCursor, signal);
  mountImmersiveSettings(app, signal);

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
    const imageBackground = app.classList.contains('has-background-image') && !solidBackground;
    const themeTone: ReadabilityTone = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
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
    const percent = manualOverlay === null ? automaticOverlayPercent() : Math.round(manualOverlay * 100);
    if (overlayRange) overlayRange.value = String(percent);
    if (overlayOutput) overlayOutput.value = `${percent}%`;
    if (overlayAutoButton) overlayAutoButton.disabled = manualOverlay === null;
  }

  function updateThemeButton(): void {
    const lightTheme = document.documentElement.dataset.theme === 'light';
    if (!themeButton) return;
    themeButton.textContent = lightTheme ? '◑' : '◐';
    themeButton.setAttribute('aria-label', lightTheme ? '切换为深色主题' : '切换为浅色主题');
  }

  function toggleTheme(): void {
    const root = document.documentElement;
    const next = root.dataset.theme === 'light' ? 'dark' : 'light';
    root.dataset.theme = next;
    try { localStorage.setItem('rs-theme', next); } catch {}
    updateThemeButton();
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

  async function applyBackground(entry: BackgroundManifestEntry | null, immediate = false): Promise<void> {
    transition?.cancel();
    const change = new BackgroundTransition();
    transition = change;
    if (!entry) {
      app.querySelector<HTMLElement>('[data-background-layer-container]')?.remove();
      app.classList.remove('has-background-image');
      applyReadability();
      return;
    }
    let picture = app.querySelector<HTMLElement>('[data-background-layer-container]');
    if (!picture) {
      picture = document.createElement('picture');
      picture.className = `${mode}-background`;
      picture.dataset.backgroundLayerContainer = 'true';
      picture.setAttribute('aria-hidden', 'true');
      picture.innerHTML = '<img data-background-layer="front" alt="" decoding="async"><img data-background-layer="back" alt="" decoding="async">';
      app.prepend(picture);
    }
    picture.classList.remove('is-crossfading', 'is-instant-switch');
    const front = picture.querySelector<HTMLImageElement>('[data-background-layer="front"]');
    let back = picture.querySelector<HTMLImageElement>('[data-background-layer="back"]');
    if (!front) return;
    if (!back) {
      back = document.createElement('img');
      back.dataset.backgroundLayer = 'back';
      back.alt = '';
      back.decoding = 'async';
      picture.append(back);
    }
    const changed = await change.apply(picture, entry, {
      immediate: immediate || !front.currentSrc,
      reducedMotion: reducedMotion.matches,
    });
    if (!changed || signal.aborted || change !== transition) return;
    app.classList.add('has-background-image');
    setAutomaticData(entry);
    syncOverlayControl();
    applyReadability();
  }

  const key = mode === 'clock' ? CLOCK_BACKGROUND_KEY : FOCUS_BACKGROUND_KEY;
  const saved = readBackgroundPreference(key);
  const destroyGallery = mountBackgroundGallery({
    mode, defaultSrc: app.dataset.defaultBackgroundSrc, currentId: saved?.id,
  });
  document.addEventListener('immersive-background:change', ((event: CustomEvent<{
    mode: string; entry: BackgroundManifestEntry | null; immediate: boolean;
  }>) => {
    if (event.detail.mode === mode) void applyBackground(event.detail.entry, event.detail.immediate);
  }) as EventListener, { signal });

  if (saved) {
    void fetchBackgroundManifest().then(manifest => {
      if (signal.aborted || transition) return;
      const current = readBackgroundPreference(key);
      if (current?.id !== saved.id || current.savedAt !== saved.savedAt) return;
      const entry = manifest.backgrounds.find(({ id }) => id === saved.id);
      if (entry) void applyBackground(entry, true);
      else clearBackgroundPreference(key);
    }).catch(() => {});
  }

  document.addEventListener('fullscreenchange', syncFullscreen, { signal });
  document.addEventListener('visibilitychange', () => wakeLock.handleVisibilityChange(), { signal });
  window.addEventListener('pagehide', () => void wakeLock.release(), { signal });
  window.addEventListener('pageshow', event => {
    if (event.persisted) wakeLock.handleVisibilityChange();
  }, { signal });
  window.addEventListener('pointerdown', () => wakeLock.activateAfterUserGesture(), { passive: true, signal });
  document.addEventListener('keydown', () => wakeLock.activateAfterUserGesture(), { signal });
  fullscreenButton?.addEventListener('click', () => void toggleFullscreen(), { signal });
  themeButton?.addEventListener('click', toggleTheme, { signal });
  solidBackgroundToggle?.addEventListener('change', () => {
    solidBackground = solidBackgroundToggle.checked;
    app.classList.toggle('is-solid', solidBackground);
    persist({ solidBackground });
    applyReadability();
  }, { signal });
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
    manualOverlay = Math.min(MAX_LOCAL_OVERLAY, Math.max(0, Number(overlayRange.value) / 100));
    persist({ overlayPercent: Math.round(manualOverlay * 100) });
    syncOverlayControl();
    applyReadability();
  }, { signal });
  overlayAutoButton?.addEventListener('click', () => {
    manualOverlay = null;
    persist({ overlayPercent: null });
    syncOverlayControl();
    applyReadability();
  }, { signal });
  wakeToggle?.addEventListener('change', () => {
    wakeLock.setDesired(wakeToggle.checked);
    persist({ wakeLock: wakeToggle.checked });
  }, { signal });

  if (solidBackgroundToggle) solidBackgroundToggle.checked = solidBackground;
  if (customCursorToggle) customCursorToggle.checked = preferences.customCursor;
  if (toneSelect) toneSelect.value = selectedTone;
  updateThemeButton();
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
