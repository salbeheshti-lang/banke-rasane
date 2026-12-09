import { NextRequest, NextResponse } from 'next/server';
import ZAI from 'z-ai-web-dev-sdk';
import { gatePermissionAny } from '@/lib/server-auth';
import { fixZwnj } from '@/lib/persian-text';

export const runtime = 'nodejs';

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

  try {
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

    const zai = await ZAI.create();
    const completion = await zai.chat.completions.create({
      messages: [
        {
          role: 'system',
          content: [
            'تو دستیار پژوهشی و ویراستار آرشیو تخصصی برنامه‌های تلویزیونی «بانک رسانه» هستی.',
            'داده‌های ورودی شامل فرم فعلی، اطلاعات لینک اصلی و در صورت وجود sourceInfo.research است. research ممکن است شامل ویکی‌پدیا، ویکی‌داده و نتیجه‌های جست‌وجوی وب Bing با عنوان تطبیق‌یافته باشد. نتیجه‌های Bing فقط عنوان، نشانی و خلاصهٔ موتور جست‌وجو هستند و نباید به‌عنوان متن کامل صفحه یا منبع کاملاً راستی‌آزمایی‌شده معرفی شوند؛ منابع با sourceClass=official_broadcaster اولویت دارند اما باز هم باید با شواهد ورودی سنجیده شوند. فقط منابع واقعاً موجود در ورودی را بررسی‌شده اعلام کن و هرگز ادعای بررسی صفحه‌ای را که متنش ارائه نشده نکن.',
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
    return NextResponse.json({ error: 'بررسی هوشمند انجام نشد؛ اطلاعات فرم تغییر نکرده است.' }, { status: 502 });
  }
}
