import {
  FocusAudioController,
  clampFocusVolume,
  isFocusSoundName,
  type FocusSoundName,
} from './focus-audio';
import {
  appendFocusSession,
  createFocusLog,
  focusSecondsForLocalDay,
  focusSessionEntries,
  formatFocusTotal,
  type FocusLog,
} from './focus-stats';
import {
  FOCUS_DURATION_MINUTES_MAX,
  FOCUS_DURATION_MINUTES_MIN,
  createFocusTimer,
  focusTimerSnapshot,
  formatFocusRemaining,
  normalizeFocusDurationMinutes,
  normalizeFocusPresetMinutes,
  transitionFocusTimer,
  type FocusSessionResult,
  type FocusTimerState,
} from './focus-timer';
import {
  DARK_TEXT_COLOR,
  LIGHT_TEXT_COLOR,
  MAX_LOCAL_OVERLAY,
  type ReadabilityTone,
} from './readability';
import { ScreenWakeLockController } from './screen-wake-lock';
import { mountImmersiveCursor } from './immersive-cursor';
import { fetchBackgroundManifest, mountBackgroundGallery } from './background-gallery';
import { transitionBackgroundLayers } from './background-layer-transition';
import {
  FOCUS_BACKGROUND_KEY,
  clearBackgroundPreference,
  readBackgroundPreference,
  readFocusLog,
  readImmersivePreferences,
  saveFocusLog,
  updateImmersivePreferences,
  type FocusPreferences,
  type ImmersivePreferenceDefaults,
  type PreferenceStorage,
} from './immersive-preferences';
import { decideImmersiveReadability } from './readability';
import type { BackgroundManifestEntry } from '../immersive-backgrounds/manifest';

type Cleanup = () => void;

interface GestureState {
  pointerId: number;
  startX: number;
  startY: number;
  canAdjust: boolean;
  cancelled: boolean;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (
    target.matches('input, select, textarea, button') || target.isContentEditable
  );
}

function millisecondsUntilNextLocalDay(now: number): number {
  const date = new Date(now);
  return Math.max(1_000, new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate() + 1,
  ).getTime() - now + 50);
}

function timerAriaLabel(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `剩余 ${minutes} 分 ${seconds} 秒`;
}

