/**
 * Indian Standard Time (Asia/Kolkata, UTC+05:30) date-time helpers.
 */

const IST_TIMEZONE = 'Asia/Kolkata';

function getIstParts(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);

  const map = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour,
    minute: map.minute,
  };
}

/**
 * Current IST timestamp formatted for <input type="datetime-local"> ("YYYY-MM-DDTHH:mm").
 */
export function getNowIstInputStr() {
  const p = getIstParts(new Date());
  return p ? `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}` : '';
}

/**
 * Current IST calendar date ("YYYY-MM-DD").
 */
export function getTodayIstDateStr() {
  const p = getIstParts(new Date());
  return p ? `${p.year}-${p.month}-${p.day}` : '';
}

/**
 * Current IST wall-clock time ("HH:mm").
 */
export function getNowIstTimeStr() {
  const p = getIstParts(new Date());
  return p ? `${p.hour}:${p.minute}` : '';
}

/**
 * Parses a date, datetime-local string (interpreted in IST), or ISO timestamp into epoch ms.
 */
export function parseIstToMs(val, isEnd = false) {
  if (!val) return NaN;
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'string') {
    const clean = val.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
      return new Date(`${clean}T${isEnd ? '23:59:59.999' : '00:00:00'}+05:30`).getTime();
    }
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(clean)) {
      const normalized = clean.length === 16 ? `${clean}:00` : clean;
      return new Date(`${normalized}+05:30`).getTime();
    }
  }
  return new Date(val).getTime();
}

/**
 * Formats a stored timestamp / date string into <input type="datetime-local"> value in IST.
 */
export function formatIstInputStr(val) {
  if (!val) return '';
  if (typeof val === 'string') {
    const clean = val.trim();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(clean)) return clean;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(clean)) return clean.slice(0, 16);
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return `${clean}T09:00`;
  }
  const p = getIstParts(val);
  return p ? `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}` : '';
}

/**
 * Extracts IST date ("YYYY-MM-DD") for <input type="date">.
 */
export function formatIstDatePart(val) {
  const full = formatIstInputStr(val);
  return full ? full.slice(0, 10) : '';
}

/**
 * Extracts IST time ("HH:mm") for <input type="time">.
 */
export function formatIstTimePart(val) {
  const full = formatIstInputStr(val);
  return full && full.length >= 16 ? full.slice(11, 16) : '';
}

/**
 * Formats only the date portion in IST (e.g. "24 Nov 2026").
 */
export function formatIstDateDisplay(val) {
  if (!val) return '';
  const ms = parseIstToMs(val, false);
  if (Number.isNaN(ms)) return '';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: IST_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date(ms));
}

/**
 * Formats only the time portion in IST with uppercase AM/PM (e.g. "10:30 PM IST").
 */
export function formatIstTimeDisplay(val) {
  if (!val) return '';
  const ms = parseIstToMs(val, false);
  if (Number.isNaN(ms)) return '';
  const t = new Intl.DateTimeFormat('en-IN', {
    timeZone: IST_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  })
    .format(new Date(ms))
    .replace(/\b(am|pm)\b/gi, m => m.toUpperCase());
  return `${t} IST`;
}

/**
 * Formats a date/time value for UI display in Indian Standard Time (IST).
 */
export function formatIstDateTime(val) {
  const d = formatIstDateDisplay(val);
  const t = formatIstTimeDisplay(val);
  return d && t ? `${d}, ${t}` : '';
}

export function getIstMinuteFloorMs() {
  return Math.floor(Date.now() / 60000) * 60000;
}
