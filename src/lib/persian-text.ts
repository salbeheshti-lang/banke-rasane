/**
 * Persian typography repair — بانک رسانه.
 *
 * The archive's Persian descriptions come from machine translation, and the
 * translator stripped every ZERO WIDTH NON-JOINER (نیم‌فاصله, U+200C). The
 * result reads like «تختهسیاه … دیده میشود … گلدانهایی … نوشتهشده» — words
 * fused together. This module repairs that text at every place it is shown
 * or exported (app detail views, cards, PDF report, Excel report, social
 * publish caption and cover art) without touching the stored data.
 *
 * The repair is:
 *   1. deterministic (dictionary + closed rule set — no external service),
 *   2. idempotent (already-correct text is returned unchanged),
 *   3. conservative (only high-confidence patterns are rewritten).
 */

export const ZWNJ = '\u200c';

/** Persian/Arabic script letters (no digits, no punctuation). */
const PERSIAN_LETTER = '\u0621-\u063A\u0641-\u064A\u067E\u0686\u0698\u06A9\u06AF\u06CC\u06C0-\u06C3\u0750-\u077F';

/** A run of Persian letters possibly containing ZWNJs — a "word". */
const TOKEN_RE = new RegExp(`[${PERSIAN_LETTER}${ZWNJ}]+`, 'g');

// ---------------------------------------------------------------------------
// Persian digits
// ---------------------------------------------------------------------------

const FA_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];

/** Convert Latin digits to Persian digits: 1405 → ۱۴۰۵. */
export function faDigits(value: string | number): string {
  return String(value).replace(/[0-9]/g, (d) => FA_DIGITS[Number(d)]);
}

/** Grouped Persian number with the Persian thousands separator: 5000 → ۵٬۰۰۰. */
export function faNum(value: number): string {
  const grouped = Math.trunc(Math.abs(value)).toLocaleString('en-US');
  return (value < 0 ? '−' : '') + faDigits(grouped).replace(/,/g, '٬');
}

// ---------------------------------------------------------------------------
// 1. Compound-word dictionary (joined spelling → correct نیم‌فاصله spelling)
// ---------------------------------------------------------------------------

