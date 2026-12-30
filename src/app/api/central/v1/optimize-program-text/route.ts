import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { recordCentralAiAttempt, recordCentralProviderUsage, recordCentralWorkersAiUsage } from '@/lib/central-ai-usage';
import { getAiProviderKey, requestExternalAiJson } from '@/lib/ai-provider-secrets';
import { fixZwnj } from '@/lib/persian-text';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// PR #211 selected this larger Workers AI model for narrative programme analysis.
// It is deliberately separate from Qwen, which remains dedicated to décor analysis.
const MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const MAX_DESCRIPTION_CHARS = 24000;
const MAX_SUMMARY_CHARS = 12000;
const FACT_PRESERVATION_FAILURE_CODE = 'AI_FACT_PRESERVATION_FAILED';

function cleanText(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function parseJson(value: unknown): Record<string, unknown> {
  const raw = typeof value === 'string' ? value.trim() : '';
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('AI_INVALID_JSON');
  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AI_INVALID_JSON');
  return parsed as Record<string, unknown>;
}

function normalized(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase()
    .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک')
    .replace(/[\u200c\u200f\u202a-\u202e]/g, '')
    .replace(/\s+/g, ' ').trim();
}

function numericTokens(value: string): string[] {
  return (value.match(/[0-9۰-۹٠-٩]+(?:[.,٫][0-9۰-۹٠-٩]+)?/g) || [])
    .map(token => token.replace(/[۰-۹]/g, digit => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)))
      .replace(/[٠-٩]/g, digit => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit))));
}

function preservedFacts(
  original: string,
  optimized: string,
  protectedTerms: string[],
): boolean {
  const source = normalized(original);
  const output = normalized(optimized);
  if (!source || !output) return source === output;
  const originalNumbers = numericTokens(original);
  const optimizedNumbers = numericTokens(optimized);
  if (originalNumbers.some(token => !optimizedNumbers.includes(token))) return false;
  for (const term of protectedTerms) {
    const key = normalized(term);
    if (key.length >= 3 && source.includes(key) && !output.includes(key)) return false;
  }
  return true;
}

