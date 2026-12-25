# راه‌اندازی صندوق خصوصی ارتباط با توسعه‌دهنده

## Main (نسخهٔ اصلی)

در Worker اصلی این دو Secret باید تنظیم باشند:

- `DEVELOPER_TELEGRAM_BOT_TOKEN`
- `DEVELOPER_TELEGRAM_CHAT_ID` — شناسهٔ چت خصوصی توسعه‌دهنده با همان Bot.

`DEVELOPER_TELEGRAM_WEBHOOK_SECRET` اختیاری است. اگر تنظیم نشده باشد، Main از SHA-256 توکن ربات به‌عنوان `secret_token` استفاده می‌کند؛ توکن خام هرگز به تلگرام به‌عنوان secret ارسال نمی‌شود.

پس از استقرار این اصلاح، اولین پیام خروجی از Main به‌صورت خودکار Webhook را روی همان دامنهٔ Main ثبت/به‌روزرسانی می‌کند و سپس پیام را با `ForceReply` می‌فرستد. این مسیر `drop_pending_updates=false` دارد و پیام‌های در صف را حذف نمی‌کند.

برای بررسی، `getWebhookInfo` ربات را با توکن امن اجرا کنید. مقدار `url` باید به مسیر `/api/central/v1/developer-contact/webhook` روی دامنهٔ Main اشاره کند و `last_error_message` خطای فعال نداشته باشد.

## QA (محیط آزمایش)

تنظیمات QA مستقل است. این راهنما را فقط برای Worker محیط QA به‌کار ببرید و Secretهای QA را به Worker اصلی کپی نکنید.

## ۱. ساخت Secret اختصاصی Webhook

این مقدار را Telegram یا BotFather صادر نمی‌کند؛ خودتان روی رایانه تولیدش کنید. در Windows PowerShell:

```powershell
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$secret = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
$secret | Set-Clipboard
$rng.Dispose()
Write-Host "Secret 256-bit ساخته شد و در Clipboard قرار گرفت."
```

این مقدار ۶۴ نویسهٔ hex و مناسب Telegram `secret_token` است. آن را در Git، کد برنامه، Issue یا چت قرار ندهید.

## ۲. ثبت در Cloudflare

در Cloudflare Dashboard:

1. Workers & Pages را باز کنید.
2. Worker با نام `bankresaneh-visual-preview-qa` را انتخاب کنید.
3. Settings → Variables and Secrets را باز کنید.
4. در بخش Environment: **Production این Worker QA** (نه Worker اصلی) یک Secret جدید بسازید:
   - Name: `DEVELOPER_TELEGRAM_WEBHOOK_SECRET`
   - Value: مقدار Clipboard
5. Save کنید.

مقدار باید دقیقاً با Secret استفاده‌شده در مرحلهٔ تنظیم Webhook یکسان باشد. این Secret با `DEVELOPER_TELEGRAM_BOT_TOKEN` متفاوت است.

## ۳. پیش‌نیاز چت خصوصی

Webhook فعلی فقط پاسخ‌هایی را قبول می‌کند که از چت خصوصی توسعه‌دهنده با همان Bot ارسال شده باشند. مقدار `DEVELOPER_TELEGRAM_CHAT_ID` در Worker QA باید شناسهٔ عددی همان چت خصوصی باشد؛ پیام‌های گروهی عمداً پذیرفته نمی‌شوند.

در Telegram وارد گفت‌وگوی Bot شوید و یک‌بار `/start` بفرستید. اگر پیام‌های فعلی برنامه به همان چت می‌رسند، معمولاً این شناسه از قبل تنظیم شده است.

## ۴. تنظیم Webhook پس از استقرار کد

فقط پس از اینکه endpoint روی QA مستقر شد، در PowerShell اجرا کنید. Bot Token را از منبع امن خودتان وارد کنید؛ آن را در چت یا GitHub نفرستید:

```powershell
function ConvertFrom-SecureInput([System.Security.SecureString]$value) {
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($value)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}
$botTokenSecure = Read-Host "Telegram Bot Token" -AsSecureString
$secretSecure = Read-Host "Webhook secret (همان مقدار ذخیره‌شده در Cloudflare)" -AsSecureString
$botToken = ConvertFrom-SecureInput $botTokenSecure
$secret = ConvertFrom-SecureInput $secretSecure
$body = @{
  url = "https://bankresaneh-visual-preview-qa.ginx11x5frrby9mvb.workers.dev/api/central/v1/developer-contact/webhook"
  secret_token = $secret
  allowed_updates = @("message")
} | ConvertTo-Json -Compress

Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$botToken/setWebhook" -ContentType "application/json" -Body $body
Remove-Variable botToken, secret, body, botTokenSecure, secretSecure
```

پاسخ موفق Telegram باید `ok = True` داشته باشد.

## ۵. بررسی وضعیت Webhook

```powershell
function ConvertFrom-SecureInput([System.Security.SecureString]$value) {
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($value)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}
$botTokenSecure = Read-Host "Telegram Bot Token" -AsSecureString
$botToken = ConvertFrom-SecureInput $botTokenSecure
Invoke-RestMethod -Uri "https://api.telegram.org/bot$botToken/getWebhookInfo"
Remove-Variable botToken, botTokenSecure
```

در خروجی، `url` باید دقیقاً endpoint بالا باشد و `last_error_message` نباید خطای فعال نشان دهد.

## ۶. تست رفت‌وبرگشت پیام

1. با یک حساب Viewer آزمایشی وارد BankResaneh QA شوید.
2. از آیکون پرنده یک پیام آزمایشی بفرستید.
3. مطمئن شوید پیام به چت خصوصی Bot می‌رسد.
4. پیام برنامه باید کادر پاسخ را به‌صورت خودکار باز کند (Telegram ForceReply). متن پاسخ را در همان کادر بنویسید و ارسال کنید؛ نیازی به پیدا کردن دکمهٔ Reply نیست.
5. حداکثر در بازهٔ polling صندوق، پاسخ باید در صندوق همان Viewer ظاهر شود.
6. تا قبل از بازکردن صندوق، نشان تعداد پیام‌های خوانده‌نشده دیده شود؛ با بازکردن صندوق باید صفر شود.
7. با Viewer دوم وارد شوید و مطمئن شوید پاسخ Viewer اول را نمی‌بیند.

در صورت تغییر Bot یا مقصد چت، قبل از تست، شناسهٔ چت و تنظیمات QA را دوباره بررسی کنید.
