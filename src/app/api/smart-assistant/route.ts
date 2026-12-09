import { NextRequest, NextResponse } from 'next/server';
import ZAI from 'z-ai-web-dev-sdk';
import { gatePermissionAny } from '@/lib/server-auth';
import { fixZwnj } from '@/lib/persian-text';
import { translateWithGoogle } from '@/lib/translation-fallback';

export const runtime = 'nodejs';

const PERSIAN_RE = /[\\u0600-\\u06FF\\u0750-\\u077F\\uFE70-\\uFEFF]/;

const ALLOWED_FIELDS = new Set([
  'name', 'descriptionFa', 'summary', 'category', 'source', 'country',
  'style', 'layout', 'elements', 'materials', 'colors', 'operationalCapacity',
]);

export async function POST(request: NextRequest) {
  const gate = await gatePermissionAny(request, 'add_shows', 'edit_shows');
  if (!gate.ok) {
    return NextResponse.json(
      { error: gate.reason === 'unauthenticated' ? 'احراز هویت لازم است' : 'برای بررسی هوشمند اطلاعات مجوز افزودن یا ویرایش برنامه لازم است' },
      { status: gate.status },
    );
  }

  let fallbackBody: any = null;
  try {
    const body = await request.json();
    fallbackBody = body;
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

    const zai = await ZAI.create();
    const completion = await zai.chat.completions.create({
      messages: [
        {
          role: 'system',
          content: [
            'تو دستیار پژوهشی و ویراستار آرشیو تخصصی برنامه‌های تلویزیونی «بانک رسانه» هستی.',
            'داده‌های ورودی شامل فرم فعلی، اطلاعات لینک اصلی و بسته پژوهش خارجی است که می‌تواند شامل کاتالوگ عمومی TVmaze، ویکی‌پدیا، ویکی‌داده و نتایج جست‌وجوی بین‌المللی باشد. منابع صداوسیما و رسانه‌ها یا پخش‌کننده‌های داخلی در دامنه پژوهش نیستند. نتایج جست‌وجو فقط عنوان، نشانی و خلاصه هستند و نباید متن کامل صفحه یا واقعیت مستقلاً تأییدشده معرفی شوند. بین رکورد ساختاریافته کاتالوگ، متن دانشنامه و سرنخ جست‌وجو تفاوت بگذار. فقط منابع واقعاً موجود در ورودی را بررسی‌شده اعلام کن و هرگز ادعای بررسی صفحه‌ای را که متنش ارائه نشده نکن.',
            'اطلاعات هر فیلد را جداگانه ارزیابی کن: داده کامل و سازگار فعلی را حفظ کن؛ فقط فیلد ناقص یا دارای تناقض روشن را با شواهد مرتبط پیشنهاد اصلاح بده. صرفاً برای یکسان‌سازی لحن یا طول، اطلاعات درست را بازنویسی نکن. متن لینک اصلی به‌تنهایی مرجع قطعی نیست؛ اگر با شواهد مستقل ناسازگار است، تناقض را گزارش کن.',
            'برای هر پیشنهاد مهم، evidence را با نشانی دقیق منبع و توضیح اینکه کدام گزاره را پشتیبانی می‌کند پر کن. اگر دو منبع تعارض دارند، هر دو را ذکر کن و مقدار قطعی نساز. اگر مدرک کافی نیست، آن فیلد را در missing یا warnings بگذار.',
            'اگر سال پخش، شبکه، نام عوامل، تعداد قسمت‌ها، ظرفیت یا جزئیات دیگر در شواهد موجود نیست، آن را حدس نزن. داده‌های غیرمرتبط یا مربوط به عنوان مشابه را رد کن.',
            'اگر داده منبع با فرم تناقض دارد، مقدار فعلی را بی‌صدا جایگزین نکن؛ تناقض را توضیح بده و مقدار پیشنهادی را با دلیل ثبت کن.',
            'ابتدا کامل‌بودن توضیحات فعلی را ارزیابی کن. اگر توضیحات فعلی روشن، کافی و کامل است، حتماً descriptionDecision را keep قرار بده و هیچ descriptionFa در suggestions برنگردان؛ توضیح بده نیازی به تغییر نیست. اگر لینک فقط عکس/پوستر/تصویر یا شناسه تصویر اضافه می‌کند و متن توضیحی معتبر تازه ندارد، توضیحات فعلی را حفظ کن حتی اگر سایر اطلاعات ناقص باشند. لینک عکس به‌تنهایی دلیل بازنویسی توضیحات نیست. فقط وقتی متن توضیحی معتبر و مرتبطی در sourceInfo وجود دارد یا توضیحات فعلی واقعاً ناقص/اشتباه است، پیشنهاد تغییر توضیحات بده. توضیحات را فارسی روان، دقیق، بی‌طرف و بدون تبلیغات بنویس. از نیم‌فاصله درست استفاده کن. جزئیات ساختگی، عوامل، تاریخ، شبکه یا ظرفیت نساز.',
            'فقط JSON معتبر و بدون markdown برگردان با ساختار: {"descriptionDecision":"keep|revise|insufficient_evidence","descriptionReason":"توضیح کوتاه فارسی","suggestions":{"name":"","descriptionFa":"","summary":"","category":"","source":"","country":"","style":"","layout":"","elements":"","materials":"","colors":"","operationalCapacity":""},"warnings":[],"missing":[],"evidence":[{"field":"","source":"","note":""}]}. اگر تصمیم keep است descriptionFa را در suggestions نیاور.',
            'در suggestions فقط فیلدهایی را بیاور که واقعاً پیشنهادی برایشان داری. مقادیر باید رشته باشند. evidence باید فقط به sourceInfo یا current ارجاع دهد.',
          ].join('\n'),
        },
        { role: 'user', content: payload },
      ],
      thinking: { type: 'disabled' },
    });

    const raw = String(completion.choices?.[0]?.message?.content || '').trim();
    const jsonText = raw.replace(/^\`\`\`(?:json)?\s*/i, '').replace(/\s*\`\`\`$/, '');
    const parsed = JSON.parse(jsonText);
    const descriptionDecision = ['keep', 'revise', 'insufficient_evidence'].includes(parsed?.descriptionDecision)
      ? parsed.descriptionDecision
      : 'insufficient_evidence';
    const descriptionReason = typeof parsed?.descriptionReason === 'string'
      ? fixZwnj(parsed.descriptionReason.trim()).slice(0, 500)
      : '';
    const suggestions: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed?.suggestions || {})) {
      if (!ALLOWED_FIELDS.has(key) || typeof value !== 'string') continue;
      if (key === 'descriptionFa' && descriptionDecision !== 'revise') continue;
      const clean = fixZwnj(value.trim()).slice(0, key === 'descriptionFa' ? 5000 : 2000);
      if (clean) suggestions[key] = clean;
    }
    const warnings = Array.isArray(parsed?.warnings) ? parsed.warnings.filter((v: unknown) => typeof v === 'string').slice(0, 12) : [];
    const missing = Array.isArray(parsed?.missing) ? parsed.missing.filter((v: unknown) => typeof v === 'string').slice(0, 12) : [];
    const evidence = Array.isArray(parsed?.evidence)
      ? parsed.evidence.filter((v: any) => v && typeof v.field === 'string' && typeof v.note === 'string')
        .slice(0, 20).map((v: any) => ({ field: v.field.slice(0, 80), source: String(v.source || '').slice(0, 300), note: v.note.slice(0, 500) }))
      : [];

    return NextResponse.json({
      suggestions,
      descriptionDecision,
      descriptionReason,
      warnings,
      missing,
      evidence,
      sourceUrl,
      sourceTitle: String(sourceInfo.title || '').slice(0, 300),
      note: 'این خروجی پیشنهاد دستیار است، نه تأیید مستقل واقعیت‌ها. پیش از اعمال، منبع و متن را بررسی کنید.',
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('[smart-assistant] review failed', error instanceof Error ? error.message : 'unknown');
    // Keep the research workflow testable even when the hosted language-model
    // credential/configuration is unavailable. This fallback never invents
    // facts: it only proposes title/description/summary values already present
    // in the extracted source metadata, translating foreign text when possible.
    const current = fallbackBody?.current && typeof fallbackBody.current === 'object' ? fallbackBody.current : {};
    const sourceInfo = fallbackBody?.sourceInfo && typeof fallbackBody.sourceInfo === 'object' ? fallbackBody.sourceInfo : {};
    const sourceUrl = typeof fallbackBody?.sourceUrl === 'string' ? fallbackBody.sourceUrl.slice(0, 1500) : '';
    const suggestions: Record<string, string> = {};
    const warnings = ['سرویس تحلیل هوش مصنوعی پاسخ نداد؛ این بخش فقط داده‌های استخراج‌شده از منابع خارجی را نمایش می‌دهد و جایگزین تحلیل مدل نیست.'];
    const missing: string[] = [];
    const evidence = (Array.isArray(sourceInfo?.research?.sources) ? sourceInfo.research.sources : [])
      .filter((source: any) => source && typeof source.url === 'string')
      .slice(0, 12)
      .map((source: any) => ({
        field: 'منبع پژوهش',
        source: String(source.url).slice(0, 300),
        note: [String(source.title || source.type || 'منبع خارجی'), String(source.evidenceNote || source.text || '').slice(0, 420)].filter(Boolean).join(' — '),
      }));
    if (!String(current.name || '').trim() && String(sourceInfo.title || '').trim()) {
      suggestions.name = fixZwnj(String(sourceInfo.title).trim()).slice(0, 300);
    }
    const translateSourceText = async (value: unknown, maxLength: number) => {
      const original = typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
      if (!original) return '';
      if (PERSIAN_RE.test(original)) return fixZwnj(original);
      const translated = await translateWithGoogle(original);
      return translated ? fixZwnj(translated).slice(0, maxLength) : '';
    };
    if (!String(current.descriptionFa || '').trim() && String(sourceInfo.description || '').trim()) {
      const description = await translateSourceText(sourceInfo.description, 5000);
      if (description) suggestions.descriptionFa = description;
      else warnings.push('توضیحات منبع پیدا شد اما ترجمه فارسی معتبر دریافت نشد؛ متن اصلی وارد آرشیو نشد.');
    }
    if (!String(current.summary || '').trim() && String(sourceInfo.summary || '').trim()) {
      const summary = await translateSourceText(sourceInfo.summary, 2000);
      if (summary) suggestions.summary = summary;
      else warnings.push('خلاصه منبع پیدا شد اما ترجمه فارسی معتبر دریافت نشد؛ متن اصلی وارد آرشیو نشد.');
    }
    if (!String(current.descriptionFa || '').trim() && !suggestions.descriptionFa) missing.push('توضیحات فارسی تأییدشده');
    if (!evidence.length && sourceUrl) {
      evidence.push({ field: 'لینک ارائه‌شده', source: sourceUrl, note: 'لینک اصلی برای استخراج فراداده استفاده شد؛ محتوای کامل آن در بسته پژوهش موجود نیست.' });
    }
    const descriptionDecision = String(current.descriptionFa || '').trim() ? 'keep'
      : suggestions.descriptionFa ? 'revise' : 'insufficient_evidence';
    return NextResponse.json({
      suggestions,
      descriptionDecision,
      descriptionReason: descriptionDecision === 'keep'
        ? 'توضیحات موجود حفظ شدند؛ منبع مستقل کافی برای جایگزینی آن‌ها وجود ندارد.'
        : descriptionDecision === 'revise'
          ? 'متن توضیحی استخراج‌شده از منبع خارجی به فارسی ترجمه شد؛ پیش از اعمال آن را بررسی کنید.'
          : 'شواهد کافی برای پیشنهاد توضیحات فارسی پیدا نشد.',
      warnings,
      missing,
      evidence,
      sourceUrl,
      sourceTitle: String(sourceInfo.title || '').slice(0, 300),
      note: 'حالت بازیابی فعال شد: لینک‌ها و شواهد خارجی قابل مشاهده‌اند، اما برای تحلیل زبانی کامل باید سرویس مدل هوش مصنوعی روی سرور پیکربندی و در دسترس باشد.',
    }, { headers: { 'Cache-Control': 'no-store' } });
  }
}
