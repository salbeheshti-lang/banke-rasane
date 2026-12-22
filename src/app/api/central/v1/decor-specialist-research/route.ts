import { NextRequest, NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';

export const runtime = 'nodejs';

const SOURCES = [
  { name: 'NewscastStudio / SetStudio', domain: 'newscaststudio.com' },
  { name: 'Jack Morton', domain: 'jackmorton.com' },
  { name: 'Scott Fleary', domain: 'scottfleary.com' },
  { name: 'Scena', domain: 'scenapro.com' },
  { name: '53 Degrees Design', domain: '53degrees.ie' },
  { name: 'Eye Catching Design', domain: 'eyecatchingdesign.co.uk' },
  { name: 'Giordano Design', domain: 'giordanodesign.com' },
  { name: 'SetDesign.tv', domain: 'setdesign.tv' },
  { name: 'Creative Set Construction', domain: 'creativesetconstruction.co.uk' },
  { name: 'Magic Inc', domain: 'magicinc.com' },
] as const;

type Candidate = { title: string; url: string; snippet: string };
type DecorImage = { url: string; sourceUrl: string; description: string; licenseStatus: 'unknown'; license: string };

function cleanText(value: string): string {
  return value.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(?:nav|footer|header|aside)\b[^>]*>[\s\S]*?<\/(?:nav|footer|header|aside)>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/\s+/g, ' ').trim();
}

function normalize(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase()
    .replace(/[’‘]/g, "'").replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function decodeXml(value: string): string {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

async function findOnDomain(domain: string, showName: string): Promise<Candidate[]> {
  const query = 'site:' + domain + ' "' + showName.replace(/["<>]/g, ' ').slice(0, 180) + '" ("set design" OR "production design" OR studio OR television)';
  const url = 'https://www.bing.com/search?format=rss&q=' + encodeURIComponent(query);
  const response = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BankResanehResearch/1.0)', Accept: 'application/rss+xml, application/xml, text/xml' },
    signal: AbortSignal.timeout(12000), cache: 'no-store',
  });
  if (!response.ok) throw new Error('SOURCE_SEARCH_HTTP_' + response.status);
  const xml = await response.text();
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].slice(0, 5).flatMap(match => {
    const block = match[1];
    const title = decodeXml(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '').trim();
    const link = decodeXml(block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || '').trim();
    const snippet = cleanText(decodeXml(block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] || ''));
    try {
      const parsed = new URL(link);
      if (parsed.protocol !== 'https:' || !(parsed.hostname === domain || parsed.hostname.endsWith('.' + domain))) return [];
      return title ? [{ title, url: link, snippet }] : [];
    } catch { return []; }
  });
}

function extractImages(html: string, pageUrl: string, title: string): DecorImage[] {
  const images: DecorImage[] = [];
  const seen = new Set<string>();
  const add = (raw: string, description: string) => {
    try {
      const url = new URL(raw, pageUrl);
      if (url.protocol !== 'https:' || seen.has(url.href) || /logo|icon|avatar|sprite|tracking|pixel/i.test(url.href)) return;
      seen.add(url.href);
      images.push({ url: url.href, sourceUrl: pageUrl, description: (description || title || 'تصویر پروژهٔ طراحی صحنه').slice(0, 500), licenseStatus: 'unknown', license: 'مجوز بازنشر از ناشر تأیید نشده است' });
    } catch {}
  };
  const og = html.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/i);
  if (og?.[1]) add(og[1], title);
  for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    const src = tag.match(/\b(?:src|data-src|data-lazy-src)=["']([^"']+)["']/i)?.[1];
    if (!src) continue;
    const alt = tag.match(/\balt=["']([^"']*)["']/i)?.[1] || title;
    add(src, cleanText(alt));
    if (images.length >= 16) break;
  }
  return images.slice(0, 12);
}

function extractEvidenceFields(text: string) {
  const fields: Record<string, string> = {};
  const rules: Array<[string, RegExp, string]> = [
    ['viewers', /\b(?:live studio audience|studio audience|audience seating|with an audience|audience present)\b/i, 'با تماشاگر'],
    ['viewers', /\b(?:without an audience|no studio audience|without audience)\b/i, 'بدون تماشاگر'],
    ['spaceType', /\b(?:television studio|studio set|broadcast studio|soundstage)\b/i, 'استودیویی'],
    ['spaceType', /\b(?:on location|filmed on location|real location|outdoor location)\b/i, 'محیط واقعی'],
    ['spaceType', /\b(?:stage set|theatre stage|live stage)\b/i, 'صحنه‌ای'],
    ['lighting', /\b(?:warm lighting|warm light|amber lighting)\b/i, 'گرم'],
    ['lighting', /\b(?:cool lighting|cool light|blue lighting)\b/i, 'سرد'],
    ['lighting', /\b(?:dramatic lighting|dramatic light)\b/i, 'دراماتیک'],
    ['colorMood', /\b(?:warm palette|warm colour palette|warm color palette|warm tones)\b/i, 'گرم'],
    ['colorMood', /\b(?:cool palette|cool colour palette|cool color palette|cool tones)\b/i, 'سرد'],
    ['colorMood', /\b(?:monochrome|neutral palette|neutral tones)\b/i, 'خنثی'],
    ['colorMood', /\b(?:vibrant colours|vibrant colors|multicolou?red palette)\b/i, 'رنگارنگ'],
    ['effects', /\b(?:projection mapping|video wall|led wall|hologram)\b/i, 'دیجیتال/پروژکشن'],
    ['effects', /\b(?:moving set|kinetic set|mechanical stage)\b/i, 'حرکتی/مکانیکی'],
    ['effects', /\b(?:haze|fog|smoke effects)\b/i, 'مه و دود'],
    ['style', /\b(?:minimalist|minimal design)\b/i, 'مینیمال'],
    ['style', /\b(?:modern|contemporary design)\b/i, 'مدرن'],
    ['style', /\b(?:classical|traditional design)\b/i, 'کلاسیک/سنتی'],
  ];
  for (const [field, pattern, value] of rules) if (!fields[field] && pattern.test(text)) fields[field] = value;
  return fields;
}