/** Lookup keys are the ZWNJ-free spellings, so lookups are idempotent. */
const COMPOUNDS = new Map<string, string>([
  // pronouns / connectives
  ['آنها', 'آن\u200cها'],
  ['اینها', 'این\u200cها'],
  ['اینکه', 'این\u200cکه'],
  ['آنکه', 'آن\u200cکه'],
  ['اینطور', 'این\u200cطور'],
  ['آنطور', 'آن\u200cطور'],
  ['همانطور', 'همان\u200cطور'],
  // به + … compounds (به‌صورت، به‌عنوان…) and the classic بدلیل misspelling
  ['بهطوری', 'به\u200cطوری'],
  ['بهطوریکه', 'به\u200cطوری\u200cکه'],
  ['بهصورت', 'به\u200cصورت'],
  ['بهعنوان', 'به\u200cعنوان'],
  ['بهویژه', 'به\u200cویژه'],
  ['بهطور', 'به\u200cطور'],
  ['بهخاطر', 'به\u200cخاطر'],
  ['بهخوبی', 'به\u200cخوبی'],
  ['بههمراه', 'به\u200cهمراه'],
  ['بهمرور', 'به\u200cمرور'],
  ['بتدریج', 'به\u200cتدریج'],
  ['بهدلیل', 'به\u200cدلیل'],
  ['بدلیل', 'به\u200cدلیل'],
  ['بهمنظور', 'به\u200cمنظور'],
  ['بمنظور', 'به\u200cمنظور'],
  ['بهعلاوه', 'به\u200cعلاوه'],
  ['بینالمللی', 'بین\u200cالمللی'],
  // compounds from the archive's own example text and TV/decor vocabulary
  ['تختهسیاه', 'تخته\u200cسیاه'],
  ['قابلمشاهده', 'قابل\u200cمشاهده'],
  ['قابلقبول', 'قابل\u200cقبول'],
  ['قابلتوجه', 'قابل\u200cتوجه'],
  ['قابلانتشار', 'قابل\u200cانتشار'],
  ['قابلاستفاده', 'قابل\u200cاستفاده'],
  // Common machine-translation compounds that arrive with all spacing removed.
  ['تجزیهوتحلیلی', 'تجزیه و تحلیلی'],
  ['تجزیهوتحلیل', 'تجزیه و تحلیل'],
  ['همهچیز', 'همه چیز'],
  ['همهچیزهایی', 'همه چیزهایی'],
  ['هیچچیز', 'هیچ چیز'],
  ['هیچکس', 'هیچ‌کس'],
  ['هرچیز', 'هر چیز'],
  ['هرکسی', 'هر کسی'],
  ['درمورد', 'در مورد'],
  ['درخصوص', 'در خصوص'],
  ['ازطریق', 'از طریق'],
  ['بیشاز', 'بیش از'],
  ['کموبیش', 'کم و بیش'],
  ['روزبهروز', 'روز به روز'],
  ['موردعلاقه', 'مورد علاقه'],
  ['موردنیاز', 'مورد نیاز'],
  ['موردتوجه', 'مورد توجه'],
  ['گفتوگو', 'گفت\u200cوگو'],
  ['گفتوگومحور', 'گفت\u200cوگو\u200cمحور'],
  ['گفتگو', 'گفت\u200cوگو'],
  ['گفتگومحور', 'گفت\u200cوگو\u200cمحور'],
  ['درحالیکه', 'در حالی\u200cکه'],
  ['پسزمینه', 'پس\u200cزمینه'],
  ['پیشزمینه', 'پیش\u200cزمینه'],
  ['فیلمنامه', 'فیلم\u200cنامه'],
  ['برنامهریزی', 'برنامه\u200cریزی'],
  ['برنامهساز', 'برنامه\u200cساز'],
  ['صحنهآرایی', 'صحنه\u200cآرایی'],
  ['تهیهکننده', 'تهیه\u200cکننده'],
  ['تهیهکنندگان', 'تهیه\u200cکنندگان'],
  ['سرگرمکننده', 'سرگرم\u200cکننده'],
  ['خیرهکننده', 'خیره\u200cکننده'],
  ['هیجانانگیز', 'هیجان\u200cانگیز'],
  ['بحثبرانگیز', 'بحث\u200cبرانگیز'],
  ['بحثبرانگیزترین', 'بحث\u200cبرانگیزترین'],
  ['بحثبرانگیزتر', 'بحث\u200cبرانگیزتر'],
  ['چشمنواز', 'چشم\u200cنواز'],
  ['خاطرهانگیز', 'خاطره\u200cانگیز'],
  ['خوابآلود', 'خواب\u200cآلود'],
  ['پیشآمده', 'پیش\u200cآمده'],
  // بی‌… adjectives
  ['بینظیر', 'بی\u200cنظیر'],
  ['بیسابقه', 'بی\u200cسابقه'],
  ['بیهمتا', 'بی\u200cهمتا'],
  ['بیوقفه', 'بی\u200cوقفه'],
  ['بینهایت', 'بی\u200cنهایت'],
  ['بیقرار', 'بی\u200cقرار'],
  ['بیواسطه', 'بی\u200cواسطه'],
  ['بینقص', 'بی\u200cنقص'],
  // عددها + اسم
  ['سهبعدی', 'سه\u200cبعدی'],
  ['سهماهه', 'سه\u200cماهه'],
  ['ششماهه', 'شش\u200cماهه'],
  ['دوماهه', 'دو\u200cماهه'],
  ['یکماهه', 'یک\u200cماهه'],
  ['چندبخشی', 'چند\u200cبخشی'],
  ['چندجانبه', 'چند\u200cجانبه'],
  ['خانوادهمحور', 'خانواده\u200cمحور'],
  ['بینندهمحور', 'بیننده\u200cمحور'],
  // misc frequent fixes
  ['همزمان', 'هم\u200cزمان'],
  ['روبهرو', 'روبه\u200cرو'],
  ['جمعبندی', 'جمع\u200cبندی'],
  ['ویژهبرنامه', 'ویژه\u200cبرنامه'],
  ['دستکم', 'دست\u200cکم'],
  // Do not guess «گوشهای»: it can mean both «گوش‌های» and «گوشه‌ای».
  // Ambiguous spellings are intentionally preserved rather than corrupted.
  // MT-joined multi-word phrases (frequency audit of the real archive)
  ['ازجمله', 'از جمله'],
  ['قرارگرفته', 'قرار گرفته'],
  ['فیلمبرداری', 'فیلم\u200cبرداری'],
  ['مجریگری', 'مجری\u200cگری'],
  ['گفتگومی', 'گفت\u200cوگویی'],
  ['همراهبا', 'همراه با'],
  ['براساس', 'بر اساس'],
  ['بهمراه', 'به\u200cهمراه'],
  // MT misspellings found in the archive
  ['کالسیک', 'کلاسیک'],
  ['کالسیکترین', 'کلاسیک\u200cترین'],
  ['توسی', 'طوسی'],
  ['باالتر', 'بالاتر'],
  ['باالترین', 'بالاترین'],
  // ه-final stems + indefinite «ای» whose ZWNJ was stripped. The plural of
  // the same stems doubles the ه («برنامه‌های» → «برنامههای»), so the single-h
  // spelling «برنامهای» is almost always the indefinite «برنامه‌ای».
  // Exact tokens — they win over the generic های suffix rule below.
  ['برنامهای', 'برنامه\u200cای'],
  ['مجموعهای', 'مجموعه\u200cای'],
  ['صحنهای', 'صحنه\u200cای'],
  ['دایرهای', 'دایره\u200cای'],
  ['قهوهای', 'قهوه\u200cای'],
  ['نامهای', 'نامه\u200cای'],
  ['دقیقهای', 'دقیقه\u200cای'],
  ['کرهای', 'کره\u200cای'],
  ['شیشهای', 'شیشه\u200cای'],
  ['گفتگویی', 'گفت\u200cوگویی'],
]);

