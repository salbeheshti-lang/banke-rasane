# برنامهٔ مرجع مهاجرت کامل بانک‌رسانه به VPS

- تاریخ تهیه: ۱۴۰۵/۱۰/۰۲ (۲۳ دسامبر ۲۰۲۶)
- مخزن: salbeheshti-lang/banke-rasane
- وضعیت: سند برنامه‌ریزی؛ مجوز خرید سرور، تغییر معماری زنده، انتقال داده یا خاموش‌کردن Cloudflare نیست.
- شاخهٔ سند: docs/vps-full-migration-plan-2026-12-23

## ۱. تصمیم دربارهٔ فضای ۱۰۰ گیگابایتی رایانهٔ شخصی

فضای D:\BankResaneh-Storage روی رایانهٔ شخصی کاربر، در معماری نهایی VPS جزو نیازمندی‌ها نیست و از برنامهٔ استقرار مرکزی کنار گذاشته می‌شود.

- فایل‌های اصلی رسانه‌ای در دیسک دائمی VPS نگهداری می‌شوند.
- رایانه‌های کاربران، EXE، مرورگر و PWA محل نگهداری نسخهٔ اصلی فایل‌ها نیستند.
- کش موقت مرورگر/دستگاه، در صورت نیاز، فقط کش قابل‌بازسازی است و مرجع داده محسوب نمی‌شود.
- در حالت مرکزی، قطع اینترنت به معنی عدم دسترسی به داده‌های مرکزی است؛ آرشیو آفلاین محلی جزو این طرح نیست، مگر بعداً جداگانه درخواست شود.
- ثابت فعلی MEDIA_STORAGE_LIMIT_BYTES = 100 GiB در کد، محدودیت فضای ذخیره‌سازی برنامه است و با فضای ۱۰۰ گیگابایتی رایانه یکی نیست. هنگام پیاده‌سازی VPS باید این محدودیت به سیاست ظرفیت سرور تبدیل یا با تصمیم صریح حذف شود؛ نباید بی‌بررسی همان سقف را به VPS تحمیل کرد.
- ظرفیت VPS بر اساس حجم واقعی رسانه‌های موجود، رشد مورد انتظار، فضای دیتابیس/موقت و فضای لازم برای بازیابی انتخاب می‌شود. هیچ ظرفیت قطعی پیش از اندازه‌گیری اعلام نمی‌شود.
- فضای پشتیبان مستقل و خارج از VPS همچنان الزامی است؛ حذف فضای محلی کاربر به معنی حذف Backup نیست.

## ۲. معماری مقصد

Web / PWA / EXE / APK
          |
        HTTPS
          |
   Caddy / Reverse Proxy
          |
    Next.js + Bun API
          |
   +------+----------------+
   |                       |
SQLite پایدار          دیسک رسانه VPS
                       images / videos / pdf / documents
   |
Backup رمزگذاری‌شده و خارج از VPS

### اصول معماری

1. یک API مرکزی و یک منبع دادهٔ اصلی برای همهٔ نسخه‌ها.
2. تمام مسیرهای Next.js موردنیاز محصول نیز باید روی VPS اجرا شوند؛ انتقال Bun به‌تنهایی کافی نیست.
3. کلیدهای Tavily، Firecrawl، مدل‌های هوش مصنوعی، بله و سایر ارائه‌دهندگان فقط در محیط امن سرور نگهداری شوند.
4. شناسه‌ها و ارجاع‌های رسانه تا حد ممکن بدون تغییر حفظ شوند.
5. Cloudflare D1 و Backblaze B2 پس از مهاجرت موفق، فقط تا پایان دورهٔ بازگشت به‌صورت منبع قبلیِ فقط‌خواندنی باقی بمانند.
6. هیچ Dual-write دائمی بین دو معماری ایجاد نشود؛ در دورهٔ انتقال، روش همگام‌سازی کنترل‌شده و قابل ممیزی استفاده شود.
7. Render وابستگی مقصد نیست.
8. هیچ داده یا منبع قبلی تا پذیرش و تأیید بازیابی حذف نشود.

## ۳. آنچه در مخزن از قبل وجود دارد

بر اساس بررسی کد و مستندات موجود:

- سرویس API مبتنی بر Bun و SQLite وجود دارد.
- ماژول ذخیره‌سازی روی فایل‌سیستم وجود دارد.
- ماژول B2 نیز وجود دارد.
- سرویس سلامت GET /api/health وجود دارد.
- EXE مسیر اتصال به سرور مرکزی، ذخیرهٔ انتخاب سرور در central-server.json و تست اتصال دارد.
- مستندات API-SERVER-SWITCHING.md و mini-services/api-service/DEPLOYMENT.md مبنای استقرار فعلی‌اند.
- Caddy و پیکربندی Reverse Proxy مستند شده‌اند.
- در media-storage.mjs حالت Production فعلی بدون تنظیم کامل B2 عمداً fail-closed است؛ برای VPS باید provider امن و صریحِ local-disk در Production اضافه شود.
- در migration-manifest.mjs فعلی، allowlist مهاجرت شامل ۱۱ جدول است. این تعداد به‌تنهایی اثبات پوشش کامل D1 نیست؛ ممیزی همهٔ جداول D1 و قابلیت‌های افزوده‌شده الزامی است.
- پروژهٔ فعلی نشانه‌هایی از مسیر APK کامل و آماده در وابستگی‌های اصلی ندارد؛ وجود پروژهٔ Android، ابزار ساخت و زنجیرهٔ امضا باید جداگانه بررسی و تکمیل شود.

## ۴. انتخاب دیتابیس

گزینهٔ شروع، ارزیابی SQLite موجود در Bun است؛ زیرا API فعلی از آن استفاده می‌کند و انتقال به آن احتمالاً کم‌تغییرتر است.

