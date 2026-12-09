import { NextRequest, NextResponse } from 'next/server';
import { gatePermissionAny } from '@/lib/server-auth';
import { fixZwnj } from '@/lib/persian-text';
import { getCloudflareContext } from '@opennextjs/cloudflare';

export const runtime = 'nodejs';

const ALLOWED_FIELDS = [
  'name', 'descriptionFa', 'summary', 'category', 'source', 'country',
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
  style: 'سبک دکور',
  layout: 'چیدمان',
  elements: 'عناصر دکور',
  materials: 'مواد و مصالح',
  colors: 'رنگ‌ها',
  operationalCapacity: 'ظرفیت بهره‌برداری',
};

const cleanText = (value: unknown, maxLength = 2000) =>
  typeof value === 'string' ? fixZwnj(value.trim()).slice(0, maxLength) : '';

function getModelConfiguration() {
  // OpenNext exposes Worker secrets through Cloudflare's request context;
  // process.env remains the supported path on Render and Node deployments.
  let workerSecret = '';
  try {
    const context = getCloudflareContext();
    workerSecret = String((context.env as Record<string, unknown>).DEEPSEEK_API_KEY || '').trim();
  } catch {
    // Outside Cloudflare (local Next.js / Render), use process.env below.
  }
  // DeepSeek is the default smart-assistant provider. The generic
  // BANKRESANEH_AI_* variables remain available for a future provider swap.
  const deepSeekApiKey = String(process.env.DEEPSEEK_API_KEY || workerSecret || '').trim();
  const baseUrl = String(
    process.env.BANKRESANEH_AI_BASE_URL ||
    (deepSeekApiKey ? 'https://api.deepseek.com' : '')
  ).trim().replace(/\/+$/, '');
  const apiKey = String(process.env.BANKRESANEH_AI_API_KEY || deepSeekApiKey).trim();
  const model = String(
    process.env.BANKRESANEH_AI_MODEL ||
    (deepSeekApiKey && baseUrl === 'https://api.deepseek.com' ? 'deepseek-flash' : '')
  ).trim();
  if (!baseUrl || !apiKey || !model) return null;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  } catch {
    return null;
  }
  return { baseUrl, apiKey, model };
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

async function requestModelJson(config: ReturnType<typeof getModelConfiguration>, messages: Array<{ role: 'system' | 'user'; content: string }>) {
  if (!config) throw new Error('AI_PROVIDER_NOT_CONFIGURED');
  const isDeepSeek = new URL(config.baseUrl).hostname === 'api.deepseek.com';
  const requestBody: Record<string, unknown> = {
    model: config.model,
    messages,
    temperature: 0.1,
    max_tokens: 12000,
  };
  if (isDeepSeek) {
    requestBody.response_format = { type: 'json_object' };
    requestBody.thinking = { type: 'disabled' };
  }
  const response = await fetch(config.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + config.apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(60_000),
    cache: 'no-store',
  });
  if (!response.ok) {
    console.error('[smart-assistant] provider returned HTTP', response.status);
    throw new Error('AI_PROVIDER_HTTP_' + response.status);
  }
  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  return {
    parsed: parseModelJsonContent(payload.choices?.[0]?.message?.content),
    provider: isDeepSeek ? 'deepseek' : 'openai-compatible',
    model: config.model,
  };
}

