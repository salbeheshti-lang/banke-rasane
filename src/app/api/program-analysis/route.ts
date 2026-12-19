import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/server-auth';
import { getCloudflareContext } from '@opennextjs/cloudflare';

export const runtime = 'nodejs';

const TEXT_MODEL = '@cf/ibm-granite/granite-4.0-h-micro';
const FIELDS = [
  ['name', 'نام برنامه'],
  ['descriptionFa', 'توضیحات فارسی'],
  ['summary', 'خلاصهٔ محتوایی برنامه'],
  ['decorSummary', 'خلاصهٔ دکور'],
  ['format', 'فرمت برنامه'],
  ['category', 'دسته‌بندی'],
  ['source', 'شبکه یا منبع پخش'],
  ['country', 'کشور مبدأ'],
  ['size', 'اندازهٔ استودیو'],
  ['viewers', 'وضعیت حضور تماشاگر'],
  ['style', 'سبک دکور'],
  ['effects', 'جلوه‌های صحنه'],
  ['lighting', 'نورپردازی'],
  ['layout', 'چیدمان'],
  ['elements', 'عناصر دکور'],
  ['materials', 'مواد و مصالح'],
  ['colors', 'رنگ‌ها'],
  ['operationalCapacity', 'ظرفیت بهره‌برداری'],
] as const;

type AIClient = { run: (model: string, input: Record<string, unknown>) => Promise<any> };

