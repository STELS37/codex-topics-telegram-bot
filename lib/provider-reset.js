'use strict';

const MONTHS = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11
};

const RESET_WITHOUT_YEAR_MAX_AHEAD_MS = 45 * 24 * 60 * 60 * 1000;

function parseTimezoneOffsetMinutes(text) {
  const match = String(text || '').match(/\b(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b/i);
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3] || 0);
  if (!Number.isInteger(hours) || hours > 23 || !Number.isInteger(minutes) || minutes > 59) return null;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (hours * 60 + minutes);
}

function amPmHour(hour, suffix) {
  let h = Number(hour);
  if (!Number.isInteger(h) || h < 1 || h > 12) return null;
  const s = String(suffix || '').toLowerCase();
  if (s === 'am') {
    if (h === 12) h = 0;
  } else if (s === 'pm') {
    if (h !== 12) h += 12;
  } else {
    return null;
  }
  return h;
}

function zonedDateToUtcMs(year, month, day, hour, minute, offsetMinutes) {
  const utcMs = Date.UTC(year, month, day, hour, minute) - offsetMinutes * 60 * 1000;
  const check = new Date(utcMs + offsetMinutes * 60 * 1000);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute
  ) {
    return 0;
  }
  return utcMs;
}

function parseProviderRateLimitResetAt(text, nowMs = Date.now()) {
  const raw = String(text || '');
  if (!raw) return 0;

  const timezoneOffsetMinutes = parseTimezoneOffsetMinutes(raw);
  if (timezoneOffsetMinutes == null) return 0;

  const monthNames = Object.keys(MONTHS).join('|');
  const resetMatch = raw.match(new RegExp(
    `\\b(${monthNames})\\.?\\s+(\\d{1,2})(?:,?\\s+(\\d{4}))?\\s+(?:at\\s+)?(\\d{1,2})(?::(\\d{2}))?\\s*(AM|PM)\\b`,
    'i'
  ));
  if (!resetMatch) return 0;

  const month = MONTHS[String(resetMatch[1]).toLowerCase()];
  const day = Number(resetMatch[2]);
  const explicitYear = resetMatch[3] ? Number(resetMatch[3]) : 0;
  const hour = amPmHour(resetMatch[4], resetMatch[6]);
  const minute = Number(resetMatch[5] || 0);
  if (
    month == null ||
    !Number.isInteger(day) || day < 1 || day > 31 ||
    hour == null ||
    !Number.isInteger(minute) || minute < 0 || minute > 59
  ) {
    return 0;
  }

  const now = Number(nowMs) || Date.now();
  const baseYear = explicitYear || new Date(now).getUTCFullYear();
  let resetAt = zonedDateToUtcMs(baseYear, month, day, hour, minute, timezoneOffsetMinutes);
  if (!resetAt) return 0;

  if (!explicitYear && resetAt <= now) {
    resetAt = zonedDateToUtcMs(baseYear + 1, month, day, hour, minute, timezoneOffsetMinutes);
    if (!resetAt || resetAt - now > RESET_WITHOUT_YEAR_MAX_AHEAD_MS) return 0;
  }

  if (resetAt <= now) return 0;
  return resetAt;
}

function rateLimitHoldMsFromProviderReset(text, nowMs = Date.now(), bufferMs = 0) {
  const now = Number(nowMs) || Date.now();
  const resetAt = parseProviderRateLimitResetAt(text, now);
  if (!resetAt) return 0;
  const buffer = Math.max(0, Number(bufferMs) || 0);
  return Math.max(1000, resetAt - now + buffer);
}

module.exports = {
  parseProviderRateLimitResetAt,
  rateLimitHoldMsFromProviderReset
};