export async function POST(request: NextRequest) {
  const gate = await gatePermissionAny(request, 'add_shows', 'edit_shows');
  if (!gate.ok) {
    return NextResponse.json(
      { error: gate.reason === 'unauthenticated' ? 'احراز هویت لازم است' : 'برای بررسی هوشمند اطلاعات مجوز افزودن یا ویرایش برنامه لازم است' },
      { status: gate.status },
    );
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
      'تمام ۱۲ فیلد زیر باید در fieldReviews ارزیابی شوند: name, descriptionFa, summary, category, source, country, style, layout, elements, materials, colors, operationalCapacity.',
      'وجود متن در یک فیلد به‌تنهایی به معنی کافی یا درست بودن آن نیست. توضیحات را از نظر معرفی دقیق ماهیت برنامه، موضوع، قالب، شیوه اجرا و تمایز آن از برنامه‌های مشابه ارزیابی کن؛ اگر متن کلی، تبلیغاتی، تکراری، مبهم، بسیار کوتاه یا ناسازگار است، با شواهد کافی پیشنهاد اصلاح بده.',
      'برای سبک، چیدمان، عناصر دکور، مواد، رنگ‌ها و ظرفیت بهره‌برداری نیز وجود مقدار را کافی تلقی نکن؛ میزان مشخص‌بودن و سازگاری آن با شواهد را بررسی کن.',
      'اگر فیلد خالی است و شواهد معتبر برای تکمیل آن وجود دارد، status را needs_update قرار بده و پیشنهاد مستند بده. اگر خالی است و مدرک کافی نیست، missing قرار بده. اگر فیلد پر است اما شواهد مستقل برای تأیید آن وجود ندارد، unverified قرار بده؛ هرگز صرفاً به دلیل وجود متن، آن را adequate اعلام نکن.',
      'فقط وقتی status=adequate مجاز است که مقدار فعلی روشن و کافی باشد و شواهد موجود آن را نقض نکنند. اگر شواهد برای قضاوت کافی نیست، unverified را انتخاب کن، نه adequate.',
      'اگر داده‌ها ناقص یا متناقض‌اند، دقیقاً توضیح بده چه چیزی نامعلوم یا متناقض است. هیچ سال، شبکه، کشور، عامل، تعداد قسمت، ظرفیت یا مشخصه‌ای را حدس نزن.',
      'بسته پژوهش خارجی ممکن است شامل رکورد ساختاریافته TVmaze، ویکی‌پدیا، ویکی‌داده و نتایج جست‌وجوی بین‌المللی باشد؛ منابع صداوسیما و رسانه‌ها یا پخش‌کننده‌های داخلی خارج از دامنه پژوهش‌اند. خلاصه جست‌وجو را متن کامل صفحه یا تأیید مستقل معرفی نکن و فقط منابع واقعاً موجود در ورودی را ذکر کن.',
      'داده کامل و سازگار فعلی را حفظ کن، اما صرف وجود متن به معنای کفایت نیست. برای هر پیشنهاد، نشانی دقیق منبع را در evidence ثبت کن؛ evidence باید به منبع واقعی موجود در sourceInfo.research.sources یا داده ساختاریافته sourceInfo اشاره کند و توضیح دهد کدام گزاره را پشتیبانی می‌کند. اگر مدرک کافی نیست، پیشنهاد نساز و فیلد را unverified یا missing ثبت کن.',
      'توضیحات فعلی را فقط وقتی keep کن که واقعاً دقیق، کافی و بدون تناقض باشند. لینک عکس یا پوستر به‌تنهایی دلیل بازنویسی توضیحات نیست، اما مانع ارزیابی سایر فیلدها هم نیست.',
      'پیشنهادها باید فارسی روان، بی‌طرف، دقیق و با نیم‌فاصله درست باشند. نام اصلی برنامه را بی‌دلیل ترجمه نکن.',
      'فقط JSON معتبر و بدون markdown برگردان. ساختار: {"fieldReviews":[{"field":"descriptionFa","status":"adequate|needs_update|unverified|missing","reason":"توضیح فارسی","suggestion":"متن پیشنهادی اختیاری"}],"descriptionDecision":"keep|revise|insufficient_evidence","descriptionReason":"توضیح فارسی","suggestions":{"descriptionFa":"..."},"warnings":[],"missing":[],"evidence":[{"field":"","source":"","note":""}]}.',
      'fieldReviews باید دقیقاً برای هر ۱۲ فیلد یک مورد داشته باشد. در suggestions فقط فیلدهای قابل اصلاح را بیاور. اگر برای فیلدی suggestion می‌دهی، status آن باید needs_update باشد و همان پیشنهاد در suggestions نیز قرار گیرد.',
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
    const researchSources = Array.isArray(sourceInfo?.research?.sources) ? sourceInfo.research.sources : [];
    for (const source of researchSources) {
      const url = normalizeEvidenceUrl(source?.url);
      if (url) allowedEvidenceUrls.add(url);
    }
    for (const key of ['imdbUrl', 'wikipediaUrl', 'url', 'sourceUrl']) {
      const url = normalizeEvidenceUrl(sourceInfo?.[key]);
      if (url) allowedEvidenceUrls.add(url);
    }
    const evidence = Array.isArray(parsed?.evidence)
      ? parsed.evidence.filter((value: any) =>
          value && ALLOWED_FIELDS.includes(value.field) &&
          typeof value.note === 'string' &&
          allowedEvidenceUrls.has(normalizeEvidenceUrl(value.source)))
        .slice(0, 20).map((value: any) => ({
          field: value.field as FieldKey,
          source: normalizeEvidenceUrl(value.source),
          note: cleanText(value.note, 500),
        }))
      : [];
    const evidenceFields = new Set(evidence.map((item) => item.field));

    const suggestions: Record<string, string> = {};
    for (const field of ALLOWED_FIELDS) {
      const review = reviewMap.get(field);
      const value = cleanText(rawSuggestions[field], field === 'descriptionFa' ? 5000 : 2000);
      if (review?.status === 'needs_update' && value && evidenceFields.has(field)) {
        suggestions[field] = value;
      }
    }

    const fieldReviews = ALLOWED_FIELDS.map((field) => {
      const review = reviewMap.get(field);
      if (!review) {
        return {
          field,
          label: FIELD_LABELS[field],
          status: String(current[field] || '').trim() ? 'unverified' as const : 'missing' as const,
          reason: 'مدل برای این فیلد ارزیابی معتبر ارائه نکرد؛ نتیجه قطعی نیست.',
        };
      }
      const hasEvidence = evidenceFields.has(field);
      const status: ReviewStatus = (review.status === 'adequate' || review.status === 'needs_update') && !hasEvidence
        ? (String(current[field] || '').trim() ? 'unverified' : 'missing')
        : review.status as ReviewStatus;
      return {
        field,
        label: FIELD_LABELS[field],
        status,
        reason: status !== review.status
          ? 'برای این ارزیابی نشانی منبع معتبر و قابل‌ردیابی ارائه نشده است؛ نتیجه تأییدنشده محسوب می‌شود.'
          : cleanText(review.reason, 500) || 'دلیل کافی ارائه نشده است.',
        suggestion: status === 'needs_update' ? suggestions[field] || undefined : undefined,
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
    const missing = Array.isArray(parsed?.missing)
      ? parsed.missing.map((value: unknown) => cleanText(value, 200)).filter(Boolean).slice(0, 12)
      : [];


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
    const code = error instanceof Error && error.message === 'AI_PROVIDER_NOT_CONFIGURED'
      ? 'AI_PROVIDER_NOT_CONFIGURED'
      : 'AI_ANALYSIS_FAILED';
    return NextResponse.json({
      error: code === 'AI_PROVIDER_NOT_CONFIGURED'
        ? 'کلید DeepSeek برای دستیار هوشمند روی سرویس ثبت نشده است.'
        : 'تحلیل هوشمند کامل نشد؛ فرم بدون تغییر باقی ماند. اتصال مدل، پاسخ سرویس و قالب خروجی باید بررسی شود.',
      code,
    }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }
}
