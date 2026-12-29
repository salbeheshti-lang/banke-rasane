'use client';

import { useEffect, useState } from 'react';

type UpdateNotice = { version: string; title: string; notes: string; url: string };

function isVersionNewer(candidate: string, installed: string): boolean {
  const parse = (value: string) => String(value || '').replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((part) => Number(part) || 0);
  const a = parse(candidate); const b = parse(installed);
  for (let index = 0; index < 3; index += 1) { if (a[index] !== b[index]) return a[index] > b[index]; }
  return false;
}

export function UpdateMonitor() {
  const [notice, setNotice] = useState<UpdateNotice | null>(null);
  const [shellUpdated, setShellUpdated] = useState(false);

  useEffect(() => {
    let active = true;
    const notifySystem = async (title: string, body: string, tag: string): Promise<boolean> => {
      if (!('Notification' in window) || Notification.permission !== 'granted' || window.bankresanehDesktop) return false;
      if (localStorage.getItem('bankresaneh:update-notifications-enabled') !== 'true') return false;
      try {
        const registration = await navigator.serviceWorker?.getRegistration();
        if (registration) {
          await registration.showNotification(title, { body, icon: '/icons/icon-128.png', badge: '/icons/icon-128.png', tag, data: { action: 'open-updates' } });
        } else {
          new Notification(title, { body, tag });
        }
        return true;
      } catch {
        // In-app update notices remain available if OS notifications are unavailable.
        return false;
      }
    };

    const check = async () => {
      try {
        const response = await fetch('/api/updates', { cache: 'no-store' });
        if (!response.ok) return;
        const feed = await response.json();
        const installedVersion = process.env.NEXT_PUBLIC_APP_VERSION || String(feed?.currentVersion || '0.0.0');
        if (!active || !feed?.latestRelease?.version || !isVersionNewer(String(feed.latestVersion || ''), installedVersion)) return;
        const version = String(feed.latestRelease.version);
        setNotice({ version, title: String(feed.latestRelease.title || 'نسخهٔ جدید بانک رسانه'), notes: String(feed.latestRelease.notes || ''), url: String(feed.latestRelease.url || '') });
        const key = 'bankresaneh:update-notified-version';
        const previouslyNotified = localStorage.getItem(key);
        if (previouslyNotified !== version) {
          localStorage.setItem(key, version);
          window.dispatchEvent(new CustomEvent('bankresaneh:update-available', { detail: { version } }));
        }
        const dismissedVersion = localStorage.getItem('bankresaneh:update-dismissed-version');
        if (dismissedVersion !== version) {
          setNotice({ version, title: String(feed.latestRelease.title || 'نسخهٔ جدید بانک رسانه'), notes: String(feed.latestRelease.notes || ''), url: String(feed.latestRelease.url || '') });
        }
        const systemKey = 'bankresaneh:update-system-notified-version';
        if (localStorage.getItem(systemKey) !== version) {
          const shown = await notifySystem('نسخهٔ جدید بانک رسانه', `نسخهٔ ${version} منتشر شده است. برای مشاهدهٔ تغییرات وارد بخش به‌روزرسانی‌ها شو.`, `bankresaneh-update-${version}`);
          if (shown) localStorage.setItem(systemKey, version);
        }
      } catch {
        // Update checks are best-effort and must never block normal app use.
      }
    };

    let wasControlled = !!navigator.serviceWorker?.controller;
    const onControllerChange = async () => {
      if (!wasControlled) { wasControlled = true; return; }
      setShellUpdated(true);
      await notifySystem('نسخهٔ جدید بانک رسانه آماده است', 'برای بارگذاری نسخهٔ تازه، برنامه را دوباره بارگذاری کن.', 'bankresaneh-shell-updated');
    };
    const onServiceWorkerMessage = (event: MessageEvent) => {
      if (event.data?.type === 'OPEN_UPDATES') window.dispatchEvent(new Event('bankresaneh:open-updates'));
    };

    void check();
    const interval = window.setInterval(() => { if (document.visibilityState === 'visible') void check(); }, 30 * 60 * 1000);
    window.addEventListener('focus', check);
    navigator.serviceWorker?.addEventListener('controllerchange', onControllerChange);
    navigator.serviceWorker?.addEventListener('message', onServiceWorkerMessage);

    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', check);
      navigator.serviceWorker?.removeEventListener('controllerchange', onControllerChange);
      navigator.serviceWorker?.removeEventListener('message', onServiceWorkerMessage);
    };
  }, []);

  if (!notice && !shellUpdated) return null;

  return (
    <div className="fixed bottom-4 left-4 right-4 z-[120] mx-auto max-w-xl rounded-2xl border p-4 shadow-2xl" role="status" dir="rtl" style={{ borderColor: 'rgba(52,211,153,.5)', background: 'rgba(3,45,36,.97)', color: '#ecfdf5', backdropFilter: 'blur(16px)' }}>
      <div className="flex items-start gap-3">
        <span className="text-xl" aria-hidden="true">🔔</span>
        <div className="min-w-0 flex-1">
          <p className="font-bold">{shellUpdated ? 'نسخهٔ تازهٔ برنامه آماده است' : 'به‌روزرسانی جدید منتشر شده است'}</p>
          <p className="mt-1 text-sm leading-6 text-emerald-100/75">
            {shellUpdated ? 'برای استفاده از فایل‌های تازه، صفحه را بارگذاری مجدد کن.' : `${notice?.title || 'نسخهٔ جدید'} · نسخهٔ ${notice?.version || ''}`}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" onClick={() => window.dispatchEvent(new Event('bankresaneh:open-updates'))} className="rounded-lg bg-emerald-400 px-3 py-2 text-xs font-bold text-emerald-950">مشاهدهٔ تغییرات</button>
            {shellUpdated && <button type="button" onClick={() => window.location.reload()} className="rounded-lg border border-emerald-200/30 px-3 py-2 text-xs font-bold text-emerald-50">بارگذاری مجدد</button>}
            <button type="button" onClick={() => { if (notice?.version) localStorage.setItem('bankresaneh:update-dismissed-version', notice.version); setNotice(null); setShellUpdated(false); }} className="rounded-lg px-3 py-2 text-xs text-emerald-100/70">بعداً</button>
          </div>
        </div>
      </div>
    </div>
  );
}
