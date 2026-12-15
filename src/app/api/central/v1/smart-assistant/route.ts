import { NextRequest, NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { fixZwnj } from '@/lib/persian-text';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { translateWithGoogle } from '@/lib/translation-fallback';
import { containsCjkText, stripCjkText } from '@/lib/ai-output-sanitizer';

export const runtime = 'nodejs';

const ALLOWED_FIELDS = [
  'name', 'descriptionFa', 'summary', 'category', 'source', 'country', 'format',
  'style', 'layout', 'elements', 'materials', 'colors', 'operationalCapacity',
] as const;
type FieldKey = typeof ALLOWED_FIELDS[number];
type ReviewStatus = 'adequate' | 'needs_update' | 'unverified' | 'missing';

const FIELD_LABELS: Record<FieldKey, string> = {
  name: 'نام برنامه',
  descriptionFa: 'توضیحات فارسی',
  summary: 'خلاصه',
  category: 'دسته‌بندی',
  source: 'شبکه یا منبع پخش',
  country: 'کشور',
  format: 'ساختار و قالب برنامه',
  style: 'سبک دکور',
  layout: 'چیدمان',
  elements: 'عناصر دکور',
  materials: 'مواد و مصالح',
  colors: 'رنگ‌ها',
  operationalCapacity: 'ظرفیت بهره‌برداری',
};

const cleanText = (value: unknown, maxLength = 2000) =>
  typeof value === 'string' ? fixZwnj(value.trim()).slice(0, maxLength) : '';
const FIELD_EVIDENCE_TYPES: Partial<Record<FieldKey, string[]>> = {
  name: ['imdb_title_metadata', 'omdb_title_metadata', 'imdb_title_suggestion', 'supplied_source_page', 'tv_catalogue', 'wikipedia', 'wikidata', 'international_page_reader', 'international_page_metadata', 'ai_web_search', 'international_web_search'],
  descriptionFa: ['imdb_title_metadata', 'omdb_title_metadata', 'supplied_source_page', 'tv_catalogue', 'wikipedia', 'international_page_reader', 'international_page_metadata'],
  summary: ['imdb_title_metadata', 'omdb_title_metadata', 'supplied_source_page', 'tv_catalogue', 'wikipedia', 'international_page_reader', 'international_page_metadata'],
  category: ['imdb_title_metadata', 'omdb_title_metadata', 'tv_catalogue', 'wikipedia', 'international_page_reader', 'international_page_metadata'],
  source: ['tv_catalogue', 'wikipedia', 'wikidata', 'international_page_reader', 'international_page_metadata'],
  country: ['imdb_title_metadata', 'omdb_title_metadata', 'supplied_source_page', 'tv_catalogue', 'wikipedia', 'wikidata', 'international_page_reader', 'international_page_metadata'],
  format: ['imdb_title_metadata', 'omdb_title_metadata', 'tv_catalogue', 'wikipedia', 'international_page_reader', 'international_page_metadata'],
  style: ['international_page_reader', 'international_page_metadata', 'wikimedia_commons_decor'],
  layout: ['international_page_reader', 'international_page_metadata', 'wikimedia_commons_decor'],
  elements: ['international_page_reader', 'international_page_metadata', 'wikimedia_commons_decor'],
  materials: ['international_page_reader', 'international_page_metadata', 'wikimedia_commons_decor'],
  colors: ['international_page_reader', 'international_page_metadata', 'wikimedia_commons_decor'],
  operationalCapacity: ['international_page_reader', 'international_page_metadata', 'wikimedia_commons_decor'],
};

type FallbackEvidence = { field: FieldKey; source: string; note: string; quote: string };

const FIELD_EVIDENCE_GUIDANCE: Record<FieldKey, string> = {
  name: 'عنوان رسمی همان برنامه در IMDb، وب‌سایت تولیدکننده یا کاتالوگ معتبر',
  descriptionFa: 'متن معرفی یا خلاصه رسمیِ همان برنامه برای سنجش دقت و پوشش توضیحات فارسی',
  summary: 'خلاصه مستقل و مستقیم از منبع معتبر؛ نه صرفاً تکرار توضیحات فعلی',
  category: 'ژانر یا دسته‌بندی صریح در کاتالوگ معتبر یا صفحه رسمی برنامه',
  source: 'نام شبکه، پخش‌کننده یا بستر انتشار در مشخصات رسمی تولید یا کاتالوگ معتبر',
  country: 'کشور تولید یا کشور مبدأ در فیلد صریح منبع معتبر',
  format: 'شرح مستقیم قالب و روند قسمت، شامل بخش‌های تکرارشونده، ترتیب آیتم‌ها یا قواعد اجرای برنامه',
  style: 'تصویر قابل انتساب به استودیوی همان برنامه یا شرح رسمی طراحی صحنه',
  layout: 'تصویر واضح از نمای کلی صحنه یا شرح مستقیم چیدمان استودیوی همان برنامه',
  elements: 'تصویر یا شرح مستقیم اجزای قابل مشاهده صحنه، مانند میز، صندلی، نمایشگر یا جایگاه',
  materials: 'شرح فنی یا تصویر واضح و قابل بررسی از جنس مصالح و پوشش اجزای صحنه',
  colors: 'تصویر معتبر و باکیفیت از صحنه با رنگ‌بندی قابل تشخیص',
  operationalCapacity: 'مشخصات رسمی استودیو، تعداد صندلی یا ظرفیت اعلام‌شده؛ تصویر به‌تنهایی ظرفیت را ثابت نمی‌کند',
};

function missingReviewReason(
  field: FieldKey,
  currentValue: string,
  acceptedEvidence?: { source: string; quote: string },
): string {
  const hasValue = !!currentValue.trim();
  if (acceptedEvidence) {
    return 'یک نقل‌قول قابل‌ردیابی از منبع پژوهشی دریافت شده، اما مدل ارزیابی مستقل این فیلد را تکمیل نکرده است. این نقل‌قول به‌تنهایی برای تأیید کفایت مقدار فعلی یا ساختن پیشنهاد کافی نیست؛ برای تصمیم قطعی، ' + FIELD_EVIDENCE_GUIDANCE[field] + ' لازم است.';
  }
  return hasValue
    ? 'مقدار فعلی حفظ شد، اما در منابع دریافت‌شده مدرک مستقیم و قابل‌ردیابی برای سنجش صحت و کفایت آن پیدا نشد. مدرک موردنیاز: ' + FIELD_EVIDENCE_GUIDANCE[field] + '.'
    : 'این فیلد در فرم خالی است و منبع فعلی مدرک مستقیم کافی برای تکمیل آن ندارد. برای پیشنهاد معتبر، ' + FIELD_EVIDENCE_GUIDANCE[field] + ' لازم است؛ از حدس‌زدن خودداری شد.';
}


const GENRE_TRANSLATIONS: Record<string, string> = {
  'talk-show': 'تاک‌شو', 'talk show': 'تاک‌شو', 'news': 'اخبار',
  'comedy': 'کمدی', 'reality-tv': 'واقع‌نما', 'reality': 'واقع‌نما',
  'game-show': 'مسابقه', 'game show': 'مسابقه', 'drama': 'درام',
  'documentary': 'مستند', 'sport': 'ورزشی', 'sports': 'ورزشی',
  'family': 'خانوادگی', 'music': 'موسیقی', 'romance': 'عاشقانه',
  'thriller': 'هیجان‌انگیز', 'mystery': 'معمایی', 'crime': 'جنایی',
  'action': 'اکشن', 'adventure': 'ماجراجویی', 'fantasy': 'فانتزی',
  'sci-fi': 'علمی‌تخیلی', 'animation': 'پویانمایی', 'history': 'تاریخی',
  'biography': 'زندگی‌نامه',
};
function translateGenres(value: string): string {
  const translated = value.split(/[,;|]/).map((part) => GENRE_TRANSLATIONS[part.trim().toLocaleLowerCase()] || '').filter(Boolean);
  return translated.length ? [...new Set(translated)].join('، ') : '';
}

type InternalCategoryOption = { label: string; aliases: string[] };

function normalizeCatalogValue(value: unknown): string {
  return String(value || '').normalize('NFKC').toLocaleLowerCase()
    .replace(/^[\s\d۰-۹]+[.)．\-ـ]\s*/, '')
    .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ۀة]/g, 'ه')
    .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[\u200c\u200d\uFEFF]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function parseCategoryAliases(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean);
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean);
    } catch { /* aliases may be stored as plain text in older records */ }
    return value.split(/[|,;،]/).map(item => item.trim()).filter(Boolean);
  }
  return [];
}

