import { NextRequest, NextResponse } from 'next/server';
import { authenticateCentralRequest, getCentralDatabase, hasCentralPermission } from '@/lib/central-d1';
import { searchDecorResearchSources } from '@/lib/research-provider-orchestrator';

export const runtime = 'nodejs';

const SOURCES = [
  // Specialist broadcast-set reporting and professional production-design bodies.
  { name: 'NewscastStudio / SetStudio', domain: 'newscaststudio.com' },
  { name: 'Royal Television Society', domain: 'rts.org.uk' },
  { name: 'TVBEurope', domain: 'tvbeurope.com' },
  // Official broadcaster sources for programme-specific studio details.
  { name: 'BBC', domain: 'bbc.co.uk' },
  { name: 'ITV', domain: 'itv.com' },
  { name: 'Channel 4', domain: 'channel4.com' },
  { name: 'Sky Group', domain: 'skygroup.sky' },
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


async function resolveImdbTitleAliases(imdbUrl: string, primaryTitle: string): Promise<string[]> {
  const aliases = [primaryTitle];
  const id = String(imdbUrl || '').match(/\btt\d+\b/i)?.[0];
  if (!id) return aliases;
  try {
    const response = await fetch('https://v2.sg.media-imdb.com/suggestion/t/' + encodeURIComponent(id) + '.json', {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BankResanehResearch/1.0)', Accept: 'application/json' },
      signal: AbortSignal.timeout(5000), cache: 'no-store',
    });
    if (response.ok) {
      const data: any = await response.json();
      const entry = Array.isArray(data?.d) ? data.d.find((item: any) => String(item?.id || '').toLowerCase() === id.toLowerCase()) : null;
      if (typeof entry?.l === 'string' && entry.l.trim()) aliases.push(entry.l.trim());
    }
  } catch { /* the form title remains the authoritative fallback */ }
  return [...new Set(aliases.map(value => value.replace(/\s+/g, ' ').trim()).filter(Boolean))].slice(0, 3);
}

