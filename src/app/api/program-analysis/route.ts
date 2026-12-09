import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/server-auth';
import { getCloudflareContext } from '@opennextjs/cloudflare';

export const runtime = 'nodejs';

const VISION_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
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
const VISUAL_FIELDS = new Set(['style', 'layout', 'elements', 'colors']);

type AIClient = { run: (model: string, input: Record<string, unknown>) => Promise<any> };

function getAI() {
  try {
    const env = getCloudflareContext().env as Record<string, unknown>;
    const ai = env.AI as AIClient | undefined;
    if (ai && typeof ai.run === 'function') return { kind: 'binding' as const, ai };
  } catch { /* Render runtime */ }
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
  return JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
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
    const images = Array.isArray(body?.images) ? body.images.slice(0, 4) : [];
    const validImages = images.filter((item: any) =>
      item && typeof item.dataUrl === 'string' &&
      /^data:image\/(?:jpeg|jpg|png|webp);base64,/i.test(item.dataUrl) &&
      item.dataUrl.length <= 2_000_000
    );
    if (!validImages.length) {
      return NextResponse.json({ error: 'برای تحلیل تصویری، دست‌کم یک تصویر معتبر از دکور یا برنامه اضافه کنید.' }, { status: 400 });
    }
    const totalBytes = validImages.reduce((sum: number, item: any) => sum + item.dataUrl.length, 0);
    if (totalBytes > 6_000_000) {
      return NextResponse.json({ error: 'حجم تصاویر برای تحلیل زیاد است؛ تعداد یا اندازه تصاویر را کاهش دهید.' }, { status: 413 });
    }

    const ai = getAI();
    if (!ai) return NextResponse.json({ error: 'اتصال Cloudflare Workers AI در این محیط تنظیم نشده است.', code: 'AI_PROVIDER_NOT_CONFIGURED' }, { status: 503 });

    const currentFields = Object.fromEntries(FIELDS.map(([key, label]) => [key, { label, value: safeText(current[key], 1200) }]));
    const imageList = validImages.map((item: any, index: number) => ({
      index: index + 1,
      kind: item.kind === 'decor' ? 'تصویر دکور و استودیو' : 'تصویر معرفی یا پوستر برنامه',
      dataUrl: item.dataUrl,
    }));
    const system = [
      'تو کارشناس تحلیل بصری و محتوایی برنامه‌های تلویزیونی برای سامانه بانک رسانه هستی.',
      'خود برنامه را با توجه به اطلاعات ثبت‌شده و تصاویر واقعی ارائه‌شده تحلیل کن؛ متن فیلدها را صرفاً بازنویسی نکن.',
      'هر ۱۲ فیلد را جداگانه بررسی کن. برای هر فیلد: analysis (تحلیل کارشناسی مشخص و غیرکلیشه‌ای)، strengths (نقاط قوت)، issues (ایراد یا کمبود)، confidence (high|medium|low|not_assessable)، visualEvidence (شماره تصویرهای مرتبط) و suggestion (پیشنهاد اصلاحی فقط در صورت داشتن مبنای کافی) بده.',
      'از تصویر فقط ویژگی‌های قابل مشاهده را گزارش کن: رنگ غالب قابل مشاهده، چیدمان و اجزای صحنه، سبک بصری و روابط فضایی. از پوستر یا تصویر تبلیغاتی، دکور واقعی استودیو را نتیجه‌گیری نکن.',
      'جنس واقعی مصالح، ابعاد، تعداد عوامل، ظرفیت بهره‌برداری، کشور، شبکه پخش، محتوای قسمت‌ها و جزئیات پشت صحنه را از تصویر حدس نزن. اگر قابل اثبات نیست، صریحاً «از ورودی فعلی قابل تشخیص نیست» بنویس.',
      'برای توضیحات، خلاصه و دسته‌بندی، صرفاً میزان روشنی و سازگاری اطلاعات موجود با نام و سایر فیلدها را تحلیل کن؛ محتوای برنامه را از روی پوستر جعل نکن.',
      'در suggestion فقط متن پیشنهادی قابل استفاده در فرم را قرار بده؛ پیشنهاد برای فیلدهای مواد و مصالح یا ظرفیت فقط در صورت وجود مدرک صریح مجاز است. پیشنهادهای بصری فقط می‌توانند بر مشاهده مستقیم تصویر تکیه کنند.',
      'تحلیل باید دقیق، اختصاصی، فارسی روان و همراه با جزئیات قابل مشاهده باشد. از عبارت‌های کلی مثل «خوب است»، «نیاز به اطلاعات بیشتر دارد» یا تکرار متن فعلی پرهیز کن.',
      'فقط JSON معتبر برگردان: {"overview":"جمع‌بندی اختصاصی برنامه","fieldReviews":[{"field":"style","analysis":"...","strengths":["..."],"issues":["..."],"confidence":"high|medium|low|not_assessable","visualEvidence":[1],"suggestion":""}],"warnings":["..."]}. دقیقاً ۱۲ fieldReviews با کلیدهای name, descriptionFa, summary, category, source, country, style, layout, elements, materials, colors, operationalCapacity برگردان.',
    ].join('\n');

    const content: any[] = [
      { type: 'text', text: 'اطلاعات فعلی برنامه:\n' + JSON.stringify(currentFields) + '\nتصاویر زیر را با توجه به نوع هر تصویر تحلیل کن. هر تصویر باید با شماره خودش در visualEvidence ذکر شود.' },
      ...imageList.map((item: any) => ({ type: 'text', text: 'تصویر ' + item.index + ' — ' + item.kind })),
      ...imageList.map((item: any) => ({ type: 'image_url', image_url: { url: item.dataUrl } })),
    ];
    const messages = [
      { role: 'system', content: system },
      { role: 'user', content },
    ];
    const input = { messages, temperature: 0.15, max_tokens: 6500 };
    let result: any;
    if (ai.kind === 'binding') {
      result = await ai.ai.run(VISION_MODEL, input);
    } else {
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(ai.accountId)}/ai/run/${VISION_MODEL.split('/').map(encodeURIComponent).join('/')}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + ai.apiToken, 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        cache: 'no-store',
        signal: AbortSignal.timeout(90_000),
      });
      if (response.status === 429) return NextResponse.json({ error: 'سهمیه رایگان روزانه هوش مصنوعی به پایان رسیده است.', code: 'AI_QUOTA_EXCEEDED' }, { status: 429 });
      if (!response.ok) throw new Error('AI_HTTP_' + response.status);
      const payload = await response.json() as any;
      if (payload.success === false) throw new Error('AI_REQUEST_FAILED');
      result = payload.result;
    }
    const parsed = parseResponse(result);
    const rawReviews = Array.isArray(parsed?.fieldReviews) ? parsed.fieldReviews : [];
    const reviewMap = new Map(rawReviews.filter((item: any) => item && FIELDS.some(([key]) => key === item.field)).map((item: any) => [item.field, item]));
    const fieldReviews = FIELDS.map(([field, label]) => {
      const review: any = reviewMap.get(field);
      if (!review) return {
        field, label, analysis: 'برای این فیلد تحلیل معتبر تولید نشد.',
        strengths: [], issues: ['تحلیل این فیلد ناقص است.'], confidence: 'not_assessable',
        visualEvidence: [], suggestion: '',
      };
      const confidence = ['high', 'medium', 'low', 'not_assessable'].includes(review.confidence) ? review.confidence : 'low';
      const visualEvidence = Array.isArray(review.visualEvidence)
        ? review.visualEvidence.filter((n: any) => Number.isInteger(n) && n >= 1 && n <= imageList.length).slice(0, 4)
        : [];
      let suggestion = safeText(review.suggestion, 1800);
      if (!VISUAL_FIELDS.has(field) || confidence === 'low' || confidence === 'not_assessable') suggestion = '';
      if (['materials', 'operationalCapacity', 'country', 'source'].includes(field)) suggestion = '';
      return {
        field, label,
        analysis: safeText(review.analysis, 1800) || 'تحلیل مشخصی ارائه نشد.',
        strengths: Array.isArray(review.strengths) ? review.strengths.map((v: unknown) => safeText(v, 300)).filter(Boolean).slice(0, 5) : [],
        issues: Array.isArray(review.issues) ? review.issues.map((v: unknown) => safeText(v, 300)).filter(Boolean).slice(0, 5) : [],
        confidence, visualEvidence, suggestion,
      };
    });
    const suggestions = Object.fromEntries(fieldReviews.filter(item => item.suggestion).map(item => [item.field, item.suggestion]));
    return NextResponse.json({
      analysisAvailable: true,
      provider: 'cloudflare-workers-ai',
      model: VISION_MODEL,
      overview: safeText(parsed?.overview, 2200),
      fieldReviews,
      suggestions,
      warnings: Array.isArray(parsed?.warnings) ? parsed.warnings.map((v: unknown) => safeText(v, 400)).filter(Boolean).slice(0, 10) : [],
      note: 'این خروجی تحلیل کمکی است. موارد غیرقابل مشاهده یا اثبات‌نشده عمداً به پیشنهاد قابل ثبت تبدیل نشده‌اند؛ هیچ فیلدی خودکار تغییر نکرده است.',
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    console.error('[program-analysis] failed', message);
    return NextResponse.json({
      error: /quota|429/i.test(message)
        ? 'سهمیه هوش مصنوعی در دسترس نیست یا به پایان رسیده است.'
        : 'تحلیل تصویری انجام نشد. ممکن است مدل بینایی هنوز در حساب Cloudflare فعال یا مجوز آن پذیرفته نشده باشد.',
      code: 'AI_ANALYSIS_FAILED',
    }, { status: /quota|429/i.test(message) ? 429 : 502 });
  }
}
