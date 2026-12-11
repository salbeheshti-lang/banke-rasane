import { NextRequest, NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { containsCjkText, stripCjkText } from '@/lib/ai-output-sanitizer';

export const runtime = 'nodejs';

const TEXT_MODEL = '@cf/ibm-granite/granite-4.0-h-micro';
const FIELDS = [
  ['name', 'نام برنامه'],
  ['descriptionFa', 'توضیحات فارسی'],
  ['summary', 'خلاصه'],
  ['format', 'فرمت برنامه'],
  ['category', 'دسته‌بندی'],
  ['source', 'شبکه یا منبع پخش'],
  ['country', 'کشور'],
  ['style', 'سبک دکور'],
  ['layout', 'چیدمان'],
  ['elements', 'عناصر دکور'],
  ['materials', 'مواد و مصالح'],
  ['colors', 'رنگ‌ها'],
  ['operationalCapacity', 'ظرفیت بهره‌برداری'],
] as const;

type AIClient = { run: (model: string, input: Record<string, unknown>) => Promise<any> };

function getAI() {
  try {
    const env = getCloudflareContext().env as Record<string, unknown>;
    const ai = env.AI as AIClient | undefined;
    if (ai && typeof ai.run === 'function') return { kind: 'binding' as const, ai };
  } catch { /* Non-Cloudflare runtime */ }
  const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const apiToken = String(process.env.CLOUDFLARE_AI_API_TOKEN || '').trim();
  return accountId && apiToken ? { kind: 'rest' as const, accountId, apiToken } : null;
}

function safeText(value: unknown, limit = 1800) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function parseResponse(result: any) {
  const raw = typeof result === 'string' ? result
    : typeof result?.response === 'string' ? result.response
    : typeof result?.choices?.[0]?.message?.content === 'string' ? result.choices[0].message.content
    : '';
  if (!raw) throw new Error('AI_EMPTY_RESPONSE');
  const cleaned = raw.trim().replace(/^\x60\x60\x60(?:json)?\s*/i, '').replace(/\s*\x60\x60\x60$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('AI_INVALID_JSON');
  return JSON.parse(cleaned.slice(start, end + 1));
}

type AIConfiguration = NonNullable<ReturnType<typeof getAI>>;

function buildRuleBasedAnalysis(current: Record<string, unknown>) {
  const values = Object.fromEntries(FIELDS.map(([key]) => [key, safeText(current[key], 1600)]));
  const present = FIELDS.filter(([key]) => values[key]);
  const missing = FIELDS.filter(([key]) => !values[key]);
  const fieldReviews = present.map(([field, label]) => ({
    field,
    label,
    analysis: 'مقدار این فیلد ثبت شده است؛ در حالت جایگزینِ بدون مدل، فقط وجود داده بررسی شده و صحت محتوایی آن تأیید نشده است.',
    strengths: [],
    issues: [],
    confidence: 'low',
    suggestion: '',
  }));
  const recommendations: string[] = [];
  if (!values.format) recommendations.push('قالب و ساختار برنامه را با ترتیب بخش‌ها و شیوه اجرای آن ثبت کنید؛ فعلاً اطلاعات کافی برای ارزیابی فرمت وجود ندارد.');
  if (!values.source) recommendations.push('شبکه یا بستر پخش را از منبع معتبر تکمیل کنید.');
  if (!values.country) recommendations.push('کشور مبدأ برنامه را با منبع معتبر مشخص کنید.');
  if (!values.descriptionFa) recommendations.push('توضیحات فارسی مستند برنامه را تکمیل کنید.');
  if (!values.summary) recommendations.push('خلاصه‌ای کوتاه و مستقل از توضیحات برنامه ثبت کنید.');
  if (['style', 'layout', 'elements', 'materials', 'colors', 'operationalCapacity'].some(key => !values[key])) {
    recommendations.push('برای ارزیابی دکور و بهره‌برداری، سبک، چیدمان، عناصر، مصالح، رنگ‌ها و ظرفیت را با داده واقعی تکمیل کنید.');
  }
  const productionReady = ['style', 'layout', 'elements', 'materials', 'colors', 'operationalCapacity'].every(key => !!values[key]);
  return {
    analysisAvailable: true,
    provider: 'rule-based-fallback',
    model: null,
    overview: values.name
      ? 'برنامه «' + values.name + '» در آرشیو ثبت شده است. این گزارش فقط کامل‌بودن اطلاعات و نقاط نیازمند تکمیل را بررسی می‌کند و جایگزین ارزیابی مدل هوش مصنوعی نیست.'
      : 'اطلاعات برنامه دریافت شد، اما نام برنامه برای ارزیابی هویت آن ثبت نشده است.',
    identityAssessment: values.name && values.descriptionFa
      ? 'نام و توضیحات برنامه موجود است؛ تطبیق محتوایی و تمایز برنامه بدون مدل هوش مصنوعی تأیید نشده است.'
      : 'برای شناخت هویت برنامه، نام و توضیحات فارسی معتبر لازم است.',
    formatAssessment: values.format
      ? 'فیلد فرمت ثبت شده است؛ جزئیات ترتیب بخش‌ها و سازوکار اجرا هنوز به ارزیابی محتوایی نیاز دارد.'
      : 'فیلد فرمت خالی است؛ ساختار برنامه قابل ارزیابی نیست و نباید حدس زده شود.',
    coherenceAssessment: 'در این حالت جایگزین، تناقض معنایی میان فیلدها ارزیابی نشده است؛ فقط وجود یا نبود داده بررسی شده است.',
    productionAssessment: productionReady
      ? 'اطلاعات پایه دکور و ظرفیت ثبت شده است؛ ارزیابی طراحی و امکان بهره‌برداری نیازمند تحلیل مدل است.'
      : 'اطلاعات دکور یا ظرفیت ناقص است؛ درباره طراحی و امکان بهره‌برداری نتیجه‌گیری نمی‌شود.',
    recommendations: recommendations.slice(0, 5),
    fieldReviews,
    suggestions: {},
    warnings: ['سهمیه یا دسترسی رایگان مدل هوش مصنوعی در دسترس نبود؛ این گزارش یک چک‌لیست قطعیِ کامل‌بودن داده است، نه تحلیل هوش مصنوعی.'],
    missing: missing.map(([key, label]) => label + ' ثبت نشده است.'),
    note: 'هیچ فیلدی خودکار تغییر نکرده است. برای دریافت ارزیابی محتوایی کامل، پس از بازنشانی سهمیه رایگان دوباره تحلیل را اجرا کنید.',
  };
}

async function requestAI(ai: AIConfiguration, input: Record<string, unknown>) {
  if (ai.kind === 'binding') {
    try {
      return await ai.ai.run(TEXT_MODEL, input);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/quota|neurons|402|429|payment|billing|daily limit/i.test(message)) throw new Error('AI_QUOTA_EXCEEDED');
      throw error;
    }
  }
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(ai.accountId)}/ai/run/${TEXT_MODEL.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ai.apiToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    cache: 'no-store',
    signal: AbortSignal.timeout(90_000),
  });
  if (response.status === 402 || response.status === 429) throw new Error('AI_QUOTA_EXCEEDED');
  if (!response.ok) throw new Error('AI_HTTP_' + response.status);
  const payload = await response.json() as any;
  if (payload.success === false) throw new Error('AI_REQUEST_FAILED');
  return payload.result;
}