پیش از قطعی‌کردن SQLite باید موارد زیر سنجیده شود:
- تعداد کاربران هم‌زمان و الگوی نوشتن؛
- حجم و نرخ تغییر سوابق و فعالیت‌ها؛
- قفل نوشتن، WAL، نگهداری و بازیابی؛
- امکان Backup سازگار با دیتابیس فعال؛
- رفتار پس از قطع برق یا پرشدن دیسک.

اگر آزمون بار و الگوی هم‌زمانی نشان دهد SQLite مناسب نیست، PostgreSQL به‌عنوان گزینهٔ جایگزین بررسی می‌شود؛ اما این گزینه مستلزم تغییر adapter، schema و تست‌های مهاجرت است و نباید بی‌دلیل انتخاب شود.

## ۵. بسته‌های کاری مهاجرت

### W1 — ممیزی و نقشهٔ داده
- استخراج schema کامل D1 و مقصد.
- فهرست تمام جدول‌ها، viewها، indexها، triggerها و روابط.
- تطبیق با allowlist فعلی ۱۱ جدولی.
- تعیین تکلیف هر جدول: انتقال، بازسازی، حذف عمدی با دلیل، یا دادهٔ موقت.
- بررسی رمزهای هش‌شده، اطلاعات رمزگذاری‌شده، تنظیمات، سوابق، quotaها و داده‌های پژوهش دکور.
- تعیین سیاست نشست‌ها؛ نشست‌های فعال در صورت عدم امکان انتقال امن باطل و ورود مجدد درخواست شود.

### W2 — آماده‌سازی سرویس مرکزی
- استقرار Next.js و Bun API روی یک محیط VPS آزمایشی.
- نگهداری DB و فایل‌ها روی volumeهای دائمی.
- افزودن provider دیسک VPS برای Production با کنترل مسیر، نوع فایل، quota، atomic write، hash و مدیریت هم‌زمانی.
- اطمینان از اینکه فایل‌ها در مسیر موقت/ephemeral قرار نمی‌گیرند.
- انتقال تمام routeهای لازم از Worker به deployment مرکزی.
- یکپارچه‌سازی احراز هویت و نقش‌های manager، admin و viewer.
- حفظ مرز اسرار: هیچ کلید سرویس در مرورگر، EXE یا APK قرار نگیرد.

### W3 — انتقال دیتابیس
- ابزار export/import نسخه‌دار و قابل تکرار.
- انتقال chunk-based با checkpoint و resume.
- حفظ primary keyها و روابط.
- اعتبارسنجی schema، تعداد رکوردها و digest هر جدول.
- آزمون import تکراری و قطع‌شدن وسط انتقال.
- گزارش دقیق رکوردهای ناموفق؛ بدون إسقاط خاموش داده.

### W4 — انتقال رسانه
- فهرست‌برداری از B2 و ثبت key، size، MIME و SHA-256.
- انتقال streaming به VPS؛ بدون بارگذاری کل آرشیو در RAM.
- حفظ شناسهٔ رسانه و مسیر مرجع در رکوردها.
- retry و checkpoint برای فایل‌های بزرگ.
- تطبیق SHA-256 مبدأ و مقصد.
- گزارش رسانه‌های orphan، گمشده یا دارای رکورد بدون فایل.
- تست Range requests برای پخش ویدئو و دانلود فایل.

### W5 — امنیت، پایداری و عملیات
- HTTPS اجباری و Caddy.
- SSH کلیدمحور و محدودسازی دسترسی مدیریتی.
- firewall و فقط پورت‌های ضروری.
- rate limit و محافظت ورود.
- نگهداری امن secrets و چرخش آن‌ها.
- مانیتورینگ CPU، RAM، disk، latency، خطاها و سلامت Backup.
- Backup رمزگذاری‌شدهٔ دیتابیس و رسانه به مقصدی مستقل از VPS.
- آزمون بازیابی کامل و ثبت زمان واقعی RPO/RTO.

### W6 — سازگاری نسخه‌ها
- Web و PWA به API مرکزی VPS متصل شوند.
- EXE از قابلیت اتصال مرکزی موجود استفاده کند؛ رفتار fallback محلی باید با تصمیم «بدون آرشیو محلی به‌عنوان مرجع» هماهنگ شود.
- APK به همان قرارداد API متصل شود.
- برای هر چهار نسخه، تست login، role، CRUD، media، translation، AI، PDF/Excel و انتشار اجتماعی انجام شود.
- به‌روزرسانی و rollback هر خروجی آزمایش شود.
- همهٔ خروجی‌ها از یک release SHA ساخته شوند.

### W7 — Cutover و بازگشت
- یک بازهٔ توقف نوشتن تعیین شود.
- آخرین تغییرات D1 و B2 منتقل شوند.
- manifest و hash نهایی تطبیق داده شوند.
- DNS/آدرس API و تنظیمات کلاینت‌ها به VPS تغییر کند.
- Cloudflare و B2 قبلی تا پایان دورهٔ پذیرش دست‌نخورده و فقط‌خواندنی بمانند.
- اگر هر معیار حیاتی شکست خورد، مسیر قبلی فعال شود؛ نوشتن هم‌زمان در هر دو سمت ممنوع است.
- حذف منابع قبلی فقط با تأیید جداگانه پس از اثبات بازیابی انجام شود.

## ۶. معیارهای پذیرش

مهاجرت فقط وقتی موفق است که همهٔ موارد زیر پاس شوند:

- تطبیق کامل schema و فهرست جدول‌های موردنیاز.
- برابری تعداد رکوردها و digest داده‌ها.
- تطبیق ۱۰۰٪ فایل‌های منتقل‌شده با SHA-256؛ استثناها باید صریح و تعیین تکلیف شده باشند.
- نبود رکورد رسانه‌ای با فایل مفقود، مگر موارد مستند و تأییدشده.
- تست manager/admin/viewer و مرزبندی مجوزها.
- تست کامل عملیات برنامه‌ها، کاربران، گزارش‌ها، ترجمه، پژوهش دکور، AI و انتشار اجتماعی.
- تست هم‌زمانی چند کاربر و چند دستگاه.
- تست ویدئو، Range streaming، آپلود حجیم و PDF.
- تست Backup و Restore روی محیط جداگانه.
- تست قطع و بازگشت سرویس و rollback.
- تأیید برابری قابلیت‌های Web/PWA/EXE/APK.

