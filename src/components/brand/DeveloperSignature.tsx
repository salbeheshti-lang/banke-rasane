'use client';

import { useState } from 'react';

export function DeveloperSignature() {
  const [hovered, setHovered] = useState(false);
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');

  const handleHover = (value: boolean) => setHovered(value);

  return (
    <>
      <div className="relative w-full px-1 pt-2">
        <button
          type="button"
          className="group relative flex min-h-[54px] w-full items-center justify-center rounded-xl px-2 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
          style={{ color: '#f0fdf4', background: hovered ? 'rgba(56,169,177,.075)' : 'rgba(255,255,255,.025)', border: '1px solid rgba(255,255,255,.075)' }}
          onMouseEnter={() => handleHover(true)}
          onMouseLeave={() => handleHover(false)}
          onFocus={() => handleHover(true)}
          onBlur={() => handleHover(false)}
          onClick={() => setOpen(true)}
          aria-label="ارتباط با توسعه‌دهنده"
          aria-haspopup="dialog"
          aria-expanded={open}
        >
          <span className="absolute right-3 left-[calc(50%+27px)] h-px" style={{ top: '50%', background: 'linear-gradient(90deg, rgba(255,255,255,.04), rgba(255,255,255,.76))', boxShadow: hovered ? '0 0 7px rgba(56,169,177,.55)' : 'none', transition: 'box-shadow .25s ease' }} />
          <span className="absolute left-3 right-[calc(50%+27px)] h-px" style={{ top: '50%', background: 'linear-gradient(270deg, rgba(255,255,255,.04), rgba(255,255,255,.76))', boxShadow: hovered ? '0 0 7px rgba(56,169,177,.55)' : 'none', transition: 'box-shadow .25s ease' }} />
          <span className="absolute right-[calc(50%+24px)] top-1/2 h-[6px] w-[6px] -translate-y-1/2 rounded-full" style={{ background: hovered ? '#8be8e8' : '#fff', boxShadow: hovered ? '0 0 9px rgba(56,169,177,.85)' : 'none', transition: 'all .25s ease' }} />
          <span className="absolute left-[calc(50%+24px)] top-1/2 h-[6px] w-[6px] -translate-y-1/2 rounded-full" style={{ background: hovered ? '#8be8e8' : '#fff', boxShadow: hovered ? '0 0 9px rgba(56,169,177,.85)' : 'none', transition: 'all .25s ease' }} />
          <span className="relative flex h-11 w-12 items-center justify-center">
            <img
              src="/developer-dove.png"
              alt=""
              aria-hidden="true"
              draggable={false}
              className="absolute h-10 w-10 object-contain"
              style={{ opacity: hovered ? 0 : 1, transform: hovered ? 'translateY(-5px) scale(.72) rotate(-12deg)' : 'translateY(0) scale(1)', animation: hovered ? 'none' : 'developer-dove-float 3.8s ease-in-out infinite', transition: 'opacity .22s ease, transform .32s cubic-bezier(.2,.8,.2,1)' }}
            />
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
            ارتباط با توسعه‌دهنده
          </span>
        </button>
      </div>

      <style>{'@keyframes developer-dove-float { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-2px); } } @media (prefers-reduced-motion: reduce) { .developer-signature-motion { animation: none !important; transition: none !important; } }'}</style>

      {open && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center p-4"
          style={{ background: 'rgba(0,0,0,.64)', backdropFilter: 'blur(8px)' }}
          onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(false); }}
          onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false); }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="developer-contact-title"
            dir="rtl"
            className="w-full max-w-md overflow-hidden rounded-2xl p-5"
            style={{ background: 'linear-gradient(145deg, #073F3B, #052b28)', border: '1px solid rgba(56,169,177,.35)', boxShadow: '0 24px 80px rgba(0,0,0,.42)' }}
          >
            <div className="mb-4 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <span className="flex h-11 w-11 items-center justify-center rounded-xl" style={{ background: 'rgba(56,169,177,.13)', border: '1px solid rgba(56,169,177,.28)' }}>
                  <svg viewBox="0 0 48 36" className="h-7 w-8" fill="none" aria-hidden="true">
                    <rect x="2.5" y="3.5" width="43" height="29" rx="4.5" stroke="white" strokeWidth="2.2"/>
                    <path d="M4 6L24 21L44 6" stroke="white" strokeWidth="2.2" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                </span>
                <div>
                  <h2 id="developer-contact-title" className="text-base font-extrabold" style={{ color: '#f0fdfa' }}>ارتباط با توسعه‌دهنده</h2>
                  <p className="mt-1 text-[11px]" style={{ color: 'rgba(220,255,246,.65)' }}>ارسال پیام و پیشنهاد</p>
                </div>
              </div>
              <button type="button" onClick={() => setOpen(false)} className="rounded-lg px-2 py-1 text-xl" style={{ color: '#c7e9df' }} aria-label="بستن">×</button>
            </div>
            <label htmlFor="developer-contact-message" className="mb-2 block text-xs font-semibold" style={{ color: '#d8f5eb' }}>پیام شما</label>
            <textarea
              id="developer-contact-message"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              rows={4}
              maxLength={2000}
              placeholder="پیام یا پیشنهادتان را بنویسید…"
              className="w-full resize-y rounded-xl p-3 text-sm outline-none"
              style={{ color: '#f0fdfa', background: 'rgba(0,0,0,.2)', border: '1px solid rgba(167,243,208,.2)' }}
            />
            <div className="mt-2 flex items-center justify-between gap-2">
              <span className="text-[10px]" style={{ color: 'rgba(220,255,246,.55)' }}>{message.length.toLocaleString('fa-IR')} / ۲۰۰۰</span>
              <span className="text-[10px]" style={{ color: '#fcd38d' }}>اتصال امن ارسال پیام در مرحلهٔ بعد فعال می‌شود.</span>
            </div>
            <button type="button" disabled className="mt-4 w-full rounded-xl px-4 py-3 text-sm font-bold opacity-55" style={{ color: '#06352d', background: 'linear-gradient(135deg,#8be8d6,#38a9b1)' }}>
              ارسال پیام
            </button>
          </section>
        </div>
      )}
    </>
  );
}