function matchesProgramIdentity(evidence: string, variants: string[]): boolean {
  const normalizedEvidence = normalize(evidence);
  return variants.some(variant => {
    const exactTitle = normalize(variant);
    return exactTitle.length >= 3 && normalizedEvidence.includes(exactTitle);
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
    ['spaceType', /\b(?:broadcast studio|television studio|tv studio|news studio|studio set)\b/i, 'استودیویی'],
    ['spaceType', /\b(?:theatre stage|theater stage|arena stage|live stage|concert stage)\b/i, 'صحنه‌ای'],
    ['spaceType', /\b(?:on location|real-world location|outdoor location)\b/i, 'محیط واقعی'],
    ['colorMood', /\b(?:warm palette|warm tones|amber palette)\b/i, 'گرم'],
    ['colorMood', /\b(?:cool palette|cool tones|blue palette)\b/i, 'سرد'],
    ['colorMood', /\b(?:neutral palette|neutral tones|monochrome palette)\b/i, 'خنثی'],
    ['colorMood', /\b(?:vibrant palette|colorful palette|multicolou?r palette)\b/i, 'رنگارنگ'],
    ['colorMood', /\b(?:dark palette|dark tones)\b/i, 'تیره'],
    ['colorMood', /\b(?:light palette|bright tones)\b/i, 'روشن'],
    ['viewers', /\b(?:live studio audience|studio audience|audience seating|with an audience|audience present)\b/i, 'با تماشاگر'],
    ['viewers', /\b(?:without an audience|no studio audience|without audience)\b/i, 'بدون تماشاگر'],
    ['size', /\b(?:large|spacious|expansive) studio\b/i, 'بزرگ/لوکس'],
    ['size', /\b(?:medium|standard-sized|mid-sized) studio\b/i, 'متوسط/استاندارد'],
    ['size', /\b(?:small|compact|intimate) studio\b/i, 'کوچک/اقتصادی'],
    ['layout', /\b(?:round table|circular seating|in the round)\b/i, 'دایره‌ای'],
    ['layout', /\b(?:u-shaped|horseshoe seating)\b/i, 'نعل‌اسبی'],
    ['layout', /\b(?:panel desk|host desk|news desk)\b/i, 'میزمحور'],
    ['materials', /\b(?:wooden|timber|oak) (?:set|panel|surface|furniture)\b/i, 'چوب'],
    ['materials', /\b(?:metallic|steel|aluminium) (?:frame|structure|surface)\b/i, 'فلز'],
    ['materials', /\b(?:glass|acrylic) (?:panel|surface|partition)\b/i, 'شیشه/پلکسی'],
    ['colors', /\b(?:blue|navy) (?:backdrop|palette|tones|lighting)\b/i, 'آبی'],
    ['colors', /\b(?:red|crimson) (?:backdrop|palette|tones|lighting)\b/i, 'قرمز'],
    ['colors', /\b(?:green|emerald) (?:backdrop|palette|tones|lighting)\b/i, 'سبز'],
    ['colors', /\b(?:gold|golden) (?:backdrop|palette|tones|lighting)\b/i, 'طلایی'],
    ['lighting', /\b(?:warm lighting|warm light|amber lighting)\b/i, 'گرم'],
    ['lighting', /\b(?:cool lighting|cool light|blue lighting)\b/i, 'سرد'],
    ['lighting', /\b(?:dramatic lighting|dramatic light)\b/i, 'دراماتیک'],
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

  const titleVariants = await resolveImdbTitleAliases(String(body?.imdbUrl || ''), showName);
  const failures: string[] = [];
  const allowedDomainQuery = SOURCES.map(source => 'site:' + source.domain).join(' OR ');
  const queries = titleVariants.slice(0, 3).map(variant =>
    '"' + variant.replace(/["<>]/g, ' ').slice(0, 180) + '" ("set design" OR "production design" OR studio OR television) (' + allowedDomainQuery + ')'
  );
  for (const provider of ['tavily', 'serper', 'firecrawl'] as const) {
    let candidates: Array<{ source: typeof SOURCES[number]; candidate: Candidate }> = [];
    try {
      const search = await searchDecorResearchSources(db, queries, provider);
      failures.push(provider + ': ' + (search.items.length ? search.items.length + ' نامزد' : (search.providerErrors || []).join(', ') || 'بدون نتیجه'));
      candidates = search.items.flatMap(item => {
        try {
          const url = new URL(item.url);
          const source = SOURCES.find(entry => url.hostname === entry.domain || url.hostname.endsWith('.' + entry.domain));
          if (!source || url.protocol !== 'https:') return [];
          return [{ source, candidate: { title: String(item.title || '').trim(), url: url.href, snippet: String(item.snippet || '').trim() } }];
        } catch { return []; }
      });
    } catch (error) {
      failures.push(provider + ': ' + (error instanceof Error ? error.message.slice(0, 120) : 'SEARCH_FAILED'));
      continue;
    }

    for (const { source, candidate } of candidates.slice(0, 12)) {
      let page: Response;
      try {
        page = await fetch(candidate.url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BankResanehResearch/1.0)', Accept: 'text/html,application/xhtml+xml' },
          signal: AbortSignal.timeout(7000), cache: 'no-store', redirect: 'follow',
        });
      } catch { continue; }
      if (!page.ok) continue;
      const finalUrl = new URL(page.url || candidate.url);
      if (finalUrl.protocol !== 'https:' || !(finalUrl.hostname === source.domain || finalUrl.hostname.endsWith('.' + source.domain))) continue;
      const html = (await page.text()).slice(0, 1_500_000);
      const pageTitle = cleanText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || candidate.title).slice(0, 300);
      const text = cleanText(html).slice(0, 45000);
      // Specialist domains still need direct evidence in the publisher body:
      // a title/snippet match alone must never promote a generic project page.
      const directProgrammeDesign = text.split(/(?<=[.!?؟])\\s+/).some(sentence =>
        matchesProgramIdentity(sentence, titleVariants) &&
        /(set design|production design|set decoration|studio set|stage design|scenography|art direction|lighting design|دکور|طراحی صحنه|طراحی تولید)/i.test(sentence));
      const concreteDetail = /(LED wall|LED tile(?: technology|s)?|high[- ]resolution LED|video wall|double[- ]story screen|architectural columns?|stained[- ]glass|color[- ]changing (?:windows?|glass)|architectural ornaments?|theatre architecture|alcoves?|precise molds?|round table|podium|audience seating|hidden wall|tunnel|control room|floor plan|camera layout|lighting rig|backdrop|wood|metal|glass|fabrication|set build|built for|constructed for|conversation area|میز گرد|دیوار|تونل|اتاق کنترل|چیدمان|نورپردازی|متریال|ساخت صحنه)/i.test(text);
      if (!matchesProgramIdentity(text, titleVariants) || !directProgrammeDesign || !concreteDetail) continue;
      const images = extractImages(html, finalUrl.href, pageTitle);
      const excerpt = text.slice(0, 45000);
      const fields = extractEvidenceFields(text + ' ' + candidate.snippet);
      return NextResponse.json({
        found: true, source: source.name, domain: source.domain, title: pageTitle || candidate.title,
        url: finalUrl.href, excerpt, fields, images, provider,
        note: 'جست‌وجو در نخستین منبع تخصصی دارای صفحهٔ مرتبط متوقف شد. فیلدهای ساختاری فقط با عبارت‌های صریح صفحه پر شده‌اند؛ سایر موارد خالی باقی مانده‌اند. تصاویر نامزد پژوهشی‌اند و مجوز بازنشر آن‌ها تأیید نشده است.',
      }, { headers: { 'Cache-Control': 'no-store, private' } });
    }
  }

  return NextResponse.json({
    found: false, source: null, fields: {}, images: [],
    error: 'در هیچ‌یک از منابع تخصصی فهرست‌شده صفحه‌ای با تطبیق روشن نام برنامه و محتوای مرتبط با طراحی صحنه پیدا نشد.',
    failures: failures.slice(0, SOURCES.length),
  }, { status: 200, headers: { 'Cache-Control': 'no-store, private' } });
}
