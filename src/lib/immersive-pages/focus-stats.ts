import type { FocusRunSegment, FocusSessionResult } from './focus-timer';

export const FOCUS_LOG_VERSION = 1 as const;
export const MINIMUM_FOCUS_SESSION_SECONDS = 60;

export interface FocusLogEntry {
  startedAt: number;
  seconds: number;
}

export interface FocusLog {
  version: typeof FOCUS_LOG_VERSION;
  entries: FocusLogEntry[];
}

interface DayBucket {
  day: string;
  startedAt: number;
  milliseconds: number;
}

function localDayKey(timestamp: number): string {
  const date = new Date(timestamp);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

function nextLocalMidnight(timestamp: number): number {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

export function splitFocusSegmentsByLocalDay(segments: readonly FocusRunSegment[]): DayBucket[] {
  const buckets = new Map<string, DayBucket>();
  for (const segment of segments) {
    if (!Number.isFinite(segment.startedAt)
        || !Number.isFinite(segment.endedAt)
        || segment.endedAt <= segment.startedAt) continue;
    let cursor = segment.startedAt;
    while (cursor < segment.endedAt) {
      const boundary = Math.min(segment.endedAt, nextLocalMidnight(cursor));
      const day = localDayKey(cursor);
      const existing = buckets.get(day);
      if (existing) {
        existing.startedAt = Math.min(existing.startedAt, cursor);
        existing.milliseconds += boundary - cursor;
      } else {
        buckets.set(day, { day, startedAt: cursor, milliseconds: boundary - cursor });
      }
      cursor = boundary;
    }
  }
  return [...buckets.values()].sort((first, second) => first.startedAt - second.startedAt);
}

export function focusSessionEntries(
  session: Pick<FocusSessionResult, 'elapsedMs' | 'segments'>,
): FocusLogEntry[] {
  const totalSeconds = Math.floor(Math.max(0, session.elapsedMs) / 1000);
  if (totalSeconds < MINIMUM_FOCUS_SESSION_SECONDS) return [];

  const buckets = splitFocusSegmentsByLocalDay(session.segments);
  const provisional = buckets.map((bucket, index) => ({
    index,
    startedAt: bucket.startedAt,
    seconds: Math.floor(bucket.milliseconds / 1000),
    remainder: bucket.milliseconds % 1000,
  }));
  const undistributed = totalSeconds - provisional.reduce((sum, bucket) => sum + bucket.seconds, 0);
  const remainderOrder = [...provisional].sort((first, second) => (
    second.remainder - first.remainder || first.startedAt - second.startedAt
  ));
  for (let index = 0; index < undistributed && index < remainderOrder.length; index += 1) {
    remainderOrder[index].seconds += 1;
  }

  return provisional
    .filter(({ seconds }) => seconds > 0)
    .sort((first, second) => first.index - second.index)
    .map(({ startedAt, seconds }) => ({ startedAt, seconds }));
}

export function createFocusLog(entries: readonly FocusLogEntry[] = []): FocusLog {
  return {
    version: FOCUS_LOG_VERSION,
    entries: entries
      .filter(({ startedAt, seconds }) => (
        Number.isFinite(startedAt) && Number.isInteger(seconds) && seconds > 0
      ))
      .map(({ startedAt, seconds }) => ({ startedAt, seconds }))
      .sort((first, second) => first.startedAt - second.startedAt),
  };
}

export function appendFocusSession(log: FocusLog, session: FocusSessionResult): FocusLog {
  return createFocusLog([...log.entries, ...focusSessionEntries(session)]);
}

export function focusSecondsForLocalDay(log: FocusLog, timestamp: number): number {
  const day = localDayKey(timestamp);
  return log.entries.reduce((total, entry) => (
    localDayKey(entry.startedAt) === day ? total + entry.seconds : total
  ), 0);
}

export function formatFocusTotal(seconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  if (safeSeconds < 60) return `${safeSeconds} 秒`;
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  if (hours === 0) return `${minutes} 分钟`;
  return minutes === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes} 分钟`;
}
