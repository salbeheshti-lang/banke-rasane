import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/server-auth';
import { getCloudflareContext } from '@opennextjs/cloudflare';

export const runtime = 'nodejs';

const TEXT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const FIELDS = [
  ['name', 'نام برنامه'],
  ['descriptionFa', 'توضیحات فارسی'],
  ['summary', 'خلاصه'],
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

export async function POST(request: NextRequest) {
  const user = await requireUser(request);
  if (!user) return NextResponse.json({ error: 'برای تحلیل برنامه ابتدا وارد شوید.' }, { status: 401 });
  if (!user.isSuperAdmin && user.role !== 'manager' && user.role !== 'admin') {
    return NextResponse.json({ error: 'تحلیل هوشمند برنامه فقط در اختیار مدیر و ادمین است.' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const current = body?.current && typeof body.current === 'object' ? body.current : {};
    const availableFields = FIELDS.filter(([key]) => safeText(current[key], 1600));
    if (availableFields.length === 0) {
      return NextResponse.json({ error: 'برای تحلیل، ابتدا اطلاعات قابل استناد برنامه را در فرم وارد یا از لینک دریافت کنید.' }, { status: 422 });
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
      'تو کارشناس ارشد تحلیل و ارزیابی برنامه‌های تلویزیونی برای سامانه بانک رسانه هستی.',
      'موضوع تحلیل، خودِ برنامه به‌عنوان یک محصول تلویزیونی است؛ نه صرفاً کیفیت نگارش فیلدها. با این حال تنها مجاز به استفاده از اطلاعات ثبت‌شده در ورودی هستی و حق نداری واقعیت بیرونی یا جزئیات تولید را جعل کنی.',
      'فقط فیلدهایی را تحلیل کن که در ورودی مقدار واقعی دارند و با داده‌های موجود می‌توان درباره آن‌ها ارزیابی مشخص و مستدل ارائه کرد. فیلد خالی یا فیلدی را که واقعاً قابل ارزیابی نیست اصلاً در fieldReviews نیاور؛ برای آن متن جایگزین، پیام کمبود یا خروجی صوری نساز.',
      'برای هر فیلد قابل تحلیل، تحلیل اختصاصی و کاربردی بده: نقش آن ویژگی در هویت و ساختار برنامه، سازگاری آن با سایر فیلدهای موجود، نقاط قوت، تناقض‌ها یا ضعف‌های قابل مشاهده و پیشنهاد کارشناسی مستند.',
      'تحلیل باید از کنار هم گذاشتن داده‌ها و رابطه میان آن‌ها نتیجه بگیرد؛ متن موجود را بازنویسی نکن. اگر داده‌ای برای داوری کافی نیست، دقیقاً مشخص کن چه چیزی معلوم نیست و از حدس خودداری کن.',
      'اگر داده‌های موجود برای تحلیل مستقل یک فیلد کافی نیست، آن فیلد را کاملاً حذف کن؛ از ساختن بخش خالی یا تکرار عبارت‌های کلی خودداری کن.',
      'برای کشور، شبکه/منبع پخش، جنس مصالح و ظرفیت بهره‌برداری هیچ واقعیت تازه‌ای نساز. فقط مقدار ثبت‌شده و سازگاری آن با سایر اطلاعات را بررسی کن.',
      'پیشنهادها باید از داده‌های موجود پشتیبانی شوند و به‌صورت متن پیشنهادی برای همان فیلد باشند. اگر شواهد کافی وجود ندارد suggestion را رشته خالی بگذار.',
      'برای هر فیلد confidence را یکی از high, medium, low, not_assessable قرار بده. strengths و issues آرایه‌ای از نکات مشخص باشند.',
      'خروجی فقط JSON معتبر و با متن فارسی روان باشد. fieldReviews فقط شامل فیلدهای واقعاً تحلیل‌شده از میان کلیدهای name, descriptionFa, summary, category, source, country, style, layout, elements, materials, colors, operationalCapacity باشد؛ لازم نیست همه کلیدها حضور داشته باشند.',
      'قالب: {"overview":"جمع‌بندی کارشناسی اختصاصی برنامه","fieldReviews":[{"field":"name","analysis":"...","strengths":["..."],"issues":["..."],"confidence":"high","suggestion":""}],"warnings":["..."]}.',
      'از کلی‌گویی مانند «اطلاعات خوب است» یا «نیاز به بررسی بیشتر دارد» بدون توضیح مشخص پرهیز کن. اگر تحلیل معناداری ممکن نیست، آن فیلد را حذف کن. تمام متن‌های توضیحی را فقط به فارسی بنویس و هیچ نویسه چینی یا ژاپنی به کار نبر.',
    ].join('\n');

    const input = {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: 'اطلاعات ثبت‌شده برنامه:\n' + JSON.stringify(currentFields) + '\nبر اساس همین داده‌ها، خود برنامه را تحلیل کن.' },
      ],
      temperature: 0.2,
      max_tokens: 6500,
    };
    let result: any;
    if (ai.kind === 'binding') {
      result = await ai.ai.run(TEXT_MODEL, input);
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
        strengths: Array.isArray(review.strengths) ? review.strengths.map((v: unknown) => safeText(v, 300)).filter(Boolean).slice(0, 5) : [],
        issues: Array.isArray(review.issues) ? review.issues.map((v: unknown) => safeText(v, 300)).filter(Boolean).slice(0, 5) : [],
        confidence, suggestion,
      }];
    });
    const outputText = [parsed?.overview, ...fieldReviews.flatMap((item: any) => [item.analysis, ...item.strengths, ...item.issues, item.suggestion]), ...(Array.isArray(parsed?.warnings) ? parsed.warnings : [])]
      .filter((value): value is string => typeof value === 'string').join(' ');
    if (/[\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF]/.test(outputText)) {
      throw new Error('AI_NON_PERSIAN_OUTPUT');
    }
    if (fieldReviews.length === 0) {
      return NextResponse.json({ error: 'مدل نتوانست از اطلاعات فعلی تحلیل مستدل و قابل استفاده‌ای ارائه کند؛ اطلاعات برنامه تغییر نکرد.' }, { status: 422 });
    }
    const suggestions = Object.fromEntries(fieldReviews.filter(item => item.suggestion).map(item => [item.field, item.suggestion]));
    return NextResponse.json({
      analysisAvailable: true,
      provider: 'cloudflare-workers-ai',
      model: TEXT_MODEL,
      overview: safeText(parsed?.overview, 2200),
      fieldReviews,
      suggestions,
      warnings: Array.isArray(parsed?.warnings) ? parsed.warnings.map((v: unknown) => safeText(v, 400)).filter(Boolean).slice(0, 10) : [],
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