export async function POST(request: Request) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه مرکزی در دسترس نیست.' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'برای بهینه‌سازی متن ابتدا وارد شوید.' }, { status: 401 });
  if (user.role !== 'manager' && !(user.role === 'admin' && hasCentralPermission(user, 'edit_shows'))) {
    return NextResponse.json({ error: 'بهینه‌سازی متن فقط برای مدیر و ادمین دارای مجوز ویرایش برنامه فعال است.' }, { status: 403 });
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'ساختار درخواست معتبر نیست.' }, { status: 400 });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'درخواست JSON معتبر نیست.' }, { status: 400 });
  }

  const current = body.current && typeof body.current === 'object' && !Array.isArray(body.current)
    ? body.current as Record<string, unknown> : {};
  const rawDescription = typeof current.descriptionFa === 'string' ? current.descriptionFa.trim() : '';
  const rawSummary = typeof current.summary === 'string' ? current.summary.trim() : '';
  if (rawDescription.length > MAX_DESCRIPTION_CHARS || rawSummary.length > MAX_SUMMARY_CHARS) {
    return NextResponse.json({
      error: 'متن برای یک نوبت بهینه‌سازی بیش از حد طولانی است؛ لطفاً متن را به بخش‌های کوتاه‌تر تقسیم کنید.',
      limits: { descriptionFa: MAX_DESCRIPTION_CHARS, summary: MAX_SUMMARY_CHARS },
    }, { status: 413 });
  }
  if (!rawDescription && !rawSummary) {
    return NextResponse.json({ error: 'حداقل یکی از دو فیلد دربارهٔ برنامه یا خلاصه محتوایی باید متن داشته باشد.' }, { status: 400 });
  }

  const context = {
    programmeName: cleanText(current.name, 240),
    category: cleanText(current.category, 160),
    format: cleanText(current.format, 160),
    network: cleanText(current.source, 160),
    country: cleanText(current.country, 120),
    productionYear: cleanText(current.releaseYear, 80),
    credits: current.keyCredits && typeof current.keyCredits === 'object' && !Array.isArray(current.keyCredits)
      ? current.keyCredits as Record<string, unknown> : {},
    aboutProgramme: rawDescription,
    contentSummary: rawSummary,
  };
  const creditNames = ['cast', 'directors', 'hosts'].flatMap(key =>
    Array.isArray(context.credits[key]) ? (context.credits[key] as unknown[]).map(value => cleanText(value, 120)).filter(Boolean) : [],
  );
  const protectedTerms = [
    context.programmeName, context.network, context.productionYear, ...creditNames,
  ].filter(Boolean);

  // No application-level request cap: authenticated managers/admins may optimize
  // as often as needed. Cloudflare's own account/model allocation remains authoritative.
  let env: Record<string, any> = {};
  try { env = getCloudflareContext().env as Record<string, any>; } catch {}
  const ai = env.AI;
  const system = [
    'تو ویراستار ارشد فارسی برای معرفی و خلاصهٔ محتوایی برنامه‌های تلویزیونی هستی.',
    'وظیفه فقط ویرایش و بهینه‌سازی نگارش متن‌های موجود است؛ پژوهش وب، جست‌وجو، حدس، تکمیل اطلاعات از حافظه یا افزودن واقعیت جدید ممنوع است.',
    'تمام واقعیت‌های متن ورودی را حفظ کن: نام برنامه و اشخاص، شبکه، سال، مکان، قالب، نقش افراد، هدف برنامه، رویدادها، اعداد و روابط میان آن‌ها. نام‌های خاص و اعداد را دقیقاً حفظ کن.',
    'هیچ نام، جایزه، تعداد فصل یا قسمت، تاریخ، مکان، شبکه، بازیگر، مجری، کارگردان، هدف یا ویژگی تازه‌ای اضافه نکن. اگر عبارتی مبهم است، همان میزان قطعیت متن اصلی را حفظ کن و آن را قطعی‌تر نساز.',
    'فیلد «دربارهٔ برنامه» باید معرفی کامل، روان و منسجم باقی بماند. تکرارها را حذف و ترتیب جمله‌ها را بهتر کن؛ اما معرفی اصلی را حذف یا با یک ارزیابی جایگزین نکن. اگر متن ورودی شواهد کافی دارد، یک جمع‌بندی و ارزیابی کوتاه و محتوایی را در پایان همین متن اضافه کن؛ این جمع‌بندی باید مکمل معرفی باشد، نه جایگزین آن.',
    'فیلد «خلاصه محتوایی برنامه» باید خلاصه‌ای مستقل، دقیق و فشرده از موضوع و شیوهٔ اجرای برنامه باشد. آن را به معرفی کامل تبدیل نکن و جمله‌های «دربارهٔ برنامه» را عیناً تکرار نکن. این فیلد هرگز خلاصهٔ دکور نیست.',
    'دو فیلد را با هم ادغام نکن. اطلاعات دکور، طراحی صحنه، ظرفیت بهره‌برداری، مواد و مصالح یا توصیف تصویر را وارد هیچ‌یک از این دو فیلد نکن، مگر اینکه همان اطلاعات صریحاً در متن ورودی همان فیلد وجود داشته باشد.',
    'زبان و لحن فارسی حرفه‌ای، طبیعی و بی‌طرف باشد. نیم‌فاصله، نشانه‌گذاری، جمله‌بندی و پیوستگی را اصلاح کن. صفت‌های تبلیغاتی و بی‌پشتوانه مانند جذاب، شگفت‌انگیز، بی‌نظیر و فوق‌العاده را اضافه نکن.',
    'اگر یکی از فیلدها خالی است، خروجی همان فیلد باید رشتهٔ خالی بماند؛ از فیلد دیگر برای ساختن آن استفاده نکن.',
    'نمونهٔ سبک مورد پسند کاربر: معرفی «The Celebrity Traitors UK» به‌عنوان مسابقه‌ای با رقابت بازیگران مشهور، برگزاری در قلعه‌ای در اسکاتلند و هدف جمع‌آوری کمک برای خیریه؛ این فقط نمونهٔ نظم و شفافیت است و هیچ‌یک از این جزئیات را به برنامهٔ دیگری تعمیم نده.',
    'فقط یک شیء JSON معتبر با کلیدهای descriptionFa، summary، changes و warnings برگردان. متن بیرون JSON، Markdown یا کدبلاک ننویس.',
  ].join('\n');

  const actor = { id: user.id, username: user.username, role: user.role === 'manager' ? 'manager' as const : 'admin' as const };
  const settingsRow = await db.prepare("SELECT setting_json FROM app_settings WHERE setting_key = 'ai_model_settings'").first<{ setting_json: string }>();
  let aiSettings: Record<string, unknown> = {};
  try { aiSettings = settingsRow?.setting_json ? JSON.parse(settingsRow.setting_json) : {}; } catch { aiSettings = {}; }
  const selectedProvider = ['auto', 'gemini', 'openai', 'workers-ai'].includes(String(aiSettings.optimizationProvider || 'auto'))
    ? String(aiSettings.optimizationProvider || 'auto') : 'auto';
  const geminiModel = ['gemini-2.5-flash', 'gemini-2.5-pro'].includes(String(aiSettings.geminiModel || ''))
    ? String(aiSettings.geminiModel) : 'gemini-2.5-flash';
  const openaiModel = ['gpt-4.1-mini', 'gpt-4.1'].includes(String(aiSettings.openaiModel || ''))
    ? String(aiSettings.openaiModel) : 'gpt-4.1-mini';
  let geminiKey = '';
  let openaiKey = '';
  try { geminiKey = await getAiProviderKey(db, 'gemini'); } catch (error) {
    console.warn('[program-text-optimization] Gemini credential unavailable', error instanceof Error ? error.message : 'unknown');
  }
  try { openaiKey = await getAiProviderKey(db, 'openai'); } catch (error) {
    console.warn('[program-text-optimization] OpenAI credential unavailable', error instanceof Error ? error.message : 'unknown');
  }
  const providerOrder = selectedProvider === 'auto'
    ? ['gemini', 'openai', 'workers-ai']
    : [selectedProvider, ...['gemini', 'openai', 'workers-ai'].filter(provider => provider !== selectedProvider)];
  const messages = [
    { role: 'system' as const, content: system },
    { role: 'user' as const, content: 'اطلاعات زمینه‌ای فقط برای تشخیص درست نام‌ها و اصطلاحات است؛ چیزی از این بخش به متن اضافه نکن مگر در متن ورودی هم آمده باشد.\n' +
      JSON.stringify({ programmeName: context.programmeName, category: context.category, format: context.format, network: context.network, country: context.country, productionYear: context.productionYear, credits: context.credits }) +
      '\n\nمتن‌های اصلی که باید جداگانه ویرایش شوند:\n' + JSON.stringify({ descriptionFa: rawDescription, summary: rawSummary }) },
  ];
  const failures: Array<{ provider: string; code: string }> = [];
  let workersAiQuotaBlocked = false;

  for (const provider of providerOrder) {
    const model = provider === 'gemini' ? geminiModel : provider === 'openai' ? openaiModel : MODEL;
    const apiKey = provider === 'gemini' ? geminiKey : provider === 'openai' ? openaiKey : '';
    if ((provider === 'gemini' || provider === 'openai') && !apiKey) {
      const code = provider === 'gemini' ? 'AI_GEMINI_KEY_MISSING' : 'AI_OPENAI_KEY_MISSING';
      failures.push({ provider, code });
      try { await recordCentralAiAttempt(db, actor, provider, model, 'program-text-optimization', 'failed', code); }
      catch (telemetryError) { console.warn('[program-text-optimization] missing-key telemetry failed', provider); }
      continue;
    }
    if (provider === 'workers-ai' && (!ai || typeof ai.run !== 'function')) {
      failures.push({ provider, code: 'AI_WORKERS_BINDING_MISSING' });
      try { await recordCentralAiAttempt(db, actor, 'cloudflare-workers-ai', model, 'program-text-optimization', 'failed', 'AI_WORKERS_BINDING_MISSING'); }
      catch (telemetryError) { console.warn('[program-text-optimization] missing-binding telemetry failed'); }
      continue;
    }
    if (provider === 'workers-ai' && workersAiQuotaBlocked) {
      failures.push({ provider, code: 'AI_WORKERS_AI_QUOTA_EXCEEDED' });
      continue;
    }

    try {
      let raw = '';
      let usage: unknown = null;
      let actualModel = model;
      if (provider === 'workers-ai') {
        const result = await ai.run(MODEL, {
          messages,
          max_tokens: 7000,
          temperature: 0.15,
          response_format: { type: 'json_object' },
        });
        if (result?.success === false) {
          const detail = JSON.stringify(result.errors || result || {});
          if (/3036|4006|free allocation|quota|neuron/i.test(detail)) {
            workersAiQuotaBlocked = true;
            throw new Error('AI_WORKERS_AI_QUOTA_EXCEEDED');
          }
          throw new Error('AI_WORKERS_AI_UNAVAILABLE');
        }
        raw = typeof result?.response === 'string' ? result.response
          : typeof result?.choices?.[0]?.message?.content === 'string' ? result.choices[0].message.content : '';
        usage = result?.usage ?? null;
      } else {
        const result = await requestExternalAiJson(provider as 'gemini' | 'openai', apiKey, model, messages, 7000);
        raw = result.content;
        usage = result.usage;
        actualModel = result.model;
      }
      // Meter provider usage as soon as a billable response arrives, even if its
      // generated JSON later fails validation and we must fall back to another model.
      try {
        if (provider === 'workers-ai') {
          await recordCentralWorkersAiUsage(db, actor, actualModel, usage, 'program-text-optimization');
        } else {
          await recordCentralProviderUsage(db, actor, provider as 'gemini' | 'openai', actualModel, usage, 'program-text-optimization');
        }
      } catch (usageError) {
        console.warn('[program-text-optimization] usage recording failed', provider, usageError instanceof Error ? usageError.message : 'unknown');
      }
      if (!raw.trim()) throw new Error('AI_EMPTY_RESPONSE');
      const parsed = parseJson(raw);
      const candidateDescription = fixZwnj(cleanText(parsed.descriptionFa, MAX_DESCRIPTION_CHARS));
      const candidateSummary = fixZwnj(cleanText(parsed.summary, MAX_SUMMARY_CHARS));
      // Empty source fields stay empty; the model must not create a new field.
      let descriptionFa = rawDescription ? candidateDescription : '';
      let summary = rawSummary ? candidateSummary : '';
      const warnings = Array.isArray(parsed.warnings)
        ? parsed.warnings.map(value => cleanText(value, 260)).filter(Boolean).slice(0, 8) : [];
      const preservationFallbacks: string[] = [];

      // Validate each field independently. If a rewrite drops any protected name
      // or number, preserve that field verbatim and still return the safe result.
      if (rawDescription && (!candidateDescription || !preservedFacts(rawDescription, candidateDescription, protectedTerms))) {
        descriptionFa = rawDescription;
        preservationFallbacks.push('دربارهٔ برنامه');
      }
      if (rawSummary && (!candidateSummary || !preservedFacts(rawSummary, candidateSummary, protectedTerms))) {
        summary = rawSummary;
        preservationFallbacks.push('خلاصه محتوایی');
      }
      if (normalized(descriptionFa) && normalized(descriptionFa) === normalized(summary) &&
          normalized(rawDescription) !== normalized(rawSummary)) {
        descriptionFa = rawDescription;
        summary = rawSummary;
        preservationFallbacks.push('جلوگیری از ادغام دو فیلد');
      }
      const combinedOriginal = rawDescription + '\n' + rawSummary;
      const combinedOptimized = descriptionFa + '\n' + summary;
      const factPreservationFailed = combinedOriginal.trim() && !preservedFacts(combinedOriginal, combinedOptimized, protectedTerms);
      if (factPreservationFailed) {
        descriptionFa = rawDescription;
        summary = rawSummary;
        preservationFallbacks.push('کنترل نهایی حفظ اطلاعات');
      }

      const changes = preservationFallbacks.length ? [] : Array.isArray(parsed.changes)
        ? parsed.changes.map(value => cleanText(value, 220)).filter(Boolean).slice(0, 8) : [];
      if (preservationFallbacks.length) {
        warnings.push(FACT_PRESERVATION_FAILURE_CODE + ': برای جلوگیری از حذف نام‌ها، اعداد یا اطلاعات موجود، این بخش‌ها بدون بازنویسی حفظ شدند: ' +
          [...new Set(preservationFallbacks)].join('، ') + '.');
      }
      warnings.unshift('این خروجی فقط ویرایش متن‌های واردشده است و پیش از ذخیره باید توسط شما بازبینی شود.');

      try { await recordCentralAiAttempt(db, actor, provider === 'workers-ai' ? 'cloudflare-workers-ai' : provider, actualModel, 'program-text-optimization', 'success'); }
      catch (telemetryError) { console.warn('[program-text-optimization] success telemetry failed', telemetryError instanceof Error ? telemetryError.message : 'unknown'); }

      return NextResponse.json({
        success: true,
        provider,
        model: actualModel,
        descriptionFa,
        summary,
        changes,
        warnings,
        fallbackUsed: failures.length > 0 || preservationFallbacks.length > 0,
        providerAttempts: failures,
      }, { headers: { 'Cache-Control': 'no-store, private' } });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const detail = error && typeof error === 'object' ? error as Record<string, unknown> : {};
      const status = Number(detail.status ?? detail.statusCode ?? detail.httpStatus);
      const combined = message + ' ' + JSON.stringify(detail.errors || detail.result || '');
      const code = /AI_[A-Z0-9_]+/.test(message) ? message.match(/AI_[A-Z0-9_]+/)![0]
        : /3036|4006|free allocation|quota|neuron/i.test(combined) && provider === 'workers-ai' ? 'AI_WORKERS_AI_QUOTA_EXCEEDED'
        : /quota|billing|insufficient/i.test(combined) ? (provider === 'gemini' ? 'AI_GEMINI_QUOTA_EXCEEDED' : provider === 'openai' ? 'AI_OPENAI_QUOTA_EXCEEDED' : 'AI_WORKERS_AI_QUOTA_EXCEEDED')
        : /401|403|unauthorized|forbidden/i.test(combined) ? (provider === 'gemini' ? 'AI_GEMINI_AUTH_FAILED' : provider === 'openai' ? 'AI_OPENAI_AUTH_FAILED' : 'AI_WORKERS_AI_AUTH_FAILED')
        : message === 'AI_FACT_PRESERVATION_FAILED' ? message
        : message === 'AI_FIELDS_NOT_INDEPENDENT' ? message
        : message === 'AI_OUTPUT_FIELD_MISMATCH' ? message
        : provider === 'gemini' ? 'AI_GEMINI_UNAVAILABLE'
        : provider === 'openai' ? 'AI_OPENAI_UNAVAILABLE'
        : 'AI_WORKERS_AI_UNAVAILABLE';
      if (provider === 'workers-ai' && code === 'AI_WORKERS_AI_QUOTA_EXCEEDED') workersAiQuotaBlocked = true;
      failures.push({ provider, code });
      try { await recordCentralAiAttempt(db, actor, provider === 'workers-ai' ? 'cloudflare-workers-ai' : provider, model, 'program-text-optimization', 'failed', code, status); }
      catch (telemetryError) { console.warn('[program-text-optimization] failure telemetry failed', telemetryError instanceof Error ? telemetryError.message : 'unknown'); }
      console.warn('[program-text-optimization] provider failed', provider, code);
    }
  }

  const quotaOnly = failures.some(item => /QUOTA_EXCEEDED/.test(item.code)) &&
    failures.every(item => /QUOTA_EXCEEDED|KEY_MISSING|BINDING_MISSING|AUTH_FAILED/.test(item.code));
  const errorCode = quotaOnly ? 'AI_OPTIMIZATION_QUOTA_EXHAUSTED' : 'AI_OPTIMIZATION_PROVIDERS_EXHAUSTED';
  return NextResponse.json({
    error: quotaOnly
      ? 'سهمیهٔ ارائه‌دهندگان در دسترس تمام شده است؛ هیچ متنی تغییر نکرد. کلید Gemini یا OpenAI را در تنظیمات ثبت/بررسی کنید.'
      : 'هیچ‌یک از ارائه‌دهندگان تنظیم‌شده نتوانستند متن معتبر تولید کنند؛ متن اصلی حفظ شد.',
    code: errorCode,
    providerAttempts: failures,
  }, { status: quotaOnly ? 429 : 503, headers: { 'Cache-Control': 'no-store, private' } });
}
