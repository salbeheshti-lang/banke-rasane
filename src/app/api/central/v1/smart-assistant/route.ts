import { NextRequest, NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { fixZwnj } from '@/lib/persian-text';
import { getCloudflareContext } from '@opennextjs/cloudflare';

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

type WorkersAIClient = {
  run: (model: string, input: Record<string, unknown>) => Promise<unknown>;
};

type ModelConfiguration =
  | { kind: 'binding'; ai: WorkersAIClient; model: string }
  | { kind: 'rest'; accountId: string; apiToken: string; model: string };

const DEFAULT_WORKERS_AI_MODEL = '@cf/ibm-granite/granite-4.0-h-micro';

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
      if (/quota|neurons|daily limit/i.test(details)) throw new Error('AI_QUOTA_EXCEEDED');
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

  const config = getModelConfiguration();

  try {
    if (!config) throw new Error('AI_PROVIDER_NOT_CONFIGURED');
    const body = await request.json();
    const current = body?.current && typeof body.current === 'object' ? body.current : {};
    const sourceInfo = body?.sourceInfo && typeof body.sourceInfo === 'object' ? body.sourceInfo : {};
    const sourceUrl = typeof body?.sourceUrl === 'string' ? body.sourceUrl.slice(0, 1500) : '';
    const payload = JSON.stringify({ current, sourceInfo, sourceUrl });
    if (payload.length > 24000) {
      return NextResponse.json({ error: 'حجم اطلاعات برای بررسی زیاد است؛ توضیحات را کوتاه‌تر کنید.' }, { status: 413 });
    }
    if (!String(current.name || '').trim() && !String(sourceInfo.title || '').trim()) {
      return NextResponse.json({ error: 'ابتدا نام برنامه یا لینک معتبر منبع را وارد کنید.' }, { status: 400 });
    }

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
    const FIELD_EVIDENCE_TYPES: Partial<Record<FieldKey, string[]>> = {
      name: ['imdb_title_metadata', 'omdb_title_metadata', 'imdb_title_suggestion', 'supplied_source_page', 'tv_catalogue', 'wikipedia', 'wikidata', 'international_page_reader', 'international_page_metadata', 'ai_web_search', 'international_web_search'],
      descriptionFa: ['imdb_title_metadata', 'omdb_title_metadata', 'supplied_source_page', 'tv_catalogue', 'wikipedia', 'international_page_reader', 'international_page_metadata'],
      summary: ['imdb_title_metadata', 'omdb_title_metadata', 'supplied_source_page', 'tv_catalogue', 'wikipedia', 'international_page_reader', 'international_page_metadata'],
      category: ['imdb_title_metadata', 'omdb_title_metadata', 'tv_catalogue', 'wikipedia', 'international_page_reader', 'international_page_metadata'],
      source: ['tv_catalogue', 'wikipedia', 'international_page_reader', 'international_page_metadata'],
      country: ['imdb_title_metadata', 'omdb_title_metadata', 'supplied_source_page', 'tv_catalogue', 'wikipedia', 'wikidata', 'international_page_reader', 'international_page_metadata'],
      format: ['imdb_title_metadata', 'omdb_title_metadata', 'tv_catalogue', 'wikipedia', 'international_page_reader', 'international_page_metadata'],
      style: ['international_page_reader', 'international_page_metadata', 'wikimedia_commons_decor'],
      layout: ['international_page_reader', 'international_page_metadata', 'wikimedia_commons_decor'],
      elements: ['international_page_reader', 'international_page_metadata', 'wikimedia_commons_decor'],
      materials: ['international_page_reader', 'international_page_metadata', 'wikimedia_commons_decor'],
      colors: ['international_page_reader', 'international_page_metadata', 'wikimedia_commons_decor'],
      operationalCapacity: ['international_page_reader', 'international_page_metadata', 'wikimedia_commons_decor'],
    };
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
          if (quote.length < 12) return false;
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
    const evidenceFields = new Set(evidence.map((item) => item.field));

    const suggestions: Record<string, string> = {};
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
      if (!review) {
        return {
          field,
          label: FIELD_LABELS[field],
          status: currentValue ? 'unverified' as const : 'missing' as const,
          reason: 'مدل برای این فیلد ارزیابی معتبر ارائه نکرد؛ نتیجه قطعی نیست. برای بررسی، مدرک مستقل و قابل‌ردیابی لازم است.',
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
      return {
        field,
        label: FIELD_LABELS[field],
        status,
        reason: status !== review.status
          ? !hasEvidence
            ? 'مدرک مستقیم و قابل‌ردیابی برای این نتیجه ارائه نشده است؛ برای جلوگیری از تأیید یا پیشنهاد حدسی، این فیلد قطعی نیست.'
            : 'پیشنهاد اصلاحیِ مستند و قابل انتقال تولید نشد؛ برای تکمیل این فیلد به مدرک مشخص‌شده نیاز است.'
          : cleanText(review.reason, 500) || 'دلیل کافی ارائه نشده است.',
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
      note: 'هر ۱۲ فیلد جداگانه ارزیابی شدند. وضعیت «تأییدنشده» به معنی درست یا کافی بودن اطلاعات نیست؛ پیشنهادها فقط با شواهد قابل مشاهده ارائه می‌شوند و هیچ تغییری خودکار اعمال نشده است.',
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
