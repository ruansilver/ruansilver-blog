import { clockTimeSnapshot } from './clock-time';
import { clockPreferences, type ClockPreferences } from './immersive-preferences';
import { mountImmersiveControls } from './immersive-controls';

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  return value === 'true' ? true : value === 'false' ? false : fallback;
}

function safeOverlay(value: unknown): number | null {
  return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 60 ? Number(value) : null;
}

export function mountClockPage(app: HTMLElement, signal: AbortSignal): () => void {
  const query = <T extends Element>(selector: string): T | null => app.querySelector<T>(selector);
  const hourMinute = query<HTMLElement>('[data-clock-hour-minute]');
  const secondsValue = query<HTMLElement>('[data-clock-seconds-value]');
  const calendarDate = query<HTMLElement>('[data-clock-calendar-date]');
  const weekday = query<HTMLElement>('[data-clock-weekday]');
  const timeElement = query<HTMLTimeElement>('[data-clock-time]');
  const progress = query<HTMLElement>('[data-clock-progress]');
  const controls = query<HTMLElement>('.immersive-controls');
  const secondsToggle = query<HTMLInputElement>('[data-clock-seconds]');
  const initialClock: ClockPreferences = {
    showSeconds: parseBoolean(app.dataset.defaultShowSeconds, false),
    solidBackground: parseBoolean(app.dataset.defaultSolidBackground, false),
    customCursor: true,
    textTone: app.dataset.defaultTextTone === 'light' || app.dataset.defaultTextTone === 'dark' ? app.dataset.defaultTextTone : 'auto',
    overlayPercent: app.dataset.defaultOverlayMode === 'manual' ? safeOverlay(Number(app.dataset.defaultOverlayPercent)) : null,
    wakeLock: false,
  };
  const { preferences, persist } = clockPreferences(initialClock);
  let showSeconds = preferences.showSeconds;
  let settingsOpen = false;
  let minuteTimer: ReturnType<typeof setTimeout> | null = null;
  let secondTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const clearTimer = (timer: ReturnType<typeof setTimeout> | null): void => { if (timer !== null) clearTimeout(timer); };
  const { toggleFullscreen, immersiveCursor, reducedMotion } = mountImmersiveControls(
    'clock', app, signal, preferences, persist,
  );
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

  function stopTimers(): void {
    clearTimer(minuteTimer);
    clearTimer(secondTimer);
    clearTimer(idleTimer);
    minuteTimer = secondTimer = idleTimer = null;
    app.classList.remove('clock-idle');
  }

  function onVisibilityChange(): void {
    document.documentElement.classList.toggle('rs-page-hidden', document.hidden);
    if (document.hidden) stopTimers();
    else {
      synchronizeClock();
      revealControls();
    }
  }

  for (const kind of ['settings', 'gallery']) {
    document.addEventListener(`immersive-${kind}:open`, () => {
      settingsOpen = true;
      stopTimers();
    }, { signal });
    document.addEventListener(`immersive-${kind}:close`, () => {
      settingsOpen = false;
      immersiveCursor.hide();
      synchronizeClock();
      revealControls();
    }, { signal });
  }
  document.addEventListener('visibilitychange', onVisibilityChange, { signal });
  window.addEventListener('pageshow', event => {
    if (event.persisted) onVisibilityChange();
  }, { signal });
  window.addEventListener('pointermove', revealControls, { passive: true, signal });
  window.addEventListener('pointerdown', revealControls, { passive: true, signal });
  (controls ?? document).addEventListener('focusin', revealControls, { signal });
  (controls ?? document).addEventListener('focusout', hideControlsLater, { signal });
  reducedMotion.addEventListener('change', () => {
    app.classList.toggle('reduce-motion', reducedMotion.matches);
    revealControls();
  }, { signal });
  document.addEventListener('keydown', event => {
    revealControls();
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    const typing = target?.matches('input,select,textarea') || target?.isContentEditable;
    if (event.key.toLowerCase() === 'f' && !typing && !modalOpen()) {
      event.preventDefault();
      void toggleFullscreen();
    }
  }, { signal });
  secondsToggle?.addEventListener('change', () => {
    showSeconds = secondsToggle.checked;
    app.classList.toggle('show-seconds', showSeconds);
    secondsValue?.setAttribute('aria-hidden', String(!showSeconds));
    persist({ showSeconds });
    scheduleSeconds();
  }, { signal });

  app.classList.toggle('reduce-motion', reducedMotion.matches);
  app.classList.toggle('show-seconds', showSeconds);
  secondsValue?.setAttribute('aria-hidden', String(!showSeconds));
  if (secondsToggle) secondsToggle.checked = showSeconds;
  onVisibilityChange();
  return stopTimers;
}
