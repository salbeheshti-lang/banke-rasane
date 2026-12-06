/**
 * Pure-JS Jalali (Solar Hijri) date utilities — بانک رسانه.
 *
 * WHY THIS EXISTS: the PDF report used `new Date().toLocaleDateString('fa-IR')`
 * to print "تاریخ تهیه". That conversion depends on the runtime's ICU calendar
 * data, which is NOT reliable in every bundled runtime (the Windows EXE ships
 * its own Bun/Node build; stripped-down ICU silently falls back to a Gregorian
 * date with Persian digits). The report therefore showed a wrong date on some
 * machines and could not be overridden.
 *
 * This module instead converts Gregorian↔Jalali with the classic Borkowski /
 * jalaali arithmetic (pure integer math, correct for the years 1178–1633 AP)
 * and resolves "today" in the Asia/Tehran timezone through the Gregorian-only
 * Intl parts — the one piece every runtime gets right. The result is identical
 * on Node, Bun, Chromium and Electron.
 */

import { faDigits } from './persian-text';

export interface JalaliDate {
  jy: number;
  jm: number;
  jd: number;
}

export interface GregorianDate {
  gy: number;
  gm: number;
  gd: number;
}

/** Persian month names, index 0 = Farvardin. */
export const JALALI_MONTHS = [
  'فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور',
  'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند',
] as const;

/** Persian weekday names indexed by JS `Date#getDay()` (0 = Sunday). */
const WEEKDAYS_BY_JS_DAY = ['یکشنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنجشنبه', 'جمعه', 'شنبه'];

const div = (a: number, b: number): number => Math.trunc(a / b);
const mod = (a: number, b: number): number => a - Math.trunc(a / b) * b;

/**
 * Leap-year table breakpoints used by the Borkowski algorithm. Between two
 * consecutive breaks the Jalali leap years follow a regular 33-year cycle.
 */
const BREAKS = [
  -61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210, 1635,
  2060, 2097, 2192, 2262, 2324, 2394, 2456, 3178,
];

function jalCal(jy: number): { leap: number; gy: number; march: number } {
  const bl = BREAKS.length;
  const gy = jy + 621;
  let leapJ = -14;
  let jp = BREAKS[0];
  let jump = 0;
  for (let i = 1; i < bl; i += 1) {
    const jm = BREAKS[i];
    jump = jm - jp;
    if (jy < jm) break;
    leapJ += div(jump, 33) * 8 + div(mod(jump, 33), 4);
    jp = jm;
  }
  let n = jy - jp;
  leapJ += div(n, 33) * 8 + div(mod(n, 33) + 3, 4);
  if (mod(jump, 33) === 4 && jump - n === 4) leapJ += 1;
  const leapG = div(gy, 4) - div((div(gy, 100) + 1) * 3, 4) - 150;
  const march = 20 + leapJ - leapG;
  if (jump - n < 6) n = n - jump + div(jump + 4, 33) * 33;
  let leap = mod(mod(n + 1, 33) - 1, 4);
  if (leap === -1) leap = 4;
  return { leap, gy, march };
}

/** Gregorian date → Julian Day Number (proleptic, astronomical convention). */
function g2d(gy: number, gm: number, gd: number): number {
  let d =
    div((gy + div(gm - 8, 6) + 100100) * 1461, 4) +
    div(153 * mod(gm + 9, 12) + 2, 5) +
    gd - 34840408;
  d = d - div(div(gy + 100100 + div(gm - 8, 6), 100) * 3, 4) + 752;
  return d;
}

/** Julian Day Number → Gregorian date. */
function d2g(jdn: number): GregorianDate {
  let j = 4 * jdn + 139361631;
  j = j + div(div(4 * jdn + 183187720, 146097) * 3, 4) * 4 - 3908;
  const i = div(mod(j, 1461), 4) * 5 + 308;
  const gd = div(mod(i, 153), 5) + 1;
  const gm = mod(div(i, 153), 12) + 1;
  const gy = div(j, 1461) - 100100 + div(8 - gm, 6);
  return { gy, gm, gd };
}

/** Jalali date → Julian Day Number. */
function j2d(jy: number, jm: number, jd: number): number {
  const r = jalCal(jy);
  return g2d(r.gy, 3, r.march) + (jm - 1) * 31 - div(jm, 7) * (jm - 7) + jd - 1;
}

/** Julian Day Number → Jalali date. */
function d2j(jdn: number): JalaliDate {
  const gy = d2g(jdn).gy;
  let jy = gy - 621;
  const r = jalCal(jy);
  const jdn1f = g2d(gy, 3, r.march);
  let k = jdn - jdn1f;
  if (k >= 0) {
    if (k <= 185) return { jy, jm: 1 + div(k, 31), jd: mod(k, 31) + 1 };
    k -= 186;
  } else {
    jy -= 1;
    k += 179;
    if (r.leap === 1) k += 1;
  }
  return { jy, jm: 7 + div(k, 30), jd: mod(k, 30) + 1 };
}