// ---------------------------------------------------------------------------
// 2. Verb forms that take می‌ / نمی‌ (closed set — keeps میگو، میدان، میز،
//    میان، میعاد، میراث، میزان، مینا… untouched because their remainder is
//    not in this set)
// ---------------------------------------------------------------------------

const VERB_FORMS = new Set([
  // شدن
  'شود', 'شوی', 'شو', 'شویم', 'شوید', 'شوند',
  'شد', 'شدی', 'شدیم', 'شدید', 'شدند', 'شده',
  // بودن / هستن
  'است', 'نیست', 'باش', 'باشم', 'باشی', 'باشد', 'باشیم', 'باشید', 'باشند',
  'بود', 'بودم', 'بودی', 'بودیم', 'بودید', 'بودند', 'بوده',
  'هست', 'هستم', 'هستی', 'هستیم', 'هستید', 'هستند',
  // توانستن
  'توان', 'توانم', 'توانی', 'تواند', 'توانیم', 'توانید', 'توانند',
  'توانست', 'توانستی', 'توانستند',
  // دادن
  'ده', 'دهم', 'دهی', 'دهد', 'دهیم', 'دهید', 'دهند',
  'داد', 'دادم', 'دادی', 'دادیم', 'دادید', 'دادند', 'داده',
  // گرفتن
  'گیر', 'گیرم', 'گیری', 'گیرد', 'گیریم', 'گیرید', 'گیرند',
  'گرفت', 'گرفتم', 'گرفتی', 'گرفتیم', 'گرفتید', 'گرفتند', 'گرفته',
  // رفتن
  'رو', 'روم', 'روی', 'رود', 'رویم', 'روید', 'روند',
  'رفت', 'رفتم', 'رفتی', 'رفتیم', 'رفتید', 'رفتند', 'رفته',
  // کردن
  'کن', 'کنم', 'کنی', 'کند', 'کنیم', 'کنید', 'کنند',
  'کرد', 'کردم', 'کردی', 'کردیم', 'کردید', 'کردند',
  // گفتن
  'گفت', 'گفتم', 'گفتی', 'گفتیم', 'گفتید', 'گفتند',
  'گویی', 'گوید', 'گویند',
  // آمدن / آوردن
  'آمد', 'آمدم', 'آمدی', 'آمدیم', 'آمدید', 'آمدند',
  'آید', 'آیم', 'آییم', 'آیید', 'آیند',
  'آورد', 'آوردم', 'آوردی', 'آوردیم', 'آوردید', 'آوردند', 'آورده',
  // داشتن
  'دار', 'دارم', 'داری', 'دارد', 'داریم', 'دارید', 'دارند',
  'داشت', 'داشتم', 'داشتی', 'داشتیم', 'داشتید', 'داشتند', 'داشته',
  // خواستن
  'خواه', 'خواهم', 'خواهی', 'خواهد', 'خواهیم', 'خواهید', 'خواهند',
  'خواست', 'خواستم', 'خواستی', 'خواستیم', 'خواستید', 'خواستند', 'خواسته',
  // دانستن
  'دانم', 'دانی', 'داند', 'دانیم', 'دانید', 'دانند', 'دانسته',
  'دانست', 'دانستم', 'دانستی', 'دانستیم', 'دانستید', 'دانستند',
  // رسیدن / رساندن
  'رسد', 'رسید', 'رسیدم', 'رسیدی', 'رسیدیم', 'رسیدید', 'رسیدند',
  'رساند', 'رساندند',
  // انداختن (نگاهی می‌اندازد — frequent in this archive)
  'اندازد', 'اندازی', 'اندازند', 'انداخت', 'انداخته',
  // شنیدن / شناختن / شناساندن
  'شنوم', 'شنید', 'شنیدی', 'شنیدیم', 'شنیدید', 'شنیدند', 'شنیده',
  'شنود', 'شنودی',
  'شناس', 'شناسم', 'شناسی', 'شناسد', 'شناسیم', 'شناسید', 'شناسند',
  'شناخت', 'شناختم', 'شناختی', 'شناختیم', 'شناختید', 'شناختند',
  // دیدن
  'دید', 'دیدم', 'دیدی', 'دیدیم', 'دیدید', 'دیدند', 'دیده',
  'بیند', 'بینم', 'بینی', 'بینیم', 'بینید', 'بینند',
  // ساختن
  'ساخت', 'ساختند', 'ساخته', 'سازد', 'سازند',
  // خوردن
  'خورد', 'خوردی', 'خوردیم', 'خوردند', 'خورده',
  // نوشتن
  'نوشت', 'نوشتیم', 'نوشتند', 'نوشته',
  // افتادن
  'افتاد', 'افتادند', 'افتد',
  // ایستادن
  'ایستاد', 'ایستادند',
  // کشیدن
  'کشید', 'کشیدیم', 'کشیدند',
  // بردن
  'برد', 'بردند',
  // گذاشتن / گذاردن
  'گذاشت', 'گذاشتند', 'گذاشتند', 'گذارد',
  // یافتن
  'یافت', 'یافتند',
  // آموختن
  'آموخت', 'آموختند',
  // شکستن
  'شکن', 'شکند', 'شکست', 'شکستند',
  // خوابیدن
  'خوابد', 'خوابیم', 'خوابید', 'خوابیدند',
  // پذیرفتن
  'پذیرفت', 'پذیرفتند',
  // زدن
  'زد', 'زدند',
  // پرداختن
  'پردازد', 'پردازند',
  // ریختن
  'ریزد', 'ریخت', 'ریختند',
  // گردیدن
  'گردد', 'گشت', 'گشتند',
  // ماندن
  'ماند', 'ماندی', 'ماندند', 'مانده', 'مانیم',
  // خندیدن
  'خندد', 'خندید', 'خندیدند',
  // پوشیدن
  'پوشد', 'پوشید',
  // نشستن
  'نشیند', 'نشینم', 'نشینی', 'نشینیم', 'نشینید', 'نشینند',
  'نشست', 'نشستند',
  // دویدن
  'دویم', 'دوند',
  // خواندن (آواز می‌خواند…)
  'خواند', 'خواندم', 'خواندی', 'خواندیم', 'خواندید', 'خواندند',
  // نواختن
  'نواخت',
  // بستن / بندیدن
  'بست', 'بندد',
  // طلبیدن
  'طلبد', 'طلبید',
  // باختن
  'بازد',
  // بایستن
  'بایست',
]);