function buildInternalCategoryOptions(customRows: any[], storedRows: any[]): InternalCategoryOption[] {
  const options = new Map<string, InternalCategoryOption>();
  const add = (labelValue: unknown, aliases: string[] = []) => {
    const label = String(labelValue || '').trim();
    const key = normalizeCatalogValue(label);
    if (!key) return;
    const existing = options.get(key);
    if (existing) {
      existing.aliases = [...new Set([...existing.aliases, ...aliases])];
      return;
    }
    options.set(key, { label, aliases: [...new Set(aliases.filter(Boolean))] });
  };
  for (const row of customRows) {
    const label = String(row?.name_fa || row?.name || '').trim();
    add(label, [String(row?.name || ''), ...parseCategoryAliases(row?.aliases)]);
  }
  for (const row of storedRows) {
    for (const label of String(row?.category || '').split('|')) add(label);
  }
  return [...options.values()];
}

function findInternalCategoryCandidates(sourceGenre: string, options: InternalCategoryOption[]): InternalCategoryOption[] {
  const sourceTerms = sourceGenre.split(/[,;|،]/).map(value => value.trim()).filter(Boolean);
  const translatedTerms = sourceTerms.map(value => translateGenres(value)).filter(Boolean);
  const sourceKeys = [...sourceTerms, ...translatedTerms].map(normalizeCatalogValue).filter(Boolean);
  if (!sourceKeys.length) return [];
  return options.filter(option => {
    const aliases = [option.label, ...option.aliases].map(normalizeCatalogValue).filter(Boolean);
    return aliases.some(alias => sourceKeys.some(key => {
      if (alias === key || alias.includes(key) || key.includes(alias)) return true;
      const keyWords = key.split(' ').filter(Boolean);
      return keyWords.length >= 2 && keyWords.every(word => alias.includes(word));
    }));
  });
}

function categoryContainsOption(value: string, option: InternalCategoryOption): boolean {
  const target = normalizeCatalogValue(option.label);
  return value.split('|').some(part => normalizeCatalogValue(part) === target);
}

const FIELD_EVIDENCE_TERMS: Partial<Record<FieldKey, RegExp>> = {
  category: /genre|genres|category|categories|ژانر|دسته‌بندی/i,
  format: /^(?:format|programme format|program format|episode structure|recurring segments?|segment order|قواعد اجرا|ترتیب آیتم|بخش‌های تکرارشونده|قالب|ساختار قسمت)\s*:/i,
  style: /style|aesthetic|visual identity|decor style|modern|classic|traditional|industrial|minimalist|contemporary|سبک|مدرن|کلاسیک|سنتی|صنعتی|مینیمال|معاصر/i,
  layout: /layout|arrangement|seating|position|desk|table|sofa|chair|roundtable|u-shaped|چیدمان|میز|صندلی|مبل|میزگرد|جایگاه|سکو/i,
  elements: /desk|table|sofa|chair|bar|counter|stage|music area|screen|backdrop|podium|میز|صندلی|مبل|پیشخوان|صحنه|سکو|جایگاه|صفحه نمایش|گروه موسیقی/i,
  materials: /wood|timber|fabric|upholstery|metal|steel|glass|stone|marble|plastic|چوب|پارچه|روکش|فلز|فولاد|شیشه|سنگ|مرمر|پلاستیک/i,
  colors: /colou?r|red|blue|green|gold|black|white|purple|yellow|orange|silver|رنگ|قرمز|آبی|سبز|طلایی|مشکی|سفید|بنفش|زرد|نارنجی|نقره‌ای/i,
  operationalCapacity: /capacity|seating capacity|seats|audience of \d+|holds \d+ people|accommodates \d+|studio size|ظرفیت|گنجایش|تعداد صندلی|\d+ نفر|تماشاگران \d+ نفر/i,
};



