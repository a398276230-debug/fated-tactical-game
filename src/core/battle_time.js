export const timeOfDay = (hour, minute) => {
  const clock = hour * 60 + minute;
  if (clock < 300 || clock >= 1170) return 'night';
  if (clock < 480) return 'dawn';
  return clock < 1020 ? 'day' : 'dusk';
};

const decodeEntities = value => value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

/** Parse a calendar/time value itself; callers decide which source is authoritative. */
export function parseCalendarTime(value) {
  if (typeof value !== 'string' || value.length > 500) return null;
  const raw = value.trim();
  const match = raw.match(/(?:(上午|下午|早上|凌晨|中午|傍晚|晚上|夜间|正午|午夜)\s*)?(\d{1,2})(?:[:：]\s*(\d{2})|\s*[点时](?:\s*(?:(\d{1,2})\s*分?|半))?)$/);
  let hour, minute, start;
  if (match) {
    const [, period, hours, clockMinutes, chineseMinutes] = match;
    start = match.index;
    const prefix = raw.slice(0, start);
    if (prefix && !/[-\s年月日]$/.test(prefix)) return null;
    hour = Number(hours);
    minute = Number(clockMinutes ?? chineseMinutes ?? (raw.endsWith('半') ? 30 : 0));
    if (hour > 23 || minute > 59 || (period && (hour < 1 || hour > 12))) return null;
    if (['上午', '早上', '凌晨', '午夜'].includes(period) && hour === 12) hour = 0;
    else if (['下午', '中午', '傍晚', '晚上', '夜间', '正午'].includes(period) && hour < 12) hour += 12;
  } else {
    const named = raw.match(/(?:^|[-\s年月日])(正午|午夜)$/);
    if (!named) return null;
    start = raw.length - named[1].length;
    hour = named[1] === '正午' ? 12 : 0;
    minute = 0;
  }
  return { raw, hour, minute, timeOfDay: timeOfDay(hour, minute), calendar: raw.slice(0, start).replace(/[-\s]+$/, '') };
}

/** Only extracts timestamps explicitly enclosed in <tp>; never scans arbitrary prose. */
export function parseBattleTime(...sources) {
  for (const source of sources) {
    if (typeof source !== 'string') continue;
    const decoded = decodeEntities(source);
    const blocks = [...decoded.matchAll(/<tp\b[^>]*>\s*([\s\S]*?)\s*<\/tp>/gi)].reverse();
    for (const [, block] of blocks) {
      const parsed = parseCalendarTime(block.split('@', 1)[0].trim());
      if (parsed) return parsed;
    }
  }
  return null;
}