// ---------------------------------------------------------------------------
// 3. Word repair
// ---------------------------------------------------------------------------

/** Real joined words that must never receive the ezafe ی rule. */
const YE_EXCEPTIONS = new Set(['گروهی', 'آگهی', 'کلاهی', 'الهی', 'بدهی', 'فرماندهی']);

/** Real joined words that must never receive the plural ها rule. */
const HA_EXCEPTIONS = new Set(['تنها']);

/**
 * Real words that merely END in «تر» and must never receive the comparative
 * rule (بهتر، پوستر، تئاتر…). Superlative forms are listed separately so
 * «بدترین» stays joined while «بزرگترین» becomes «بزرگ‌ترین».
 */
const TAR_EXCEPTIONS = new Set([
  'بهتر', 'بیشتر', 'بدتر', 'كمتر', 'کمتر', 'فراتر', 'بالاتر',
  'پوستر', 'لوستر', 'تئاتر', 'کامپیوتر', 'فیلتر', 'لینکلتر', 'دفتر',
  'اختر', 'مادر', 'چتر', 'هکتر', 'والتر',
  'کیلومتر', 'میلیمتر', 'سانتیمتر', 'دسیمتر', 'هکتومتر',
]);
const TARIN_EXCEPTIONS = new Set(['بهترین', 'بیشترین', 'بدترین']);

