import { FOCUS_DURATION_MINUTES_MIN, FOCUS_DURATION_MINUTES_MAX, FOCUS_PRESET_COUNT_MAX } from './focus-rules.ts';
export { FOCUS_DURATION_MINUTES_MIN, FOCUS_DURATION_MINUTES_MAX, FOCUS_PRESET_COUNT_MAX } from './focus-rules.ts';

export type FocusTimerPhase = 'idle' | 'running' | 'paused' | 'completed';

export interface FocusRunSegment {
  startedAt: number;
  endedAt: number;
}

export interface FocusTimerState {
  phase: FocusTimerPhase;
  durationMs: number;
  elapsedMs: number;
  activeStartedAt: number | null;
  lastObservedAt: number | null;
  segments: FocusRunSegment[];
}

export interface FocusTimerSnapshot {
  phase: FocusTimerPhase;
  durationMs: number;
  elapsedMs: number;
  remainingMs: number;
  progress: number;
  segments: FocusRunSegment[];
}

export interface FocusSessionResult {
  reason: 'completed' | 'reset';
  durationMs: number;
  elapsedMs: number;
  segments: FocusRunSegment[];
  endedAt: number;
}

export type FocusTimerAction =
  | { type: 'advance'; now: number }
  | { type: 'start'; now: number }
  | { type: 'pause'; now: number }
  | { type: 'reset'; now: number }
  | { type: 'set-duration'; durationMinutes: number };

export interface FocusTimerTransition {
  state: FocusTimerState;
  session: FocusSessionResult | null;
}

function finiteTimestamp(value: number, fallback = 0): number {
  return Number.isFinite(value) ? Math.max(0, value) : fallback;
}

function safeNow(state: FocusTimerState, now: number): number {
  return Math.max(
    finiteTimestamp(now, state.lastObservedAt ?? state.activeStartedAt ?? 0),
    state.lastObservedAt ?? 0,
    state.activeStartedAt ?? 0,
  );
}

export function normalizeFocusDurationMinutes(value: unknown, fallback = 25): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(
    FOCUS_DURATION_MINUTES_MAX,
    Math.max(FOCUS_DURATION_MINUTES_MIN, Math.round(parsed)),
  );
}

export function normalizeFocusPresetMinutes(values: readonly unknown[]): number[] | null {
  if (!Array.isArray(values) || values.length === 0 || values.length > FOCUS_PRESET_COUNT_MAX) {
    return null;
  }
  const parsed = values.map((value) => Number(value));
  if (parsed.some((value) => (
    !Number.isInteger(value)
    || value < FOCUS_DURATION_MINUTES_MIN
    || value > FOCUS_DURATION_MINUTES_MAX
  ))) return null;
  if (new Set(parsed).size !== parsed.length) return null;
  return [...parsed].sort((first, second) => first - second);
}

export function createFocusTimer(durationMinutes: number): FocusTimerState {
  const normalizedDuration = normalizeFocusDurationMinutes(durationMinutes);
  return {
    phase: 'idle',
    durationMs: normalizedDuration * 60_000,
    elapsedMs: 0,
    activeStartedAt: null,
    lastObservedAt: null,
    segments: [],
  };
}

function closeActiveSegment(
  state: FocusTimerState,
  endedAt: number,
): Pick<FocusTimerState, 'elapsedMs' | 'activeStartedAt' | 'segments'> {
  if (state.activeStartedAt === null) {
    return {
      elapsedMs: state.elapsedMs,
      activeStartedAt: null,
      segments: state.segments,
    };
  }
  const boundedEnd = Math.max(state.activeStartedAt, endedAt);
  const duration = boundedEnd - state.activeStartedAt;
  return {
    elapsedMs: state.elapsedMs + duration,
    activeStartedAt: null,
    segments: duration > 0
      ? [...state.segments, { startedAt: state.activeStartedAt, endedAt: boundedEnd }]
      : state.segments,
  };
}

function completedSession(state: FocusTimerState, endedAt: number): FocusSessionResult {
  return {
    reason: 'completed',
    durationMs: state.durationMs,
    elapsedMs: state.elapsedMs,
    segments: state.segments,
    endedAt,
  };
}

