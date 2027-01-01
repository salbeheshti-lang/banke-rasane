import { NextRequest, NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { recordCentralAiAttempt, recordCentralWorkersAiUsage } from '@/lib/central-ai-usage';

export const runtime = 'nodejs';

const MODEL = '@cf/qwen/qwen3.8-27b';
const FIELDS = ['size', 'viewers', 'spaceType', 'style', 'colorMood', 'effects', 'lighting', 'decorSummary', 'decorDescription'] as const;
type DecorField = typeof FIELDS[number];

const LABELS: Record<DecorField, string> = {
  size: 'اندازهٔ استودیو',
  viewers: 'وضعیت حضور تماشاگر',
  spaceType: 'نوع فضای اجرا',
  style: 'سبک دکور',
  colorMood: 'حال‌وهوای بصری و رنگ غالب',
  effects: 'جلوه‌های صحنه',
  lighting: 'نورپردازی',
  decorSummary: 'خلاصه دکور',
  decorDescription: 'توضیحات دکور',
};

const ENUMS: Partial<Record<DecorField, string[]>> = {
  size: ['بزرگ/لوکس', 'متوسط/استاندارد', 'کوچک/اقتصادی', 'نامشخص'],
  viewers: ['با تماشاگر', 'بدون تماشاگر', 'نامشخص'],
  spaceType: ['استودیویی', 'صحنه‌ای', 'محیط واقعی', 'ترکیبی', 'نامشخص'],
  style: ['مدرن', 'ترکیبی', 'مینیمال', 'کلاسیک/سنتی', 'فاخر/تزئینی', 'نامشخص'],
  colorMood: ['گرم', 'سرد', 'خنثی', 'رنگارنگ', 'تیره', 'روشن', 'نامشخص'],
  lighting: ['خنثی', 'گرم', 'سرد', 'ترکیبی', 'دراماتیک', 'نامشخص'],
  effects: ['فیزیکی/واقعی', 'دیجیتال/پروژکشن', 'حرکتی/مکانیکی', 'نور و لیزر', 'مه و دود', 'ترکیبی', 'نامشخص'],
};

function safeText(value: unknown, limit = 1800): string {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function parseJson(value: unknown): any {
  const raw = typeof value === 'string' ? value.trim() : '';
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('AI_INVALID_JSON');
  return JSON.parse(cleaned.slice(start, end + 1));
}

function normalizeEvidence(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase()
    .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function evidenceIsGrounded(evidence: string, context: string): boolean {
  const candidate = normalizeEvidence(evidence);
  const source = normalizeEvidence(context);
  if (candidate.length < 12 || source.length < 20) return false;
  if (source.includes(candidate) || candidate.includes(source)) return true;
  const words = [...new Set(candidate.split(' ').filter(word => word.length > 2))];
  const sourceWords = new Set(source.split(' ').filter(word => word.length > 2));
  if (words.length < 3) return false;
  return words.filter(word => sourceWords.has(word)).length / words.length >= 0.35;
}

export async function POST(request: NextRequest) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه دادهٔ مرکزی در دسترس نیست.' }, { status: 503 });

  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'برای تحلیل دکور ابتدا وارد شوید.' }, { status: 401 });
  if (user.role !== 'manager' && !(user.role === 'admin' && hasCentralPermission(user, 'edit_shows'))) {
    return NextResponse.json({ error: 'تحلیل مستقل دکور فقط برای مدیر و ادمین مجاز است.' }, { status: 403 });
  }

  let body: any;
  try { body = await request.json(); } catch {
    return NextResponse.json({ error: 'درخواست نامعتبر است.' }, { status: 400 });
  }

  const current = body?.current && typeof body.current === 'object' ? body.current : {};
  const name = safeText(current.name, 240);
  if (!name) return NextResponse.json({ error: 'ابتدا نام برنامه را وارد کنید.' }, { status: 400 });

  const rateWindow = Math.floor(Date.now() / 60000) * 60;
  const rate = await db.prepare(`INSERT INTO decor_qwen_rate_limits (user_id, window_start, window_count)
    VALUES (?, ?, 1)
    ON CONFLICT(user_id) DO UPDATE SET
      window_start = excluded.window_start,
      window_count = CASE WHEN decor_qwen_rate_limits.window_start = excluded.window_start
        THEN decor_qwen_rate_limits.window_count + 1 ELSE 1 END
    WHERE decor_qwen_rate_limits.window_start <> excluded.window_start
       OR decor_qwen_rate_limits.window_count < 5
    RETURNING window_count`).bind(user.id, rateWindow).first<{ window_count: number }>();
  if (!rate) return NextResponse.json({ error: 'سقف درخواست تحلیل مستقل Qwen در این دقیقه پر شده است؛ کمی بعد دوباره تلاش کنید.' },
    { status: 429, headers: { 'Retry-After': '60', 'Cache-Control': 'no-store, private' } });

  const sourceContext = {
    name,
    category: safeText(current.category, 160),
    format: safeText(current.format, 160),
    description: safeText(current.descriptionFa, 2400),
    programSummary: safeText(current.summary, 1800),
    year: safeText(current.releaseYear, 80),
    country: safeText(current.country, 120),
    network: safeText(current.source, 160),
    topics: Array.isArray(current.topicTags) ? current.topicTags.slice(0, 20).map((v: unknown) => safeText(v, 100)).filter(Boolean) : [],
    existingDecorSummary: safeText(current.decorSummary, 2400),
    existingDecorDescription: safeText(current.decorDescription, 5000),
  };
  // Programme identity/genre/synopsis are context only. They are never décor
  // evidence: otherwise the model invents studio facts from ordinary show copy.
  const rawDecorEvidence = [
    sourceContext.existingDecorSummary, sourceContext.existingDecorDescription,
  ].filter(Boolean).join('\n');
  const evidenceSegments = rawDecorEvidence
    .split(/(?:\r?\n)+|(?<=[.!?؟])\s+/)
    .map((value: string) => value.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const evidenceText = evidenceSegments.filter((segment: string) => {
    if (/\b(?:faculty|professor|M\.?F\.?A|B\.?F\.?A|college|university|credits?|cast|crew|awards?|reviews?|curriculum|degree program|student portfolio|advertisement|newsletter|games explore|metacritic|scad\.edu)\b/i.test(segment)) return false;
    const setContext = /\b(?:set|studio|stage|soundstage|scenic|backdrop|decor|décor)\b|دکور|صحنه|استودیو/i.test(segment);
    const designDetail = /\b(?:design|designer|decoration|decorator|construction|build|gallery|tour|reveal|lighting|layout|dimensions?|expansion|expanded|enlarged|recorded at|filmed at|shot at|LED|video wall|screen|backdrop|props|sofa|desk|chairs?|seating|color|colour|materials?|modern|minimalist|classic|traditional|industrial|warm|cool|neutral|bright|dark|red|blue|green|yellow|orange|purple|white|black|wood|marble|metal|glass|fabric|large|small|massive|compact|square feet|meters?)\b|طراحی|ساخت|نورپردازی|چیدمان|ضبط شده در|ابعاد|متر|دیوار LED|نمایشگر|مبل|صندلی|رنگ|قرمز|آبی|سبز|زرد|سفید|سیاه|چوب|سنگ|فلز|پارچه|بزرگ|کوچک|روشن|تیره|گرم|سرد|مصالح/i.test(segment);
    return setContext && designDetail;
  }).join('\n').slice(0, 9000);
  const directDesignEvidence = /\b(?:set design|broadcast set design|studio set|stage design|scenic design|set decoration|set decorator|production designer for|designed the set|set features?|set includes?|set consists of|lighting design|LED wall|video wall|backdrop|audience risers|set pieces?|props|color palette|colour palette|seating arrangement|دکور صحنه|طراحی صحنه|طراحی دکور|طراحی تولید|چیدمان صحنه|نورپردازی صحنه|دیوار LED|نمایشگر تصویری|اجزای دکور|عناصر صحنه)/i.test(evidenceText);
  // Each retained sentence already has both a physical set/studio context
  // and a concrete design/visual/production detail.
  const hasUsableDecorEvidence = !!evidenceText;
  const emptyFields = FIELDS.filter(field => !safeText(current[field], 5000));
  if (!evidenceText || !hasUsableDecorEvidence) return NextResponse.json({
    analysisAvailable: false, provider: 'cloudflare-workers-ai-qwen', model: MODEL,
    overview: '', productionAssessment: '', proposedFields: [], warnings: [
      'متن موجود هنوز شاهد مستقیم و قابل اتکایی درباره طراحی یا اجزای دکور ندارد؛ اطلاعات عمومی برنامه، صفحه عوامل، رزومه دانشگاهی و متن‌های تبلیغاتی برای استنتاج دکور کافی نیستند.',
      'ابتدا منابع تخصصی دکور را بررسی کنید؛ نتیجه‌های ناقص همچنان برای بررسی دستی قابل نگهداری‌اند.',
    ],
    note: 'تحلیل مستقل Qwen فقط متن موجود در فیلدهای دکور را می‌سنجد و هیچ جست‌وجوی وبی اجرا نمی‌کند.',
  }, { headers: { 'Cache-Control': 'no-store, private' } });
  if (!emptyFields.length) return NextResponse.json({
    analysisAvailable: false, provider: 'cloudflare-workers-ai-qwen', model: MODEL,
    proposedFields: [], warnings: ['تمام فیلدهای ساختاری دکور از قبل مقدار دارند؛ هیچ فیلدی تغییر نکرد.'],
    note: 'این مسیر مستقل است و هیچ جست‌وجوی وب یا سرویس Firecrawl، Tavily یا Serper را اجرا نمی‌کند.',
  }, { headers: { 'Cache-Control': 'no-store, private' } });

  const system = [
    'تو تحلیلگر تخصصی اطلاعات دکور و طراحی صحنه برنامه‌های تلویزیونی هستی.',
    'این یک مسیر مستقل Qwen است: فقط از متن و اطلاعاتی که در همین درخواست آمده استفاده کن. حق جست‌وجوی وب، فراخوانی Firecrawl، Tavily، Serper یا هر سرویس دیگری را نداری و نباید ادعا کنی که چنین کاری انجام داده‌ای.',
    'گالری تصاویر، تصاویر اینترنتی و منابع خارجی در اختیار تو نیستند. بنابراین رنگ، سبک بصری، نور، جنس مصالح، مقیاس استودیو، چیدمان یا جلوه‌های قابل مشاهده را از نام برنامه، ژانر یا داستان حدس نزن.',
    'نام، ژانر، قالب، خلاصه عمومی، توضیح داستان، سال، کشور و شبکه فقط برای تشخیص هویت برنامه هستند و هرگز شاهد دکور محسوب نمی‌شوند. فقط existingDecorSummary و existingDecorDescription را مدرک تلقی کن.',
    'اطلاعاتی مانند تاک‌شو بودن، مصاحبه، اجرای موسیقی، بازی مخاطبان، تعداد قسمت‌ها، نام استودیو یا محل ضبط به‌تنهایی هیچ ویژگی دکور را اثبات نمی‌کنند. حضور تماشاگر فقط با تصریح روشن درباره حضور حضوری تماشاگر در ضبط قابل پیشنهاد است.',
    'فقط اطلاعاتی را پیشنهاد کن که در متن فیلدهای دکور به‌صراحت بیان شده‌اند. برای هر پیشنهاد یک شاهد کوتاه و قابل ردیابی از همان متن دکور بیاور. اگر شاهد مستقیم نداری، آن فیلد را حذف کن.',
    'فقط فیلدهای خالی را پیشنهاد بده و هیچ مقدار موجود را تغییر نده. فیلد ظرفیت بهره‌برداری، تعداد صندلی و مساحت دقیق مطلقاً خارج از محدوده است.',
    'برای فیلدهای انتخابی فقط از گزینه‌های مجاز استفاده کن. «نامشخص» را به‌عنوان حدس پر نکن؛ اگر شواهد کافی نیست، پیشنهاد نده.',
    'فیلدهای مجاز و گزینه‌ها:',
    'size: بزرگ/لوکس | متوسط/استاندارد | کوچک/اقتصادی | نامشخص',
    'viewers: با تماشاگر | بدون تماشاگر | نامشخص',
    'spaceType: استودیویی | صحنه‌ای | محیط واقعی | ترکیبی | نامشخص',
    'style: مدرن | ترکیبی | مینیمال | کلاسیک/سنتی | فاخر/تزئینی | نامشخص',
    'colorMood: گرم | سرد | خنثی | رنگارنگ | تیره | روشن | نامشخص',
    'lighting: خنثی | گرم | سرد | ترکیبی | دراماتیک | نامشخص',
    'effects: فیزیکی/واقعی | دیجیتال/پروژکشن | حرکتی/مکانیکی | نور و لیزر | مه و دود | ترکیبی | نامشخص',
    'خروجی فقط JSON معتبر باشد: {"overview":"...","productionAssessment":"...","proposedFields":[{"field":"...","proposedValue":"...","rationale":"...","evidence":"...","confidence":"high|medium"}],"warnings":[]}. اگر هیچ شاهد مستقیمی وجود ندارد، proposedFields را خالی بگذار.',
  ].join('\n');

  const aiMessages = [
    { role: 'system', content: system },
    { role: 'user', content: 'زمینه هویتی برنامه (غیرقابل استناد برای دکور):\n' + JSON.stringify({
      name: sourceContext.name, category: sourceContext.category, format: sourceContext.format,
      year: sourceContext.year, country: sourceContext.country, network: sourceContext.network,
    }) +
      '\nفقط این فیلدهای خالی قابل پیشنهاد هستند: ' + JSON.stringify(emptyFields) +
      '\nتنها شواهد مجاز از فیلدهای دکور:\n' + evidenceText },
  ];

  const actor = { id: user.id, username: user.username, role: user.role === 'manager' ? 'manager' as const : 'admin' as const };
  try {
    let env: Record<string, any> = {};
    try { env = getCloudflareContext().env as Record<string, any>; } catch {}
    const ai = env.AI;
    if (!ai || typeof ai.run !== 'function') {
      return NextResponse.json({ error: 'اتصال Cloudflare Workers AI در Worker فعال نیست.', code: 'AI_WORKERS_BINDING_MISSING' }, { status: 503 });
    }

    const result = await ai.run(MODEL, {
      messages: aiMessages,
      max_tokens: 3000,
      temperature: 0.1,
      reasoning_effort: 'medium',
      response_format: { type: 'json_object' },
    });
    if (result?.success === false) {
      const detail = JSON.stringify(result.errors || []);
      if (/3036|4006|free allocation|quota|neuron/i.test(detail)) throw new Error('AI_WORKERS_AI_QUOTA_EXCEEDED');
      throw new Error('AI_WORKERS_AI_UNAVAILABLE');
    }
    try { await recordCentralWorkersAiUsage(db, actor, MODEL, result?.usage, 'decor-qwen-independent'); }
    catch (meterError) { console.warn('[decor-qwen-independent] usage metering failed', meterError instanceof Error ? meterError.message : 'unknown'); }
    const raw = typeof result?.response === 'string' ? result.response
      : typeof result?.choices?.[0]?.message?.content === 'string' ? result.choices[0].message.content : '';
    if (!raw.trim()) throw new Error('AI_EMPTY_RESPONSE');
    const parsed = parseJson(raw);
    try { await recordCentralAiAttempt(db, actor, 'cloudflare-workers-ai', MODEL, 'decor-qwen-independent', 'success'); }
    catch (meterError) { console.warn('[decor-qwen-independent] attempt metering failed', meterError instanceof Error ? meterError.message : 'unknown'); }
    const proposedFields = (Array.isArray(parsed.proposedFields) ? parsed.proposedFields : [])
      .flatMap((item: any) => {
        if (!item || !FIELDS.includes(item.field)) return [];
        const field = item.field as DecorField;
        if (!emptyFields.includes(field)) return [];
        const proposedValue = safeText(item.proposedValue, field === 'decorDescription' ? 1800 : 800);
        const evidence = safeText(item.evidence, 900);
        if (!proposedValue || !evidenceIsGrounded(evidence, evidenceText)) return [];
        const allowed = ENUMS[field];
        if (allowed && !allowed.includes(proposedValue)) return [];
        return [{
          field, label: LABELS[field], proposedValue,
          rationale: safeText(item.rationale, 500) || 'این پیشنهاد فقط از متن موجود در فرم استخراج شده است.',
          evidence, sourceUrls: [], imageNumbers: [], confidence: item.confidence === 'high' ? 'high' : 'medium',
          contextEvidence: true,
        }];
      }).slice(0, FIELDS.length);

    const warnings = Array.isArray(parsed.warnings)
      ? parsed.warnings.map((v: unknown) => safeText(v, 350)).filter(Boolean).slice(0, 8) : [];
    if (!proposedFields.length) warnings.unshift('در اطلاعات فعلی فرم شاهد مستقیم و کافی برای تکمیل فیلدهای خالی پیدا نشد؛ برای پرکردن ویژگی‌های بصری از حدس استفاده نشد.');
    const overviewCandidate = safeText(parsed.overview, 900);
    const productionCandidate = safeText(parsed.productionAssessment, 1800);
    const overview = evidenceIsGrounded(overviewCandidate, evidenceText) ? overviewCandidate : '';
    const productionAssessment = evidenceIsGrounded(productionCandidate, evidenceText) ? productionCandidate : '';
    const usage = result?.usage || null;
    return NextResponse.json({
      analysisAvailable: proposedFields.length > 0 || !!overview || !!productionAssessment,
      provider: 'cloudflare-workers-ai-qwen',
      model: MODEL,
      overview,
      productionAssessment,
      proposedFields,
      recommendations: [],
      fieldReviews: [],
      suggestions: {},
      sources: [],
      reviewCandidates: [],
      warnings,
      note: 'تحلیل مستقل Qwen فقط بر پایهٔ اطلاعات و متن‌های همین فرم انجام شد؛ هیچ جست‌وجوی وب، Firecrawl، Tavily، Serper یا گالری تصویری اجرا نشد. پیشنهادها فقط پس از تأیید شما به فیلدهای خالی منتقل می‌شوند.',
      usage: {
        promptTokens: Number(usage?.prompt_tokens || 0),
        completionTokens: Number(usage?.completion_tokens || 0),
        totalTokens: Number(usage?.total_tokens || 0),
        usageAvailable: !!usage,
        visionCalls: 0,
        synthesisCalls: 1,
        totalCalls: 1,
      },
    }, { headers: { 'Cache-Control': 'no-store, private' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    try {
      await recordCentralAiAttempt(db, actor, 'cloudflare-workers-ai', MODEL, 'decor-qwen-independent', 'failed',
        message.match(/AI_[A-Z0-9_]+/)?.[0] || (/3036|4006|quota|neurons/i.test(message) ? 'CLOUDFLARE_QUOTA' : 'MODEL_REQUEST_FAILED'));
    } catch (meterError) { console.warn('[decor-qwen-independent] attempt metering failed', meterError instanceof Error ? meterError.message : 'unknown'); }
    console.error('[decor-qwen-independent] failed', message.slice(0, 240));
    const quota = message === 'AI_WORKERS_AI_QUOTA_EXCEEDED';
    return NextResponse.json({
      error: quota
        ? 'سهمیهٔ Cloudflare Workers AI در دسترس نیست یا به سقف رسیده است؛ مسیرهای جست‌وجوی وب اجرا نشدند و فرم بدون تغییر ماند.'
        : 'تحلیل مستقل Qwen انجام نشد؛ مسیرهای Firecrawl، Tavily و Serper فراخوانی نشدند و اطلاعات فرم تغییر نکرد.',
      code: quota ? message : 'AI_DECOR_QWEN_FAILED',
    }, { status: quota ? 503 : 502, headers: { 'Cache-Control': 'no-store, private' } });
  }
}