function getAI() {
  if (false as boolean) {
  try {
    const env = getCloudflareContext().env as Record<string, unknown>;
    const ai = env.AI as AIClient | undefined;
    if (ai && typeof ai.run === 'function') return { kind: 'binding' as const, ai };
  } catch { /* Non-Cloudflare runtime */ }
  const proxyUrl = String(process.env.AI_PROXY_URL || '').trim();
  const proxyKey = String(process.env.AI_PROXY_KEY || '').trim();
  if (proxyUrl && proxyKey) return { kind: 'proxy' as const, url: proxyUrl, key: proxyKey };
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

export async function POST(request: NextRequest) {
  const user = await requireUser(request);
  if (!user) return NextResponse.json({ error: 'برای تحلیل برنامه ابتدا وارد شوید.' }, { status: 401 });
  if (!user.isSuperAdmin && user.role !== 'manager' && user.role !== 'admin') {
    return NextResponse.json({ error: 'تحلیل هوشمند برنامه فقط در اختیار مدیر و ادمین است.' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const current = body?.current && typeof body.current === 'object' ? body.current : {};
    const hasDecorImage = current.hasDecorImage === true;
    const sourceInfo = body?.sourceInfo && typeof body.sourceInfo === 'object' ? body.sourceInfo : {};
    const rawSources = Array.isArray(sourceInfo?.research?.sources) ? sourceInfo.research.sources : [];
    const isImageSourceUrl = (value: unknown) => {
      try {
        const pathname = new URL(String(value || '')).pathname;
        return /\.(?:jpe?g|png|webp|gif|avif|bmp|svg)$/i.test(pathname) ||
          /\/(?:image|images|poster|posters|cover|covers)\//i.test(pathname);
      } catch { return false; }
    };
    const researchSources = rawSources.slice(0, 8).map((source: any) => ({
      type: safeText(source?.type, 80),
      title: safeText(source?.title, 240),
      url: safeText(source?.url, 1000),
      text: safeText(source?.text, 1200),
    })).filter((source: any) => !isImageSourceUrl(source.url) && source.text.length > 40);
    const rawFacts = sourceInfo?.facts && typeof sourceInfo.facts === 'object' ? sourceInfo.facts : {};
    const researchFacts: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawFacts).slice(0, 18)) {
      const cleanKey = safeText(key, 80);
      const cleanValue = safeText(value, 700);
      if (cleanKey && cleanValue) researchFacts[cleanKey] = cleanValue;
    }
    const researchContext = {
      title: safeText(sourceInfo?.title, 240),
      url: safeText(sourceInfo?.url, 1000),
      facts: researchFacts,
      sources: researchSources,
    };
    const hasResearchContext = Object.keys(researchFacts).length > 0 ||
      researchSources.some((source: any) => source.text.length > 40);
    const availableFields = FIELDS.filter(([key]) => key !== 'operationalCapacity');
    const hasCurrentData = availableFields.some(([key]) => safeText(current[key], 1600));
    if (!hasCurrentData && !hasResearchContext) {
      return NextResponse.json({ error: 'برای تحلیل، اطلاعات متنی برنامه یا منبع معتبر IMDb/ویکی‌پدیا لازم است؛ لینک عکس یا کاور به‌تنهایی اطلاعات ساختار برنامه را ثابت نمی‌کند.' }, { status: 422 });
    }
    const currentFields = Object.fromEntries(availableFields.map(([key, label]) => [
      key, { label, value: safeText(current[key], 1600) },
    ]));
    const ai = getAI();
    if (!ai) return NextResponse.json({
      error: 'اتصال Cloudflare Workers AI در این محیط تنظیم نشده است.',
      code: 'AI_PROVIDER_NOT_CONFIGURED',
    }, { status: 503 });

    const system = [
      'تو سرپرست ارزیابی محتوایی و تولید برنامه‌های تلویزیونی در سامانه تخصصی بانک رسانه هستی.',
      'وظیفه تو ارزیابی خودِ برنامه به‌عنوان یک محصول تلویزیونی است؛ نه تصحیح ادبی متن فرم. از داده‌های ورودی یک تصویر کارشناسی منسجم بساز و رابطه میان هویت، قالب، محتوا، ژانر، شبکه و طراحی صحنه را بررسی کن.',
      'از فیلدهای فرم و بسته منابع پژوهش ارسالی استفاده کن. هیچ واقعیت بیرونی، مخاطب هدف، زمان‌بندی، بودجه، عوامل، تعداد قسمت، بخش ثابت، شیوه تولید یا ویژگی فنی را حدس نزن. استنباط تحلیلی مجاز است، اما باید روشن باشد که استنباط است و از داده‌های مشخص پشتیبانی شود.',
      'بسته منابع پژوهش می‌تواند شامل مشخصات ساختاریافته IMDb، ویکی‌پدیا و صفحات معتبر برنامه باشد. فقط گزاره‌های صریح و مرتبط با همان برنامه را شاهد بگیر؛ اگر منبعی صرفاً عنوان یا پوستر است، از آن برای ساختن فرمت، بخش‌ها یا روند اجرای برنامه استفاده نکن.',
      'نشانی تصویر، پوستر یا کاور منبع معتبر برای تحلیل ساختار برنامه نیست. تصویر به‌صورت بصری در اختیار تو قرار نگرفته و نباید از URL، نام فایل یا وجود تصویر، محتوای برنامه یا دکور را حدس بزنی.',
      'اگر یک یا چند فیلد متنی دکور پر است، همان مقدارها را از نظر کفایت و شواهد بررسی کن. اگر فقط تصویر در گالری دکور وجود دارد، این فقط وجود فایل را ثابت می‌کند؛ چون خود تصویر در این درخواست به‌صورت بصری در اختیار تو نیست، درباره رنگ، چیدمان، مصالح، عناصر یا ظرفیت از روی آن حدس نزن.',
      'ابتدا هویت برنامه را در چند جمله تعریف کن: این برنامه بر اساس شواهد موجود چه نوع محصول تلویزیونی است، چه ویژگی متمایزی دارد و چه چیزی هنوز برای شناخت دقیق آن روشن نیست.',
      'قالب/فرمت برنامه را جداگانه ارزیابی کن: آیا قالب ثبت‌شده با توضیحات، خلاصه و دسته‌بندی هم‌خوان است؟ آیا ساختار قابل تکرار برنامه از اطلاعات موجود فهمیده می‌شود؟ اگر بخش‌ها یا سازوکار اجرا ثبت نشده‌اند، آن‌ها را اختراع نکن.',
      'انسجام بین فیلدهای محتوایی را بررسی کن: هم‌خوانی نام، توضیحات، دسته‌بندی، منبع پخش و کشور. فیلد summary خلاصهٔ محتوایی برنامه است و decorSummary خلاصهٔ دکور؛ این دو را با هم اشتباه نگیر و هرکدام را فقط با شاهد مربوط به همان فیلد ارزیابی کن. تناقض‌ها را دقیق نام ببر و از ایرادگیری صوری پرهیز کن.',
      'ارزیابی تولید و دکور فقط وقتی مجاز است که اطلاعات سبک، چیدمان، عناصر، مصالح، رنگ‌ها یا ظرفیت وجود داشته باشد. رابطه زیبایی‌شناسی، کارکرد، هویت برنامه و امکان بهره‌برداری را تحلیل کن؛ درباره ایمنی، هزینه یا امکان فنی بدون داده حکم قطعی نده.',
      'برای هر فیلد قابل ارزیابی، یک تحلیل اختصاصی بده که شامل نقش آن در هویت برنامه، ارتباطش با حداقل یک فیلد مرتبط، نقاط قوت، ایراد/ابهام واقعی و پیشنهاد دقیق باشد. متن فیلد را صرفاً بازنویسی نکن.',
      'پیشنهادها را اولویت‌بندی کن: فقط مهم‌ترین ۳ تا ۵ اقدام که با داده‌های موجود توجیه می‌شوند. هر پیشنهاد باید بگوید چه چیزی بهتر شود و چرا؛ پیشنهاد کلی و تکراری نده.',
      'فیلد خالی را فقط وقتی در fieldReviews بیاور که منبع مستقل و مرتبط، مقدار مشخص و قابل اعمال آن را پشتیبانی کند؛ در این حالت پیشنهاد را با شاهد و نشانی منبع ثبت کن. اگر شاهد کافی نیست، آن فیلد را حذف کن. فیلدهای خالی را با حدس یا پیشنهادهای کلی پر نکن.',
      'برای کشور مبدأ، شبکه/منبع پخش، مصالح، نورپردازی، اندازه استودیو، حضور تماشاگر و عناصر صحنه هیچ داده تازه‌ای نساز؛ فقط از شاهد صریح همان برنامه استفاده کن. ظرفیت بهره‌برداری خارج از دامنه پیشنهادهای هوش مصنوعی و فقط در اختیار مدیر است. خلاصهٔ محتوایی برنامه و خلاصهٔ دکور دو فیلد مستقل‌اند.',
      'خروجی فقط JSON معتبر و فارسی روان باشد. کلیدها دقیقاً مطابق قالب باشند. confidence فقط یکی از high, medium, low باشد. strengths و issues آرایه کوتاه و مشخص باشند. suggestions فقط برای اصلاحی باشد که با شواهد موجود قابل اعمال است؛ در غیر این صورت رشته خالی.',
      'قالب: {"overview":"جمع‌بندی ارزیابی کلی","identityAssessment":"هویت و تمایز برنامه","formatAssessment":"ارزیابی فرمت و ساختار برنامه","coherenceAssessment":"انسجام و تناقض‌های میان اطلاعات","productionAssessment":"ارزیابی دکور و امکان بهره‌برداری؛ اگر داده کافی نیست رشته خالی","fieldReviews":[{"field":"format","analysis":"...","strengths":["..."],"issues":["..."],"confidence":"medium","suggestion":""}],"recommendations":["اقدام اول و دلیل آن","اقدام دوم و دلیل آن"],"warnings":["..."]}.',
      'تمام متن‌ها فقط فارسی باشند؛ از نویسه چینی، ژاپنی، انگلیسی غیرضروری، کلی‌گویی و ساختن اطلاعات خودداری کن. اگر یک بخش شواهد کافی ندارد، آن را رشته خالی یا آرایه خالی برگردان.',
    ].join('\n');

    const input = {
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: 'اطلاعات ثبت‌شده برنامه:\n' + JSON.stringify(currentFields) + '\nبسته منابع پژوهش (فقط شواهد متنی و فراداده):\n' + JSON.stringify(researchContext) + '\nوجود تصویر در گالری دکور: ' + (hasDecorImage ? 'بله' : 'خیر') + '\nتوجه: وجود تصویر یا لینک کاور به‌تنهایی محتوای بصری یا ساختار برنامه را ثابت نمی‌کند. اگر منبع صریحی درباره فرمت و روند اجرا وجود ندارد، این کمبود را اعلام کن و چیزی نساز.\nبر اساس فیلدها و شواهد قابل اتکا، خود برنامه را تحلیل کن.' },
      ],
      temperature: 0.15,
      max_tokens: 3500,
    };
    let result: any;
    if (ai.kind === 'binding') {
      result = await ai.ai.run(TEXT_MODEL, input);
    } else if (ai.kind === 'proxy') {
      const response = await fetch(ai.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Image-Fetch-Key': ai.key },
        body: JSON.stringify(input),
        cache: 'no-store',
        signal: AbortSignal.timeout(90_000),
      });
      if (response.status === 402 || response.status === 429) throw new Error('AI_QUOTA_EXCEEDED');
      if (!response.ok) throw new Error('AI_HTTP_' + response.status);
      result = await response.json();
    } else {
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(ai.accountId)}/ai/run/${TEXT_MODEL.split('/').map(encodeURIComponent).join('/')}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + ai.apiToken, 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        cache: 'no-store',
        signal: AbortSignal.timeout(90_000),
      });
      if (response.status === 429) return NextResponse.json({ error: 'سهمیه هوش مصنوعی در دسترس نیست یا به پایان رسیده است.', code: 'AI_QUOTA_EXCEEDED' }, { status: 429 });
      if (!response.ok) throw new Error('AI_HTTP_' + response.status);
      const payload = await response.json() as any;
      if (payload.success === false) throw new Error('AI_REQUEST_FAILED');
      result = payload.result;
    }

    const parsed = parseResponse(result);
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
    const warnings = Array.isArray(parsed?.warnings)
      ? parsed.warnings.map((v: unknown) => safeText(v, 400)).filter(Boolean).slice(0, 8) : [];
    const outputText = [overview, identityAssessment, formatAssessment, coherenceAssessment, productionAssessment,
      ...fieldReviews.flatMap((item: any) => [item.analysis, ...item.strengths, ...item.issues, item.suggestion]),
      ...recommendations, ...warnings].filter(Boolean).join(' ');
    if (/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/.test(outputText)) {
      throw new Error('AI_NON_PERSIAN_OUTPUT');
    }
    if (fieldReviews.length === 0 && !overview && !identityAssessment && !formatAssessment && !coherenceAssessment && !productionAssessment && recommendations.length === 0) {
      return NextResponse.json({ error: 'مدل نتوانست از اطلاعات فعلی تحلیل مستدل و قابل استفاده‌ای ارائه کند؛ اطلاعات برنامه تغییر نکرد.' }, { status: 422 });
    }
    const suggestions = Object.fromEntries(fieldReviews.filter(item => item.suggestion).map(item => [item.field, item.suggestion]));
    return NextResponse.json({
      analysisAvailable: true,
      provider: ai.kind === 'proxy' ? 'deepseek' : 'cloudflare-workers-ai',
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
    return NextResponse.json({
      error: /quota|429/i.test(message)
        ? 'سهمیه هوش مصنوعی در دسترس نیست یا به پایان رسیده است.'
        : 'تحلیل متنی برنامه انجام نشد. تنظیمات اتصال هوش مصنوعی یا پاسخ مدل را بررسی کنید.',
      code: 'AI_ANALYSIS_FAILED',
    }, { status: /quota|429/i.test(message) ? 429 : 502 });
  }
  }
  // Deprecated: this local route has no image-grounded decor workflow and can inspect programme metadata.
  return NextResponse.json({ error: 'تحلیل دکور فقط از مسیر سرور مرکزی و مدل بینایی پیکربندی‌شده انجام می‌شود.' }, { status: 410 });
}
