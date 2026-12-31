type ContentDateFormat = 'MM / DD' | 'YYYY.MM.DD' | 'YYYY / MM / DD' | 'YYYY.MM';

// 内容头部的 YYYY-MM-DD 在集合中对应 UTC 零点。展示时保留原日历值，不转为构建机当地时间。
export function formatContentDate(date: Date, format: ContentDateFormat): string {
  const [year, month, day] = date.toISOString().slice(0, 10).split('-');
  return format.replace('YYYY', year).replace('MM', month).replace('DD', day);
}