## ۷. کارهایی که تا پیش از تهیه VPS قابل انجام‌اند

این کارها نباید به سهمیهٔ live D1 وابسته باشند:

1. ممیزی ایستای schemaها، migrations و adapterها.
2. بررسی پوشش ۱۱ جدول فعلی و تهیهٔ فهرست شکاف‌ها؛ بدون خواندن زندهٔ D1 تا بازگشت سهمیه.
3. بررسی کد ذخیره‌سازی فایل و طراحی provider امن VPS.
4. بررسی routeهای Next.js که باید روی میزبان مرکزی اجرا شوند.
5. بررسی اتصال EXE به سرور مرکزی و رفتار fallback.
6. بررسی وضعیت PWA، APK و زنجیرهٔ به‌روزرسانی.
7. نوشتن تست‌های unit و integration محلی بدون دسترسی به D1/B2 اصلی.
8. تهیهٔ runbook استقرار، Backup، Restore، پایش و rollback.
9. برآورد ظرفیت پس از استخراج اندازهٔ واقعی داده و رسانه؛ بدون فرض ۱۰۰ گیگابایت برای رایانهٔ کاربر.

## ۸. مرزبندی با مسیر فعال فعلی

تا زمانی که تصمیم مهاجرت کامل VPS جداگانه تأیید نشده است:
- مسیر فعال Cloudflare Worker + D1 + B2 ادامه دارد.
- این سند به معنی تغییر مقصد انتشار فعلی نیست.
- هیچ Worker، D1، B2، Render یا دادهٔ واقعی به‌خاطر این برنامه تغییر نمی‌کند.
- کارهای مشترک و قابل استفاده در هر دو معماری (تست‌ها، schema audit، media integrity، auth و API parity) در مسیر فعلی ادامه پیدا می‌کنند.
- قابلیت‌های VPS فقط در شاخهٔ مستقل و با PR قابل بازبینی توسعه می‌شوند؛ نه با تغییر ناگهانی مسیر فعال.

## ۹. تصمیم‌های باز

- محل VPS و ارائه‌دهنده: هنوز انتخاب نشده.
- دامنه و DNS: هنوز تعیین نشده.
- اندازهٔ دیسک: پس از اندازه‌گیری داده و رشد انتخاب می‌شود.
- SQLite یا PostgreSQL: پس از آزمون بار نهایی می‌شود.
- سیاست آفلاین EXE: در طرح پایه، آرشیو مرکزی آنلاین است و ذخیرهٔ محلی کاربر مرجع نیست.
- سقف ذخیره‌سازی رسانه: سقف ۱۰۰ GiB فعلی باید جداگانه بازبینی شود؛ فضای محلی PC الزام نیست.
- دورهٔ نگهداری Cloudflare D1 و B2 برای rollback: هنگام cutover تعیین می‌شود.

## ۱۰. ثبت پیشرفت

| شناسه | کار | وضعیت |
|---|---|---|
| VPS-01 | تهیهٔ این سند و ثبت مسیر پایدار | انجام‌شده |
| VPS-02 | ممیزی کامل D1 در برابر مقصد SQLite | ممیزی ایستا تکمیل‌تر شد؛ جداول ماندگار جاافتاده و نیاز به adapter مستقل D1 ثبت شد؛ تأیید زنده پس از رفع محدودیت |
| VPS-03 | بررسی provider ذخیره‌سازی Production روی دیسک VPS | مانع کد تأیید شد: Production فقط B2 را می‌پذیرد؛ provider دیسک پایدار VPS و quota قابل‌تنظیم لازم است |
| VPS-04 | ممیزی routeهای Next.js و Bun برای برابری | مانع معماری تأیید شد: central-d1.ts خارج Cloudflare دیتابیس نمی‌دهد؛ adapter مستقل لازم است؛ inventory اولیه ۶۹/۳۳ مسیر |
| VPS-05 | طراحی انتقال B2 به دیسک VPS | مسیر فعلی B2→B2 است و انتقال B2→filesystem VPS را انجام نمی‌دهد؛ ابزار مستقل لازم است |
| VPS-06 | تست و runbook استقرار/بازیابی | تست‌های خودکار فعلی سبز؛ تست Restore واقعی VPS هنوز انجام نشده |
| VPS-07 | تهیه VPS و اجرای محیط آزمایشی | وابسته به تصمیم و تهیه سرور |

---

**قاعدهٔ تغییر سند:** هر تصمیم جدید، تغییر وضعیت یا نتیجهٔ تست باید در همین فایل ثبت شود. این فایل مرجع واحد برنامهٔ مهاجرت VPS است؛ مسیر اجرایی Cloudflare فعلی جداگانه ادامه پیدا می‌کند.


## ۱۱. پیش‌ممیزی مسیر فعلی و نتایج تا ۱۴۰۵/۱۰/۰۲

### وضعیت شاخه و CI
- اصلاح B2 در PR شمارهٔ 303 با عنوان Fix B2 media migration manifest overlap and fail-fast checks به main ادغام شده است.
- SHA مرجع main در زمان این بررسی: 4e4a6232cdfdd570cfb5d025d392e4f09feee610.
- اجرای Quality checks روی شاخهٔ اصلاح B2 با SHA 6b42f8897db69c8d38eb2afbdb34ccde7b65f34b موفق بوده است.
- Cloudflare Preview و Audit program decor images روی همان SHA موفق بوده‌اند.
- تست‌های CI شامل build و smoke test Worker، browser/PWA login، typecheck، lint، تست API، تست ذخیره‌سازی محلی 100 GiB، B2 adapter، B2 migration، schema D1، migration manifest، احراز هویت مرکزی و تست‌های AI/ترجمه بوده‌اند.
- این نتایج تست خودکار و Preview هستند؛ به معنی تأیید live D1 یا اثبات انتقال کامل داده نیستند.

