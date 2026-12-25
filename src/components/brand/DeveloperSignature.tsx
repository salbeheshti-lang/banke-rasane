'use client';

import { useCallback, useEffect, useState } from 'react';
import Image from 'next/image';
import { api } from '@/lib/api';

type InboxMessage = {
  id: number;
  direction: 'user' | 'developer';
  text: string;
  status: string;
  read: boolean;
  createdAt: number;
};

export function DeveloperSignature() {
  const [hovered, setHovered] = useState(false);
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [messages, setMessages] = useState<InboxMessage[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const refreshInbox = useCallback(async (markRead = false) => {
    try {
      const result = await api.getDeveloperInbox(markRead);
      if (result?.success) {
        setMessages(Array.isArray(result.messages) ? result.messages : []);
        setUnreadCount(Number(result.unreadCount || 0));
      }
    } catch {
      // Inbox polling is best-effort and must never block the rest of the app.
    }
  }, []);

  useEffect(() => {
    let active = true;
    const sync = async () => {
      if (open) setLoading(true);
      await refreshInbox(open);
      if (active && open) setLoading(false);
    };
    void sync();
    const interval = window.setInterval(() => { void refreshInbox(open); }, open ? 15000 : 30000);
    return () => { active = false; window.clearInterval(interval); };
  }, [open, refreshInbox]);

  const handleOpen = () => {
    setFeedback(null);
    setOpen(true);
  };

  const handleSend = async () => {
    const cleanMessage = message.trim();
    if (cleanMessage.length < 8 || sending) return;
    setSending(true);
    setFeedback(null);
    try {
      const result = await api.submitDeveloperContact(cleanMessage);
      if (!result?.success) throw new Error('سرور ارسال پیام را تأیید نکرد؛ دوباره تلاش کنید.');
      setMessage('');
      setFeedback({ type: 'success', text: 'پیام شما برای سازنده ارسال شد. پاسخ در همین صندوق نمایش داده می‌شود.' });
      await refreshInbox(false);
    } catch (error) {
      setFeedback({ type: 'error', text: error instanceof Error ? error.message : 'ارسال پیام انجام نشد؛ دوباره تلاش کنید.' });
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <div className="relative w-full px-1 pt-2">
        <button
          type="button"
          className="group relative flex min-h-[54px] w-full items-center justify-center rounded-xl px-2 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
          style={{ color: '#f0fdf4', background: hovered ? 'rgba(56,169,177,.075)' : 'rgba(255,255,255,.025)', border: '1px solid rgba(255,255,255,.075)' }}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          onFocus={() => setHovered(true)}
          onBlur={() => setHovered(false)}
          onClick={handleOpen}
          aria-label={unreadCount > 0 ? `صندوق پیام، ${unreadCount} پیام خوانده‌نشده` : 'صندوق پیام و ارتباط با توسعه‌دهنده'}
          aria-haspopup="dialog"
          aria-expanded={open}
        >
          <span className="absolute right-3 left-[calc(50%+27px)] h-px" style={{ top: '50%', background: 'linear-gradient(90deg, rgba(255,255,255,.04), rgba(255,255,255,.76))' }} />
          <span className="absolute left-3 right-[calc(50%+27px)] h-px" style={{ top: '50%', background: 'linear-gradient(270deg, rgba(255,255,255,.04), rgba(255,255,255,.76))' }} />
          <span className="relative flex h-11 w-12 items-center justify-center">
            <svg
              viewBox="0 0 169 150"
              role="img"
              aria-label="نشان پرنده"
              className="developer-signature-motion absolute h-10 w-10 overflow-visible"
              style={{ opacity: hovered ? 0 : 1, transform: hovered ? 'translateY(-5px) scale(.72) rotate(-12deg)' : 'translateY(0) scale(1)', animation: hovered ? 'none' : 'developer-dove-float 3.8s ease-in-out infinite', transition: 'opacity .22s ease, transform .32s cubic-bezier(.2,.8,.2,1)' }}
            >
              <path
                d="M 134 50 L 133 53 L 134 54 L 137 54 L 138 51 L 137 50 Z M 144 49 L 148 57 L 143 59 L 137 64 L 133 73 L 131 87 L 124 101 L 113 111 L 105 115 L 98 117 L 78 117 L 77 116 L 72 116 L 71 117 L 64 118 L 58 121 L 50 130 L 43 136 L 41 134 L 42 131 L 33 132 L 31 130 L 33 128 L 35 128 L 43 123 L 42 122 L 36 124 L 27 125 L 26 122 L 22 118 L 23 116 L 24 117 L 25 116 L 34 116 L 53 110 L 66 101 L 74 93 L 74 92 L 71 92 L 59 87 L 54 82 L 55 81 L 52 80 L 46 74 L 46 70 L 43 68 L 39 63 L 41 62 L 51 67 L 54 67 L 55 69 L 52 70 L 52 71 L 57 72 L 55 70 L 55 67 L 53 67 L 47 63 L 37 53 L 34 47 L 34 45 L 37 43 L 42 48 L 47 50 L 49 52 L 52 52 L 51 50 L 46 47 L 38 39 L 34 31 L 34 23 L 36 21 L 42 31 L 46 34 L 48 34 L 45 30 L 39 17 L 39 9 L 41 5 L 43 6 L 49 18 L 58 30 L 67 38 L 87 52 L 91 56 L 94 61 L 100 66 L 107 66 L 111 64 L 114 61 L 117 55 L 126 46 L 132 44 L 136 44 L 141 46 Z M 38 0 L 36 4 L 35 11 L 30 17 L 30 29 L 28 33 L 28 36 L 31 41 L 30 50 L 33 57 L 36 60 L 35 61 L 36 66 L 42 74 L 42 76 L 46 82 L 54 89 L 62 93 L 64 93 L 66 95 L 56 103 L 46 108 L 36 111 L 31 111 L 30 112 L 14 112 L 13 114 L 15 118 L 22 125 L 21 127 L 23 130 L 33 136 L 36 136 L 41 140 L 46 140 L 49 138 L 59 126 L 65 122 L 68 121 L 98 122 L 111 118 L 119 113 L 128 104 L 133 95 L 136 86 L 136 81 L 137 80 L 138 72 L 140 68 L 146 62 L 151 60 L 158 60 L 158 59 L 151 53 L 150 49 L 144 42 L 133 39 L 132 40 L 125 41 L 118 46 L 107 61 L 101 62 L 98 59 L 95 53 L 88 46 L 70 34 L 58 22 L 52 14 L 45 0 Z"
                fill="white"
                fillRule="evenodd"
                clipRule="evenodd"
              />
            </svg>
            <svg
              viewBox="0 0 48 36"
              fill="none"
              aria-hidden="true"
              className="absolute h-8 w-9"
              style={{ opacity: hovered ? 1 : 0, transform: hovered ? 'translateY(0) scale(1) rotate(0)' : 'translateY(3px) scale(.84) rotate(-5deg)', transition: 'opacity .2s ease, transform .32s cubic-bezier(.2,.8,.2,1)' }}
            >
              <rect x="2.5" y="3.5" width="43" height="29" rx="4.5" stroke="white" strokeWidth="2.2"/>
              <path d="M4 6L24 21L44 6" stroke="white" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"/>
              <path d="M4 30L17 19M44 30L31 19" stroke="rgba(139,232,232,.75)" strokeWidth="1.3" strokeLinecap="round"/>
              <path d="M24 1V-1" stroke="#8be8e8" strokeWidth="1.6" strokeLinecap="round" style={{ opacity: hovered ? .9 : .25 }}/>
            </svg>
          </span>
          <span className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-lg px-3 py-1.5 text-[11px] font-semibold shadow-lg"
            style={{ color: '#eafffb', background: 'rgba(3,35,30,.96)', border: '1px solid rgba(56,169,177,.35)', opacity: hovered ? 1 : 0, transform: hovered ? 'translate(-50%,0)' : 'translate(-50%,4px)', transition: 'all .2s ease' }}>
            {unreadCount > 0 ? `صندوق پیام · ${unreadCount.toLocaleString('fa-IR')} پیام جدید` : 'صندوق پیام و ارتباط با توسعه‌دهنده'}
          </span>
        </button>
      </div>

      {open && (
        <div
          className="fixed inset-0 z-[80] flex items-end justify-center sm:items-center sm:p-5"
          style={{ background: 'rgba(1,16,14,.48)', backdropFilter: 'blur(5px)' }}
          onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(false); }}
          onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false); }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="developer-inbox-title"
            dir="rtl"
            className="relative flex max-h-[88vh] w-full max-w-[500px] flex-col overflow-hidden rounded-t-[28px] p-5 sm:rounded-[26px]"
            style={{
              background: 'radial-gradient(ellipse at 88% 0%, rgba(56,169,177,.16), transparent 42%), linear-gradient(150deg, #0a3934 0%, #052b28 72%)',
              border: '1px solid rgba(139,232,216,.22)',
              boxShadow: '0 26px 90px rgba(0,0,0,.48), inset 0 1px 0 rgba(255,255,255,.06)',
              paddingBottom: 'max(20px, env(safe-area-inset-bottom))',
            }}
          >
            <div className="mx-auto mb-4 h-1 w-10 rounded-full sm:hidden" style={{ background: 'rgba(207,244,231,.28)' }} />
            <div className="mb-4 flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <span className="relative flex h-12 w-12 items-center justify-center rounded-2xl" style={{ background: 'linear-gradient(145deg,rgba(56,169,177,.22),rgba(56,169,177,.06))', border: '1px solid rgba(139,232,216,.24)' }}>
                  <Image src="/developer-dove.png" alt="" width={36} height={36} className="h-9 w-9 object-contain" unoptimized />
                  {unreadCount > 0 && <span className="absolute -right-1 -top-1 h-3 w-3 rounded-full" style={{ background: '#a7f3d0', boxShadow: '0 0 10px rgba(167,243,208,.8)' }} />}
                </span>
                <div>
                  <p className="mb-1 text-[10px] font-bold tracking-[.16em]" style={{ color: '#8bd4c4' }}>PRIVATE INBOX</p>
                  <h2 id="developer-inbox-title" className="text-[17px] font-extrabold" style={{ color: '#f0fdfa' }}>صندوق پیام توسعه‌دهنده</h2>
                  <p className="mt-1 text-xs" style={{ color: 'rgba(220,255,246,.65)' }}>پیام‌ها و پاسخ‌ها در همین گفت‌وگو نگهداری می‌شوند.</p>
                </div>
              </div>
              <button type="button" onClick={() => setOpen(false)} className="flex h-9 w-9 items-center justify-center rounded-full text-xl transition-colors" style={{ color: '#c7e9df', background: 'rgba(255,255,255,.055)', border: '1px solid rgba(255,255,255,.08)' }} aria-label="بستن">×</button>
            </div>

            <div className="min-h-[150px] flex-1 space-y-3 overflow-y-auto rounded-2xl p-3" style={{ background: 'rgba(0,15,13,.23)', border: '1px solid rgba(185,240,223,.14)' }}>
              {loading && messages.length === 0 && <p className="py-8 text-center text-xs" style={{ color: '#b7d9d0' }}>در حال دریافت صندوق پیام…</p>}
              {!loading && messages.length === 0 && <div className="py-8 text-center"><p className="text-sm font-semibold" style={{ color: '#e4fff5' }}>هنوز پیامی در صندوق نیست</p><p className="mt-2 text-xs" style={{ color: 'rgba(220,255,246,.58)' }}>پیام شما و پاسخ توسعه‌دهنده در این قسمت نمایش داده می‌شود.</p></div>}
              {messages.map(item => (
                <div key={item.id} className={item.direction === 'user' ? 'flex justify-start' : 'flex justify-end'}>
                  <div className="max-w-[88%] rounded-2xl px-3.5 py-2.5" style={{
                    color: '#eafff7',
                    background: item.direction === 'user' ? 'rgba(56,169,177,.17)' : 'rgba(255,255,255,.075)',
                    border: '1px solid ' + (item.direction === 'user' ? 'rgba(56,169,177,.24)' : 'rgba(255,255,255,.10)'),
                    borderBottomRightRadius: item.direction === 'user' ? '5px' : undefined,
                    borderBottomLeftRadius: item.direction === 'developer' ? '5px' : undefined,
                  }}>
                    <p className="mb-1 text-[10px] font-bold" style={{ color: '#8bd4c4' }}>{item.direction === 'user' ? 'پیام شما' : 'پاسخ توسعه‌دهنده'}</p>
                    <p className="whitespace-pre-wrap break-words text-[13px] leading-7">{item.text}</p>
                    <div className="mt-1 flex items-center justify-between gap-3 text-[9px]" style={{ color: 'rgba(220,255,246,.48)' }}>
                      <span>{new Date(item.createdAt * 1000).toLocaleString('fa-IR')}</span>
                      {item.direction === 'user' && item.status === 'failed' && <span style={{ color: '#fecaca' }}>ارسال ناموفق</span>}
                      {item.direction === 'user' && item.status === 'pending' && <span>در انتظار ارسال</span>}
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <div className="mt-4 rounded-2xl p-3.5" style={{ background: 'rgba(0,15,13,.23)', border: '1px solid rgba(185,240,223,.14)' }}>
              <div className="mb-2 flex items-center justify-between">
                <label htmlFor="developer-contact-message" className="text-xs font-semibold" style={{ color: '#d8f5eb' }}>پیام جدید</label>
                <span className="text-[10px]" style={{ color: 'rgba(220,255,246,.42)' }}>حداکثر ۲۰۰۰ نویسه</span>
              </div>
              <textarea
                id="developer-contact-message"
                value={message}
                onChange={(event) => { setMessage(event.target.value); setFeedback(null); }}
                onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') void handleSend(); }}
                rows={3}
                maxLength={2000}
                placeholder="پیام خود را برای سازنده بنویسید…"
                className="w-full resize-y bg-transparent text-sm leading-7 outline-none placeholder:opacity-50"
                style={{ minHeight: '76px', color: '#f0fdfa', caretColor: '#8be8d8' }}
              />
              <div className="mt-1 flex items-center justify-between border-t pt-2" style={{ borderColor: 'rgba(185,240,223,.1)' }}>
                <span className="text-[10px]" style={{ color: 'rgba(220,255,246,.48)' }}>{message.length.toLocaleString('fa-IR')} / ۲۰۰۰</span>
                <span className="text-[10px]" style={{ color: '#8bd4c4' }}>گفت‌وگوی خصوصی</span>
              </div>
            </div>

            {feedback && <div role="status" className="mt-3 rounded-xl px-3 py-2.5 text-xs font-semibold" style={{ color: feedback.type === 'success' ? '#a7f3d0' : '#fecaca', background: feedback.type === 'success' ? 'rgba(16,185,129,.13)' : 'rgba(239,68,68,.13)', border: '1px solid ' + (feedback.type === 'success' ? 'rgba(110,231,183,.28)' : 'rgba(252,165,165,.28)') }}>{feedback.text}</div>}

            <button
              type="button"
              disabled={sending || message.trim().length < 8}
              onClick={() => void handleSend()}
              className="mt-3 flex w-full items-center justify-center gap-2.5 rounded-2xl px-4 py-3.5 text-sm font-extrabold transition-all disabled:cursor-not-allowed"
              style={{ color: '#062d31', background: 'linear-gradient(110deg,#b9f0df,#70cfc1)', boxShadow: '0 8px 22px rgba(56,169,177,.18)', opacity: sending || message.trim().length < 8 ? .52 : 1 }}
            >
              <svg viewBox="0 0 24 24" className="h-5 w-5" fill="currentColor" aria-hidden="true"><path d="M21.8 3.2a1 1 0 0 0-1.05-.18L2.9 9.9a1 1 0 0 0 .1 1.9l7.1 2.2 2.2 7.1a1 1 0 0 0 1.9.1l6.9-17.9a1 1 0 0 0-.3-1.1ZM11 13l7.2-7.2-5.5 14.2-1.7-5.4-5.4-1.7L19.8 7.4 11 13Z"/></svg>
              {sending ? 'در حال ارسال…' : 'ارسال پیام'}
            </button>
          </section>
        </div>
      )}
      <style>{'@keyframes developer-dove-float { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-2px); } } @media (prefers-reduced-motion: reduce) { .developer-signature-motion { animation: none !important; transition: none !important; } }'}</style>
    </>
  );
}