/**
 * Tokens where the machine translator placed the نیم‌فاصله one letter off
 * (found by frequency audit of the real archive): «برنام‌های» must read
 * «برنامه‌های», «قهو‌های» must read «قهوه‌ای», «تن‌ها» must read «تنها»…
 * Exact-token replacements — they run before every other rule.
 */
const MISPLACED_ZWNJ = new Map<string, string>([
  ['برنام\u200cهای', 'برنامه\u200cهای'],
  ['قهو\u200cهای', 'قهوه\u200cای'],
  ['دایر\u200cهای', 'دایره\u200cای'],
  ['شیش\u200cهای', 'شیشه\u200cهای'],
  ['دقیق\u200cهای', 'دقیقه\u200cای'],
  ['تن\u200cها', 'تنها'],
  ['کر\u200cهای', 'کره\u200cای'],
  ['صحن\u200cهای', 'صحنه\u200cای'],
  ['قهو\u200cهایرنگ', 'قهوه\u200cای\u200cرنگ'],
  ['نیمدایر\u200cهای', 'نیم\u200cدایره\u200cای'],
  // The MT also DROPPED letters around the ZWNJ: محتا‌های lost its و.
  ['محتا\u200cهای', 'محتواهای'],
  ['محتا\u200cها', 'محتواها'],
]);

/**
 * Repair a single Persian word token.
 * Order: dictionary (most specific) → می‌/نمی‌ verb → suffixes.
 * Every branch is idempotent: tokens that already carry the correct ZWNJ
 * are detected (via the ZWNJ-free comparison key or the trailing-ZWNJ stem
 * guard) and returned unchanged.
 */