### شکاف مهمی که ممیزی ایستا پیدا کرد
مخزن ۲۶ فایل SQL migration دارد. در مقابل، allowlist فعلی در migration-manifest.mjs و mini-services/d1-migration-worker/index.js فقط ۱۱ جدول را برای انتقال ردیفی پوشش می‌دهد:
users، shows، custom_genres، genre_files، user_suggestions، activity_log، show_revisions، social_bot_credentials، social_official_publishers، app_migrations و seeded_shows.

مهاجرت‌نامه‌ها جداول دیگری نیز تعریف می‌کنند. بعضی از آن‌ها موقت یا کنترلی‌اند و نباید دادهٔ قبلی‌شان منتقل شود؛ اما چند مورد ماندگار باید تعیین تکلیف شوند، از جمله:
- app_settings
- user_favorites
- media_attributions
- ai_usage_events و ai_usage_meta
- ai_usage_attempts
- decor_source_reviews

media_objects در Worker از mediaFiles manifest به‌صورت جداگانه ساخته می‌شود؛ این مسیر باید از نظر حفظ show_num، created_by، زمان‌ها، checksum و ارتباط با media attribution بازبینی شود. بنابراین نباید آن را معادل انتقال کامل metadata رسانه فرض کرد.

### اقدام باز تا رفع محدودیت D1
1. ساخت ماتریس همهٔ جداول D1 در برابر منبع SQLite و مقصد؛ با طبقه‌بندی «دادهٔ ماندگار»، «موقت/قابل بازسازی» و «کنترلی».
2. گسترش manifest/export/import برای همهٔ داده‌های ماندگارِ لازم یا مستندسازی دلیل حذف هر مورد.
3. بازبینی کامل metadata رسانه و روابط media_objects.
4. اجرای تست‌های محلی/CI برای import مجدد، checkpoint، rollback و digest.
5. پس از بازگشت سهمیه، خواندن زندهٔ schema و شمارش D1 و تطبیق آن با ماتریس؛ تا آن زمان هیچ live read یا write انجام نمی‌شود.

### تفکیک نتیجه از فرض
- تأییدشده: ۲۶ migration در مخزن موجود است؛ importer ردیفی فعلی ۱۱ جدول را فهرست می‌کند؛ CI و Previewهای فوق موفق‌اند.
- هنوز تأییدنشده: تعداد زندهٔ رکوردها و schema فعلی D1، کامل بودن metadata رسانه، و برابری واقعی D1 با منبع SQLite.


### پیش‌ممیزی میزبانی API و کلاینت‌ها
- در درخت main، ۶۹ فایل route.ts در مسیر Next.js API دیده می‌شود؛ در سرویس Bun نیز ۳۳ مسیر صریح با مقایسهٔ pathname شناسایی شد. جست‌وجوی کد برای getCentralDatabase نیز ۵۰ فایل route در src/app/api را نشان داد که مستقیماً یا از helper مرکزی به D1 وابسته‌اند. این اعداد مستقیماً قابل قیاس نیستند، اما نشان می‌دهند انتقال صرف Bun کافی نیست و باید inventory مسیر به مسیر تهیه شود.
- مستندات EXE می‌گویند در حالت اتصال مرکزی، سرویس محلی Bun روی 127.0.0.1:3002 همچنان اجرا می‌شود و به‌عنوان fallback/مسیر بازگشت محلی در دسترس است. از کد بررسی‌شده، fallback خودکار و بی‌صدای هر درخواست هنگام قطع VPS اثبات نشده؛ اما باقی‌ماندن دیتابیس محلی و امکان بازگشت به آن با هدف «یک آرشیو مرکزی» تعارض دارد و باید با تست قطع شبکه روشن شود. سیاست پایهٔ پیشنهادی: در حالت مرکزی، خطای اتصال آشکار و عملیات نوشتن متوقف شود؛ بازگشت به آرشیو محلی فقط با انتخاب آگاهانه و هشدار روشن، ترجیحاً read-only.
- package.json فعلی وابستگی @capacitor را نشان نمی‌دهد و در فهرست فایل‌های مخزن نیز پروژهٔ Android/Gradle مشاهده نشد؛ بنابراین APK هنوز یک workstream مستقل برای ایجاد و اعتبارسنجی زنجیرهٔ ساخت و امضا دارد.


## ۱۲. ممیزی تکمیلی ذخیره‌سازی و انتقال رسانه — ۱۴۰۵/۱۰/۰۲

### ۱۲.۱ مانع provider در محیط Production
بررسی مستقیم `mini-services/api-service/media-storage.mjs` نشان داد:
- در `NODE_ENV=production` اگر هر پنج متغیر B2 تنظیم نشده باشند، برنامه با خطا متوقف می‌شود؛ local filesystem provider فقط برای محیط غیر Production انتخاب می‌شود.
- این رفتار برای جلوگیری از نوشتن روی دیسک ephemeral درست و fail-closed است، اما برای معماری مقصد VPS با دیسک دائمی باید provider جدید و صریحی مثل `MEDIA_STORAGE_PROVIDER=local` به همراه الزام `BANKRESANEH_STORAGE_ROOT`، کنترل persistent volume و اعتبارسنجی startup طراحی شود.
- انتخاب local در Production نباید از نبودن B2 به‌صورت خودکار استنباط شود؛ باید opt-in صریح باشد تا استقرار اشتباه روی filesystem موقت باعث از دست‌رفتن داده نشود.
- سقف 100 GiB هم اکنون ثابت کدنویسی شده و متن خطای ذخیره‌سازی همین عدد را اعلام می‌کند. در نسخه VPS باید quota از env/config خوانده شود، با فضای آزاد واقعی volume مقایسه شود و مقدار فعال در health/metrics نمایش داده شود.
- تست‌های موجود، مسیر محلی را در تست‌ها و development می‌پوشانند و fail-closed بودن Production بدون B2 را نیز بررسی می‌کنند؛ هنوز تستی برای provider دیسک Production VPS وجود ندارد.