function advance(state: FocusTimerState, now: number): FocusTimerTransition {
  if (state.phase !== 'running' || state.activeStartedAt === null) {
    return { state, session: null };
  }

  const observedAt = safeNow(state, now);
  const remainingBeforeRun = Math.max(0, state.durationMs - state.elapsedMs);
  const completionAt = state.activeStartedAt + remainingBeforeRun;
  if (observedAt < completionAt) {
    return {
      state: { ...state, lastObservedAt: observedAt },
      session: null,
    };
  }

  const closed = closeActiveSegment(state, completionAt);
  const nextState: FocusTimerState = {
    ...state,
    ...closed,
    phase: 'completed',
    elapsedMs: state.durationMs,
    lastObservedAt: observedAt,
  };
  return { state: nextState, session: completedSession(nextState, completionAt) };
}

export function focusTimerSnapshot(state: FocusTimerState, now: number): FocusTimerSnapshot {
  const observedAt = safeNow(state, now);
  const activeElapsed = state.phase === 'running' && state.activeStartedAt !== null
    ? observedAt - state.activeStartedAt
    : 0;
  const elapsedMs = Math.min(state.durationMs, Math.max(0, state.elapsedMs + activeElapsed));
  const remainingMs = Math.max(0, state.durationMs - elapsedMs);
  const segments = state.phase === 'running' && state.activeStartedAt !== null && observedAt > state.activeStartedAt
    ? [...state.segments, { startedAt: state.activeStartedAt, endedAt: observedAt }]
    : state.segments;
  return {
    phase: remainingMs === 0 && state.phase === 'running' ? 'completed' : state.phase,
    durationMs: state.durationMs,
    elapsedMs,
    remainingMs,
    progress: state.durationMs > 0 ? remainingMs / state.durationMs : 0,
    segments,
  };
}

export function transitionFocusTimer(
  state: FocusTimerState,
  action: FocusTimerAction,
): FocusTimerTransition {
  if (action.type === 'advance') return advance(state, action.now);

  if (action.type === 'set-duration') {
    if (state.phase === 'running' || state.phase === 'paused') return { state, session: null };
    return {
      state: createFocusTimer(normalizeFocusDurationMinutes(action.durationMinutes)),
      session: null,
    };
  }

  if (action.type === 'start') {
    if (state.phase === 'running') return advance(state, action.now);
    const observedAt = safeNow(state, action.now);
    const resumable = state.phase === 'paused';
    return {
      state: {
        ...(resumable ? state : createFocusTimer(state.durationMs / 60_000)),
        phase: 'running',
        activeStartedAt: observedAt,
        lastObservedAt: observedAt,
      },
      session: null,
    };
  }

  const advanced = advance(state, action.now);
  if (action.type === 'pause') {
    if (advanced.session || advanced.state.phase !== 'running') return advanced;
    const observedAt = safeNow(advanced.state, action.now);
    const closed = closeActiveSegment(advanced.state, observedAt);
    return {
      state: {
        ...advanced.state,
        ...closed,
        phase: 'paused',
        lastObservedAt: observedAt,
      },
      session: null,
    };
  }

  const resetSource = advanced.state;
  const observedAt = safeNow(resetSource, action.now);
  let session = advanced.session;
  if (!session && (resetSource.phase === 'running' || resetSource.phase === 'paused')) {
    const closed = closeActiveSegment(resetSource, observedAt);
    if (closed.elapsedMs > 0) {
      session = {
        reason: 'reset',
        durationMs: resetSource.durationMs,
        elapsedMs: closed.elapsedMs,
        segments: closed.segments,
        endedAt: observedAt,
      };
    }
  }
  return {
    state: createFocusTimer(resetSource.durationMs / 60_000),
    session,
  };
}

export function formatFocusRemaining(milliseconds: number): {
  clock: string;
  minutes: string;
  seconds: string;
} {
  const totalSeconds = Math.max(0, Math.ceil(finiteTimestamp(milliseconds) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return {
    clock: `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`,
    minutes: String(minutes).padStart(2, '0'),
    seconds: String(seconds).padStart(2, '0'),
  };
}