async function buildEvidenceFallback(
  current: Record<string, unknown>,
  sourceInfo: Record<string, any>,
  sourceUrl: string,
  internalCategoryOptions: InternalCategoryOption[] = [],
) {
  const sources = Array.isArray(sourceInfo?.research?.sources) ? sourceInfo.research.sources : [];
  const evidence: FallbackEvidence[] = [];
  const suggestions: Record<string, string> = {};
  const verifiedCurrentFields = new Set<FieldKey>();
  const normalizeEvidenceValue = (value: string) => value.toLocaleLowerCase().replace(/\s+/g, ' ').trim();
  const findLine = (field: FieldKey, pattern: RegExp) => {
    for (const source of sources) {
      if (!(FIELD_EVIDENCE_TYPES[field] || []).includes(String(source?.type || ''))) continue;
      for (const line of cleanText(source?.text, 6000).split(/\r?\n/)) {
        const match = line.trim().match(pattern);
        if (match?.[1]) return { value: cleanText(match[1], 3500), source: String(source.url || ''), quote: line.trim().slice(0, 500) };
      }
    }
    return null;
  };
  const title = findLine('name', /^(?:title|name)\s*:\s*(.+)$/i);
  const genre = findLine('category', /^(?:genres?|category|categories)\s*:\s*(.+)$/i);
  const country = findLine('country', /^(?:country(?: of origin)?|origin country)\s*:\s*(.+)$/i);
  const network = findLine('source', /^(?:network(?:\/platform)?|platform|channel|broadcaster)\s*:\s*(.+)$/i);
  const format = findLine('format', /^(?:format|programme format|program format|episode structure)\s*:\s*(.+)$/i);
  const plot = findLine('descriptionFa', /^(?:plot|description|overview|summary)\s*:\s*(.+)$/i);

  const addSuggestion = (
    field: FieldKey,
    item: { value: string; source: string; quote: string } | null,
    note: string,
    suggestedValue?: string,
  ) => {
    if (!item?.value || !item.source || item.quote.length < 12) return;
    const currentValue = cleanText(current[field], field === 'descriptionFa' ? 5000 : 2000);
    const categoryMatches = field === 'category' && !!suggestedValue &&
      categoryContainsOption(currentValue, { label: suggestedValue, aliases: [] });
    if (currentValue && (
      normalizeEvidenceValue(currentValue) === normalizeEvidenceValue(item.value) ||
      (!!suggestedValue && normalizeEvidenceValue(currentValue) === normalizeEvidenceValue(suggestedValue)) ||
      categoryMatches
    )) {
      verifiedCurrentFields.add(field);
      evidence.push({ field, source: item.source, note: 'مقدار فعلی با فیلد صریح منبع ساختاریافته یا نگاشت دقیق فارسی آن تطبیق دارد.', quote: item.quote });
      return;
    }
    const sourcePlaceholder = field === 'source' && /^(?:متن|نامشخص|ثبت نشده|مشخص نیست|ندارد|unknown|n\/?a)$/i.test(currentValue);
    if (currentValue && !sourcePlaceholder) return;
    const proposal = cleanText(suggestedValue || item.value, field === 'descriptionFa' ? 5000 : 2000);
    if (!proposal) return;
    suggestions[field] = proposal;
    evidence.push({ field, source: item.source, note, quote: item.quote });
  };
  addSuggestion('name', title, 'نام دقیق از فیلد عنوانِ منبع ساختاریافته استخراج شد.');
  const categoryCandidates = genre ? findInternalCategoryCandidates(genre.value, internalCategoryOptions) : [];
  const mappedCategory = categoryCandidates.length === 1 ? categoryCandidates[0] : null;
  if (genre && mappedCategory) {
    addSuggestion('category', genre, 'ژانر منبع با یک دسته‌بندی موجود در آرشیو و از طریق نام یا معادل ثبت‌شده آن تطبیق داده شد.', mappedCategory.label);
  }
  const countryTranslations: Record<string, string> = {
    'united states': 'ایالات متحده آمریکا',
    'united states of america': 'ایالات متحده آمریکا',
    'usa': 'ایالات متحده آمریکا',
    'united kingdom': 'بریتانیا',
    'uk': 'بریتانیا',
    'canada': 'کانادا',
    'australia': 'استرالیا',
    'france': 'فرانسه',
    'germany': 'آلمان',
    'japan': 'ژاپن',
    'south korea': 'کره جنوبی',
  };
  const translatedCountry = country ? countryTranslations[country.value.toLocaleLowerCase()] || '' : '';
  addSuggestion('country', country, 'کشور مبدأ فقط از فیلد صریح منبع ساختاریافته پیشنهاد شده است.', translatedCountry);
  addSuggestion('source', network, 'شبکه یا بستر پخش از فیلد صریح منبع ساختاریافته استخراج شد.');
  addSuggestion('format', format, 'قالب فقط از فیلد صریح قالب یا ساختار استخراج شد.');

  let translatedPlot = '';
  if (plot && (!cleanText(current.descriptionFa, 5000) || cleanText(current.descriptionFa, 5000).length < 120)) {
    try {
      const translated = await translateWithGoogle(plot.value.slice(0, 3500));
      if (translated && /[\u0600-\u06FF]/.test(translated) && !containsCjkText(translated)) {
        translatedPlot = fixZwnj(stripCjkText(translated).trim()).slice(0, 5000);
      }
    } catch { /* translation fallback is optional; do not invent content */ }
  }
  if (translatedPlot && cleanText(current.descriptionFa, 5000).length < 120) {
    suggestions.descriptionFa = translatedPlot;
    evidence.push({ field: 'descriptionFa', source: plot!.source, note: 'ترجمهٔ فارسی متن Plot/Description؛ نقل‌قول انگلیسی مبنای ترجمه است.', quote: plot!.quote });
  }
  if (translatedPlot && !cleanText(current.summary, 2000)) {
    suggestions.summary = translatedPlot.slice(0, 220);
    evidence.push({ field: 'summary', source: plot!.source, note: 'خلاصهٔ کوتاه‌شده از توضیح منبع؛ جزئیات تازه‌ای اضافه نشده است.', quote: plot!.quote });
  }

  const fieldReviews = ALLOWED_FIELDS.map((field) => {
    const value = cleanText(current[field], field === 'descriptionFa' ? 5000 : 2000);
    const suggestion = suggestions[field];
    const status: ReviewStatus = suggestion ? 'needs_update' : verifiedCurrentFields.has(field) ? 'adequate' : value ? 'unverified' : 'missing';
    return {
      field,
      label: FIELD_LABELS[field],
      status,
      reason: suggestion
        ? 'سهمیهٔ مدل هوش مصنوعی در دسترس نبود؛ این پیشنهاد فقط از فیلد صریح منبع استخراج شده و پیش از ثبت باید بررسی شود.'
        : verifiedCurrentFields.has(field)
          ? 'مقدار فعلی با فیلد صریح منبع ساختاریافته تطبیق دارد؛ نقل‌قول منبع در بخش مدارک ثبت شده است.'
          : value
            ? field === 'category'
              ? genre
                ? categoryCandidates.length > 1
                  ? 'ژانر منبع «' + genre.value + '» با بیش از یک دسته‌بندی داخلی تطبیق احتمالی دارد؛ شواهد برای انتخاب یک زیرگونه کافی نیست و دسته‌بندی فعلی قابل تأیید نیست.'
                  : 'ژانر منبع «' + genre.value + '» است، اما با دسته‌بندی فعلی آرشیو تطبیق یکتایی ندارد؛ دسته‌بندی داخلی نباید صرفاً از ژانر عمومی حدس زده شود.'
                : 'منبع معتبر فیلد ژانر صریحی برای تطبیق با دسته‌بندی داخلی آرشیو ارائه نکرده است.'
              : 'مقدار فعلی حفظ شد؛ در حالت جایگزینِ بدون مدل، مدرک مستقیم کافی برای تأیید کفایت این فیلد پیدا نشد.'
            : field === 'category'
              ? genre
                ? categoryCandidates.length > 1
                  ? 'ژانر منبع «' + genre.value + '» با بیش از یک دسته‌بندی داخلی تطبیق احتمالی دارد؛ انتخاب زیرگونه نیازمند بررسی مدیر است.'
                  : 'ژانر منبع «' + genre.value + '» با هیچ دسته‌بندی داخلی موجود تطبیق یکتا ندارد.'
                : 'در منابع فعلی ژانر صریحی برای نگاشت به دسته‌بندی داخلی پیدا نشد.'
              : 'در منابع فعلی مدرک مستقیم کافی برای تکمیل این فیلد پیدا نشد؛ از حدس‌زدن خودداری شد.',
      suggestion: suggestion || undefined,
    };
  });
  const missing = fieldReviews
    .filter(item => item.status === 'missing' || item.status === 'unverified')
    .map(item => FIELD_LABELS[item.field] + ': ' + item.reason).slice(0, 13);
  return {
    analysisAvailable: true,
    provider: 'evidence-fallback',
    model: null,
    fieldReviews,
    suggestions,
    descriptionDecision: suggestions.descriptionFa ? 'revise' : 'insufficient_evidence',
    descriptionReason: suggestions.descriptionFa
      ? 'پیشنهاد توضیحات فقط ترجمهٔ متن صریح منبع است و باید پیش از اعمال بازبینی شود.'
      : 'مدل هوش مصنوعی در دسترس نبود و شواهد کافی برای تصمیم قطعی دربارهٔ توضیحات فراهم نشد.',
    warnings: ['سهمیه یا دسترسی مدل هوش مصنوعی در دسترس نبود؛ نتیجه با استخراج قطعی منابع و بدون حدس تولید شد.'],
    missing,
    evidence,
    sourceUrl,
    sourceTitle: cleanText(sourceInfo.title, 300),
    note: 'این نتیجه حالت جایگزینِ بدون مدل است. هیچ فیلدی خودکار تغییر نکرده و پیشنهادهای مستند باید پیش از اعمال بررسی شوند.',
  };
}