### ۱۲.۲ ریسک metadata رسانه در importer فعلی
در `mini-services/d1-migration-worker/index.js`، تابع `importMediaManifest` برای فایل‌های manifest مقادیر زیر را می‌سازد:
- `created_by = 0`
- `created_at` از `modifiedAt` فایل
- `show_num = null`
- `deleted_at = null`

اما manifest فایل‌سیستم که در `media-storage.mjs` ساخته می‌شود فقط id، filename، category، MIME، size، SHA-256 و modifiedAt را دارد و مالک یا شماره برنامه را حمل نمی‌کند. بنابراین این مسیر فعلی نمی‌تواند به‌تنهایی metadata رابطه‌ای کامل را حفظ کند. برای مهاجرت VPS باید ردیف‌های واقعی `media_objects` و جدول `media_attributions` از D1 به‌صورت مستقل و کامل صادر شوند و ارتباط آن‌ها با فایل‌های واقعی بر اساس ID/object_key/hash تطبیق داده شود؛ manifest فایل صرفاً برای تأیید بایت‌های رسانه استفاده شود، نه بازسازی metadata دیتابیس.

### ۱۲.۳ تفکیک ابزار B2 موجود از مهاجرت VPS
مستند `docs/B2-MEDIA-MIGRATION.md` و ابزار `scripts/b2-media-migration.mjs`، گردش‌کار کنترل‌شدهٔ B2 به B2 را پیاده می‌کنند (با dry-run، بررسی SHA-256، apply جداگانه و بدون حذف منبع). این ابزار انتقال مستقیم B2 به دیسک VPS نیست و نباید برای آن استفاده یا به‌عنوان قابلیت انجام‌شده گزارش شود.
برای مقصد VPS به ابزار جداگانه‌ای نیاز است که:
1. manifest کامل D1 را به‌عنوان مرجع اشیای فعال بخواند؛
2. از B2 به‌صورت streaming دانلود کند و کل فایل را در RAM نگه ندارد؛
3. فایل را با نام/شناسهٔ امن و مسیر دسته‌بندی‌شده در volume دائمی VPS بنویسد؛
4. طول، MIME و SHA-256 را قبل از ثبت/تأیید نهایی کنترل کند؛
5. checkpoint، retry و resume داشته باشد؛
6. فهرست missing، orphan، duplicate و mismatch تولید کند؛
7. در حالت پیش‌فرض فقط dry-run باشد و هیچ شیء مبدأ را حذف نکند.

### ۱۲.۴ وضعیت کارهای قابل انجام بدون live D1
- [x] تأیید رفتار fail-closed provider در Production.
- [x] تأیید ثابت بودن سقف 100 GiB و وابستگی متن خطا به آن.
- [x] تأیید اینکه media filesystem manifest فاقد مالک و ارتباط برنامه است.
- [x] تفکیک ابزار B2→B2 از ابزار موردنیاز B2→VPS.
- [ ] طراحی قرارداد provider دیسک Production و متغیرهای تنظیم آن.
- [ ] طراحی تست‌های unit برای مسیر، symlink، quota، atomic write، هم‌زمانی، Range و restart persistence.
- [ ] طراحی manifest مهاجرت دیتابیس رسانه با حفظ تمام ستون‌های metadata و attribution.
- [ ] طراحی ابزار streaming B2→VPS و تست قطع/ادامهٔ انتقال.
- [ ] اجرای تست‌ها و CI روی شاخهٔ مستقل؛ بدون انتشار روی main یا تغییر Worker فعال.

**محدودیت دسترسی:** هیچ query زنده‌ای به D1 یا B2 در این ممیزی اجرا نشده است. موارد بالا فقط از روی کد و مستندات مخزن تأیید شده‌اند.


## ۱۳. وابستگی مستقیم API مرکزی به Cloudflare D1 — یافتهٔ معماری

بررسی `src/lib/central-d1.ts` و routeهای مرکزی نشان داد:
- تابع `getCentralDatabase()` فقط از `getCloudflareContext().env.BANKRESANEH_DB` دیتابیس می‌گیرد و در runtime غیر Cloudflare مقدار `null` برمی‌گرداند.
- مسیر `src/app/api/[...path]/route.ts` در Cloudflare عمداً fail-closed است و فقط در Node/Electron محلی، با `BANKRESANEH_API_BASE` به Bun proxy می‌کند.
- بنابراین استقرار مستقیم Next.js فعلی روی VPS، بدون تغییر معماری دسترسی داده، معادل استقرار کامل برنامه نیست؛ مسیرهای مرکزی که `getCentralDatabase()` را صدا می‌زنند در Node/VPS دیتابیس ندارند.
- این مانع با تنظیم یک env ساده حل نمی‌شود؛ قرارداد فعلی D1-specific است و باید adapter واقعی برای مقصد ایجاد شود.

### راه‌حل لازم پیش از VPS
1. تعریف interface مشترک برای query/statement/transaction و عملیات موردنیاز routeهای مرکزی.
2. پیاده‌سازی adapter D1 برای مسیر Cloudflare فعلی، بدون تغییر رفتار آن.
3. پیاده‌سازی adapter SQLite برای VPS بر اساس Bun SQLite یا Node driver مورد تأیید؛ اگر آزمون بار SQLite را رد کرد، adapter PostgreSQL جداگانه.
4. حذف وابستگی routeها به نوع binding D1 و انتقال تفاوت dialectها به adapter/migration layer.
5. تبدیل عملیات batch/transaction، binding، first/all/run، schema introspection و FTS به قرارداد روشن و آزمون‌شده.
6. اجرای route contract tests روی هر دو adapter و اثبات یکسانی status code، JSON response، authorization و اثر داده‌ای.
7. حفظ Cloudflare به‌عنوان مسیر فعال تا زمانی که adapter و تمام routeهای لازم در محیط آزمایشی VPS قبول شوند.

