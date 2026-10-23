import { clockTimeSnapshot } from './clock-time';
import {
  CLOCK_BACKGROUND_KEY,
  clearBackgroundPreference,
  readBackgroundPreference,
  readImmersivePreferences,
  updateImmersivePreferences,
  type ClockPreferences,
  type ImmersivePreferenceDefaults,
  type PreferenceStorage,
} from './immersive-preferences';
import { fetchBackgroundManifest, mountBackgroundGallery } from './background-gallery';
import { transitionBackgroundLayers } from './background-layer-transition';
import {
  DARK_TEXT_COLOR,
  LIGHT_TEXT_COLOR,
  MAX_LOCAL_OVERLAY,
  decideImmersiveReadability,
  type ReadabilityTone,
} from './readability';
import { ScreenWakeLockController } from './screen-wake-lock';
import { mountImmersiveCursor } from './immersive-cursor';
import type { BackgroundManifestEntry } from '../immersive-backgrounds/manifest';

type Cleanup = () => void;

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  return value === 'true' ? true : value === 'false' ? false : fallback;
}

function safeOverlay(value: unknown): number | null {
  return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 60 ? Number(value) : null;
}

export function mountClockPage(): Cleanup | null {
  const appElement = document.getElementById('clock-app');
  if (!appElement || appElement.dataset.controllerReady === 'true') return null;
  const app: HTMLElement = appElement;
  app.dataset.controllerReady = 'true';
  const abortController = new AbortController();
  const listen = (target: EventTarget, type: string, listener: EventListenerOrEventListenerObject, options: AddEventListenerOptions = {}) => (
    target.addEventListener(type, listener, { ...options, signal: abortController.signal })
  );
  const query = <T extends Element>(selector: string): T | null => app.querySelector<T>(selector);
  const hourMinute = query<HTMLElement>('[data-clock-hour-minute]');
  const secondsValue = query<HTMLElement>('[data-clock-seconds-value]');
  const calendarDate = query<HTMLElement>('[data-clock-calendar-date]');
  const weekday = query<HTMLElement>('[data-clock-weekday]');
  const timeElement = query<HTMLTimeElement>('[data-clock-time]');
  const progress = query<HTMLElement>('[data-clock-progress]');
  const controls = query<HTMLElement>('.immersive-controls');
  const fullscreenButton = query<HTMLButtonElement>('[data-clock-fullscreen]');
  const themeButton = query<HTMLButtonElement>('[data-clock-theme]');
  const backgroundButton = query<HTMLButtonElement>('[data-open-immersive-gallery]');
  const secondsToggle = query<HTMLInputElement>('[data-clock-seconds]');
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
  const wakeLock = new ScreenWakeLockController(wakeToggle, wakeStatus);
  const storage: PreferenceStorage | null | undefined = undefined;

  const initialClock: ClockPreferences = {
    showSeconds: parseBoolean(app.dataset.defaultShowSeconds, false),
    solidBackground: parseBoolean(app.dataset.defaultSolidBackground, false),
    customCursor: true,
    textTone: app.dataset.defaultTextTone === 'light' || app.dataset.defaultTextTone === 'dark' ? app.dataset.defaultTextTone : 'auto',
    overlayPercent: app.dataset.defaultOverlayMode === 'manual' ? safeOverlay(Number(app.dataset.defaultOverlayPercent)) : null,
    wakeLock: false,
  };
  const defaults: ImmersivePreferenceDefaults = {
    clock: initialClock,
    focus: {
      durationMinutes: 25,
      presetMinutes: [15, 25, 45, 60],
      sound: 'soft-gong',
      soundEnabled: true,
      volume: 0.35,
      showSeconds: false,
      autoHideControls: true,
      breathingEnabled: false,
      solidBackground: false,
      customCursor: true,
      textTone: 'auto',
      overlayPercent: null,
      wakeLock: false,
    },
  };
  const preferences = readImmersivePreferences(defaults, storage);
  let showSeconds = preferences.clock.showSeconds;
  let solidBackground = preferences.clock.solidBackground;
  let customCursor = preferences.clock.customCursor;
  let selectedTone: 'auto' | ReadabilityTone = preferences.clock.textTone;
  let manualOverlayOpacity: number | null = preferences.clock.overlayPercent === null ? null : preferences.clock.overlayPercent / 100;
  let settingsOpen = false;
  let minuteTimer: ReturnType<typeof setTimeout> | null = null;
  let secondTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let galleryCleanup: Cleanup | null = null;
  const immersiveCursor = mountImmersiveCursor(app, cursor, customCursor, abortController.signal);

  const clearTimer = (timer: ReturnType<typeof setTimeout> | null): void => { if (timer !== null) clearTimeout(timer); };
  const persist = (patch: Partial<ClockPreferences>): void => {
    updateImmersivePreferences(defaults, { clock: patch }, storage);
  };
  const modalOpen = (): boolean => settingsOpen || document.documentElement.classList.contains('rs-lock');
  const timersPaused = (): boolean => document.hidden || modalOpen() || !document.documentElement.hasAttribute('data-immersive');

  function restartProgress(millisecondsIntoMinute: number, minuteProgress: number): void {
    if (!progress) return;
    progress.style.setProperty('--clock-progress-delay', `-${millisecondsIntoMinute}ms`);
    progress.style.setProperty('--clock-minute-progress', String(minuteProgress));
    progress.style.animationName = 'none';
    void progress.offsetWidth;
    progress.style.animationName = '';
  }

  function scheduleSeconds(): void {
    clearTimer(secondTimer);
    secondTimer = null;
    if (!showSeconds || timersPaused()) return;
    const snapshot = clockTimeSnapshot();
    if (secondsValue) secondsValue.textContent = `:${snapshot.seconds}`;
    secondTimer = setTimeout(scheduleSeconds, snapshot.millisecondsUntilNextSecond + 8);
  }

  function synchronizeClock(): void {
    clearTimer(minuteTimer);
    minuteTimer = null;
    if (timersPaused()) return;
    const snapshot = clockTimeSnapshot();
    if (hourMinute) hourMinute.textContent = snapshot.time;
    if (secondsValue) secondsValue.textContent = `:${snapshot.seconds}`;
    if (calendarDate) calendarDate.textContent = snapshot.date;
    if (weekday) weekday.textContent = snapshot.weekday;
    if (timeElement) timeElement.dateTime = new Date().toISOString();
    restartProgress(snapshot.millisecondsIntoMinute, snapshot.minuteProgress);
    minuteTimer = setTimeout(synchronizeClock, snapshot.millisecondsUntilNextMinute + 12);
    scheduleSeconds();
  }

  function automaticDecision(prefix: 'time' | 'micro') {
    const capitalized = `${prefix[0].toUpperCase()}${prefix.slice(1)}`;
    const tone = app.dataset[`auto${capitalized}Tone`] as ReadabilityTone;
    const overlay = Number(app.dataset[`auto${capitalized}Overlay`]);
    return {
      tone: tone === 'dark' ? 'dark' as const : 'light' as const,
      overlay: Number.isFinite(overlay) ? Math.min(MAX_LOCAL_OVERLAY, Math.max(0, overlay)) : 0.42,
      shadow: app.dataset[`auto${capitalized}Shadow`] === 'true',
    };
  }

  function applyReadability(): void {
    const imageBackground = app.classList.contains('has-background-image') && !solidBackground;
    const themeTone: ReadabilityTone = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    for (const prefix of ['time', 'micro'] as const) {
      const automatic = automaticDecision(prefix);
      const tone = selectedTone === 'auto' ? (imageBackground ? automatic.tone : themeTone) : selectedTone;
      const overlay = imageBackground ? (manualOverlayOpacity ?? automatic.overlay) : 0;
      app.style.setProperty(`--clock-${prefix}-color`, tone === 'light' ? LIGHT_TEXT_COLOR : DARK_TEXT_COLOR);
      app.style.setProperty(`--clock-${prefix}-overlay-rgb`, tone === 'light' ? '0 0 0' : '255 255 255');
      app.style.setProperty(`--clock-${prefix}-overlay`, String(overlay));
      app.dataset[`${prefix}Tone`] = tone;
      app.dataset[`${prefix}Shadow`] = String(imageBackground && (automatic.shadow || selectedTone !== 'auto'));
    }
  }

  function syncOverlayControl(): void {
    const automatic = Math.round(Math.max(automaticDecision('time').overlay, automaticDecision('micro').overlay) * 100);
    const percent = manualOverlayOpacity === null ? automatic : Math.round(manualOverlayOpacity * 100);
    if (overlayRange) overlayRange.value = String(percent);
    if (overlayOutput) overlayOutput.value = `${percent}%`;
    if (overlayAutoButton) overlayAutoButton.disabled = manualOverlayOpacity === null;
  }

  function updateThemeButton(): void {
    if (!themeButton) return;
    const light = document.documentElement.dataset.theme === 'light';
    themeButton.textContent = light ? '◑' : '◐';
    themeButton.setAttribute('aria-label', light ? '切换为深色主题' : '切换为浅色主题');
  }

  function toggleTheme(): void {
    const root = document.documentElement;
    const next = root.dataset.theme === 'light' ? 'dark' : 'light';
    root.dataset.theme = next;
    try { localStorage.setItem('rs-theme', next); } catch {}
    updateThemeButton();
    applyReadability();
  }

  function fullscreenSupported(): boolean { return Boolean(document.fullscreenEnabled && document.documentElement.requestFullscreen); }
  function syncFullscreen(): void {
    if (!fullscreenButton) return;
    const active = Boolean(document.fullscreenElement);
    fullscreenButton.hidden = !fullscreenSupported();
    fullscreenButton.setAttribute('aria-pressed', String(active));
    fullscreenButton.setAttribute('aria-label', active ? '退出全屏' : '进入全屏');
  }
  async function toggleFullscreen(): Promise<void> {
    if (!fullscreenSupported()) return;
    try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); } catch {} finally { syncFullscreen(); }
  }

  function controlsMayAutoHide(): boolean {
    return !document.hidden && !reducedMotion.matches && !modalOpen();
  }

  function hideControlsLater(): void {
    clearTimer(idleTimer);
    idleTimer = null;
    if (!controlsMayAutoHide()) { app.classList.remove('clock-idle'); return; }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!controlsMayAutoHide()) return;
      if (!controls?.contains(document.activeElement)) app.classList.add('clock-idle');
    }, 2_400);
  }
  function revealControls(): void { app.classList.remove('clock-idle'); hideControlsLater(); }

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
    if (!entry) {
      app.querySelector<HTMLElement>('[data-background-layer-container]')?.remove();
      app.classList.remove('has-background-image');
      applyReadability();
      return;
    }
    let picture = app.querySelector<HTMLElement>('[data-background-layer-container]');
    if (!picture) {
      picture = document.createElement('picture');
      picture.className = 'clock-background';
      picture.dataset.backgroundLayerContainer = 'true';
      picture.setAttribute('aria-hidden', 'true');
      picture.innerHTML = '<img data-background-layer="front" alt="" decoding="async"><img data-background-layer="back" alt="" decoding="async">';
      app.prepend(picture);
    }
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
    const changed = await transitionBackgroundLayers(picture, entry, {
      immediate: immediate || !front.currentSrc,
      reducedMotion: reducedMotion.matches,
    });
    if (!changed) return;
    app.classList.add('has-background-image');
    setAutomaticData(entry);
    applyReadability();
  }

  const defaultSrc = app.dataset.defaultBackgroundSrc ?? '';
  galleryCleanup = mountBackgroundGallery({ mode: 'clock', defaultSrc });
  listen(document, 'immersive-background:change', ((event: CustomEvent<{ mode: string; entry: BackgroundManifestEntry | null; immediate: boolean }>) => {
    if (event.detail.mode === 'clock') void applyBackground(event.detail.entry, event.detail.immediate);
  }) as EventListener);
  listen(document, 'immersive-settings:open', (() => { settingsOpen = true; clearTimer(minuteTimer); clearTimer(secondTimer); clearTimer(idleTimer); minuteTimer = secondTimer = idleTimer = null; app.classList.remove('clock-idle'); }) as EventListener);
  listen(document, 'immersive-settings:close', (() => { settingsOpen = false; immersiveCursor.hide(); synchronizeClock(); revealControls(); }) as EventListener);
  listen(document, 'immersive-gallery:open', (() => { settingsOpen = true; clearTimer(minuteTimer); clearTimer(secondTimer); clearTimer(idleTimer); minuteTimer = secondTimer = idleTimer = null; app.classList.remove('clock-idle'); }) as EventListener);
  listen(document, 'immersive-gallery:close', (() => { settingsOpen = false; immersiveCursor.hide(); synchronizeClock(); revealControls(); }) as EventListener);
  listen(document, 'visibilitychange', (() => {
    document.documentElement.classList.toggle('rs-page-hidden', document.hidden);
    if (document.hidden) {
      clearTimer(minuteTimer);
      clearTimer(secondTimer);
      clearTimer(idleTimer);
      minuteTimer = secondTimer = idleTimer = null;
      app.classList.remove('clock-idle');
    } else {
      synchronizeClock();
      revealControls();
    }
    wakeLock.handleVisibilityChange();
  }) as EventListener);
  listen(document, 'fullscreenchange', syncFullscreen as EventListener);
  listen(window, 'pointermove', revealControls as EventListener, { passive: true });
  listen(window, 'pointerdown', (() => { revealControls(); wakeLock.activateAfterUserGesture(); }) as EventListener, { passive: true });
  listen(controls ?? document, 'focusin', revealControls as EventListener);
  listen(controls ?? document, 'focusout', hideControlsLater as EventListener);
  listen(reducedMotion, 'change', (() => { app.classList.toggle('reduce-motion', reducedMotion.matches); revealControls(); }) as EventListener);
  listen(document, 'keydown', ((event: KeyboardEvent) => { revealControls(); wakeLock.activateAfterUserGesture(); const target = event.target as HTMLElement | null; const typing = Boolean(target && target.matches('input,select,textarea') || target?.isContentEditable); if (event.key.toLowerCase() === 'f' && !typing && !modalOpen()) { event.preventDefault(); void toggleFullscreen(); } }) as EventListener);
  fullscreenButton?.addEventListener('click', () => void toggleFullscreen(), { signal: abortController.signal });
  themeButton?.addEventListener('click', toggleTheme, { signal: abortController.signal });
  secondsToggle?.addEventListener('change', () => { showSeconds = secondsToggle.checked; app.classList.toggle('show-seconds', showSeconds); secondsValue?.setAttribute('aria-hidden', String(!showSeconds)); persist({ showSeconds }); scheduleSeconds(); }, { signal: abortController.signal });
  solidBackgroundToggle?.addEventListener('change', () => { solidBackground = solidBackgroundToggle.checked; app.classList.toggle('is-solid', solidBackground); persist({ solidBackground }); applyReadability(); }, { signal: abortController.signal });
  customCursorToggle?.addEventListener('change', () => { customCursor = customCursorToggle.checked; immersiveCursor.setEnabled(customCursor); persist({ customCursor }); }, { signal: abortController.signal });
  toneSelect?.addEventListener('change', () => { selectedTone = toneSelect.value === 'light' || toneSelect.value === 'dark' ? toneSelect.value : 'auto'; persist({ textTone: selectedTone }); applyReadability(); }, { signal: abortController.signal });
  overlayRange?.addEventListener('input', () => { manualOverlayOpacity = Math.min(MAX_LOCAL_OVERLAY, Math.max(0, Number(overlayRange.value) / 100)); persist({ overlayPercent: Math.round(manualOverlayOpacity * 100) }); syncOverlayControl(); applyReadability(); }, { signal: abortController.signal });
  overlayAutoButton?.addEventListener('click', () => { manualOverlayOpacity = null; persist({ overlayPercent: null }); syncOverlayControl(); applyReadability(); }, { signal: abortController.signal });
  wakeToggle?.addEventListener('change', () => { wakeLock.setDesired(wakeToggle.checked); persist({ wakeLock: wakeToggle.checked }); }, { signal: abortController.signal });

  const teardown = (): void => { abortController.abort(); clearTimer(minuteTimer); clearTimer(secondTimer); clearTimer(idleTimer); galleryCleanup?.(); galleryCleanup = null; document.documentElement.classList.remove('rs-page-hidden', 'rs-lock'); void wakeLock.destroy(); delete app.dataset.controllerReady; };
  listen(document, 'astro:before-swap', teardown as EventListener);
  listen(window, 'pagehide', (() => void wakeLock.release()) as EventListener);

  const savedBackground = readBackgroundPreference(CLOCK_BACKGROUND_KEY);
  if (savedBackground) {
    void fetchBackgroundManifest().then((manifest) => {
      const entry = manifest.backgrounds.find(({ id }) => id === savedBackground.id);
      if (entry) void applyBackground(entry, true);
      else clearBackgroundPreference(CLOCK_BACKGROUND_KEY, storage);
    }).catch(() => {});
  }
  app.classList.toggle('reduce-motion', reducedMotion.matches);
  app.classList.toggle('is-solid', solidBackground);
  app.classList.toggle('show-seconds', showSeconds);
  secondsValue?.setAttribute('aria-hidden', String(!showSeconds));
  if (secondsToggle) secondsToggle.checked = showSeconds;
  solidBackgroundToggle && (solidBackgroundToggle.checked = solidBackground);
  customCursorToggle && (customCursorToggle.checked = customCursor);
  toneSelect && (toneSelect.value = selectedTone);
  syncOverlayControl();
  applyReadability();
  syncFullscreen();
  wakeLock.initialize();
  wakeLock.restoreDesired(preferences.clock.wakeLock);
  synchronizeClock();
  revealControls();
  return teardown;
}
