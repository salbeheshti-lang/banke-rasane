'use client';

import { useCallback, useEffect, useState } from 'react';

type ReleaseAsset = { name: string; url: string; contentType: string; size: number };
type Release = {
  version: string;
  tag: string;
  title: string;
  notes: string;
  publishedAt: string | null;
  url: string;
  prerelease: boolean;
  assets: ReleaseAsset[];
};
type UpdateFeed = {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  latestRelease: Release | null;
  releases: Release[];
  checkedAt: string;
  source: string;
  message?: string;
};

declare global {
  interface Window {
    bankresanehDesktop?: {
      checkForUpdates?: () => Promise<{ ok?: boolean; started?: boolean; error?: string }>;
    };
  }
}

function isVersionNewer(candidate: string, installed: string): boolean {
  const parse = (value: string) => String(value || '').replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((part) => Number(part) || 0);
  const a = parse(candidate); const b = parse(installed);
  for (let index = 0; index < 3; index += 1) { if (a[index] !== b[index]) return a[index] > b[index]; }
  return false;
}

function formatDate(value: string | null): string {
  if (!value) return 'تاریخ ثبت نشده';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'تاریخ ثبت نشده';
  return new Intl.DateTimeFormat('fa-IR', { dateStyle: 'long' }).format(date);
}

function formatSize(bytes: number): string {
  if (!bytes) return '';
  return bytes >= 1024 * 1024
    ? (bytes / (1024 * 1024)).toFixed(1) + ' مگابایت'
    : Math.ceil(bytes / 1024) + ' کیلوبایت';
}