type WorkersAIClient = {
  run: (model: string, input: Record<string, unknown>) => Promise<unknown>;
};

type ModelConfiguration =
  | { kind: 'binding'; ai: WorkersAIClient; model: string }
  | { kind: 'rest'; accountId: string; apiToken: string; model: string };

const DEFAULT_WORKERS_AI_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

function getModelConfiguration(): ModelConfiguration | null {
  const model = String(process.env.BANKRESANEH_AI_MODEL || DEFAULT_WORKERS_AI_MODEL).trim();
  try {
    const context = getCloudflareContext();
    const env = context.env as Record<string, unknown>;
    const ai = env.AI as WorkersAIClient | undefined;
    if (ai && typeof ai.run === 'function') return { kind: 'binding', ai, model };
  } catch {
    // Render/local Node runtimes do not expose a Cloudflare request context.
  }

  // Optional external-runtime path for Render QA. It uses the same Workers AI
  // account and free quota; credentials belong in Render secrets, never source.
  const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const apiToken = String(process.env.CLOUDFLARE_AI_API_TOKEN || '').trim();
  if (accountId && apiToken) return { kind: 'rest', accountId, apiToken, model };
  return null;
}

function parseModelJsonContent(message: unknown) {
  const raw = typeof message === 'string'
    ? message.trim()
    : Array.isArray(message)
      ? message.map((part: any) => typeof part?.text === 'string' ? part.text : '').join('').trim()
      : '';
  if (!raw) throw new Error('AI_PROVIDER_EMPTY_RESPONSE');
  const jsonText = raw.replace(/^`{3}(?:json)?\s*/i, '').replace(/\s*`{3}$/, '');
  return JSON.parse(jsonText);
}