function repairWord(token: string): string {
  // 0. نیم‌فاصله placed one letter off by the translator.
  const misplaced = MISPLACED_ZWNJ.get(token);
  if (misplaced) return misplaced;

  const bare = token.replace(/\u200c/g, '');
  // «گوشهای» is genuinely ambiguous: preserve it instead of guessing.
  if (bare === 'گوشهای') return token;

  // 1. Whole-word compound dictionary.
  const compound = COMPOUNDS.get(bare);
  if (compound) return compound;

  // 2. می‌ / نمی‌ + verb form ("میشود" → "می‌شود", "نمیکنند" → "نمی‌کنند").
  const prefix = bare.startsWith('نمی') ? 'نمی' : bare.startsWith('می') ? 'می' : '';
  if (prefix) {
    const rest = bare.slice(prefix.length);
    if (rest.length >= 2 && VERB_FORMS.has(rest)) {
      return prefix + ZWNJ + rest;
    }
  }

  // 3. Suffixes — plural ها/های/هایی, indefinite ای, participle شده.
  //    Guards: stem length ≥ 2 and stem must not ALREADY end with ZWNJ
  //    (already-correct words like «کتاب‌ها» pass through untouched).
  //    A stem that is itself a dictionary compound re-attaches directly
  //    («گفتوگوها» → «گفت‌وگوها», not «گفت‌وگو‌ها»).
  const repairStem = (stem: string, suffix: string): string => {
    const stemCompound = COMPOUNDS.get(stem.replace(/\u200c/g, ''));
    if (stemCompound) return stemCompound + suffix;
    return repairWord(stem) + ZWNJ + suffix;
  };
  const usableStem = (suffix: string): string | null => {
    if (!token.endsWith(suffix)) return null;
    const stem = token.slice(0, -suffix.length);
    if (stem.length < 2 || stem.endsWith(ZWNJ)) return null;
    return stem;
  };

  // «گلدانهایی» → «گلدان‌هایی»
  let stem = usableStem('هایی');
  if (stem) return repairStem(stem, 'هایی');

  // «درختچههای» → «درختچه‌های»، «توپهای» → «توپ‌های»
  // (the ه-doubled spelling distinguishes these from the ای cases below:
  //  «برنامههای» = برنامه+های but «برنامهای» = برنامه+ای)
  // «فلهای» is a real single word and must stay untouched.
  stem = usableStem('های');
  if (stem && bare !== 'فلهای') return repairStem(stem, 'های');

  // «برنامهای» → «برنامه‌ای»، «مجموعهای» → «مجموعه‌ای»، «نامهای» → «نامه‌ای»
  // Only when the stem ends in «ه» and is long enough — «جایی»، «زیبایی»،
  // «فلهای» are real words and stay untouched.
  if (token.endsWith('ای') && !token.endsWith('های')) {
    const aiStem = token.slice(0, -2);
    if (aiStem.length >= 3 && aiStem.endsWith('ه') && !aiStem.endsWith(ZWNJ) && aiStem !== 'فله') {
      return aiStem + ZWNJ + 'ای';
    }
  }

  // «برنامهها» → «برنامه‌ها» («تنها» is a real word and stays joined)
  stem = usableStem('ها');
  if (stem && !HA_EXCEPTIONS.has(bare)) return repairStem(stem, 'ها');

  // «نوشتهشده» → «نوشته‌شده»، «پخششده» → «پخش‌شده»، «ساختهشده» → «ساخته‌شده»
  if (token.endsWith('شده')) {
    const shodeStem = token.slice(0, -3);
    if (shodeStem.length >= 2 && !shodeStem.endsWith(ZWNJ)) {
      const stemCompound = COMPOUNDS.get(shodeStem.replace(/\u200c/g, ''));
      if (stemCompound) return stemCompound + ZWNJ + 'شده';
      return repairWord(shodeStem) + ZWNJ + 'شده';
    }
  }

  // «بزرگترین» → «بزرگ‌ترین»، «جذابترین» → «جذاب‌ترین»، «تاریکتر» → «تاریک‌تر».
  //  Superlative -ترین first, then comparative -تر. Real -تر words
  // (بهتر، پوستر، تئاتر…) are protected by the exception sets above.
  if (token.endsWith('ترین') && !TARIN_EXCEPTIONS.has(bare)) {
    const tarinStem = token.slice(0, -4);
    // «بالاترین» stays joined: its stem's comparative «بالاتر» is a real word.
    if (tarinStem.length >= 3 && !tarinStem.endsWith(ZWNJ) && !TAR_EXCEPTIONS.has(tarinStem) && !TAR_EXCEPTIONS.has(tarinStem + 'تر')) {
      return repairStem(tarinStem, 'ترین');
    }
  }
  if (token.endsWith('تر') && !TARIN_EXCEPTIONS.has(bare) && !TAR_EXCEPTIONS.has(bare)) {
    const tarStem = token.slice(0, -2);
    if (tarStem.length >= 3 && !tarStem.endsWith(ZWNJ)) {
      return repairStem(tarStem, 'تر');
    }
  }

  // «نشستهاند» → «نشسته‌اند»، «دیدهاند» → «دیده‌اند»، «سیاهاند» → «سیاه‌اند»
  // (participle/adjective + اند). The stem must end in «ه» — that keeps real
  // place names (نیوزیلاند، اسکاتلاند) and plain verbs (دارند، رفتند) intact.
  if (token.endsWith('اند')) {
    const andStem = token.slice(0, -3);
    if (andStem.length >= 3 && andStem.endsWith('ه') && !andStem.endsWith(ZWNJ)) {
      return andStem + ZWNJ + 'اند';
    }
  }

  // «گفتگویی» → «گفت‌وگویی» — و-final stems take the DOUBLED indefinite
  // «یی» (پتویی، گفت‌وگویی), so strip two letters before the compound lookup.
  if (token.endsWith('یی')) {
    const vavStem = token.slice(0, -2);
    if (vavStem.length >= 3 && vavStem.endsWith('و')) {
      const vavCompound = COMPOUNDS.get(vavStem.replace(/\u200c/g, ''));
      if (vavCompound) return vavCompound + 'یی';
    }
  }

  // «گفتگویی» → «گفت‌وگویی» — a stem that is itself a dictionary compound
  // attaches its ی directly (checked before the generic ه-ending rule).
  if (token.endsWith('ی')) {
    const yeStemCompound = COMPOUNDS.get(token.slice(0, -1).replace(/\u200c/g, ''));
    if (yeStemCompound) return yeStemCompound + 'ی';
  }

  // «برنامهی» → «برنامه‌ی» (the ی after ه-ending words). Stems ending in «اه»
  // are skipped — «ماهی»، «گاهی»، «راهی»، «شاهی» are real words — and so are
  // the joined words «گروهی»، «آگهی»، «کلاهی».
  if (token.endsWith('ی')) {
    const yeStem = token.slice(0, -1);
    if (
      yeStem.length >= 3 && yeStem.endsWith('ه') &&
      !yeStem.endsWith('اه') && !yeStem.endsWith(ZWNJ) &&
      !YE_EXCEPTIONS.has(bare)
    ) {
      return yeStem + ZWNJ + 'ی';
    }
  }

  return token;
}