### ماتریس اولیهٔ داده برای مهاجرت
این ماتریس از ۲۶ migration موجود در مخزن استخراج شده است؛ تعیین وضعیت زنده و شمارش واقعی هر جدول هنوز به live D1 وابسته است.

| گروه | جداول/ساختارها | تصمیم اولیه |
|---|---|---|
| دادهٔ اصلی و حساب‌ها | users، shows، custom_genres، genre_files، user_suggestions، activity_log، show_revisions | انتقال با حفظ کلیدها و روابط |
| تنظیمات و اسرار | app_settings، social_bot_credentials، social_official_publishers | انتقال؛ حفظ ciphertext و کلیدهای رمزنگاری متناظر یا decrypt/re-encrypt کنترل‌شده |
| رسانه و مجوز منبع | media_objects، media_attributions | انتقال metadata و attribution؛ تطبیق جداگانهٔ فایل‌ها با SHA-256 |
| علاقه‌مندی‌ها | user_favorites | انتقال |
| سوابق مصرف و ممیزی AI | ai_usage_events، ai_usage_meta، ai_usage_attempts | انتقال به‌عنوان سابقه و مبنای گزارش/سهمیه؛ سیاست reset جداگانه مستند شود |
| تصمیم‌های پژوهش دکور | decor_source_reviews | انتقال؛ سوابق رد/تأیید منابع نباید گم شوند |
| وضعیت seed/schema | seeded_shows، app_migrations | انتقال یا reconcile با migrationهای مقصد؛ بدون دوباره‌کاری |
| جست‌وجوی مشتق‌شده | shows_fts و triggerهای آن | بازسازی از shows؛ انتقال محتوای FTS به‌عنوان منبع اصلی لازم نیست |
| نشست و challenge موقت | sessions، login_challenges | باطل‌سازی کنترل‌شده؛ ورود مجدد کاربران |
| محدودیت‌های موقت | login_rate_limits، translation_rate_buckets، social_publish_rate_limits، social_discovery_rate_limits، smart_assistant_rate_limits، fetch_show_info_rate_limits، program_analysis_rate_limits، decor_qwen_rate_limits، program_text_optimization_rate_limits | بازسازی/شروع مجدد طبق سیاست امنیتی و quota؛ نه انتقال کورکورانه |
| رزروهای موقت | media_upload_reservations | فقط رزروهای معتبر در زمان cutover تعیین تکلیف شوند؛ رزرو منقضی منتقل نشود |
| کنترل اجرای مهاجرت | central_migration_runs، central_migration_chunks | دادهٔ عملیاتی مهاجرت قبلی محسوب می‌شوند؛ برای اجرای جدید شناسه و گزارش مستقل بسازیم، نه کپی کورکورانه |
| ایندکس‌ها و triggerها | indexes، triggers و constraints | از migrationهای نسخه‌دار مقصد ساخته و پس از انتقال با schema introspection تطبیق داده شوند |

### کلیدهای رمزنگاری که باید حفظ شوند
- `BANKRESANEH_AI_ENCRYPTION_KEY`: برای decrypt کردن کلیدهای AI ذخیره‌شده در `app_settings.ai_provider_credentials` استفاده می‌شود.
- `BANKRESANEH_SOCIAL_ENCRYPTION_KEY`: برای decrypt کردن توکن‌های رمزگذاری‌شدهٔ `social_bot_credentials` استفاده می‌شود.
- این مقادیر نباید در Git، گزارش عمومی، فایل manifest یا پیام‌های چت قرار گیرند. انتقال آن‌ها فقط از مسیر secret manager/کانال امن انجام می‌شود.
- اگر کلید رمزنگاری مقصد عوض شود، باید قبل از cutover یک فرایند re-encryption کنترل‌شده و قابل بازگشت طراحی و آزمایش شود؛ کپی ciphertext به‌تنهایی کافی نیست.

### وضعیت کارهای قابل انجام بدون live D1
- [x] تأیید اینکه `getCentralDatabase()` خارج Cloudflare مقدار null می‌دهد.
- [x] تأیید اینکه catch-all API route فعلی در Cloudflare به‌صورت عمدی 503 می‌دهد و proxy قدیمی فقط برای Node/Electron محلی است.
- [x] استخراج ماتریس اولیهٔ داده‌های ماندگار، موقت، مشتق‌شده و کنترلی از migrationهای مخزن.
- [x] شناسایی دو کلید رمزنگاری محیطی که برای بازیابی اسرار ذخیره‌شده لازم‌اند.
- [x] شمارش اولیهٔ routeهای دارای ارجاع getCentralDatabase: تعداد ۵۰ فایل route در جست‌وجوی کد main.
- [ ] دسته‌بندی دقیق هر route به CRUD/auth/media/AI/research/report/social و بررسی وابستگی‌های مستقیم و غیرمستقیم آن.
- [ ] طراحی و پیاده‌سازی database adapter بدون تغییر مسیر Cloudflare فعال.
- [ ] تست تطبیق رفتار D1 و SQLite برای routeهای مرکزی.
- [ ] تهیهٔ برنامهٔ امن انتقال کلیدهای رمزنگاری و آزمون decrypt در محیط staging.


## ۱۴. ممیزی PRهای باز و ایمنی استقرار QA — ۱۴۰۵/۱۰/۰۲

### وضعیت شاخهٔ مرجع QA
PR شمارهٔ 181 هنوز Draft/Open است و شاخهٔ `fix/qa-reports-users-activity-2026-12-09` را به‌عنوان head دارد؛ base آن `fix/preview-real-acceptance-2026-12-08` است، نه main. توضیحات PR، Worker و D1 آزمایشی را مشخص می‌کند و می‌گوید تغییرات Main دست‌نخورده می‌مانند. این PR شامل تغییرات گسترده و تاریخچهٔ طولانی است؛ نباید صرفاً به‌خاطر باز بودن آن merge یا rebase خودکار شود.
- در PR شمارهٔ 181 review ثبت‌شده‌ای وجود ندارد.
- PR شمارهٔ 181 در این ممیزی merge یا deploy نشده است.
- CI روی SHA فعلی main یعنی `4e4a6232cdfdd570cfb5d025d392e4f09feee610` سه workflow موفق نشان می‌دهد: Quality checks، Cloudflare Preview و Audit program decor images. این وضعیت جایگزین تست دستی QA یا بررسی live D1 نیست.