async function requestModelJson(config: ModelConfiguration | null, messages: Array<{ role: 'system' | 'user'; content: string }>) {
  if (!config) throw new Error('AI_PROVIDER_NOT_CONFIGURED');
  const requestBody: Record<string, unknown> = {
    messages,
    temperature: 0.1,
    max_tokens: 4500,
    response_format: { type: 'json_object' },
  };

  let result: any;
  if (config.kind === 'binding') {
    try {
      result = await config.ai.run(config.model, requestBody);
    } catch (error) {
      const details = error instanceof Error ? error.message : String(error);
      if (/quota|neurons|429|402|payment|billing|daily limit/i.test(details)) throw new Error('AI_QUOTA_EXCEEDED');
      throw error;
    }
  } else {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(config.accountId)}/ai/run/${config.model.split('/').map((part) => encodeURIComponent(part)).join('/')}`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + config.apiToken,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(60_000),
        cache: 'no-store',
      },
    );
    if (!response.ok) {
      const details = await response.text().catch(() => '');
      console.error('[smart-assistant] Workers AI REST returned HTTP', response.status);
      if (response.status === 402 || response.status === 429 || /quota|neurons|payment|billing|daily limit/i.test(details)) {
        throw new Error('AI_QUOTA_EXCEEDED');
      }
      throw new Error('AI_PROVIDER_HTTP_' + response.status);
    }
    const payload = await response.json() as { result?: unknown; success?: boolean; errors?: unknown[] };
    if (payload.success === false) {
      const details = JSON.stringify(payload.errors || []);
      if (/quota|neurons|402|payment|billing|daily limit/i.test(details)) throw new Error('AI_QUOTA_EXCEEDED');
      throw new Error('AI_PROVIDER_REQUEST_FAILED');
    }
    result = payload.result;
  }

  const responseText = typeof result === 'string'
    ? result
    : typeof result?.choices?.[0]?.message?.content === 'string'
      ? result.choices[0].message.content
      : typeof result?.response === 'string'
        ? result.response
        : typeof result?.result?.response === 'string'
          ? result.result.response
          : '';
  return {
    parsed: parseModelJsonContent(responseText),
    provider: 'cloudflare-workers-ai',
    model: config.model,
  };
}

export async function POST(request: NextRequest) {
  const db = await getCentralDatabase();
  if (!db) {
    return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  }
  const user = await authenticateCentralRequest(request);
  if (!user) {
    return NextResponse.json({ error: 'احراز هویت لازم است' }, { status: 401 });
  }
  if (!hasCentralPermission(user, 'add_shows') && !hasCentralPermission(user, 'edit_shows')) {
    return NextResponse.json({ error: 'برای بررسی هوشمند اطلاعات مجوز افزودن یا ویرایش برنامه لازم است' }, { status: 403 });
  }

  const now = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(now / 60) * 60;
  const rate = await db.prepare(`INSERT INTO smart_assistant_rate_limits (user_id, window_start, window_count)
    VALUES (?, ?, 1)
    ON CONFLICT(user_id) DO UPDATE SET
      window_start = excluded.window_start,
      window_count = CASE WHEN smart_assistant_rate_limits.window_start = excluded.window_start
        THEN smart_assistant_rate_limits.window_count + 1 ELSE 1 END
    WHERE smart_assistant_rate_limits.window_start <> excluded.window_start
       OR smart_assistant_rate_limits.window_count < 5
    RETURNING window_count`).bind(user.id, windowStart).first<{ window_count: number }>();
  if (!rate) {
    return NextResponse.json({ error: 'تعداد درخواست‌های دستیار هوشمند زیاد است؛ یک دقیقه دیگر دوباره تلاش کنید' },
      { status: 429, headers: { 'Retry-After': '60', 'Cache-Control': 'no-store, private' } });
  }

  let internalCategoryOptions: InternalCategoryOption[] = [];
  try {
    const [customRows, storedRows] = await Promise.all([
      db.prepare('SELECT name_fa, name, aliases FROM custom_genres WHERE is_active = 1 ORDER BY name_fa')
        .all<{ name_fa: string; name: string; aliases: string }>(),
      db.prepare("SELECT DISTINCT category FROM shows WHERE category IS NOT NULL AND category <> '' LIMIT 300")
        .all<{ category: string }>(),
    ]);
    internalCategoryOptions = buildInternalCategoryOptions(customRows.results || [], storedRows.results || []);
  } catch {
    // The research review remains available if a legacy database lacks the genre catalogue.
  }

  const config = getModelConfiguration();
  let fallbackInput: { current: Record<string, unknown>; sourceInfo: Record<string, any>; sourceUrl: string; internalCategoryOptions: InternalCategoryOption[] } | null = null;

  try {
    const body = await request.json();
    const current = body?.current && typeof body.current === 'object' ? body.current : {};
    const sourceInfo = body?.sourceInfo && typeof body.sourceInfo === 'object' ? body.sourceInfo : {};
    const sourceUrl = typeof body?.sourceUrl === 'string' ? body.sourceUrl.slice(0, 1500) : '';
    fallbackInput = { current, sourceInfo, sourceUrl, internalCategoryOptions };
    const payload = JSON.stringify({ current, sourceInfo, sourceUrl });
    if (payload.length > 24000) {
      return NextResponse.json({ error: 'حجم اطلاعات برای بررسی زیاد است؛ توضیحات را کوتاه‌تر کنید.' }, { status: 413 });
    }
    if (!String(current.name || '').trim() && !String(sourceInfo.title || '').trim()) {
      return NextResponse.json({ error: 'ابتدا نام برنامه یا لینک معتبر منبع را وارد کنید.' }, { status: 400 });
    }
    if (!config) throw new Error('AI_PROVIDER_NOT_CONFIGURED');

    const systemPrompt = [
      'تو دستیار پژوهشی و ارزیاب کیفیت آرشیو تخصصی برنامه‌های تلویزیونی «بانک رسانه» هستی.',
      'وظیفه تو فقط کنترل وجود یا خالی بودن فیلدها نیست؛ باید کیفیت، دقت، جزئیات، سازگاری و کفایت هر فیلد را جداگانه بررسی کنی.',
      'تمام ۱۳ فیلد زیر باید در fieldReviews ارزیابی شوند: name, descriptionFa, summary, category, source, country, format, style, layout, elements, materials, colors, operationalCapacity.',
      'وجود متن در یک فیلد به‌تنهایی به معنی کافی یا درست بودن آن نیست. توضیحات را از نظر معرفی دقیق ماهیت برنامه، موضوع، قالب، شیوه اجرا و تمایز آن از برنامه‌های مشابه ارزیابی کن؛ اگر متن کلی، تبلیغاتی، تکراری، مبهم، بسیار کوتاه یا ناسازگار است، با شواهد کافی پیشنهاد اصلاح بده.',
      'برای سبک، چیدمان، عناصر دکور، مواد، رنگ‌ها و ظرفیت بهره‌برداری نیز وجود مقدار را کافی تلقی نکن؛ میزان مشخص‌بودن و سازگاری آن با شواهد را بررسی کن. مقدارهای تک‌واژه‌ای مانند «مدرن»، «باز»، «چوبی» یا یک نام رنگ، شرح کامل محسوب نمی‌شوند و نباید adequate شوند.',
      'اگر فیلد خالی است و شواهد معتبر برای تکمیل آن وجود دارد، status را needs_update قرار بده و پیشنهاد مستند بده. اگر خالی است و مدرک کافی نیست، missing قرار بده. اگر فیلد پر است اما شواهد مستقل برای تأیید آن وجود ندارد، unverified قرار بده؛ هرگز صرفاً به دلیل وجود متن، آن را adequate اعلام نکن.',
      'فقط وقتی status=adequate مجاز است که مقدار فعلی روشن و کافی باشد و شواهد موجود آن را نقض نکنند. اگر شواهد برای قضاوت کافی نیست، unverified را انتخاب کن، نه adequate.',
      'اگر داده‌ها ناقص یا متناقض‌اند، دقیقاً توضیح بده چه چیزی نامعلوم یا متناقض است. هیچ سال، شبکه، کشور، عامل، تعداد قسمت، ظرفیت یا مشخصه‌ای را حدس نزن.',
      'قواعد ضدحدس الزامی: کشور را هرگز از دامنه وب‌سایت، زبان صفحه، نام شرکت/برند یا نام برنامه استنتاج نکن؛ فقط فیلد صریح country/countryOfOrigin یا متن صریح منبع معتبر. IMDb Originals به‌تنهایی شبکه یا پخش‌کننده را ثابت نمی‌کند. واژه‌هایی مثل interview، discussion یا cast به‌تنهایی چیدمان فیزیکی پنل/میزگرد را ثابت نمی‌کنند. عکس یا پوستر به‌تنهایی جنس مصالح، رنگ واقعی، ظرفیت یا ابعاد را ثابت نمی‌کند.',
      'برای هر evidence علاوه بر field/source/note، یک quote کوتاه و عیناً کپی‌شده از متن همان منبع در sourceInfo.research.sources[].text ارائه کن. quote باید گزاره مورد ادعا را مستقیماً پشتیبانی کند؛ نقل‌قول کلی یا عبارت نامرتبط پذیرفته نیست. برای هر فیلد بدون quote مستقیم، evidence نساز و آن را adequate یا needs_update نکن.',
      'برای descriptionFa و summary اگر منبع انگلیسی است، quote باید متن انگلیسی مبنای ترجمه را نشان دهد؛ صریحاً آن را «مبنای محتوایی ترجمه» بنام، نه متن فارسی استخراج‌شده از IMDb. اگر توضیح فارسی فعلی جزئیاتی فراتر از quote دارد، آن جزئیات را تأییدشده اعلام نکن.',
      'برای فیلدهای خالی که مدرک کافی ندارند، به‌جای ساختن متن پیشنهادی، در reason دقیقاً نوع منبع/مدرک موردنیاز را مشخص کن؛ مثلاً مشخصات رسمی تولید برای شبکه، صفحه اطلاعات تولید برای کشور، تصویر پشت‌صحنه یا توضیح رسمی استودیو برای دکور. هرگز وضعیت missing را با حدس به needs_update تبدیل نکن.',
      'بسته پژوهش خارجی ممکن است شامل رکورد ساختاریافته OMDb و TVmaze، ویکی‌پدیا، ویکی‌داده، فرادادهٔ صفحه‌های عمومی و نتایج جست‌وجوی بین‌المللی باشد؛ منابع صداوسیما و رسانه‌ها یا پخش‌کننده‌های داخلی خارج از دامنه پژوهش‌اند. خلاصه جست‌وجو را متن کامل صفحه یا تأیید مستقل معرفی نکن و فقط منابع واقعاً موجود در ورودی را ذکر کن.',
      'نتیجهٔ جست‌وجو فقط سرنخ است و به‌تنهایی برای تأیید جزئیات فنی دکور، مصالح، رنگ یا ظرفیت کافی نیست. برای این فیلدها فقط از متن صفحهٔ خوانده‌شده، رکورد ساختاریافته یا شرح/فرادادهٔ مستقیم تصویر استفاده کن؛ اگر چنین مدرکی نیست، دقیقاً بگو چه مدرکی لازم است و وضعیت را unverified یا missing بگذار.',
      'خلاصه داستان، معرفی شخصیت‌ها، زندگی‌نامه، تاریخچه پخش و متن عمومی معرفی برنامه هرگز مدرک دکور نیست؛ حتی اگر در آن از مجری، مهمان یا استودیو نام برده شود. برای style/layout/elements/materials/colors/operationalCapacity نقل‌قول باید جزئیات اختصاصی همان فیلد را داشته باشد؛ متن Plot را به هیچ فیلد دکور منتقل یا بازنویسی نکن.',
      'برای format نیز فقط متن صریح درباره قالب، ترتیب بخش‌ها، آیتم‌های تکرارشونده، قواعد مسابقه یا روند اجرای قسمت مدرک محسوب می‌شود؛ عبارت کلی talk show یا interview به‌تنهایی ترتیب و ساختار کامل را ثابت نمی‌کند.',
      'برای هر فیلد جداگانه جست‌وجو و استدلال کن؛ اطلاعات یک فیلد را به فیلد دیگر تعمیم نده. ژانر یا قالب برنامه، شبکهٔ پخش، کشور تولید و ویژگی‌های استودیو مفاهیم جداگانه‌اند.',
      'اگر یک فیلد ناقص است اما منبع موجود فقط بخشی از آن را ثابت می‌کند، فقط همان بخش محدود را پیشنهاد بده و بقیه را صریحاً نامعلوم نگه دار. پیشنهادها باید قابل انتقال مستقیم به فرم باشند، نه توصیه‌های کلی مانند «اطلاعات بیشتر اضافه شود».',
      'داده کامل و سازگار فعلی را حفظ کن، اما صرف وجود متن به معنای کفایت نیست. برای هر پیشنهاد، نشانی دقیق منبع را در evidence ثبت کن؛ evidence باید به یکی از منبع‌های واقعی sourceInfo.research.sources اشاره کند؛ داده‌های facts فقط وقتی قابل استنادند که متنشان در منبع متناظر sources قرار گرفته باشد و توضیح دهد کدام گزاره را پشتیبانی می‌کند. اگر مدرک کافی نیست، پیشنهاد نساز و فیلد را unverified یا missing ثبت کن.',
      'توضیحات فعلی را فقط وقتی keep کن که واقعاً دقیق، کافی و بدون تناقض باشند. لینک عکس یا پوستر به‌تنهایی دلیل بازنویسی توضیحات نیست، اما مانع ارزیابی سایر فیلدها هم نیست.',
      'پیشنهادها باید فارسی روان، بی‌طرف، دقیق و با نیم‌فاصله درست باشند. نام اصلی برنامه را بی‌دلیل ترجمه نکن.',
      'فقط JSON معتبر و بدون markdown برگردان. ساختار: {"fieldReviews":[{"field":"descriptionFa","status":"adequate|needs_update|unverified|missing","reason":"توضیح فارسی","suggestion":"متن پیشنهادی اختیاری"}],"descriptionDecision":"keep|revise|insufficient_evidence","descriptionReason":"توضیح فارسی","suggestions":{"descriptionFa":"..."},"warnings":[],"missing":[],"evidence":[{"field":"","source":"","note":"","quote":""}]}.',
      'fieldReviews باید دقیقاً برای هر ۱۳ فیلد یک مورد داشته باشد. در suggestions فقط فیلدهای قابل اصلاح را بیاور. اگر برای فیلدی suggestion می‌دهی، status آن باید needs_update باشد و همان پیشنهاد در suggestions نیز قرار گیرد.',
      'descriptionDecision فقط بر اساس ارزیابی descriptionFa تعیین شود: adequate یعنی keep، needs_update همراه پیشنهاد مستند یعنی revise، و unverified یا missing یعنی insufficient_evidence.',
    ].join('\n');

    const modelResult = await requestModelJson(config, [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: payload },
    ]);
    const parsed = modelResult.parsed;

    const rawSuggestions = parsed?.suggestions && typeof parsed.suggestions === 'object' ? parsed.suggestions : {};
    const rawReviews = Array.isArray(parsed?.fieldReviews) ? parsed.fieldReviews : [];
    const reviewMap = new Map<string, any>();
    for (const review of rawReviews) {
      if (review && ALLOWED_FIELDS.includes(review.field) &&
          ['adequate', 'needs_update', 'unverified', 'missing'].includes(review.status)) {
        reviewMap.set(review.field, review);
      }
    }

    // Accept model citations only when they point to URLs actually supplied
    // by the research resolver. This prevents invented references from making
    // an unsupported suggestion look verified.
    const normalizeEvidenceUrl = (value: unknown) => {
      if (typeof value !== 'string') return '';
      try {
        const url = new URL(value.trim());
        if (url.protocol !== 'https:' || url.username || url.password) return '';
        url.hash = '';
        return url.toString();
      } catch {
        return '';
      }
    };
    const allowedEvidenceUrls = new Set<string>();
    const sourcesByUrl = new Map<string, Array<{ type: string; text: string }>>();
    const researchSources = Array.isArray(sourceInfo?.research?.sources) ? sourceInfo.research.sources : [];
    for (const source of researchSources) {
      const url = normalizeEvidenceUrl(source?.url);
      if (url) {
        allowedEvidenceUrls.add(url);
        const entries = sourcesByUrl.get(url) || [];
        entries.push({ type: String(source?.type || 'unknown'), text: cleanText(source?.text, 6000) });
        sourcesByUrl.set(url, entries);
      }
    }
    for (const key of ['imdbUrl', 'wikipediaUrl', 'url', 'sourceUrl']) {
      const url = normalizeEvidenceUrl(sourceInfo?.[key]);
      if (url) {
        allowedEvidenceUrls.add(url);
        if (!sourcesByUrl.has(url)) sourcesByUrl.set(url, [{ type: 'supplied_source_page', text: '' }]);
      }
    }
    const normalizeQuote = (value: unknown) => cleanText(value, 500)
      .toLocaleLowerCase()
      .replace(/[“”"'‘’]/g, '')
      .replace(/\s+/g, ' ').replace(/[\u200c\u200f\u202a-\u202e]/g, ' ')
      .trim();
    const evidence = Array.isArray(parsed?.evidence)
      ? parsed.evidence.filter((value: any) => {
          if (!value || !ALLOWED_FIELDS.includes(value.field) || typeof value.note !== 'string' || typeof value.quote !== 'string') return false;
          const url = normalizeEvidenceUrl(value.source);
          if (!allowedEvidenceUrls.has(url)) return false;
          const allowedTypes = FIELD_EVIDENCE_TYPES[value.field as FieldKey] || [];
          const quote = normalizeQuote(value.quote);
          // A programme title can be a short exact name (for example, “The Talk”).
          // Keep the exact-source substring check below, but do not discard valid title evidence
          // merely because the title itself is shorter than the prose-quote threshold.
          const minimumQuoteLength = value.field === 'name' ? 3 : 12;
          if (quote.length < minimumQuoteLength) return false;
          const fieldTerms = FIELD_EVIDENCE_TERMS[value.field as FieldKey];
          if (fieldTerms && !fieldTerms.test(cleanText(value.quote, 500))) return false;
          return (sourcesByUrl.get(url) || []).some((source) =>
            allowedTypes.includes(source.type) && normalizeQuote(source.text).includes(quote)
          );
        })
        .slice(0, 24).map((value: any) => ({
          field: value.field as FieldKey,
          source: normalizeEvidenceUrl(value.source),
          note: cleanText(value.note, 500),
          quote: cleanText(value.quote, 500),
        }))
      : [];
    const structuredMatches = new Set<string>();
    const structuredSuggestions: Record<string, string> = {};
    const findStructuredLine = (field: FieldKey, pattern: RegExp) => {
      for (const source of researchSources) {
        if (!(FIELD_EVIDENCE_TYPES[field] || []).includes(String(source?.type || ''))) continue;
        const sourceUrl = normalizeEvidenceUrl(source?.url);
        if (!sourceUrl || !allowedEvidenceUrls.has(sourceUrl)) continue;
        for (const line of cleanText(source?.text, 6000).split(/\r?\n/)) {
          const match = line.trim().match(pattern);
          if (match?.[1]) return {
            value: cleanText(match[1], 3500),
            source: sourceUrl,
            quote: line.trim().slice(0, 500),
          };
        }
      }
      return null;
    };
    const addStructuredEvidence = (field: FieldKey, item: { value: string; source: string; quote: string } | null, localizedValue?: string) => {
      if (!item?.value || !item.source || item.quote.length < 12) return;
      const alreadyHasEvidence = evidence.some((entry) =>
        entry.field === field && entry.source === item.source && normalizeQuote(entry.quote) === normalizeQuote(item.quote)
      );
      const currentValue = cleanText(current[field], field === 'descriptionFa' ? 5000 : 2000);
      const categoryMatches = field === 'category' && !!localizedValue &&
        categoryContainsOption(currentValue, { label: localizedValue, aliases: [] });
      const descriptionMatches = field === 'descriptionFa' && !!localizedValue &&
        normalizeQuote(currentValue) === normalizeQuote(localizedValue);
      if (currentValue && (
        normalizeQuote(currentValue) === normalizeQuote(item.value) ||
        (!!localizedValue && normalizeQuote(currentValue) === normalizeQuote(localizedValue)) ||
        categoryMatches || descriptionMatches
      )) {
        if (!alreadyHasEvidence) {
          evidence.push({ field, source: item.source, note: 'مقدار فعلی با فیلد صریح منبع ساختاریافته یا نگاشت دقیق فارسی آن تطبیق دارد.', quote: item.quote });
        }
        structuredMatches.add(field);
        return;
      }
      const shouldOfferDescriptionTranslation = field === 'descriptionFa' && !!localizedValue &&
        (!currentValue || currentValue.length < 450 || reviewMap.get('descriptionFa')?.status === 'needs_update');
      if (shouldOfferDescriptionTranslation) {
        if (!alreadyHasEvidence) {
          evidence.push({
            field,
            source: item.source,
            note: 'پیشنهاد فارسی، ترجمهٔ متن Plot/Description منبع است؛ نقل‌قول انگلیسی، مبنای محتوایی ترجمه را نشان می‌دهد.',
            quote: item.quote,
          });
        }
        structuredSuggestions[field] = localizedValue!;
        return;
      }
      if (alreadyHasEvidence) return;
      if (!currentValue && localizedValue) {
        evidence.push({ field, source: item.source, note: 'پیشنهاد از فیلد صریح منبع ساختاریافته استخراج شده است.', quote: item.quote });
        structuredSuggestions[field] = localizedValue;
      }
    };
    const structuredPlot = findStructuredLine('descriptionFa', /^(?:plot|description|overview|summary)\s*:\s*(.+)$/i);
    if (structuredPlot) {
      const currentDescription = cleanText(current.descriptionFa, 5000);
      const descriptionReview = reviewMap.get('descriptionFa');
      const shouldTranslatePlot = !currentDescription ||
        ((currentDescription.length < 450 || descriptionReview?.status === 'needs_update') && descriptionReview?.status !== 'adequate');
      if (shouldTranslatePlot) {
        try {
          const translated = await translateWithGoogle(structuredPlot.value.slice(0, 3500));
          if (translated && /[\u0600-\u06FF]/.test(translated) && !containsCjkText(translated)) {
            const localizedPlot = fixZwnj(stripCjkText(translated.trim())).slice(0, 5000);
            if (localizedPlot) addStructuredEvidence('descriptionFa', structuredPlot, localizedPlot);
          }
        } catch { /* free translation is optional; retain source evidence and never invent a translation */ }
      }
    }
    const structuredTitle = findStructuredLine('name', /^(?:title|name)\s*:\s*(.+)$/i);
    const structuredGenre = findStructuredLine('category', /^(?:genres?|category|categories)\s*:\s*(.+)$/i);
    const categoryCandidates = structuredGenre ? findInternalCategoryCandidates(structuredGenre.value, internalCategoryOptions) : [];
    const mappedCategory = categoryCandidates.length === 1 ? categoryCandidates[0] : null;
    if (structuredGenre && mappedCategory) {
      addStructuredEvidence('category', structuredGenre, mappedCategory.label);
    }
    addStructuredEvidence('name', structuredTitle);
    const structuredCountry = findStructuredLine('country', /^(?:country(?: of origin)?|origin country)\s*:\s*(.+)$/i);
    if (structuredCountry && !cleanText(current.country)) {
      const countryTranslations: Record<string, string> = {
        'united states': 'ایالات متحده آمریکا',
        'united states of america': 'ایالات متحده آمریکا',
        'usa': 'ایالات متحده آمریکا',
        'united kingdom': 'بریتانیا',
        'uk': 'بریتانیا',
        'canada': 'کانادا',
        'australia': 'استرالیا',
        'france': 'فرانسه',
        'germany': 'آلمان',
        'japan': 'ژاپن',
        'south korea': 'کره جنوبی',
      };
      const translatedCountry = countryTranslations[structuredCountry.value.toLocaleLowerCase()] || '';
      addStructuredEvidence('country', structuredCountry, translatedCountry);
    } else {
      addStructuredEvidence('country', structuredCountry);
    }
    const structuredNetwork = findStructuredLine('source', /^(?:network(?:\/platform)?|platform|channel|broadcaster)\s*:\s*(.+)$/i);
    const currentNetwork = cleanText(current.source);
    const networkIsPlaceholder = /^(?:متن|نامشخص|ثبت نشده|مشخص نیست|ندارد|unknown|n\/?a)$/i.test(currentNetwork);
    if (structuredNetwork && (!currentNetwork || networkIsPlaceholder)) addStructuredEvidence('source', structuredNetwork, structuredNetwork.value);
    else if (structuredNetwork && normalizeQuote(currentNetwork) === normalizeQuote(structuredNetwork.value)) addStructuredEvidence('source', structuredNetwork);
    const structuredFormat = findStructuredLine('format', /^(?:format|programme format|program format)\s*:\s*(.+)$/i);
    if (structuredFormat && !cleanText(current.format)) addStructuredEvidence('format', structuredFormat, structuredFormat.value);
    else addStructuredEvidence('format', structuredFormat);

    const evidenceFields = new Set(evidence.map((item) => item.field));

    const suggestions: Record<string, string> = { ...structuredSuggestions };
    // A broad source genre is not an internal archive category unless it maps uniquely to the live archive taxonomy.
    if (!mappedCategory || cleanText(current.category)) delete suggestions.category;
    for (const field of ALLOWED_FIELDS) {
      const review = reviewMap.get(field);
      const rawValue = rawSuggestions[field] ?? review?.suggestion;
      const value = cleanText(rawValue, field === 'descriptionFa' ? 5000 : 2000);
      if (review?.status === 'needs_update' && value && evidenceFields.has(field)) {
        suggestions[field] = value;
      }
    }

    const fieldReviews = ALLOWED_FIELDS.map((field) => {
      const review = reviewMap.get(field);
      const currentValue = String(current[field] || '').trim();
      if (field === 'category' && !structuredMatches.has('category') && !structuredSuggestions.category) {
        const reason = !structuredGenre
          ? 'منبع معتبر فیلد ژانر صریحی برای تطبیق با دسته‌بندی داخلی آرشیو ارائه نکرده است.'
          : categoryCandidates.length > 1
            ? 'ژانر منبع «' + structuredGenre.value + '» با چند دسته‌بندی داخلی تطبیق احتمالی دارد؛ تعیین زیرگونه نیازمند بررسی مدیر است.'
            : categoryCandidates.length === 1
              ? 'ژانر منبع با دسته‌بندی «' + categoryCandidates[0].label + '» تطبیق دارد، اما مقدار فعلی آرشیو با آن یکسان نیست؛ پیش از تغییر باید بررسی شود.'
              : 'ژانر منبع «' + structuredGenre.value + '» با هیچ دسته‌بندی داخلی موجود تطبیق یکتا ندارد؛ از تبدیل خودکار ژانر عمومی به دسته‌بندی آرشیو خودداری شد.';
        return {
          field,
          label: FIELD_LABELS[field],
          status: currentValue ? 'unverified' as const : 'missing' as const,
          reason,
        };
      }
      if (structuredMatches.has(field)) {
        if (field === 'descriptionFa' && currentValue.length < 450) {
          return {
            field,
            label: FIELD_LABELS[field],
            status: 'needs_update' as const,
            reason: 'متن فعلی از نظر تطبیق با Plot/Description منبع درست است، اما کوتاه و کلی است و برای شرح آرشیوی کفایت ندارد؛ صحت منبع و کامل‌بودن توضیحات دو معیار جدا هستند.',
          };
        }
        return {
          field,
          label: FIELD_LABELS[field],
          status: 'adequate' as const,
          reason: 'مقدار فعلی با فیلد صریح منبع ساختاریافته تطبیق دارد؛ نقل‌قول منبع در بخش مدارک ثبت شده است.',
        };
      }
      if (structuredSuggestions[field]) {
        const selectedSuggestion = suggestions[field] || structuredSuggestions[field];
        const isPlotTranslation = field === 'descriptionFa' &&
          normalizeQuote(selectedSuggestion) === normalizeQuote(structuredSuggestions[field]);
        return {
          field,
          label: FIELD_LABELS[field],
          status: 'needs_update' as const,
          reason: isPlotTranslation
            ? 'متن فارسی پیشنهادی، ترجمهٔ متن Plot/Description منبع است؛ نقل‌قول انگلیسی مبنای محتوایی ترجمه را نشان می‌دهد و پیشنهاد باید پیش از ثبت بازبینی شود.'
            : field === 'descriptionFa'
              ? 'پیشنهاد توضیحات فارسی با تکیه بر مدرک مستقیم منبع ارائه شده است؛ پیش از ثبت، متن پیشنهادی را با نقل‌قول منبع مقایسه کنید.'
              : 'منبع ساختاریافته مقدار صریحی برای این فیلد دارد؛ پیشنهاد زیر از همان مقدار استخراج شده است.',
          suggestion: selectedSuggestion,
        };
      }
      if (!review) {
        const acceptedFieldEvidence = evidence.find((item) => item.field === field);
        return {
          field,
          label: FIELD_LABELS[field],
          status: currentValue ? 'unverified' as const : 'missing' as const,
          reason: missingReviewReason(field, currentValue, acceptedFieldEvidence),
        };
      }
      const hasEvidence = evidenceFields.has(field);
      const hasSuggestion = !!suggestions[field];
      let status = review.status as ReviewStatus;
      if ((status === 'adequate' || status === 'needs_update') && !hasEvidence) {
        status = currentValue ? 'unverified' : 'missing';
      } else if (status === 'needs_update' && !hasSuggestion) {
        status = currentValue ? 'unverified' : 'missing';
      }
      const reviewReason = status !== review.status
        ? !hasEvidence
          ? 'مدرک مستقیم و قابل‌ردیابی برای این نتیجه ارائه نشده است؛ برای جلوگیری از تأیید یا پیشنهاد حدسی، این فیلد قطعی نیست.'
          : 'پیشنهاد اصلاحیِ مستند و قابل انتقال تولید نشد؛ برای تکمیل این فیلد به مدرک مشخص‌شده نیاز است.'
        : cleanText(review.reason, 500) || 'دلیل کافی ارائه نشده است.';
      return {
        field,
        label: FIELD_LABELS[field],
        status,
        currentValue,
        reason: currentValue && status === 'unverified'
          ? 'مقدار فعلی فرم «' + currentValue + '» است و حفظ می‌شود؛ اما این snapshot به‌تنهایی مدرک مستقل برای تأیید صحت یا کفایت آن نیست. ' + reviewReason
          : reviewReason,
        suggestion: status === 'needs_update' ? suggestions[field] : undefined,
      };
    });

    const descriptionReview = fieldReviews.find((review) => review.field === 'descriptionFa');
    const descriptionDecision = descriptionReview?.status === 'adequate' ? 'keep'
      : descriptionReview?.status === 'needs_update' && !!suggestions.descriptionFa ? 'revise'
        : 'insufficient_evidence';
    const descriptionReason = cleanText(parsed?.descriptionReason, 500) ||
      cleanText(descriptionReview?.reason, 500) || 'برای نتیجه‌گیری درباره توضیحات شواهد کافی ارائه نشد.';

    const warnings = Array.isArray(parsed?.warnings)
      ? parsed.warnings.map((value: unknown) => cleanText(value, 500)).filter(Boolean).slice(0, 12)
      : [];
    const modelMissing = Array.isArray(parsed?.missing)
      ? parsed.missing.map((value: unknown) => cleanText(value, 200)).filter(Boolean)
      : [];
    const missing = [...new Set([
      ...modelMissing,
      ...fieldReviews
        .filter((review) => review.status === 'missing' || review.status === 'unverified')
        .map((review) => FIELD_LABELS[review.field] + ': ' + review.reason),
    ])].slice(0, 12);


    return NextResponse.json({
      analysisAvailable: true,
      provider: modelResult.provider,
      model: modelResult.model,
      fieldReviews,
      suggestions,
      descriptionDecision,
      descriptionReason,
      warnings,
      missing,
      evidence,
      sourceUrl,
      sourceTitle: cleanText(sourceInfo.title, 300),
      note: 'هر ۱۳ فیلد شامل قالب برنامه جداگانه ارزیابی شدند. وضعیت «تأییدنشده» به معنی درست یا کافی بودن اطلاعات نیست؛ پیشنهادها فقط با شواهد قابل مشاهده ارائه می‌شوند و هیچ تغییری خودکار اعمال نشده است.',
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[smart-assistant] analysis failed', error instanceof Error ? error.message : 'unknown');
    const errorMessage = error instanceof Error ? error.message : '';
    const code = errorMessage === 'AI_PROVIDER_NOT_CONFIGURED'
      ? 'AI_PROVIDER_NOT_CONFIGURED'
      : errorMessage === 'AI_QUOTA_EXCEEDED'
        ? 'AI_QUOTA_EXCEEDED'
        : 'AI_ANALYSIS_FAILED';
    const status = code === 'AI_PROVIDER_NOT_CONFIGURED' ? 503 : code === 'AI_QUOTA_EXCEEDED' ? 429 : 502;
    if (fallbackInput && ['AI_PROVIDER_NOT_CONFIGURED', 'AI_QUOTA_EXCEEDED', 'AI_INVALID_JSON', 'AI_EMPTY_RESPONSE', 'AI_REQUEST_FAILED', 'AI_CONTEXT_TOO_LARGE'].includes(code)) {
      const fallback = await buildEvidenceFallback(fallbackInput.current, fallbackInput.sourceInfo, fallbackInput.sourceUrl, fallbackInput.internalCategoryOptions);
      return NextResponse.json(fallback, { headers: { 'Cache-Control': 'no-store' } });
    }
    return NextResponse.json({
      error: code === 'AI_PROVIDER_NOT_CONFIGURED'
        ? 'اتصال رایگان Cloudflare Workers AI در این محیط تنظیم نشده است.'
        : code === 'AI_QUOTA_EXCEEDED'
          ? 'سهمیه رایگان روزانه هوش مصنوعی به پایان رسیده است؛ پس از بازنشانی سهمیه دوباره تلاش کنید.'
          : 'تحلیل هوشمند کامل نشد؛ فرم بدون تغییر باقی ماند. پاسخ مدل یا قالب خروجی باید بررسی شود.',
      code,
    }, { status, headers: { 'Cache-Control': 'no-store' } });
  }
}