export async function POST(request: NextRequest) {
  const db = await getCentralDatabase();
  if (!db) return NextResponse.json({ error: 'پایگاه دادهٔ مرکزی در دسترس نیست.' }, { status: 503 });
  const user = await authenticateCentralRequest(request);
  if (!user) return NextResponse.json({ error: 'ابتدا وارد حساب شوید.' }, { status: 401 });
  if (user.role !== 'manager' && !(user.role === 'admin' && hasCentralPermission(user, 'edit_shows'))) {
    return NextResponse.json({ error: 'جست‌وجوی تخصصی دکور فقط برای مدیر و ادمین مجاز است.' }, { status: 403 });
  }

  let body: any;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'درخواست نامعتبر است.' }, { status: 400 }); }
  const showName = String(body?.showName || '').trim().slice(0, 180);
  if (showName.length < 2) return NextResponse.json({ error: 'نام کامل برنامه در فرم وارد نشده است.' }, { status: 400 });

  const failures: string[] = [];
  for (const source of SOURCES) {
    let candidates: Candidate[] = [];
    try { candidates = await findOnDomain(source.domain, showName); }
    catch (error) { failures.push(source.name + ': ' + (error instanceof Error ? error.message : 'SEARCH_FAILED')); continue; }

    for (const candidate of candidates) {
      let page: Response;
      try {
        page = await fetch(candidate.url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BankResanehResearch/1.0)', Accept: 'text/html,application/xhtml+xml' },
          signal: AbortSignal.timeout(14000), cache: 'no-store', redirect: 'follow',
        });
      } catch { continue; }
      if (!page.ok) continue;
      const finalUrl = new URL(page.url || candidate.url);
      if (finalUrl.protocol !== 'https:' || !(finalUrl.hostname === source.domain || finalUrl.hostname.endsWith('.' + source.domain))) continue;
      const html = (await page.text()).slice(0, 1_500_000);
      const pageTitle = cleanText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || candidate.title).slice(0, 300);
      const text = cleanText(html).slice(0, 18000);
      const normalizedName = normalize(showName);
      const identity = normalize(pageTitle + ' ' + candidate.snippet + ' ' + text.slice(0, 10000));
      if (!identity.includes(normalizedName)) continue;
      if (!/(set design|production design|set decoration|studio|stage|lighting|scenography|television|broadcast|طراحی صحنه|دکور)/i.test(text + ' ' + candidate.snippet)) continue;
      const images = extractImages(html, finalUrl.href, pageTitle);
      const excerpt = text.slice(0, 6500);
      const fields = extractEvidenceFields(text + ' ' + candidate.snippet);
      fields.decorSummary = candidate.snippet.slice(0, 650) || (pageTitle + ' — اطلاعات پروژهٔ طراحی صحنه در ' + source.name);
      fields.decorDescription = excerpt;
      return NextResponse.json({
        found: true, source: source.name, domain: source.domain, title: pageTitle || candidate.title,
        url: finalUrl.href, excerpt, fields, images,
        note: 'جست‌وجو در نخستین منبع دارای صفحهٔ مرتبط متوقف شد. فیلدهای ساختاری فقط با عبارت‌های صریح صفحه پر شده‌اند؛ سایر موارد خالی باقی مانده‌اند. تصاویر نامزد پژوهشی‌اند و مجوز بازنشر آن‌ها تأیید نشده است.',
      }, { headers: { 'Cache-Control': 'no-store, private' } });
    }
  }

  return NextResponse.json({
    found: false, source: null, fields: {}, images: [],
    error: 'در هیچ‌یک از منابع تخصصی فهرست‌شده صفحه‌ای با تطبیق روشن نام برنامه و محتوای مرتبط با طراحی صحنه پیدا نشد.',
    failures: failures.slice(0, SOURCES.length),
  }, { status: 200, headers: { 'Cache-Control': 'no-store, private' } });
}