export function gregorianToJalali(gy: number, gm: number, gd: number): JalaliDate {
  return d2j(g2d(gy, gm, gd));
}

export function jalaliToGregorian(jy: number, jm: number, jd: number): GregorianDate {
  return d2g(j2d(jy, jm, jd));
}

/** True when the given Jalali year is a leap year (Esfand has 30 days). */
export function isJalaliLeapYear(jy: number): boolean {
  return jalCal(jy).leap === 0;
}

/** Number of days in a Jalali month (1–12). */
export function jalaliMonthLength(jy: number, jm: number): number {
  if (jm <= 6) return 31;
  if (jm <= 11) return 30;
  return isJalaliLeapYear(jy) ? 30 : 29;
}

/** Range accepted for interactive Jalali year selectors. */
export const JALALI_MIN_YEAR = 1300;
export const JALALI_MAX_YEAR = 1500;

/** Structural validation of a Jalali date. */
export function isValidJalali(jy: number, jm: number, jd: number): boolean {
  return (
    Number.isInteger(jy) && Number.isInteger(jm) && Number.isInteger(jd) &&
    jy >= JALALI_MIN_YEAR && jy <= JALALI_MAX_YEAR &&
    jm >= 1 && jm <= 12 &&
    jd >= 1 && jd <= jalaliMonthLength(jy, jm)
  );
}

/**
 * Today's Gregorian date in the Asia/Tehran timezone, regardless of the
 * machine's local timezone. Only Gregorian calendar Intl data is used (that
 * part is reliable everywhere); the Jalali conversion itself is pure math.
 * Final fallback assumes the fixed UTC+03:30 offset (Iran has had no DST
 * since 1401/2022).
 */
export function gregorianTodayInIran(): GregorianDate {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Tehran',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const pick = (type: string): number => {
      const part = parts.find((p) => p.type === type);
      return part ? Number.parseInt(part.value, 10) : Number.NaN;
    };
    const gy = pick('year');
    const gm = pick('month');
    const gd = pick('day');
    if (Number.isInteger(gy) && Number.isInteger(gm) && Number.isInteger(gd)) {
      return { gy, gm, gd };
    }
  } catch {
    // Intl with timeZone unavailable — use the fixed offset below.
  }
  const shifted = new Date(Date.now() + 210 * 60 * 1000);
  return {
    gy: shifted.getUTCFullYear(),
    gm: shifted.getUTCMonth() + 1,
    gd: shifted.getUTCDate(),
  };
}

/** Today in Tehran as a Jalali date. */
export function todayJalali(): JalaliDate {
  const { gy, gm, gd } = gregorianTodayInIran();
  return gregorianToJalali(gy, gm, gd);
}

/** Persian weekday name of a Jalali date. */
export function jalaliWeekday(jy: number, jm: number, jd: number): string {
  const { gy, gm, gd } = jalaliToGregorian(jy, jm, jd);
  const day = new Date(Date.UTC(gy, gm - 1, gd)).getUTCDay();
  return WEEKDAYS_BY_JS_DAY[day] ?? '';
}

/** "۱۵ آذر ۱۴۰۵" — day, month name, year, all in Persian digits. */
export function formatJalaliLong({ jy, jm, jd }: JalaliDate): string {
  return `${faDigits(jd)} ${JALALI_MONTHS[jm - 1] ?? ''} ${faDigits(jy)}`.trim();
}

/** "یکشنبه ۱۵ آذر ۱۴۰۵" — weekday + long form. */
export function formatJalaliFull({ jy, jm, jd }: JalaliDate): string {
  return `${jalaliWeekday(jy, jm, jd)} ${formatJalaliLong({ jy, jm, jd })}`.trim();
}

/** "۱۴۰۵/۰۹/۱۵" — zero-padded numeric form with Persian digits. */
export function formatJalaliShort({ jy, jm, jd }: JalaliDate): string {
  const pad = (n: number) => faDigits(String(n).padStart(2, '0'));
  return `${faDigits(jy)}/${pad(jm)}/${pad(jd)}`;
}

/**
 * Resolve the report date from an (untrusted) client payload value.
 * Returns the validated Jalali date, or today in Tehran when the payload is
 * absent/invalid. Always returns a usable date — a bad client value never
 * breaks report generation.
 */
export function resolveReportDate(value: unknown): JalaliDate {
  if (value && typeof value === 'object') {
    const v = value as { jy?: unknown; jm?: unknown; jd?: unknown };
    const jy = Number(v.jy);
    const jm = Number(v.jm);
    const jd = Number(v.jd);
    if (isValidJalali(jy, jm, jd)) return { jy, jm, jd };
  }
  return todayJalali();
}