export function UpdatesView() {
  const [feed, setFeed] = useState<UpdateFeed | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission>(() => (
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'default'
  ));
  const [notificationsEnabled, setNotificationsEnabled] = useState(() => {
    try {
      return typeof window !== 'undefined' && localStorage.getItem('bankresaneh:update-notifications-enabled') === 'true';
    } catch {
      return false;
    }
  });
  const [error, setError] = useState('');
  const isDesktop = typeof window !== 'undefined' && !!window.bankresanehDesktop?.checkForUpdates;
  const installedVersion = process.env.NEXT_PUBLIC_APP_VERSION || feed?.currentVersion || '—';
  const hasUpdate = !!feed?.latestRelease && isVersionNewer(feed.latestVersion, installedVersion);

  const loadFeed = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/updates', { cache: 'no-store' });
      if (!response.ok) throw new Error('دریافت فهرست به‌روزرسانی‌ها ناموفق بود.');
      const data = await response.json() as UpdateFeed;
      setFeed(data);
      if (data.source === 'local-fallback') setError(data.message || 'فهرست انتشارها در دسترس نیست.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'خطا در دریافت اطلاعات نسخه‌ها');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadFeed(); }, 0);
    return () => window.clearTimeout(timer);
  }, [loadFeed]);

  const enableNotifications = async () => {
    if (!('Notification' in window)) {
      setError('این مرورگر اعلان سیستم‌عامل را پشتیبانی نمی‌کند.');
      return;
    }
    const result = await Notification.requestPermission();
    setPermission(result);
    if (result === 'granted') {
      localStorage.setItem('bankresaneh:update-notifications-enabled', 'true');
      setNotificationsEnabled(true);
      try {
        const registration = await navigator.serviceWorker?.ready;
        if (registration) {
          await registration.showNotification('اعلان‌های بانک رسانه فعال شد', {
            body: 'از این پس هنگام بازبودن برنامه، خبر نسخه‌های جدید را دریافت می‌کنی.',
            icon: '/icons/icon-128.png',
            badge: '/icons/icon-128.png',
            tag: 'bankresaneh-notification-enabled',
          });
        } else {
          new Notification('اعلان‌های بانک رسانه فعال شد', { body: 'اعلان نسخه‌های جدید فعال شد.' });
        }
      } catch {
        // Permission remains enabled even if the optional confirmation cannot be shown.
      }
    }
  };

  const disableNotifications = () => {
    localStorage.setItem('bankresaneh:update-notifications-enabled', 'false');
    setNotificationsEnabled(false);
  };

  const checkNow = async () => {
    setChecking(true);
    try {
      if (window.bankresanehDesktop?.checkForUpdates) {
        const result = await window.bankresanehDesktop.checkForUpdates();
        if (result?.error) setError(result.error);
      }
      await loadFeed();
    } finally {
      setChecking(false);
    }
  };

  const applyWebUpdate = async () => {
    try {
      const registration = await navigator.serviceWorker?.getRegistration();
      await registration?.update();
      if (registration?.waiting) registration.waiting.postMessage({ type: 'SKIP_WAITING' });
    } catch {
      // A hard reload below still retrieves the latest deployed application.
    }
    window.location.reload();
  };

  return (
    <section className="mx-auto w-full max-w-5xl space-y-5" dir="rtl">
      <div className="rounded-2xl border p-5 sm:p-6" style={{ background: 'rgba(5,80,65,.35)', borderColor: 'rgba(110,231,183,.25)' }}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-xl font-bold text-emerald-50">به‌روزرسانی‌ها و تغییرات</h2>
            <p className="mt-2 text-sm leading-7 text-emerald-100/75">نسخه‌های منتشرشده، توضیحات تغییرات و راه دریافت نسخهٔ جدید را از اینجا دنبال کن.</p>
          </div>
          <div className="rounded-xl border px-3 py-2 text-sm text-emerald-100" style={{ borderColor: 'rgba(110,231,183,.25)', background: 'rgba(255,255,255,.05)' }}>
            نسخهٔ نصب‌شده: <b dir="ltr">{installedVersion}</b>
          </div>
        </div>

        <div className="mt-5 flex flex-wrap gap-2">
          <button type="button" onClick={() => void checkNow()} disabled={checking || loading} className="rounded-xl px-4 py-2.5 text-sm font-bold disabled:opacity-50" style={{ background: '#10b981', color: '#052e24' }}>
            {checking ? 'در حال بررسی…' : 'بررسی نسخهٔ جدید'}
          </button>
          {!isDesktop && <button type="button" onClick={() => notificationsEnabled ? disableNotifications() : void enableNotifications()} disabled={!notificationsEnabled && permission === 'denied'} className="rounded-xl border px-4 py-2.5 text-sm font-bold disabled:opacity-50" style={{ borderColor: 'rgba(110,231,183,.4)', color: '#d1fae5', background: 'rgba(255,255,255,.04)' }}>
            {notificationsEnabled ? 'غیرفعال‌سازی اعلان سیستم' : 'فعال‌سازی اعلان سیستم'}
          </button>}
        </div>
        <p className="mt-3 text-xs leading-6 text-emerald-100/60">
          {isDesktop ? 'نسخهٔ دسکتاپ از اعلان بومی ویندوز برای نسخه‌های جدید و دانلودهای آماده استفاده می‌کند.' : permission === 'denied' ? 'اجازهٔ اعلان در تنظیمات مرورگر مسدود شده است؛ برای فعال‌سازی، مجوز سایت را از تنظیمات مرورگر تغییر بده.' : notificationsEnabled ? 'اعلان سیستم فعال است؛ می‌توانی هر زمان از همین‌جا آن را خاموش کنی.' : 'اعلان سیستم فقط پس از اجازهٔ مرورگر و فعال‌سازی از همین بخش نمایش داده می‌شود.'}
        </p>
      </div>

      {error && <div role="status" className="rounded-xl border border-amber-300/30 bg-amber-300/10 p-3 text-sm text-amber-100">{error}</div>}

      {loading ? (
        <div className="rounded-2xl border p-6 text-center text-emerald-100/70" style={{ borderColor: 'rgba(110,231,183,.18)' }}>در حال دریافت فهرست نسخه‌ها…</div>
      ) : hasUpdate && feed?.latestRelease ? (
        <div className="rounded-2xl border p-5" style={{ borderColor: 'rgba(52,211,153,.55)', background: 'rgba(16,185,129,.12)' }}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <span className="text-xs font-bold text-emerald-200">نسخهٔ جدید منتشر شده</span>
              <h3 className="mt-1 text-lg font-bold text-white">{feed.latestRelease.title}</h3>
              <p className="mt-1 text-sm text-emerald-100/70">نسخهٔ {feed.latestVersion} · {formatDate(feed.latestRelease.publishedAt)}</p>
            </div>
            <span className="rounded-full bg-emerald-400/15 px-3 py-1 text-xs font-bold text-emerald-200">به‌روزرسانی موجود است</span>
          </div>
          {feed.latestRelease.notes && <pre className="mt-4 whitespace-pre-wrap break-words font-sans text-sm leading-7 text-emerald-50/90">{feed.latestRelease.notes}</pre>}
          <div className="mt-4 flex flex-wrap gap-2">
            {isDesktop ? (
              <button type="button" onClick={() => void checkNow()} className="rounded-xl bg-emerald-400 px-4 py-2 text-sm font-bold text-emerald-950">دانلود و نصب از به‌روزرسان دسکتاپ</button>
            ) : (
              <button type="button" onClick={() => void applyWebUpdate()} className="rounded-xl bg-emerald-400 px-4 py-2 text-sm font-bold text-emerald-950">بارگذاری نسخهٔ جدید وب</button>
            )}
            <a href={feed.latestRelease.url} target="_blank" rel="noreferrer" className="rounded-xl border px-4 py-2 text-sm font-bold text-emerald-100" style={{ borderColor: 'rgba(110,231,183,.35)' }}>جزئیات انتشار</a>
          </div>
          {feed.latestRelease.assets.length > 0 && (
            <div className="mt-4 flex flex-wrap gap-2">
              {feed.latestRelease.assets.map((asset) => (
                <a key={asset.name} href={asset.url} target="_blank" rel="noreferrer" className="rounded-lg border px-3 py-2 text-xs text-emerald-100" style={{ borderColor: 'rgba(110,231,183,.25)' }}>
                  دریافت {asset.name} {formatSize(asset.size) ? '· ' + formatSize(asset.size) : ''}
                </a>
              ))}
            </div>
          )}
        </div>
      ) : feed?.source === 'local-fallback' ? (
        <div className="rounded-2xl border p-5" style={{ borderColor: 'rgba(251,191,36,.25)', background: 'rgba(251,191,36,.06)' }}>
          <h3 className="font-bold text-amber-100">وضعیت نسخهٔ جدید مشخص نیست</h3>
          <p className="mt-1 text-sm leading-6 text-amber-100/70">اتصال به فهرست انتشارها برقرار نشد؛ این وضعیت به معنی به‌روز بودن برنامه نیست. بعداً دوباره بررسی کن.</p>
        </div>
      ) : (
        <div className="rounded-2xl border p-5" style={{ borderColor: 'rgba(110,231,183,.18)', background: 'rgba(255,255,255,.035)' }}>
          <h3 className="font-bold text-emerald-50">نسخهٔ نصب‌شده: {installedVersion}</h3>
          <p className="mt-1 text-sm text-emerald-100/70">{feed?.latestRelease ? `آخرین نسخهٔ عمومی: ${feed.latestVersion}` : 'هنوز انتشار عمومی جدیدی در فهرست GitHub ثبت نشده است.'}</p>
        </div>
      )}

      <div className="rounded-2xl border p-5" style={{ borderColor: 'rgba(110,231,183,.18)', background: 'rgba(255,255,255,.025)' }}>
        <div className="flex items-center justify-between gap-3">
          <h3 className="font-bold text-emerald-50">تاریخچهٔ انتشارها</h3>
          <span className="text-xs text-emerald-100/55">{feed?.releases.length || 0} نسخه</span>
        </div>
        {feed?.releases.length ? (
          <div className="mt-4 space-y-3">
            {feed.releases.map((release) => (
              <article key={release.tag} className="rounded-xl border p-4" style={{ borderColor: 'rgba(110,231,183,.14)', background: 'rgba(0,0,0,.10)' }}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="font-bold text-emerald-50">{release.title}</h4>
                  <span className="text-xs text-emerald-100/65">نسخهٔ {release.version} · {formatDate(release.publishedAt)}</span>
                </div>
                {release.notes && <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-sm leading-7 text-emerald-100/75">{release.notes}</pre>}
                {release.url && <a className="mt-3 inline-block text-xs font-bold text-emerald-300 underline" href={release.url} target="_blank" rel="noreferrer">مشاهدهٔ صفحهٔ انتشار</a>}
              </article>
            ))}
          </div>
        ) : (
          <p className="mt-3 text-sm leading-7 text-emerald-100/65">هنوز انتشار عمومی در فهرست GitHub ثبت نشده است. به‌محض انتشار نسخه، تاریخچه و توضیحات آن در همین بخش نمایش داده می‌شود.</p>
        )}
      </div>
    </section>
  );
}