/** Join the spaced verb artefact: "می شود" → "می‌شود", "نمی کند" → "نمی‌کند". */
const SPACED_MI_RE = new RegExp(`(^|[\\s>«"()[])(می|نمی) ([${PERSIAN_LETTER}]+)`, 'g');

/**
 * Repair the missing نیم‌فاصله in Persian text. Pure function, idempotent,
 * no network or storage access. Latin words, digits and URLs are untouched.
 */
export function fixZwnj(raw: string): string {
  let text = String(raw ?? '');
  if (!text) return '';
  // Arabic → Persian character normalisation.
  text = text
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/ة/g, 'ه')
    .replace(/[\u0660-\u0669]/g, (d) => FA_DIGITS[d.charCodeAt(0) - 0x0660]);
  // Word-level repair.
  text = text.replace(TOKEN_RE, (token) => repairWord(token));
  // Spaced «می / نمی + verb» artefact.
  text = text.replace(SPACED_MI_RE, (match, pre: string, mi: string, verb: string) =>
    VERB_FORMS.has(verb) ? `${pre}${mi}${ZWNJ}${verb}` : match);
  return text;
}

// ---------------------------------------------------------------------------
// 4. Full display normalisation (spacing artefacts + نیم‌فاصله)
// ---------------------------------------------------------------------------

/**
 * Normalise machine-translated Persian prose for on-screen display:
 *   - Arabic characters → Persian (ي→ی، ك→ک، Arabic digits → Persian digits)
 *   - " ،مصاحبه"  → "، مصاحبه"   (space moved after the punctuation)
 *   - "است .میز"   → "است. میز"
 *   - "سال  2002تا" → "سال 2002 تا" (Latin/Persian digit gluing, both ways)
 *   - نیم‌فاصله repair (fixZwnj)
 * Line breaks are preserved (the detail view renders pre-wrap for some
 * fields), only horizontal whitespace is collapsed.
 */
export function normalizePersianDisplay(raw: string): string {
  let text = String(raw ?? '');
  if (!text) return '';
  // 1. Collapse horizontal whitespace; keep line structure.
  text = text.replace(/[^\S\n]+/g, ' ').replace(/\n{3,}/g, '\n\n');
  // 2. Remove the space placed *before* punctuation (classic MT artefact).
  text = text.replace(/ +([،؛.؟!…:])/g, '$1');
  // 3. Ensure a space *after* punctuation when a Persian letter follows.
  text = text.replace(new RegExp(`([،؛.؟!…:])(?=[${PERSIAN_LETTER}])`, 'g'), '$1 ');
  // 4. Separate digits (Latin or Persian) and Latin letters glued to Persian
  //    letters, both directions — URLs like imdb.com stay intact.
  text = text.replace(new RegExp(`([0-9A-Za-z۰-۹])(?=[${PERSIAN_LETTER}])`, 'g'), '$1 ');
  text = text.replace(new RegExp(`([${PERSIAN_LETTER}])(?=[0-9A-Za-z۰-۹])`, 'g'), '$1 ');
  // 5. Collapse double spaces the rules above may have produced.
  text = text.replace(/ {2,}/g, ' ');
  // 6. نیم‌فاصله repair.
  text = fixZwnj(text);
  return text.trim();
}
