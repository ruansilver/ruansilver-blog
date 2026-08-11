const WEEKDAYS = Object.freeze([
  '星期日',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六',
]);

export interface ClockTimeSnapshot {
  time: string;
  seconds: string;
  date: string;
  weekday: string;
  minuteProgress: number;
  millisecondsIntoMinute: number;
  millisecondsUntilNextMinute: number;
  millisecondsUntilNextSecond: number;
  nextMinuteTimestamp: number;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function asDate(value: Date | number): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError('时钟输入必须是有效日期或时间戳');
  return date;
}

/** 仅使用本地时区的纯时间格式化，不依赖浏览器计时器精度。 */
export function clockTimeSnapshot(value: Date | number = Date.now()): ClockTimeSnapshot {
  const date = asDate(value);
  const millisecondsIntoMinute = date.getSeconds() * 1000 + date.getMilliseconds();
  const millisecondsUntilNextMinute = 60_000 - millisecondsIntoMinute;
  const millisecondsUntilNextSecond = 1000 - date.getMilliseconds();

  return {
    time: `${pad2(date.getHours())}:${pad2(date.getMinutes())}`,
    seconds: pad2(date.getSeconds()),
    date: `${date.getFullYear()}年${pad2(date.getMonth() + 1)}月${pad2(date.getDate())}日`,
    weekday: WEEKDAYS[date.getDay()],
    minuteProgress: millisecondsIntoMinute / 60_000,
    millisecondsIntoMinute,
    millisecondsUntilNextMinute,
    millisecondsUntilNextSecond,
    nextMinuteTimestamp: date.getTime() + millisecondsUntilNextMinute,
  };
}
