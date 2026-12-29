import type { Metadata } from "next";
import "./globals.css";
import { themeNoFlashScript } from "@/hooks/use-theme";
import { langNoFlashScript } from "@/lib/i18n-context";
import { UpdateMonitor } from "@/components/updates/UpdateMonitor";

export const metadata: Metadata = {
  title: "بانک رسانه",
  description: "آرشیو تخصصی برنامه‌های تلویزیونی",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, statusBarStyle: "default", title: "بانک رسانه" },
  icons: { icon: [{ url: "/icons/icon-256.png", sizes: "256x256", type: "image/png" }], apple: [{ url: "/icons/icon-256.png", sizes: "256x256", type: "image/png" }] },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="fa" dir="rtl" suppressHydrationWarning>
      <head>
        <link rel="preload" href="/fonts/Vazirmatn-Regular.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
        <link rel="preload" href="/fonts/Vazirmatn-Bold.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
        <script dangerouslySetInnerHTML={{ __html: themeNoFlashScript }} />
        <script dangerouslySetInnerHTML={{ __html: `(function(){var key='bankresaneh:chunk-recovery-at';window.addEventListener('unhandledrejection',function(event){var reason=event.reason;var message=String(reason&&reason.message||reason||'');if(!(reason&&reason.name==='ChunkLoadError')&&!/Loading chunk [0-9]+ failed|ChunkLoadError/i.test(message))return;try{var last=Number(sessionStorage.getItem(key)||0);if(Date.now()-last>120000){sessionStorage.setItem(key,String(Date.now()));location.reload();}}catch(_){}});})();` }} />
        <script dangerouslySetInnerHTML={{ __html: langNoFlashScript }} />
      </head>
      <body className="antialiased">
        {children}
        <UpdateMonitor />
        <script dangerouslySetInnerHTML={{ __html: `if ('serviceWorker' in navigator && location.protocol !== 'file:') { window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).then(registration => registration.update()).catch(() => {}); }); }` }} />
      </body>
    </html>
  );
}