export function mountFocusPage(): Cleanup | null {
  const appElement = document.getElementById('focus-app');
  if (!appElement || appElement.dataset.controllerReady === 'true') return null;
  const app: HTMLElement = appElement;
  app.dataset.controllerReady = 'true';

  const abortController = new AbortController();
  const listen = (
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options: Omit<AddEventListenerOptions, 'signal'> = {},
  ): void => target.addEventListener(type, listener, {
    ...options,
    signal: abortController.signal,
  } as AddEventListenerOptions);
  const query = <ElementType extends Element>(selector: string): ElementType | null => (
    app.querySelector<ElementType>(selector)
  );

  const timeElement = query<HTMLTimeElement>('[data-focus-time]');
  const minutesElement = query<HTMLElement>('[data-focus-minutes]');
  const secondsElement = query<HTMLElement>('[data-focus-seconds]');
  const statusElement = query<HTMLElement>('[data-focus-status]');
  const progressElement = query<HTMLElement>('[data-focus-progress]');
  const completionLight = query<HTMLElement>('[data-focus-completion-light]');
  const todayOutput = query<HTMLOutputElement>('[data-focus-today]');
  const presetContainer = query<HTMLElement>('[data-focus-presets]');
  const durationRange = query<HTMLInputElement>('[data-focus-duration-range]');
  const durationInput = query<HTMLInputElement>('[data-focus-duration-input]');
  const durationMessage = query<HTMLOutputElement>('[data-focus-duration-message]');
  const toggleButton = query<HTMLButtonElement>('[data-focus-toggle]');
  const resetButton = query<HTMLButtonElement>('[data-focus-reset]');
  const fullscreenButton = query<HTMLButtonElement>('[data-focus-fullscreen]');
  const themeButton = query<HTMLButtonElement>('[data-focus-theme]');
  const presetEditor = query<HTMLInputElement>('[data-focus-preset-editor]');
  const presetError = query<HTMLOutputElement>('[data-focus-preset-error]');
  const showSecondsToggle = query<HTMLInputElement>('[data-focus-show-seconds]');
  const autoHideToggle = query<HTMLInputElement>('[data-focus-auto-hide]');
  const breathingToggle = query<HTMLInputElement>('[data-focus-breathing]');
  const solidBackgroundToggle = query<HTMLInputElement>('[data-immersive-solid-background]');
  const customCursorToggle = query<HTMLInputElement>('[data-immersive-custom-cursor]');
  const cursor = query<HTMLElement>('[data-immersive-cursor]');
  const soundEnabledToggle = query<HTMLInputElement>('[data-focus-sound-enabled]');
  const soundSelect = query<HTMLSelectElement>('[data-focus-sound]');
  const volumeRange = query<HTMLInputElement>('[data-focus-volume]');
  const volumeOutput = query<HTMLOutputElement>('[data-focus-volume-output]');
  const previewSoundButton = query<HTMLButtonElement>('[data-focus-preview-sound]');
  const audioStatus = query<HTMLOutputElement>('[data-focus-audio-status]');
  const toneSelect = query<HTMLSelectElement>('[data-immersive-text-tone]');
  const overlayRange = query<HTMLInputElement>('[data-immersive-overlay]');
  const overlayOutput = query<HTMLOutputElement>('[data-immersive-overlay-output]');
  const overlayAutoButton = query<HTMLButtonElement>('[data-immersive-overlay-auto]');
  const wakeToggle = query<HTMLInputElement>('[data-immersive-wake-lock]');
  const wakeStatus = query<HTMLOutputElement>('[data-immersive-wake-status]');
  const gestureZone = query<HTMLElement>('[data-focus-gesture-zone]');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const originalTitle = document.title;

  const initialDuration = normalizeFocusDurationMinutes(app.dataset.durationMinutes);
  const parsedPresets = (() => {
    try {
      return normalizeFocusPresetMinutes(JSON.parse(app.dataset.presetMinutes ?? '[]'));
    } catch {
      return null;
    }
  })();
  const storage: PreferenceStorage | null | undefined = undefined;
  const parsedDefaultSound: FocusSoundName = isFocusSoundName(app.dataset.sound) ? app.dataset.sound : 'soft-gong';
  const defaults: ImmersivePreferenceDefaults = {
    clock: {
      showSeconds: false,
      solidBackground: false,
      customCursor: true,
      textTone: 'auto',
      overlayPercent: null,
      wakeLock: false,
    },
    focus: {
      durationMinutes: initialDuration,
      presetMinutes: parsedPresets ?? [15, 25, 45, 60],
      sound: parsedDefaultSound,
      soundEnabled: parseBoolean(app.dataset.soundEnabled, true),
      volume: clampFocusVolume(app.dataset.volume),
      showSeconds: parseBoolean(app.dataset.showSeconds, false),
      autoHideControls: parseBoolean(app.dataset.autoHideControls, true),
      breathingEnabled: parseBoolean(app.dataset.breathingEnabled, false),
      solidBackground: parseBoolean(app.dataset.defaultSolidBackground, false),
      customCursor: true,
      textTone: app.dataset.defaultTextTone === 'light' || app.dataset.defaultTextTone === 'dark'
        ? app.dataset.defaultTextTone
        : 'auto',
      overlayPercent: app.dataset.defaultOverlayMode === 'manual'
        ? Math.min(60, Math.max(0, Number(app.dataset.defaultOverlayPercent)))
        : null,
      wakeLock: false,
    },
  };
  const preferences = readImmersivePreferences(defaults, storage);
  let timerState: FocusTimerState = createFocusTimer(preferences.focus.durationMinutes);
  let focusLog: FocusLog = readFocusLog(Date.now(), storage) as FocusLog;
  let presetMinutes = [...preferences.focus.presetMinutes];
  let showSeconds = preferences.focus.showSeconds;
  let autoHideControls = preferences.focus.autoHideControls;
  let breathingEnabled = preferences.focus.breathingEnabled;
  let solidBackground = preferences.focus.solidBackground;
  let customCursor = preferences.focus.customCursor;
  let soundEnabled = preferences.focus.soundEnabled;
  let sound: FocusSoundName = preferences.focus.sound;
  let volume = preferences.focus.volume;
  let selectedTone: 'auto' | ReadabilityTone = preferences.focus.textTone;
  let manualOverlay: number | null = preferences.focus.overlayPercent === null ? null : preferences.focus.overlayPercent / 100;
  let settingsOpen = false;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let dayBoundaryTimer: ReturnType<typeof setTimeout> | null = null;
  let completionTimer: ReturnType<typeof setTimeout> | null = null;
  let gesture: GestureState | null = null;
  let galleryCleanup: Cleanup | null = null;

  const audio = new FocusAudioController();
  const wakeLock = new ScreenWakeLockController(wakeToggle, wakeStatus);
  const immersiveCursor = mountImmersiveCursor(app, cursor, customCursor, abortController.signal);

  const persistFocus = (patch: Partial<FocusPreferences>): void => {
    updateImmersivePreferences(defaults, { focus: patch }, storage);
  };

  const clearTimer = (timer: ReturnType<typeof setTimeout> | null): void => {
    if (timer !== null) clearTimeout(timer);
  };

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
      app.style.setProperty(`--focus-${prefix}-color`, tone === 'light' ? LIGHT_TEXT_COLOR : DARK_TEXT_COLOR);
      app.style.setProperty(`--focus-${prefix}-overlay-rgb`, tone === 'light' ? '0 0 0' : '255 255 255');
      app.style.setProperty(`--focus-${prefix}-overlay`, String(overlay));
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
      syncFullscreen();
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
    if (!entry) {
      app.querySelector<HTMLElement>('[data-background-layer-container]')?.remove();
      app.classList.remove('has-background-image');
      applyReadability();
      return;
    }
    let picture = app.querySelector<HTMLElement>('[data-background-layer-container]');
    if (!picture) {
      picture = document.createElement('picture');
      picture.className = 'focus-background';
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

  function updateDurationControls(durationMinutes: number): void {
    if (durationRange) durationRange.value = String(durationMinutes);
    if (durationInput) durationInput.value = String(durationMinutes);
    if (durationMessage) durationMessage.value = '';
    presetContainer?.querySelectorAll<HTMLButtonElement>('[data-focus-preset]').forEach((button) => {
      const selected = Number(button.dataset.focusPreset) === durationMinutes;
      button.classList.toggle('is-selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
  }

  function rebuildPresetButtons(): void {
    if (!presetContainer) return;
    const selectedDuration = timerState.durationMs / 60_000;
    presetContainer.replaceChildren(...presetMinutes.map((minutes) => {
      const button = document.createElement('button');
      const selected = minutes === selectedDuration;
      button.className = `focus-preset${selected ? ' is-selected' : ''}`;
      button.type = 'button';
      button.dataset.focusPreset = String(minutes);
      button.setAttribute('aria-pressed', String(selected));
      button.textContent = `${minutes} 分钟`;
      return button;
    }));
  }

  function setDuration(value: unknown, restoreInvalidInput = true): void {
    if (timerState.phase === 'running' || timerState.phase === 'paused') return;
    const parsed = Number(value);
    if (!Number.isInteger(parsed)
        || parsed < FOCUS_DURATION_MINUTES_MIN
      || parsed > FOCUS_DURATION_MINUTES_MAX) {
      if (durationMessage) durationMessage.value = '请输入 1–720 的整数分钟。';
      if (restoreInvalidInput && durationInput) {
        durationInput.value = String(timerState.durationMs / 60_000);
      }
      return;
    }
    timerState = transitionFocusTimer(timerState, {
      type: 'set-duration',
      durationMinutes: parsed,
    }).state;
    persistFocus({ durationMinutes: parsed });
    updateDurationControls(parsed);
    render(Date.now());
  }

  function updateToday(snapshotNow: number): void {
    let seconds = focusSecondsForLocalDay(focusLog, snapshotNow);
    if (timerState.phase === 'running' || timerState.phase === 'paused') {
      const snapshot = focusTimerSnapshot(timerState, snapshotNow);
      const previewEntries = focusSessionEntries({
        elapsedMs: snapshot.elapsedMs,
        segments: snapshot.segments,
      });
      seconds += focusSecondsForLocalDay(createFocusLog(previewEntries), snapshotNow);
    }
    if (todayOutput) todayOutput.value = formatFocusTotal(seconds);
  }

  function updateBreathingState(): void {
    app.classList.toggle(
      'is-breathing',
      breathingEnabled && timerState.phase === 'running' && !settingsOpen && !document.hidden,
    );
  }

  function render(now: number): void {
    const snapshot = focusTimerSnapshot(timerState, now);
    const formatted = formatFocusRemaining(snapshot.remainingMs);
    const displayMinutes = showSeconds
      ? formatted.minutes
      : String(Math.ceil(snapshot.remainingMs / 60_000)).padStart(2, '0');
    if (minutesElement) minutesElement.textContent = displayMinutes;
    if (secondsElement) secondsElement.textContent = `:${formatted.seconds}`;
    if (timeElement) {
      timeElement.dateTime = `PT${Math.ceil(snapshot.remainingMs / 1000)}S`;
      timeElement.setAttribute('aria-label', timerAriaLabel(snapshot.remainingMs));
    }
    app.style.setProperty('--focus-progress', String(snapshot.progress));
    app.dataset.phase = snapshot.phase;
    app.classList.toggle('show-seconds', showSeconds);
    app.classList.toggle('is-running', snapshot.phase === 'running');
    app.classList.toggle('is-paused', snapshot.phase === 'paused');
    app.classList.toggle('is-completed', snapshot.phase === 'completed');
    updateBreathingState();

    const lockedDuration = snapshot.phase === 'running' || snapshot.phase === 'paused';
    if (durationRange) durationRange.disabled = lockedDuration;
    if (durationInput) durationInput.disabled = lockedDuration;
    presetContainer?.querySelectorAll<HTMLButtonElement>('[data-focus-preset]').forEach((button) => {
      button.disabled = lockedDuration;
    });
    if (toggleButton) {
      toggleButton.textContent = snapshot.phase === 'running'
        ? '暂停'
        : snapshot.phase === 'paused'
          ? '继续'
          : snapshot.phase === 'completed'
            ? '再来一段'
            : '开始';
      toggleButton.setAttribute('aria-label', `${toggleButton.textContent}专注倒计时`);
    }
    if (resetButton) resetButton.disabled = snapshot.phase === 'idle';
    if (statusElement) {
      statusElement.textContent = snapshot.phase === 'running'
        ? '专注中'
        : snapshot.phase === 'paused'
          ? '已暂停'
          : snapshot.phase === 'completed'
            ? '本次专注完成'
            : '准备专注';
    }
    document.title = snapshot.phase === 'running'
      ? `${formatted.clock} · Focus`
      : snapshot.phase === 'paused'
        ? '已暂停 · Focus'
        : snapshot.phase === 'completed'
          ? '专注完成 · Focus'
          : originalTitle;
    updateToday(now);
  }

  function scheduleRefresh(): void {
    clearTimer(refreshTimer);
    refreshTimer = null;
    if (settingsOpen || document.hidden || timerState.phase !== 'running') return;
    refreshTimer = setTimeout(refresh, 250);
  }

  function refresh(): void {
    refreshTimer = null;
    if (settingsOpen || document.hidden) return;
    const now = Date.now();
    const result = transitionFocusTimer(timerState, { type: 'advance', now });
    timerState = result.state;
    if (result.session) commitSession(result.session);
    render(now);
    scheduleRefresh();
  }

  function playCompletionFeedback(): void {
    clearTimer(completionTimer);
    app.classList.remove('show-completion-light');
    if (completionLight) void completionLight.offsetWidth;
    app.classList.add('show-completion-light');
    completionTimer = setTimeout(() => app.classList.remove('show-completion-light'), 1_600);
    if (soundEnabled) void audio.play(sound, volume);
  }

  function commitSession(session: FocusSessionResult): void {
    focusLog = appendFocusSession(focusLog, session);
    saveFocusLog(focusLog, Date.now(), storage);
    focusLog = readFocusLog(Date.now(), storage) as FocusLog;
    if (session.reason === 'completed') playCompletionFeedback();
  }

  function toggleTimer(): void {
    void audio.unlock();
    const now = Date.now();
    const action = timerState.phase === 'running' ? 'pause' : 'start';
    const result = transitionFocusTimer(timerState, { type: action, now });
    timerState = result.state;
    if (result.session) commitSession(result.session);
    render(now);
    revealControls();
    scheduleRefresh();
  }

  function resetTimerState(): void {
    const now = Date.now();
    const result = transitionFocusTimer(timerState, { type: 'reset', now });
    timerState = result.state;
    if (result.session) commitSession(result.session);
    render(now);
    revealControls();
    scheduleRefresh();
  }

  function controlsMayAutoHide(): boolean {
    return autoHideControls
      && timerState.phase === 'running'
      && !document.hidden
      && !reducedMotion.matches
      && !settingsOpen;
  }

  function hideControlsLater(): void {
    clearTimer(idleTimer);
    idleTimer = null;
    if (!controlsMayAutoHide()) {
      app.classList.remove('focus-ui-idle');
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!controlsMayAutoHide()) return;
      const interactiveElements = app.querySelectorAll(
        '[data-focus-config], [data-focus-actions], .immersive-controls',
      );
      const focusInsideControls = Array.from(interactiveElements).some((element) => (
        element.contains(document.activeElement)
      ));
      if (!focusInsideControls) app.classList.add('focus-ui-idle');
    }, 2_400);
  }

  function revealControls(): void {
    app.classList.remove('focus-ui-idle');
    hideControlsLater();
  }

  function scheduleDayBoundary(): void {
    clearTimer(dayBoundaryTimer);
    const now = Date.now();
    dayBoundaryTimer = setTimeout(() => {
      focusLog = readFocusLog(Date.now(), storage) as FocusLog;
      updateToday(Date.now());
      scheduleDayBoundary();
    }, millisecondsUntilNextLocalDay(now));
  }

  function updatePresetEditor(): void {
    if (!presetEditor) return;
    const candidates = presetEditor.value
      .split(/[\s,，]+/)
      .filter(Boolean);
    const normalized = normalizeFocusPresetMinutes(candidates);
    if (!normalized) {
      if (presetError) presetError.value = '请填写 1–8 个不重复的整数分钟（1–720）。';
      presetEditor.value = presetMinutes.join(', ');
      return;
    }
    presetMinutes = normalized;
    persistFocus({ presetMinutes });
    presetEditor.value = presetMinutes.join(', ');
    if (presetError) presetError.value = '';
    rebuildPresetButtons();
  }

  function updateVolume(shouldPersist = true): void {
    volume = clampFocusVolume(Number(volumeRange?.value ?? 35) / 100);
    if (volumeOutput) volumeOutput.value = `${Math.round(volume * 100)}%`;
    if (shouldPersist) persistFocus({ volume });
  }

  function settingsHidden(): boolean {
    return document.getElementById('immersive-settings')?.hidden ?? true;
  }

  function exitFocus(): void {
    window.location.assign('/');
  }

  function onGestureStart(event: PointerEvent): void {
    if (event.pointerType === 'mouse' || !event.isPrimary) {
      if (gesture) gesture.cancelled = true;
      return;
    }
    if (gesture) {
      gesture.cancelled = true;
      return;
    }
    const target = event.target as Element | null;
    const blocked = Boolean(target?.closest('input, select, button, a, .immersive-settings'));
    gesture = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      canAdjust: !blocked
        && Boolean(target && gestureZone?.contains(target))
        && (timerState.phase === 'idle' || timerState.phase === 'completed'),
      cancelled: blocked,
    };
    if (!blocked) {
      try { app.setPointerCapture(event.pointerId); } catch {}
    }
  }

  function onGestureEnd(event: PointerEvent): void {
    const activeGesture = gesture;
    gesture = null;
    if (!activeGesture
        || activeGesture.pointerId !== event.pointerId
        || activeGesture.cancelled
        || !activeGesture.canAdjust) return;
    const deltaX = event.clientX - activeGesture.startX;
    const deltaY = event.clientY - activeGesture.startY;
    const absoluteY = Math.abs(deltaY);
    if (absoluteY < 36 || Math.abs(deltaX) > absoluteY * 0.65) return;
    if (deltaY >= 132) {
      exitFocus();
      return;
    }
    const steps = Math.max(1, Math.round(absoluteY / 36));
    const current = timerState.durationMs / 60_000;
    setDuration(current + (deltaY < 0 ? steps : -steps));
  }

  function onVisibilityChange(): void {
    document.documentElement.classList.toggle('rs-page-hidden', document.hidden);
    if (document.hidden) {
      clearTimer(refreshTimer);
      clearTimer(idleTimer);
      refreshTimer = null;
      idleTimer = null;
      app.classList.remove('focus-ui-idle');
    } else {
      refresh();
      revealControls();
    }
    wakeLock.handleVisibilityChange();
    updateBreathingState();
  }

  const defaultBackgroundSrc = app.dataset.defaultBackgroundSrc ?? '';
  const savedBackground = readBackgroundPreference(FOCUS_BACKGROUND_KEY, Date.now(), storage);
  galleryCleanup = mountBackgroundGallery({ mode: 'focus', defaultSrc: defaultBackgroundSrc, currentId: savedBackground?.id, storage });
  listen(document, 'immersive-background:change', ((event: CustomEvent<{ mode: string; entry: BackgroundManifestEntry | null; immediate: boolean }>) => {
    if (event.detail.mode === 'focus') void applyBackground(event.detail.entry, event.detail.immediate);
  }) as EventListener);
  listen(document, 'visibilitychange', onVisibilityChange as EventListener);
  listen(document, 'fullscreenchange', syncFullscreen as EventListener);
  listen(document, 'immersive-settings:open', (() => {
    settingsOpen = true;
    clearTimer(refreshTimer);
    clearTimer(idleTimer);
    refreshTimer = null;
    idleTimer = null;
    app.classList.remove('focus-ui-idle');
    updateBreathingState();
  }) as EventListener);
  listen(document, 'immersive-settings:close', (() => {
    settingsOpen = false;
    immersiveCursor.hide();
    refresh();
    revealControls();
  }) as EventListener);
  listen(document, 'immersive-gallery:open', (() => {
    settingsOpen = true;
    clearTimer(refreshTimer);
    clearTimer(idleTimer);
    refreshTimer = idleTimer = null;
    app.classList.remove('focus-ui-idle');
    updateBreathingState();
  }) as EventListener);
  listen(document, 'immersive-gallery:close', (() => {
    settingsOpen = false;
    immersiveCursor.hide();
    refresh();
    revealControls();
  }) as EventListener);
  listen(window, 'pointermove', revealControls as EventListener, { passive: true });
  listen(window, 'pointerdown', (() => { revealControls(); wakeLock.activateAfterUserGesture(); }) as EventListener, { passive: true });
  listen(app, 'pointerdown', onGestureStart as EventListener);
  listen(app, 'pointerup', onGestureEnd as EventListener);
  listen(app, 'pointercancel', (() => { gesture = null; }) as EventListener);
  listen(app, 'focusin', revealControls as EventListener);
  listen(app, 'focusout', hideControlsLater as EventListener);
  listen(reducedMotion, 'change', (() => {
    app.classList.toggle('reduce-motion', reducedMotion.matches);
    revealControls();
    updateBreathingState();
  }) as EventListener);

  listen(document, 'keydown', ((event: KeyboardEvent) => {
    revealControls();
    wakeLock.activateAfterUserGesture();
    if (event.defaultPrevented
        || event.ctrlKey
        || event.metaKey
        || event.altKey
        || !settingsHidden()) return;
    if (event.key === 'Escape') {
      if (!document.fullscreenElement) {
        event.preventDefault();
        exitFocus();
      }
      return;
    }
    if (isTypingTarget(event.target)) return;
    const key = event.key.toLowerCase();
    if (event.code === 'Space') {
      event.preventDefault();
      toggleTimer();
    } else if (key === 'r') {
      event.preventDefault();
      resetTimerState();
    } else if (key === 'f') {
      event.preventDefault();
      void toggleFullscreen();
    }
  }) as EventListener);

  toggleButton?.addEventListener('click', toggleTimer, { signal: abortController.signal });
  resetButton?.addEventListener('click', resetTimerState, { signal: abortController.signal });
  fullscreenButton?.addEventListener('click', () => void toggleFullscreen(), { signal: abortController.signal });
  themeButton?.addEventListener('click', toggleTheme, { signal: abortController.signal });
  durationRange?.addEventListener('input', () => setDuration(durationRange.value), { signal: abortController.signal });
  durationInput?.addEventListener('input', () => {
    if (durationInput.value !== '') setDuration(durationInput.value, false);
  }, { signal: abortController.signal });
  durationInput?.addEventListener('change', () => setDuration(durationInput.value), { signal: abortController.signal });
  presetContainer?.addEventListener('click', (event) => {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-focus-preset]');
    if (button) setDuration(button.dataset.focusPreset);
  }, { signal: abortController.signal });
  presetEditor?.addEventListener('change', updatePresetEditor, { signal: abortController.signal });
  showSecondsToggle?.addEventListener('change', () => {
    showSeconds = showSecondsToggle.checked;
    persistFocus({ showSeconds });
    render(Date.now());
  }, { signal: abortController.signal });
  autoHideToggle?.addEventListener('change', () => {
    autoHideControls = autoHideToggle.checked;
    persistFocus({ autoHideControls });
    revealControls();
  }, { signal: abortController.signal });
  breathingToggle?.addEventListener('change', () => {
    breathingEnabled = breathingToggle.checked;
    persistFocus({ breathingEnabled });
    updateBreathingState();
  }, { signal: abortController.signal });
  solidBackgroundToggle?.addEventListener('change', () => {
    solidBackground = solidBackgroundToggle.checked;
    app.classList.toggle('is-solid', solidBackground);
    persistFocus({ solidBackground });
    applyReadability();
  }, { signal: abortController.signal });
  customCursorToggle?.addEventListener('change', () => {
    customCursor = customCursorToggle.checked;
    immersiveCursor.setEnabled(customCursor);
    persistFocus({ customCursor });
  }, { signal: abortController.signal });
  soundEnabledToggle?.addEventListener('change', () => {
    soundEnabled = soundEnabledToggle.checked;
    persistFocus({ soundEnabled });
    if (audioStatus) audioStatus.value = soundEnabled ? '' : '提示音已关闭';
  }, { signal: abortController.signal });
  soundSelect?.addEventListener('change', () => {
    if (isFocusSoundName(soundSelect.value)) {
      sound = soundSelect.value;
      persistFocus({ sound });
    }
  }, { signal: abortController.signal });
  volumeRange?.addEventListener('input', () => updateVolume(), { signal: abortController.signal });
  previewSoundButton?.addEventListener('click', async () => {
    if (audioStatus) audioStatus.value = '正在试听…';
    const played = await audio.play(sound, volume);
    if (audioStatus) audioStatus.value = played ? '已播放' : '当前浏览器未能播放，页面功能不受影响';
  }, { signal: abortController.signal });
  toneSelect?.addEventListener('change', () => {
    selectedTone = toneSelect.value === 'light' || toneSelect.value === 'dark'
      ? toneSelect.value
      : 'auto';
    persistFocus({ textTone: selectedTone });
    applyReadability();
  }, { signal: abortController.signal });
  overlayRange?.addEventListener('input', () => {
    manualOverlay = Math.min(MAX_LOCAL_OVERLAY, Math.max(0, Number(overlayRange.value) / 100));
    persistFocus({ overlayPercent: Math.round(manualOverlay * 100) });
    syncOverlayControl();
    applyReadability();
  }, { signal: abortController.signal });
  overlayAutoButton?.addEventListener('click', () => {
    manualOverlay = null;
    persistFocus({ overlayPercent: null });
    syncOverlayControl();
    applyReadability();
  }, { signal: abortController.signal });
  wakeToggle?.addEventListener('change', () => {
    wakeLock.setDesired(wakeToggle.checked);
    persistFocus({ wakeLock: wakeToggle.checked });
  }, { signal: abortController.signal });

  const teardown = (): void => {
    abortController.abort();
    clearTimer(refreshTimer);
    clearTimer(idleTimer);
    clearTimer(dayBoundaryTimer);
    clearTimer(completionTimer);
    document.title = originalTitle;
    document.documentElement.classList.remove('rs-page-hidden', 'rs-lock');
    app.classList.remove('focus-ui-idle', 'show-completion-light');
    void wakeLock.destroy();
    galleryCleanup?.();
    galleryCleanup = null;
    void audio.destroy();
    delete app.dataset.controllerReady;
  };

  listen(document, 'astro:before-swap', teardown as EventListener);
  listen(window, 'pagehide', (() => {
    document.title = originalTitle;
    void wakeLock.release();
  }) as EventListener);

  app.classList.toggle('reduce-motion', reducedMotion.matches);
  if (showSecondsToggle) showSecondsToggle.checked = showSeconds;
  if (autoHideToggle) autoHideToggle.checked = autoHideControls;
  if (breathingToggle) breathingToggle.checked = breathingEnabled;
  if (solidBackgroundToggle) solidBackgroundToggle.checked = solidBackground;
  if (customCursorToggle) customCursorToggle.checked = customCursor;
  if (soundEnabledToggle) soundEnabledToggle.checked = soundEnabled;
  if (soundSelect) soundSelect.value = sound;
  if (presetEditor) presetEditor.value = presetMinutes.join(', ');
  if (toneSelect) toneSelect.value = selectedTone;
  if (volumeRange) volumeRange.value = String(Math.round(volume * 100));
  updateVolume(false);
  updateThemeButton();
  app.classList.toggle('is-solid', solidBackground);
  syncOverlayControl();
  applyReadability();
  syncFullscreen();
  wakeLock.initialize();
  wakeLock.restoreDesired(preferences.focus.wakeLock);
  rebuildPresetButtons();
  updateDurationControls(initialDuration);
  render(Date.now());
  scheduleRefresh();
  scheduleDayBoundary();
  revealControls();
  if (savedBackground) {
    void fetchBackgroundManifest().then((manifest) => {
      const entry = manifest.backgrounds.find(({ id }) => id === savedBackground.id);
      if (entry) void applyBackground(entry, true);
      else clearBackgroundPreference(FOCUS_BACKGROUND_KEY, storage);
    }).catch(() => {});
  }
  return teardown;
}