### PR شمارهٔ 295 — فرم دکور و مسیر Qwen
- PR هنوز Draft/Open است و head آن `feat/decor-auto-fill-form-structure-2026-12-22` است.
- فایل `.github/workflows/deploy-decor-form-qa.yml` با هر push به همین feature branch، migrationهای QA را اعمال و Worker مشترک QA را deploy می‌کند.
- migrationهای `0022_decor_form_dimensions.sql` و `0023_decor_qwen_rate_limits.sql` در مخزن/شاخهٔ مرجع QA از قبل وجود دارند؛ اجرای دوبارهٔ آن‌ها می‌تواند با ستون‌ها/تاریخچهٔ migration موجود تعارض داشته باشد.
- review مورخ ۲۲ دسامبر دقیقاً حذف workflow استقرار از feature branch و حفظ فقط build/test را خواسته است.
- به دلیل اجرای خودکار deploy با push، این branch در این مرحله نباید push یا به‌روزرسانی شود؛ ابتدا باید workflow خطرناک در یک فرایند ایمن و بدون trigger کردن آن اصلاح شود.

### PR شمارهٔ 285 — پژوهش متنی چندمنبعی
- PR هنوز Draft/Open است و head آن `fix/decor-tavily-two-routes-metadata-2026-12-19` است.
- نسخهٔ workflow `deploy-central-qa.yml` در این branch سه شاخه را مجاز می‌کند: شاخهٔ canonical QA و دو feature branch دیگر. این با سیاست فعلی که فقط canonical QA مجاز به deploy به Worker مشترک است مغایرت دارد.
- همان workflow migrationهای D1 و deploy Worker QA را در push اجرا می‌کند؛ بنابراین push به این feature branch می‌تواند محیط QA مشترک را تغییر دهد.
- review مورخ ۲۲ دسامبر حذف مجوز deploy برای feature branchها و تکمیل پایش مصرف واقعی Gemini/OpenAI/Qwen را مطالبه کرده است.
- نسخهٔ همین workflow در `main` فقط شاخهٔ canonical QA را مجاز می‌کند؛ این نسخه باید مرجع حفظ‌شده باشد.
- PR شمارهٔ 285 شامل قابلیت‌های اضافهٔ Qwen→DeepSeek fallback و مسیر مستقل optimize-text است که در توضیح PR نیز به‌عنوان رفتار خارج از baseline canonical QA علامت‌گذاری شده‌اند؛ این قابلیت‌ها بدون تأیید و تست جداگانه نباید وارد شاخهٔ مرجع شوند.

### اقدام ایمن در این مرحله
- [x] وضعیت PRهای باز، شاخهٔ head/base، فایل‌های تغییرکرده و reviewهای موجود بررسی شد.
- [x] دو workflow feature-branch که امکان deploy خودکار به QA مشترک دارند شناسایی شدند.
- [x] نسخهٔ workflow روی main با نسخهٔ feature branch مقایسه شد؛ main فقط canonical QA را مجاز می‌کند.
- [x] موفقیت سه workflow آخر main بررسی شد.
- [ ] اصلاح workflowهای feature branch در یک روش بدون اجرای deploy ناخواسته.
- [ ] پس از اصلاح، اجرای build/test فقط روی feature branch و review مجدد diff.
- [ ] انتقال انتخابی قابلیت‌های تأییدشده به canonical QA، فقط با حفظ baseline و پس از رفع محدودیت D1 برای تست‌های زنده.
- [ ] هیچ PR ادغام نشود و هیچ deploy به Worker مشترک انجام نشود مگر پس از تأیید صریح و عبور از کنترل‌های QA.

**قاعدهٔ ایمنی:** تا وقتی feature workflowها روی push به QA مشترک deploy می‌کنند، به آن شاخه‌ها push نمی‌کنیم. این توقف عمدی برای جلوگیری از تغییر ناخواستهٔ Worker/D1 است؛ بررسی کد، diff و مستندات ادامه می‌یابد.


### همگام‌سازی canonical QA با main
مقایسهٔ refهای فعلی نشان داد شاخهٔ canonical QA نسبت به main پنج commit عقب‌تر است و main نسبت به آن جلوتر است؛ فایل‌های تغییرکرده در این پنج commit محدود به موارد زیرند:
- `.github/workflows/b2-selected-media-migration.yml`
- `scripts/b2-media-migration.mjs`
- `scripts/b2-media-migration.test.mjs`

این تفاوت مربوط به اصلاحات ابزار مهاجرت رسانهٔ B2 است که در PR شمارهٔ 303 وارد main شده است. این مورد به معنی نیاز به merge کامل main در QA نیست؛ پس از رفع محدودیت و پیش از هر اجرای workflow، باید همین سه تغییر به‌صورت انتخابی و با بررسی اثر آن‌ها روی مسیر QA منتقل شوند. چون workflow استقرار QA با push به شاخهٔ canonical فعال می‌شود، تا زمان آماده‌بودن تست‌ها هیچ push یا cherry-pick خودکاری انجام نمی‌شود.


### وضعیت آخرین CI شاخهٔ canonical QA
برای head شاخهٔ `fix/qa-reports-users-activity-2026-12-09` با SHA `20b7b039e58149bdf7908e70829fd5c225328cc8`، دو workflow آخر بررسی شدند:
- Deploy central D1 QA Worker: موفق
- Quality checks: موفق

این نتیجه فقط وضعیت همان SHA را تأیید می‌کند. چون QA پنج commit از main عقب است، موفقیت آن دو workflow به معنی شامل‌شدن اصلاحات B2 ادغام‌شده در main نیست. همچنین deploy موفق قبلی، مجوز deploy مجدد در این مرحله محسوب نمی‌شود.