export async function POST(request: NextRequest) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'برای تحلیل برنامه ابتدا وارد شوید.' }, { status: 401 });
  if (user.role !== 'manager' && !(user.role === 'admin' && hasCentralPermission(user, 'edit_shows'))) {
    return NextResponse.json({ error: 'تحلیل هوشمند برنامه فقط در اختیار مدیر و ادمین مجاز است.' }, { status: 403 });
  }
  const now = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(now / 60) * 60;
  const rate = await db.prepare(`INSERT INTO program_analysis_rate_limits (user_id, window_start, window_count)
    VALUES (?, ?, 1)
    ON CONFLICT(user_id) DO UPDATE SET
      window_start = excluded.window_start,
      window_count = CASE WHEN program_analysis_rate_limits.window_start = excluded.window_start
        THEN program_analysis_rate_limits.window_count + 1 ELSE 1 END
    WHERE program_analysis_rate_limits.window_start <> excluded.window_start
       OR program_analysis_rate_limits.window_count < 5
    RETURNING window_count`).bind(user.id, windowStart).first<{ window_count: number }>();
  if (!rate) return NextResponse.json({ error: 'تعداد درخواست‌های تحلیل زیاد است؛ یک دقیقه دیگر دوباره تلاش کنید' },
    { status: 429, headers: { 'Retry-After': '60', 'Cache-Control': 'no-store, private' } });

  let fallbackCurrent: Record<string, unknown> = {};
  try {
    const body = await request.json();
    const current = body?.current && typeof body.current === 'object' ? body.current : {};
    fallbackCurrent = current as Record<string, unknown>;
    const availableFields = FIELDS.filter(([key]) => safeText(current[key], 1600));
    if (availableFields.length === 0) {
      return NextResponse.json({ error: 'برای تحلیل، ابتدا اطلاعات قابل استناد برنامه را در فرم وارد یا از لینک دریافت کنید.' }, { status: 422 });
    }
    const currentFields = Object.fromEntries(availableFields.map(([key, label]) => [
      key, { label, value: safeText(current[key], 1600) },
    ]));
    const ai = getAI();
    if (!ai) throw new Error('AI_PROVIDER_NOT_CONFIGURED');

    const system = [
      'تو سرپرست ارزیابی محتوایی و تولید برنامه‌های تلویزیونی در سامانه تخصصی بانک رسانه هستی.',
      'وظیفه تو ارزیابی خودِ برنامه به‌عنوان یک محصول تلویزیونی است؛ نه تصحیح ادبی متن فرم. از داده‌های ورودی یک تصویر کارشناسی منسجم بساز و رابطه میان هویت، قالب، محتوا، ژانر، شبکه و طراحی صحنه را بررسی کن.',
      'فقط از فیلدهای موجود در ورودی استفاده کن. هیچ واقعیت بیرونی، مخاطب هدف، زمان‌بندی، بودجه، عوامل، تعداد قسمت، بخش ثابت، شیوه تولید یا ویژگی فنی را حدس نزن. استنباط تحلیلی مجاز است، اما باید روشن باشد که استنباط است و از داده‌های مشخص پشتیبانی شود.',
      'ابتدا هویت برنامه را در چند جمله تعریف کن: این برنامه بر اساس شواهد موجود چه نوع محصول تلویزیونی است، چه ویژگی متمایزی دارد و چه چیزی هنوز برای شناخت دقیق آن روشن نیست.',
      'قالب/فرمت برنامه را جداگانه ارزیابی کن: آیا قالب ثبت‌شده با توضیحات، خلاصه و دسته‌بندی هم‌خوان است؟ آیا ساختار قابل تکرار برنامه از اطلاعات موجود فهمیده می‌شود؟ اگر بخش‌ها یا سازوکار اجرا ثبت نشده‌اند، آن‌ها را اختراع نکن.',
      'انسجام بین فیلدها را بررسی کن: هم‌خوانی نام، توضیحات، خلاصه، دسته‌بندی، منبع پخش، کشور و اطلاعات دکور؛ تناقض‌ها را دقیق نام ببر و از ایرادگیری صوری پرهیز کن.',
      'ارزیابی تولید و دکور فقط وقتی مجاز است که اطلاعات سبک، چیدمان، عناصر، مصالح، رنگ‌ها یا ظرفیت وجود داشته باشد. رابطه زیبایی‌شناسی، کارکرد، هویت برنامه و امکان بهره‌برداری را تحلیل کن؛ درباره ایمنی، هزینه یا امکان فنی بدون داده حکم قطعی نده.',
      'برای هر فیلد قابل ارزیابی، یک تحلیل اختصاصی بده که شامل نقش آن در هویت برنامه، ارتباطش با حداقل یک فیلد مرتبط، نقاط قوت، ایراد/ابهام واقعی و پیشنهاد دقیق باشد. متن فیلد را صرفاً بازنویسی نکن.',
      'پیشنهادها را اولویت‌بندی کن: فقط مهم‌ترین ۳ تا ۵ اقدام که با داده‌های موجود توجیه می‌شوند. هر پیشنهاد باید بگوید چه چیزی بهتر شود و چرا؛ پیشنهاد کلی و تکراری نده.',
      'فیلد خالی یا غیرقابل ارزیابی را در fieldReviews نیاور. برای کمبود داده، فقط در صورت اثر واقعی بر نتیجه، یک هشدار کوتاه و مشخص ثبت کن.',
      'برای کشور، شبکه/منبع پخش، مصالح و ظرفیت هیچ داده تازه‌ای نساز. مقدار ثبت‌شده را واقعیت قطعی فراتر از متن ورودی تلقی نکن.',
      'خروجی فقط JSON معتبر و فارسی روان باشد. کلیدها دقیقاً مطابق قالب باشند. confidence فقط یکی از high, medium, low باشد. strengths و issues آرایه کوتاه و مشخص باشند. suggestions فقط برای اصلاحی باشد که با شواهد موجود قابل اعمال است؛ در غیر این صورت رشته خالی.',
      'قالب: {"overview":"جمع‌بندی ارزیابی کلی","identityAssessment":"هویت و تمایز برنامه","formatAssessment":"ارزیابی فرمت و ساختار برنامه","coherenceAssessment":"انسجام و تناقض‌های میان اطلاعات","productionAssessment":"ارزیابی دکور و امکان بهره‌برداری؛ اگر داده کافی نیست رشته خالی","fieldReviews":[{"field":"format","analysis":"...","strengths":["..."],"issues":["..."],"confidence":"medium","suggestion":""}],"recommendations":["اقدام اول و دلیل آن","اقدام دوم و دلیل آن"],"warnings":["..."]}.',
      'تمام متن‌ها فقط فارسی باشند؛ از نویسه چینی، ژاپنی، انگلیسی غیرضروری، کلی‌گویی و ساختن اطلاعات خودداری کن. اگر یک بخش شواهد کافی ندارد، آن را رشته خالی یا آرایه خالی برگردان.',
    ].join('\n');

    const input = {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: 'اطلاعات ثبت‌شده برنامه:\n' + JSON.stringify(currentFields) + '\nبر اساس همین داده‌ها، خود برنامه را تحلیل کن.' },
      ],
      temperature: 0.15,
      max_tokens: 3500,
    };
    let parsed = parseResponse(await requestAI(ai, input));
    let nonPersianOutputRecovered = false;
    if (containsCjkText(parsed)) {
      // The model occasionally inserts stray CJK characters in an otherwise
      // useful Persian analysis. Ask once for a Persian-only correction before
      // discarding only the remaining non-Persian characters.
      const repairInput = {
        ...input,
        temperature: 0,
        messages: [
          { role: 'system', content: system + '\n\nخروجی قبلی دارای نویسه‌های غیر فارسی است. همان JSON را بدون افزودن هیچ واقعیت تازه، فقط با متن فارسی روان بازنویسی کن؛ کلیدهای JSON را دقیقاً حفظ کن و هیچ نویسه چینی یا ژاپنی به کار نبر.' },
          { role: 'user', content: 'JSON نیازمند اصلاح:\n' + JSON.stringify(parsed) },
        ],
      };
      try {
        const repaired = parseResponse(await requestAI(ai, repairInput));
        if (containsCjkText(repaired)) {
          parsed = stripCjkText(repaired);
          nonPersianOutputRecovered = true;
        } else {
          parsed = repaired;
        }
      } catch {
        parsed = stripCjkText(parsed);
        nonPersianOutputRecovered = true;
      }
    }
    const rawReviews = Array.isArray(parsed?.fieldReviews) ? parsed.fieldReviews : [];
    const fieldReviews = rawReviews.flatMap((review: any) => {
      if (!review || !availableFields.some(([key]) => key === review.field)) return [];
      const analysis = safeText(review.analysis, 1800);
      if (!analysis) return [];
      const label = FIELDS.find(([key]) => key === review.field)?.[1] || review.field;
      const confidence = ['high', 'medium', 'low'].includes(review.confidence) ? review.confidence : 'low';
      const suggestion = confidence === 'high' || confidence === 'medium' ? safeText(review.suggestion, 1800) : '';
      return [{
        field: review.field, label, analysis,
        strengths: Array.isArray(review.strengths) ? review.strengths.map((v: unknown) => safeText(v, 300)).filter(Boolean).slice(0, 4) : [],
        issues: Array.isArray(review.issues) ? review.issues.map((v: unknown) => safeText(v, 300)).filter(Boolean).slice(0, 4) : [],
        confidence, suggestion,
      }];
    });
    const overview = safeText(parsed?.overview, 2200);
    const identityAssessment = safeText(parsed?.identityAssessment, 1400);
    const formatAssessment = safeText(parsed?.formatAssessment, 1400);
    const coherenceAssessment = safeText(parsed?.coherenceAssessment, 1400);
    const productionAssessment = safeText(parsed?.productionAssessment, 1400);
    const recommendations = Array.isArray(parsed?.recommendations)
      ? parsed.recommendations.map((v: unknown) => safeText(v, 500)).filter(Boolean).slice(0, 5) : [];
    const warnings = [
      ...(Array.isArray(parsed?.warnings) ? parsed.warnings.map((v: unknown) => safeText(v, 400)).filter(Boolean) : []),
      ...(nonPersianOutputRecovered ? ['بخش‌های غیر فارسی پاسخ مدل حذف شدند؛ برای دریافت نسخه کامل‌تر می‌توانید تحلیل را دوباره اجرا کنید.'] : []),
    ].slice(0, 8);
    const outputText = [overview, identityAssessment, formatAssessment, coherenceAssessment, productionAssessment,
      ...fieldReviews.flatMap((item: any) => [item.analysis, ...item.strengths, ...item.issues, item.suggestion]),
      ...recommendations, ...warnings].filter(Boolean).join(' ');
    if (containsCjkText(outputText)) {
      throw new Error('AI_NON_PERSIAN_OUTPUT_UNSANITIZED');
    }
    if (fieldReviews.length === 0 && !overview && !identityAssessment && !formatAssessment && !coherenceAssessment && !productionAssessment && recommendations.length === 0) {
      return NextResponse.json({ error: 'مدل نتوانست از اطلاعات فعلی تحلیل مستدل و قابل استفاده‌ای ارائه کند؛ اطلاعات برنامه تغییر نکرد.' }, { status: 422 });
    }
    const suggestions = Object.fromEntries(fieldReviews.filter(item => item.suggestion).map(item => [item.field, item.suggestion]));
    return NextResponse.json({
      analysisAvailable: true,
      provider: 'cloudflare-workers-ai',
      model: TEXT_MODEL,
      overview, identityAssessment, formatAssessment, coherenceAssessment, productionAssessment,
      recommendations, fieldReviews,
      suggestions,
      warnings,
      note: 'این تحلیل فقط بر اساس اطلاعات ثبت‌شده تولید شده است. هیچ فیلدی خودکار تغییر نکرده و ثبت پیشنهادها نیازمند تأیید مدیر یا ادمین است.',
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    console.error('[program-analysis] failed', message);
    if (/AI_QUOTA_EXCEEDED|AI_PROVIDER_NOT_CONFIGURED|AI_NON_PERSIAN_OUTPUT_UNSANITIZED|AI_INVALID_JSON|AI_EMPTY_RESPONSE|AI_REQUEST_FAILED/.test(message)) {
      return NextResponse.json(buildRuleBasedAnalysis(fallbackCurrent), {
        headers: { 'Cache-Control': 'no-store, private' },
      });
    }
    return NextResponse.json({
      error: 'تحلیل متنی برنامه انجام نشد. تنظیمات اتصال هوش مصنوعی یا پاسخ مدل را بررسی کنید.',
      code: 'AI_ANALYSIS_FAILED',
    }, { status: 502 });
  }
}
