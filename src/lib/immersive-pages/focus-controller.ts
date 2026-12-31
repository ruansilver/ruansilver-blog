import {
  FocusAudioController,
  clampFocusVolume,
  isFocusSoundName,
  type FocusSoundName,
} from './focus-audio';
import {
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
import { mountImmersiveControls } from './immersive-controls';
import {
  readFocusLog,
  focusPreferences,
  commitFocusEntries,
  type FocusPreferences,
} from './immersive-preferences';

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

export function mountFocusPage(app: HTMLElement, signal: AbortSignal): () => void {
  const listen = (
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options: Omit<AddEventListenerOptions, 'signal'> = {},
  ): void => target.addEventListener(type, listener, {
    ...options,
    signal,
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
  const configElement = query<HTMLElement>('[data-focus-config]');
  const presetContainer = query<HTMLElement>('[data-focus-presets]');
  const stepDownButton = query<HTMLButtonElement>('[data-focus-step="-1"]');
  const stepUpButton = query<HTMLButtonElement>('[data-focus-step="1"]');
  const durationInput = query<HTMLInputElement>('[data-focus-duration-input]');
  const durationMessage = query<HTMLOutputElement>('[data-focus-duration-message]');
  const toggleButton = query<HTMLButtonElement>('[data-focus-toggle]');
  const resetButton = query<HTMLButtonElement>('[data-focus-reset]');
  const presetEditor = query<HTMLInputElement>('[data-focus-preset-editor]');
  const presetError = query<HTMLOutputElement>('[data-focus-preset-error]');
  const showSecondsToggle = query<HTMLInputElement>('[data-focus-show-seconds]');
  const autoHideToggle = query<HTMLInputElement>('[data-focus-auto-hide]');
  const breathingToggle = query<HTMLInputElement>('[data-focus-breathing]');
  const soundEnabledToggle = query<HTMLInputElement>('[data-focus-sound-enabled]');
  const soundControls = query<HTMLElement>('[data-focus-sound-controls]');
  const soundSelect = query<HTMLSelectElement>('[data-focus-sound]');
  const volumeRange = query<HTMLInputElement>('[data-focus-volume]');
  const volumeOutput = query<HTMLOutputElement>('[data-focus-volume-output]');
  const previewSoundButton = query<HTMLButtonElement>('[data-focus-preview-sound]');
  const audioStatus = query<HTMLOutputElement>('[data-focus-audio-status]');
  const gestureZone = query<HTMLElement>('[data-focus-gesture-zone]');
  const originalTitle = document.title;

  const initialDuration = normalizeFocusDurationMinutes(app.dataset.durationMinutes);
  const parsedPresets = (() => {
    try {
      return normalizeFocusPresetMinutes(JSON.parse(app.dataset.presetMinutes ?? '[]'));
    } catch {
      return null;
    }
  })();
  const parsedDefaultSound: FocusSoundName = isFocusSoundName(app.dataset.sound) ? app.dataset.sound : 'soft-gong';
  const initialFocus: FocusPreferences = {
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
  };
  const { preferences, persist: persistFocus } = focusPreferences(initialFocus);
  let timerState: FocusTimerState = createFocusTimer(preferences.durationMinutes);
  let focusLog: FocusLog = readFocusLog();
  let presetMinutes = [...preferences.presetMinutes];
  let showSeconds = preferences.showSeconds;
  let autoHideControls = preferences.autoHideControls;
  let breathingEnabled = preferences.breathingEnabled;
  let soundEnabled = preferences.soundEnabled;
  let sound: FocusSoundName = preferences.sound;
  let volume = preferences.volume;
  let settingsOpen = false;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let dayBoundaryTimer: ReturnType<typeof setTimeout> | null = null;
  let completionTimer: ReturnType<typeof setTimeout> | null = null;
  let gesture: GestureState | null = null;
  const audio = new FocusAudioController();
  const clearTimer = (timer: ReturnType<typeof setTimeout> | null): void => {
    if (timer !== null) clearTimeout(timer);
  };

  const { toggleFullscreen, immersiveCursor, reducedMotion } = mountImmersiveControls(
    'focus', app, signal, preferences, persistFocus,
  );

  function syncStepButtons(durationMinutes: number, lockedDuration: boolean): void {
    if (stepDownButton) {
      stepDownButton.disabled = lockedDuration || durationMinutes <= FOCUS_DURATION_MINUTES_MIN;
    }
    if (stepUpButton) {
      stepUpButton.disabled = lockedDuration || durationMinutes >= FOCUS_DURATION_MINUTES_MAX;
    }
  }

  function updateDurationControls(durationMinutes: number): void {
    if (durationInput) durationInput.value = String(durationMinutes);
    if (durationMessage) durationMessage.value = '';
    const lockedDuration = timerState.phase === 'running' || timerState.phase === 'paused';
    syncStepButtons(durationMinutes, lockedDuration);
    presetContainer?.querySelectorAll<HTMLButtonElement>('[data-focus-preset]').forEach((button) => {
      const selected = Number(button.dataset.focusPreset) === durationMinutes;
      button.classList.toggle('is-selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
  }

  function stepDuration(delta: number): void {
    if (timerState.phase === 'running' || timerState.phase === 'paused') return;
    const current = timerState.durationMs / 60_000;
    const next = Math.min(
      FOCUS_DURATION_MINUTES_MAX,
      Math.max(FOCUS_DURATION_MINUTES_MIN, current + delta),
    );
    setDuration(next);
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
    focusLog = readFocusLog();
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
    const currentMinutes = timerState.durationMs / 60_000;
    if (configElement) {
      const hadFocusInsideConfig = lockedDuration && configElement.contains(document.activeElement);
      configElement.hidden = lockedDuration;
      if (hadFocusInsideConfig) toggleButton?.focus();
    }
    if (durationInput) durationInput.disabled = lockedDuration;
    syncStepButtons(currentMinutes, lockedDuration);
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
    clearTimer(refreshTimer);
    refreshTimer = null;
    if (signal.aborted || settingsOpen || document.hidden) return;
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
    focusLog = commitFocusEntries(focusSessionEntries(session));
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
    dayBoundaryTimer = null;
    if (document.hidden) return;
    const now = Date.now();
    dayBoundaryTimer = setTimeout(() => {
      focusLog = readFocusLog();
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

  function syncSoundControls(clearStatus = false): void {
    if (soundControls) soundControls.hidden = !soundEnabled;
    if (soundSelect) soundSelect.disabled = !soundEnabled;
    if (volumeRange) volumeRange.disabled = !soundEnabled;
    if (previewSoundButton) previewSoundButton.disabled = !soundEnabled;
    if (audioStatus) {
      if (!soundEnabled) {
        audioStatus.value = '提示音已关闭，专注结束时保留屏幕光晕提醒；开启后可调整音色与音量。';
      } else if (clearStatus) {
        audioStatus.value = '';
      }
    }
  }

  function updateVolume(shouldPersist = true): void {
    volume = clampFocusVolume(Number(volumeRange?.value ?? 35) / 100);
    if (volumeOutput) volumeOutput.value = `${Math.round(volume * 100)}%`;
    if (shouldPersist) persistFocus({ volume });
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
      clearTimer(completionTimer);
      app.classList.remove('show-completion-light');
      refreshTimer = null;
      idleTimer = null;
      app.classList.remove('focus-ui-idle');
    } else {
      focusLog = readFocusLog();
      refresh();
      revealControls();
    }
    scheduleDayBoundary();
    updateBreathingState();
  }

  listen(document, 'visibilitychange', onVisibilityChange);
  listen(window, 'pageshow', (event) => {
    if ((event as PageTransitionEvent).persisted) onVisibilityChange();
  });
  for (const kind of ['settings', 'gallery']) {
    listen(document, `immersive-${kind}:open`, () => {
      settingsOpen = true;
      clearTimer(refreshTimer);
      clearTimer(idleTimer);
      refreshTimer = idleTimer = null;
      app.classList.remove('focus-ui-idle');
      updateBreathingState();
    });
    listen(document, `immersive-${kind}:close`, () => {
      settingsOpen = false;
      // 设置或选图成功可能同时补存了先前拒写的日志。
      focusLog = readFocusLog();
      immersiveCursor.hide();
      refresh();
      revealControls();
    });
  }
  listen(window, 'pointermove', revealControls as EventListener, { passive: true });
  listen(window, 'pointerdown', revealControls, { passive: true });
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
    if (event.defaultPrevented
        || event.ctrlKey
        || event.metaKey
        || event.altKey
        || settingsOpen) return;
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

  toggleButton?.addEventListener('click', toggleTimer, { signal });
  resetButton?.addEventListener('click', resetTimerState, { signal });
  stepDownButton?.addEventListener('click', () => stepDuration(-1), { signal });
  stepUpButton?.addEventListener('click', () => stepDuration(1), { signal });
  durationInput?.addEventListener('input', () => {
    if (durationInput.validity.badInput) {
      if (durationMessage) durationMessage.value = '请输入 1–720 的整数分钟。';
      return;
    }
    if (durationInput.value !== '') setDuration(durationInput.value, false);
  }, { signal });
  durationInput?.addEventListener('change', () => setDuration(durationInput.value), { signal });
  durationInput?.addEventListener('blur', () => {
    const current = String(timerState.durationMs / 60_000);
    if (durationInput.validity.badInput || durationInput.value !== current) {
      setDuration(durationInput.value, true);
    }
  }, { signal });
  presetContainer?.addEventListener('click', (event) => {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-focus-preset]');
    if (button) setDuration(button.dataset.focusPreset);
  }, { signal });
  presetEditor?.addEventListener('change', updatePresetEditor, { signal });
  showSecondsToggle?.addEventListener('change', () => {
    showSeconds = showSecondsToggle.checked;
    persistFocus({ showSeconds });
    render(Date.now());
  }, { signal });
  autoHideToggle?.addEventListener('change', () => {
    autoHideControls = autoHideToggle.checked;
    persistFocus({ autoHideControls });
    revealControls();
  }, { signal });
  breathingToggle?.addEventListener('change', () => {
    breathingEnabled = breathingToggle.checked;
    persistFocus({ breathingEnabled });
    updateBreathingState();
  }, { signal });
  soundEnabledToggle?.addEventListener('change', () => {
    soundEnabled = soundEnabledToggle.checked;
    persistFocus({ soundEnabled });
    syncSoundControls(true);
  }, { signal });
  soundSelect?.addEventListener('change', () => {
    if (isFocusSoundName(soundSelect.value)) {
      sound = soundSelect.value;
      persistFocus({ sound });
    }
  }, { signal });
  volumeRange?.addEventListener('input', () => updateVolume(), { signal });
  previewSoundButton?.addEventListener('click', async () => {
    if (!soundEnabled) return;
    if (audioStatus) audioStatus.value = '正在试听…';
    const played = await audio.play(sound, volume);
    if (!signal.aborted && audioStatus && soundEnabled) {
      audioStatus.value = played ? '已播放' : '当前浏览器未能播放，页面功能不受影响';
    }
  }, { signal });

  app.classList.toggle('reduce-motion', reducedMotion.matches);
  document.documentElement.classList.toggle('rs-page-hidden', document.hidden);
  if (showSecondsToggle) showSecondsToggle.checked = showSeconds;
  if (autoHideToggle) autoHideToggle.checked = autoHideControls;
  if (breathingToggle) breathingToggle.checked = breathingEnabled;
  if (soundEnabledToggle) soundEnabledToggle.checked = soundEnabled;
  if (soundSelect) soundSelect.value = sound;
  if (presetEditor) presetEditor.value = presetMinutes.join(', ');
  if (volumeRange) volumeRange.value = String(Math.round(volume * 100));
  updateVolume(false);
  syncSoundControls();
  rebuildPresetButtons();
  updateDurationControls(preferences.durationMinutes);
  render(Date.now());
  scheduleRefresh();
  scheduleDayBoundary();
  revealControls();

  return () => {
    clearTimer(refreshTimer);
    clearTimer(idleTimer);
    clearTimer(dayBoundaryTimer);
    clearTimer(completionTimer);
    app.classList.remove('focus-ui-idle', 'show-completion-light');
    void audio.destroy();
  };
}