## ۱۵. وابستگی‌های Provider به Cloudflare Runtime

ممیزی تکمیلی helperها نشان داد که مهاجرت routeهای D1 به‌تنهایی کافی نیست و چند provider نیز به bindingهای Cloudflare وابسته‌اند:

### B2
- `src/lib/central-b2.ts` تنظیمات B2 را فقط از `getCloudflareContext().env` می‌خواند و fallback به `process.env` ندارد.
- جست‌وجوی کد، استفاده از `presignB2` را در ۱۲ فایل route/اسکریپت مرتبط با رسانه، لوگو، پروفایل، فایل ژانر، import تصویر، تحلیل و انتشار اجتماعی نشان می‌دهد.
- در معماری VPS با رسانه روی filesystem، این routeها باید به interface ذخیره‌سازی مشترک وصل شوند؛ جایگزین‌کردن سادهٔ Cloudflare env با process.env کافی نیست، چون عملیات presigned URL مخصوص B2 با عملیات local disk یکسان نیست.
- قرارداد لازم باید عملیات مشترک مثل put/get/head/delete/manifest/range و URL resolution را تعریف کند و providerهای D1/B2 فعلی و VPS filesystem را جدا نگه دارد.

### رمزنگاری توکن‌های اجتماعی
- `src/lib/central-social-crypto.ts` کلید `BANKRESANEH_SOCIAL_ENCRYPTION_KEY` را فقط از Cloudflare runtime می‌خواند و برخلاف helper کلیدهای AI، از `process.env` fallback نمی‌گیرد.
- در Node/VPS حتی با تنظیم secret در محیط فرایند، helper فعلی کلید را پیدا نمی‌کند و ذخیره/بازیابی توکن‌های اجتماعی می‌تواند با خطای عدم پیکربندی متوقف شود.
- باید secret resolver مشترک و قابل تست برای Cloudflare و Node ایجاد شود؛ مقدار کلید موجود باید برای decrypt داده‌های فعلی حفظ شود.

### سایر providerها
- `src/lib/ai-provider-secrets.ts` و `src/lib/research-provider-orchestrator.ts` در کد فعلی fallback به `process.env` دارند؛ با این حال باید مسیر VPS و secret names در تست integration پوشش داده شود.
- مسیرهای `getCloudflareContext` در AI، social publishing، internal image fetch و developer contact باید route-by-route بررسی شوند تا هیچ کدام در Node/VPS به binding غیرموجود تکیه نکنند.

### موارد تأییدشده
- [x] B2 config فقط از Cloudflare env خوانده می‌شود.
- [x] حداقل ۱۲ فایل از presignB2 استفاده می‌کنند.
- [x] Social encryption helper در Node به process.env رجوع نمی‌کند.
- [x] AI encryption و research env resolver در حال حاضر process.env fallback دارند.
- [ ] طراحی storage interface مشترک برای B2 و VPS filesystem.
- [ ] طراحی secret resolver واحد برای Cloudflare Worker و Node/VPS.
- [ ] تست یکپارچهٔ media upload/download/range/delete و social-token decrypt روی هر دو runtime.


## ۱۶. وضعیت PWA، EXE، APK و به‌روزرسانی

### PWA
- `public/sw.js` فقط صفحهٔ `/offline.html` را به‌صورت best-effort cache می‌کند.
- درخواست‌های API، فایل‌های JS/CSS، فونت‌ها، تصاویر و داده‌های برنامه عمداً از Service Worker عبور داده نمی‌شوند و cache آفلاین نمی‌شوند.
- در `src/app/layout.tsx`، Service Worker در مرورگرهای غیر file ثبت می‌شود و update check هنگام بارگذاری انجام می‌شود.
- نتیجه: PWA در وضعیت فعلی «پوسته با صفحهٔ آفلاین محدود» است، نه نسخهٔ کامل آرشیو قابل استفاده بدون اینترنت؛ این با معماری مرکزی VPS سازگار است، به شرط اعلام روشن نیاز به اتصال.

### EXE
- `electron-updater` در `electron/main.js` فعال است؛ بررسی نسخه هنگام شروع و از منوی دستی انجام می‌شود.
- `autoDownload = false` است؛ پس از اعلام نسخهٔ جدید، کاربر دانلود را تأیید می‌کند و پس از دریافت، نصب مجدد راه‌اندازی می‌شود.
- این پیاده‌سازی پایه وجود دارد، اما آزمون end-to-end ارتقا از نسخهٔ قبلی، قطع دانلود، نصب، حفظ `central-server.json`، حفظ داده‌های کاربر و rollback هنوز باید در release pipeline انجام شود.

### APK
- `package.json` وابستگی Capacitor را ندارد و جست‌وجوی مخزن پروژهٔ Android/Gradle را نشان نداد.
- بنابراین APK در حال حاضر artifact قابل ساخت و امضای تأییدشده نیست؛ باید به‌عنوان کار مستقل شامل wrapper، API origin، keystore، signing، update policy و آزمون دستگاه تعریف شود.
- تا وقتی این زنجیره ساخته و آزمایش نشده، نباید وعدهٔ هم‌زمانی نسخهٔ APK با Web/PWA/EXE داده شود.

### کارهای قابل انجام بدون live D1
- [x] رفتار cache محدود Service Worker بررسی شد.
- [x] وجود سازوکار به‌روزرسانی EXE و حالت دانلود با تأیید کاربر بررسی شد.
- [x] نبود نشانهٔ پروژهٔ Android/Gradle و وابستگی Capacitor در مخزن بررسی شد.
- [ ] افزودن آزمون ارتقای EXE روی نسخهٔ نصب‌شده و حفظ تنظیمات/داده.
- [ ] تعریف manifest و release SHA مشترک برای Web/PWA/EXE/APK.
- [ ] ساخت و امضای APK در شاخهٔ مستقل پس از تعیین سیاست به‌روزرسانی و API مرکزی.
