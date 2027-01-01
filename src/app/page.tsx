'use client';

import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import Image from 'next/image';
import { api, setApiBase, getApiBase, getApiUrl, getApiFeatureUrl, getShowImageUrl, usesCentralApi, User, authHeaders, confirmSessionExpiry, fetchWithSessionRecovery, isAuthError, getCachedCurrentUser } from '@/lib/api';
import { getCentralApiUrl } from '@/lib/central-api-url';
import { useTheme } from '@/hooks/use-theme';
import { useEscapeKey } from '@/hooks/use-escape-key';
import { LangProvider, useLang } from '@/lib/i18n-context';
import { BrandFooter } from '@/components/brand/BrandFooter';
import { DeveloperSignature } from '@/components/brand/DeveloperSignature';
import { CLIENT_BRANDING } from '@/lib/branding';
import { composeSocialCover16x9, composeSocialCoverDataUrl } from '@/lib/social-cover';
import {
  buildProgramPostText,
  buildSocialPublishCaption,
  buildSelectionPostText,
  SOCIAL_MEDIA_CAPTION_LIMIT,
  TELEGRAM_MESSAGE_LIMIT,
} from '@/lib/social-post-text';
import { todayJalali, jalaliMonthLength, JALALI_MONTHS, formatJalaliFull } from '@/lib/jalali-date';
import type { JalaliDate } from '@/lib/jalali-date';
import { fixZwnj, normalizePersianDisplay, faDigits } from '@/lib/persian-text';
import { cleanReportCategory } from '@/lib/report-category';
import { inferArchiveCategory, inferProgramStructure } from '@/lib/program-structure';
import { normalizeArchiveSearchText } from '@/lib/search-normalization';
import { translateFieldsWithFallback } from '@/lib/translation-pipeline';
import { translateWithGoogleFromBrowser } from '@/lib/translation-fallback';

// Stored media references are relative to the selected API, not the current frontend host.
const resolveMediaReference = (value: string) => value.startsWith('/api/media/') ? getApiUrl(value.slice(1)) : value;

// Prepare external images through the same-origin central endpoint so browser-side
// lossless PNG optimization can run before the permanent B2 upload.
async function requestImportedImage(url: string, attribution?: Record<string, unknown>): Promise<Response> {
  const endpoint = usesCentralApi() ? getCentralApiUrl('media/import-image') : '/api/import-image';
  if (!usesCentralApi()) {
    return fetchWithSessionRecovery(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() }, body: JSON.stringify({ url, attribution }) });
  }
  let enabled = false;
  try { enabled = (await api.getMediaOptimizationSettingsCentral())?.enabled === true; } catch { /* preserve the normal import path if the setting endpoint is unavailable */ }
  if (!enabled) {
    return fetchWithSessionRecovery(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() }, body: JSON.stringify({ url, attribution }) });
  }
  const prepared = await fetchWithSessionRecovery(endpoint, {
    method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ url, prepareOnly: true }),
  });
  if (await confirmSessionExpiry(prepared) || !prepared.ok) return prepared;
  const blob = await prepared.blob();
  if (!blob.type.startsWith('image/') || blob.size < 1) throw new Error('تصویر منبع برای فشرده‌سازی معتبر نیست');
  const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : blob.type === 'image/gif' ? 'gif' : blob.type === 'image/avif' ? 'avif' : 'jpg';
  const original = new File([blob], 'imported-source.' + ext, { type: blob.type });
  const optimized = await api.prepareCentralMediaFile(original);
  const form = new FormData();
  form.set('file', optimized, optimized.name);
  if (attribution) form.set('attribution', JSON.stringify(attribution));
  return fetchWithSessionRecovery(endpoint, { method: 'POST', cache: 'no-store', headers: authHeaders(), body: form });
}

async function requestImportedImageFile(file: File): Promise<Response> {
  const storedFile = usesCentralApi() ? await api.prepareCentralMediaFile(file) : file;
  const form = new FormData();
  form.set('file', storedFile, storedFile.name);
  return fetchWithSessionRecovery(usesCentralApi() ? getCentralApiUrl('media/import-image') : '/api/import-image', {
    method: 'POST', headers: authHeaders(), body: form,
  });
}

// Lazy client-side PDF generator hook (registered from app start so the
// live acceptance tests and power users can always produce the exact report
// the export modal produces — the heavy pdfmake bundle loads on first call).
if (typeof window !== 'undefined') {
  (window as unknown as { __bankresanehGeneratePdfReport?: unknown }).__bankresanehGeneratePdfReport =
    async (payload: import('@/lib/pdf-client').ReportPdfPayload) => {
      const { generateReportPdfBlob } = await import('@/lib/pdf-client');
      return generateReportPdfBlob(payload);
    };
}

// Browser-side cover hook shared by the live acceptance test and the publish
// preview. It exercises the exact same canvas composer as the social modal.
if (typeof window !== 'undefined') {
  (window as unknown as { __bankresanehComposeSocialCover?: unknown }).__bankresanehComposeSocialCover =
    async (input: { coverDataUrl?: string; organizationLogoUrl?: string; programName?: string }) => {
      const loadImage = (src: string) => new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new window.Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error('تصویر کاور یا لوگوی سازمان بارگذاری نشد'));
        image.src = src;
      });
      const [cover, organizationLogo] = await Promise.all([
        input.coverDataUrl ? loadImage(input.coverDataUrl) : Promise.resolve(null),
        loadImage(input.organizationLogoUrl || CLIENT_BRANDING.logoWhitePath).catch(() =>
          loadImage(CLIENT_BRANDING.logoColorPath)),
      ]);
      return composeSocialCoverDataUrl({ cover, organizationLogo, programName: input.programName });
    };
}

// ============================================
// TYPES
// ============================================
interface TalkShow {
  num: number;
  name: string;
  category: string;
  source: string;
  size: string;
  viewers: string;
  style: string;
  effects: string;
  layout: string;
  elements: string;
  materials: string;
  colors: string;
  lighting: string;
  summary: string;
  decorSummary?: string;
  decorDescription?: string;
  decorSources?: Array<{ title: string; url: string; sourceType?: string; seasonLabel?: string }>;
  spaceType?: string;
  colorMood?: string;
  descriptionFa: string;
  format?: string;
  operationalCapacity?: string;
  releaseYear?: string;
  runtime?: string;
  broadcastStatus?: string;
  keyCredits?: { cast: string[]; directors: string[]; hosts: string[] };
  programAnalysis?: string;
  youtube: string;
  imdb: string;
  wikipedia: string;
  socialPost: string;
  country?: string;
  isFilm?: boolean;
  tags?: string[];
  topicTags?: string[];
  purposeTags?: string[];
  featureTags?: string[];
  images?: string[]; // Decor / studio photos (legacy field retained).
  programImages?: string[]; // Programme posters and promotional artwork.
  coverImageReference?: string; // Explicit primary cover, selected from either gallery.
  programLogo?: string;
  videos?: string[];
  // Explicit user choice; undefined preserves legacy decor classification.
  decorIncluded?: boolean;
  // Source of the DB-stored image BLOB ('wikipedia', 'imdb', or '' if none).
  // Used as a cache-buster for /api/image/<num> so cards re-fetch after update.
  imageSource?: string;
  imageUpdatedAt?: number;
  // True only when the API confirms a non-empty image_data BLOB exists.
  hasImage?: boolean;
}

// A "section-specific tag" — derives a small badge label from a TalkShow field
// (only when the field has a meaningful value). Each Genre chooses which tags to show.
type TagSpec = { id: string; label: (s: TalkShow) => string | null };

interface Genre {
  id: string;
  key: string;
  nameFa: string;
  name: string;
  color: string;
  description: string;
  aliases?: string[];
  filterFn: (s: TalkShow) => boolean;
  // Section-specific tags shown on cards in this genre's view
  tags?: TagSpec[];
  // Preset tags offered as quick-add buttons in AddEditView when this genre is preset
  presetTags?: string[];
  // Which TalkShow fields the ProgramsView search bar should match against
  searchFields?: (keyof TalkShow)[];
  // True for user-created genres (stored in localStorage)
  isCustom?: boolean;
  isActive?: boolean;
  legacyOnly?: boolean;
}

// Reusable tag specifications — each Genre picks a subset for its `tags` array.
const TAG_LIBRARY: Record<string, TagSpec> = {
  style: { id: 'style', label: s => s.style || null },
  size: { id: 'size', label: s => s.size || null },
  viewers: { id: 'viewers', label: s => (s.viewers === 'با تماشاگر' ? 'با تماشاگر' : null) },
  layout: { id: 'layout', label: s => s.layout || null },
  effects: { id: 'effects', label: s => s.effects || null },
  elements: { id: 'elements', label: s => s.elements || null },
  colors: { id: 'colors', label: s => s.colors || null },
  lighting: { id: 'lighting', label: s => s.lighting || null },
};

// Default tag set for the "decor" view (or any genre without its own tags).
const DEFAULT_GENRE_TAGS: TagSpec[] = [TAG_LIBRARY.style, TAG_LIBRARY.size, TAG_LIBRARY.viewers];

// Categories that have NO analyzable decor — excluded from the "Decor" view.
// (advertising, PSA, films/series, back-to-school ads, live streams)
const NO_DECOR_CATEGORIES: string[] = [
  'آگهی‌های تبلیغاتی',     // includes PSA + energy-saving ads
  'مدرسه',              // back-to-school ads/teasers
  'پخش زنده',           // live webcams (no studio decor)
  'سفرنامه و ماجراجویی', // travel/adventure formats do not imply a studio set
  'سفر جاده‌ای',          // legacy alias for travel/adventure
];

function normalizeComparableText(value: unknown): string {
  return String(value || '').normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function canAnalyzeDecor(show: Partial<TalkShow>): boolean {
  if (show.isFilm) return false;
  const categories = String(show.category || '').split('|').map(value => value.trim()).filter(Boolean);
  if (categories.some(category => NO_DECOR_CATEGORIES.includes(category))) return false;
  return true;
}

function hasDecor(show: Partial<TalkShow>): boolean {
  // A genre that cannot have an analyzable studio set is never eligible,
  // even if an old row or a stale form value has decorIncluded=true.
  if (!canAnalyzeDecor(show)) return false;
  if (typeof show.decorIncluded === 'boolean') return show.decorIncluded;
  // Preserve legacy inclusion only for categories that can genuinely have a set.
  return true;
}

// Convert a #RRGGBB hex color to an `r, g, b` string (for use inside rgba()).
// Falls back to "255,255,255" if the input is malformed.
function hexToRgb(hex: string): string {
  let h = (hex || '').trim();
  if (h.startsWith('#')) h = h.slice(1);
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  if (h.length !== 6 || /[^0-9a-fA-F]/.test(h)) return '255,255,255';
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `${r}, ${g}, ${b}`;
}

// Real genres from Excel - 17 categories + technical decor view + 3 extras (PSA, deep observation, ads)
const GENRES: Genre[] = [
  {
    id: 'decor', key: 'decor', nameFa: 'دکور برنامه‌ها', name: 'Decor Analysis',
    color: '#10E98B', description: 'برنامه‌های قابل تحلیل از نظر دکور و صحنه', filterFn: hasDecor,
    tags: DEFAULT_GENRE_TAGS,
    presetTags: ['مدرن', 'مینیمال', 'چوب', 'تکنولوژی', 'گرم', 'لوکس', 'تاریک', 'روشن'],
    searchFields: ['name', 'summary', 'decorSummary', 'colors'],
  },
  {
    id: 'interview', key: 'interview', nameFa: 'تاک‌شوی مصاحبه‌محور', name: 'Interview',
    aliases: ["مصاحبه"],
    color: '#06B6D4', description: '۱۰۲ برنامه', filterFn: s => s.category.includes('مصاحبه'),
    tags: [TAG_LIBRARY.layout, TAG_LIBRARY.viewers],
    presetTags: ['مصاحبه اختصاصی', 'مهمان ویژه', 'تکنولوژی', 'استودیو', 'مدرن', 'گریل'],
    searchFields: ['name', 'summary', 'category', 'layout'],
  },
  {
    id: 'comedy', key: 'comedy', nameFa: 'تاک‌شوی طنز و کمدی', name: 'Comedy',
    aliases: ["طنز"],
    color: '#db2777', description: '۸۹ برنامه', filterFn: s => s.category.includes('طنز'),
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.effects],
    presetTags: ['طنز', 'استندآپ', 'شخصیت‌محور', 'استودیوی رنگارنگ', 'پویا'],
    searchFields: ['name', 'summary', 'style', 'effects'],
  },
  {
    id: 'news', key: 'news', nameFa: 'تاک‌شوی سیاسی و خبری', name: 'News/Politics',
    aliases: ["خبری","سیاسی"],
    color: '#dc2626', description: '۶۸ برنامه', filterFn: s => s.category.includes('خبری') || s.category.includes('سیاسی'),
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.lighting],
    presetTags: ['خبری', 'تحلیل سیاسی', 'مهمان سیاسی', 'رسمی', 'مدرن'],
    searchFields: ['name', 'summary', 'descriptionFa', 'category'],
  },
  {
    id: 'lifestyle', key: 'lifestyle', nameFa: 'تاک‌شوی تخصصی و سبک زندگی', name: 'Lifestyle',
    aliases: ["تخصصی"],
    color: '#16a34a', description: '۵۴ برنامه', filterFn: s => s.category.includes('تخصصی'),
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.materials],
    presetTags: ['سبک زندگی', 'آشپزی', 'سلامت', 'مد', 'منزل', 'طبیعت'],
    searchFields: ['name', 'summary', 'category', 'materials'],
  },
  {
    id: 'cultural', key: 'cultural', nameFa: 'تاک‌شوی فرهنگی، هنری', name: 'Cultural',
    aliases: ["فرهنگی"],
    color: '#b45309', description: '۵۲ برنامه', filterFn: s => s.category.includes('فرهنگی'),
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.materials],
    presetTags: ['فرهنگی', 'هنری', 'سنتی', 'تاریخی', 'موسیقی'],
    searchFields: ['name', 'summary', 'category', 'materials'],
  },
  {
    id: 'celebrity', key: 'celebrity', nameFa: 'تاک‌شوی گروهی سلبریتی‌ها', name: 'Celebrity',
    aliases: ["سلبریتی"],
    color: '#7c3aed', description: '۴۲ برنامه', filterFn: s => s.category.includes('سلبریتی'),
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.size],
    presetTags: ['سلبریتی', 'گروهی', 'مهمان‌محور', 'سرگرمی', 'لوکس'],
    searchFields: ['name', 'summary', 'style', 'size'],
  },
  {
    id: 'panel', key: 'panel', nameFa: 'تاک‌شوی پنلی و میزگرد', name: 'Panel',
    aliases: ["پنلی"],
    color: '#2563eb', description: '۲۳ برنامه', filterFn: s => s.category.includes('پنلی'),
    tags: [TAG_LIBRARY.layout, TAG_LIBRARY.size],
    presetTags: ['پنل', 'میزگرد', 'چندمهمانه', 'بحث', 'تخصصی'],
    searchFields: ['name', 'summary', 'category', 'layout'],
  },
  {
    id: 'morning', key: 'morning', nameFa: 'تاک‌شوی روزانه/صبحگاهی', name: 'Morning Show',
    aliases: ["صبحگاهی"],
    color: '#f59e0b', description: '۲۰ برنامه', filterFn: s => s.category.includes('صبحگاهی'),
    tags: [TAG_LIBRARY.size, TAG_LIBRARY.viewers],
    presetTags: ['صبحگاهی', 'روزانه', 'پویا', 'با تماشاگر', 'موسیقی زنده'],
    searchFields: ['name', 'summary', 'category', 'viewers'],
  },

  {
    id: 'reality-legacy-combined',
    key: 'reality-legacy-combined',
    nameFa: 'ریلیتی شو / مسابقه',
    name: 'Reality TV / Competition (legacy)',
    color: '#ea580c',
    description: 'برچسب قدیمی؛ فقط برای تشخیص سوابق و هرگز به‌عنوان کارت قابل انتخاب نمایش داده نمی‌شود',
    filterFn: s => ['ریلیتی شو / مسابقه', 'ریلیتی‌شو / مسابقه', 'رئالیتی شو / مسابقه'].includes(cleanReportCategory(s.category)),
    legacyOnly: true,
  },
  {
    id: 'reality-show', key: 'reality-show', nameFa: 'رئالیتی‌شو', name: 'Reality TV',
    aliases: ['Reality TV', 'Reality Show', 'Reality Television', 'Reality Series', 'رئالیتی شو', 'ریلیتی شو'],
    color: '#ea580c', description: 'برنامه‌های واقع‌نما درباره زندگی، کار یا تعاملات واقعی افراد',
    filterFn: s => ['رئالیتی‌شو', 'رئالیتی شو', 'ریلیتی شو'].includes(cleanReportCategory(s.category)),
    tags: [TAG_LIBRARY.effects, TAG_LIBRARY.style],
    presetTags: ['واقع‌نما', 'مستندگونه', 'شخصیت‌محور', 'محیط واقعی'],
    searchFields: ['name', 'summary', 'style', 'effects'],
  },
  {
    id: 'competition', key: 'competition', nameFa: 'مسابقه', name: 'Competition / Game Show',
    aliases: ['Competition', 'Game Show', 'Contest', 'Competition Show', 'مسابقه تلویزیونی'],
    color: '#c2410c', description: 'برنامه‌های مبتنی بر رقابت، چالش، امتیازگیری یا انتخاب برنده',
    filterFn: s => ['مسابقه', 'مسابقه تلویزیونی'].includes(cleanReportCategory(s.category)),
    tags: [TAG_LIBRARY.effects, TAG_LIBRARY.style],
    presetTags: ['رقابت', 'چالش', 'داوری', 'امتیازگیری', 'برنده'],
    searchFields: ['name', 'summary', 'style', 'effects'],
  },
  {
    id: 'night', key: 'night', nameFa: 'تاک‌شوی شبانه', name: 'Late Night',
    aliases: ["شبانه"],
    color: '#6366f1', description: '۱۵ برنامه', filterFn: s => s.category.includes('شبانه'),
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.lighting],
    presetTags: ['شبانه', 'تاریک', 'کمدی', 'مصاحبه کوتاه', 'مدرن'],
    searchFields: ['name', 'summary', 'style', 'lighting'],
  },
  {
    id: 'entertainment', key: 'entertainment', nameFa: 'صنعت سرگرمی / پشت‌صحنه', name: 'Entertainment',
    aliases: ["سرگرمی"],
    color: '#c026d3', description: '۱۳ برنامه', filterFn: s => s.category.includes('سرگرمی'),
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.effects],
    presetTags: ['سرگرمی', 'پشت‌صحنه', 'گوینده', 'مدرن', 'تعاملی'],
    searchFields: ['name', 'summary', 'style', 'effects'],
  },
  {
    id: 'location', key: 'location', nameFa: 'موقعیت‌محور / خارج از استودیو', name: 'On-Location',
    aliases: ["موقعیت"],
    color: '#F59E0B', description: '۱۲ برنامه', filterFn: s => s.category.includes('موقعیت'),
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.materials],
    presetTags: ['موقعیت‌محور', 'بیرون از استودیو', 'میدانی', 'طبیعت', 'شهری'],
    searchFields: ['name', 'summary', 'category', 'materials'],
  },
  {
    id: 'digital', key: 'digital', nameFa: 'تاک‌شوی دیجیتال / اینترنتی', name: 'Digital',
    aliases: ["دیجیتال"],
    color: '#10b981', description: '۱۰ برنامه', filterFn: s => s.category.includes('دیجیتال'),
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.effects],
    presetTags: ['دیجیتال', 'اینترنتی', 'استریم', 'تعاملی', 'مدرن'],
    searchFields: ['name', 'summary', 'style', 'effects'],
  },
  {
    id: 'relationships', key: 'relationships', nameFa: 'تاک‌شوی روابط و تعارض', name: 'Relationships',
    aliases: ["روابط"],
    color: '#be185d', description: '۸ برنامه', filterFn: s => s.category.includes('روابط'),
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.layout],
    presetTags: ['روابط', 'تعارض', 'خانوادگی', 'گفتگومحور', 'صمیمی'],
    searchFields: ['name', 'summary', 'style', 'layout'],
  },
  {
    id: 'radio', key: 'radio', nameFa: 'تاک‌شوی رادیویی / صوتی', name: 'Radio/Audio',
    aliases: ["رادیویی"],
    color: '#14B8A6', description: '۶ برنامه', filterFn: s => s.category.includes('رادیویی'),
    tags: [TAG_LIBRARY.layout, TAG_LIBRARY.effects],
    presetTags: ['رادیویی', 'صوتی', 'گفتگو', 'مدرن', 'استودیویی'],
    searchFields: ['name', 'summary', 'layout', 'effects'],
  },
  {
    id: 'human', key: 'human', nameFa: 'تاک‌شوی انسانی و داستان‌محور', name: 'Human Stories',
    aliases: ["انسانی"],
    color: '#0EA5E9', description: '۵ برنامه', filterFn: s => s.category.includes('انسانی'),
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.materials],
    presetTags: ['انسانی', 'داستان‌محور', 'مصاحبه عمیق', 'صمیمی', 'مستندگونه'],
    searchFields: ['name', 'summary', 'style', 'materials'],
  },
  {
    id: 'deepobs', key: 'deepobs', nameFa: 'پایش تحلیلی', name: 'Deep Observation',
    aliases: ["پایش تحلیلی"],
    color: '#7c3aed', description: 'تحلیل و رصد عمیق برنامه‌ها',
    filterFn: s => s.category.includes('پایش تحلیلی'),
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.lighting, TAG_LIBRARY.materials],
    presetTags: ['تحلیلی', 'رصد عمیق', 'بررسی تخصصی', 'مقایسه‌ای', 'تفصیلی'],
    searchFields: ['name', 'summary', 'descriptionFa', 'materials'],
  },
  {
    id: 'funeral', key: 'funeral', nameFa: 'سوگواری و خاکسپاری', name: 'Funeral Coverage',
    aliases: ["خاکسپاری","سوگواری"],
    color: '#64748B', description: 'پوشش خبری مراسم خاکسپاری و سوگواری شخصیت‌ها',
    filterFn: s => s.category.includes('خاکسپاری') || s.category.includes('سوگواری'),
    tags: [],
    presetTags: ['رسمی', 'مذهبی', 'دولتی', 'مردمی', 'سنتی'],
    searchFields: ['name', 'summary', 'descriptionFa'],
  },
  {
    id: 'war', key: 'war', nameFa: 'برنامه‌های جنگ و بحران', name: 'War & Conflict',
    aliases: ["جنگ","بحران"],
    color: '#EF4444', description: 'برنامه‌های تلویزیونی با موضوع جنگ و منازعات',
    filterFn: s => s.category.includes('جنگ') || s.category.includes('بحران'),
    tags: [],
    presetTags: ['مستند جنگ', 'تحلیل نظامی', 'خبری', 'بیانیه'],
    searchFields: ['name', 'summary', 'descriptionFa'],
  },
  {
    id: 'debate', key: 'debate', nameFa: 'مناظرات انتخاباتی', name: 'Electoral Debates',
    aliases: ["مناظره","انتخابات"],
    color: '#1e40af', description: 'مناظرات و بحث‌های انتخاباتی',
    filterFn: s => s.category.includes('مناظره') || s.category.includes('انتخابات'),
    tags: [],
    presetTags: ['ریاست جمهوری', 'پارلمانی', 'محلی', 'حزبی'],
    searchFields: ['name', 'summary', 'descriptionFa'],
  },
  {
    id: 'ads', key: 'ads', nameFa: 'آگهی‌های تبلیغاتی', name: 'Advertisements',
    aliases: ["آگهی"],
    color: '#ea580c', description: 'تبلیغات، آگهی‌ها و پیام‌های خدمت عمومی (PSA)',
    filterFn: s => s.category.includes('آگهی'),
    tags: [],
    presetTags: ['تبلیغاتی', 'تجاری', 'PSA', 'صرفه‌جویی انرژی', 'آگاهی‌بخش', 'کوتاه'],
    searchFields: ['name', 'summary', 'category', 'colors', 'tags'],
  },
  // ----- 11 new genre categories (kasht, krismas, polisi, ramazan, etc.) -----
  {
    id: 'kasht', key: 'kasht', nameFa: 'درختکاری', name: 'Tree Planting',
    aliases: ["کاشت درخت"],
    color: '#16a34a', description: '۲۱ برنامه — باغبانی، کاشت درخت و سبک زندگی سبز',
    filterFn: s => s.category === 'کاشت درخت',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.layout],
    presetTags: ['باغبانی', 'درخت', 'سبز', 'محیط زیست', 'سبک زندگی'],
    searchFields: ['name', 'summary', 'materials', 'elements'],
  },
  {
    id: 'krismas', key: 'krismas', nameFa: 'کریسمس', name: 'Christmas',
    aliases: ["کریسمس"],
    color: '#dc2626', description: '۱۵ برنامه — ویژه‌برنامه‌های کریسمس و سال نو',
    filterFn: s => s.category === 'کریسمس',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.lighting],
    presetTags: ['کریسمس', 'سال نو', 'موسیقی', 'رژه', 'ویژه'],
    searchFields: ['name', 'summary', 'style', 'lighting'],
  },
  {
    id: 'polisi', key: 'polisi', nameFa: 'پلیسی', name: 'Police',
    aliases: ["پلیسی"],
    color: '#2563EB', description: '۱۹ برنامه — مستند و رئالیتی‌شوی پلیسی',
    filterFn: s => s.category === 'پلیسی',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.layout],
    presetTags: ['پلیسی', 'تحقیقی', 'رئالیتی', 'مستند', 'جنایی'],
    searchFields: ['name', 'summary', 'tags'],
  },
  {
    id: 'ramazan', key: 'ramazan', nameFa: 'برنامه‌های ماه مبارک رمضان', name: 'Ramadan Programs',
    aliases: ["رمضان"],
    color: '#F97316', description: '۶۳ برنامه — برنامه‌های ماه رمضان',
    filterFn: s => s.category === 'رمضان',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.layout],
    presetTags: ['رمضان', 'زیارتی', 'مذهبی', 'سحری', 'آشپزی', 'خانواده', 'اندونزی', 'مالزی', 'قطر'],
    searchFields: ['name', 'summary', 'tags'],
  },
  {
    id: 'safar', key: 'safar', nameFa: 'سفرنامه و ماجراجویی', name: 'Travel & Adventure',
    aliases: ["سفر جاده‌ای"],
    color: '#c2410c', description: '۹۳ برنامه — ریلیتی‌شوی سفر و ماجراجویی',
    filterFn: s => s.category === 'سفر جاده‌ای',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.effects],
    presetTags: ['سفر', 'جاده', 'ریلیتی', 'ماجراجویی', 'غذا', 'طبیعت'],
    searchFields: ['name', 'summary', 'style', 'effects'],
  },
  {
    id: 'madrese', key: 'madrese', nameFa: 'مدرسه و دانش‌آموزی', name: 'School & Students',
    aliases: ["مدرسه"],
    color: '#0284c7', description: '۲۷ برنامه — آگهی و تیزر بازگشت به مدرسه',
    filterFn: s => s.category === 'مدرسه',
    tags: [],
    presetTags: ['مدرسه', 'آگهی', 'تیزر', 'PSA', 'فناوری'],
    searchFields: ['name', 'summary', 'tags'],
  },
  {
    id: 'naghd', key: 'naghd', nameFa: 'نقد فیلم', name: 'Film Review',
    aliases: ["نقد فیلم"],
    color: '#7c3aed', description: '۱۲ برنامه — تاک‌شو و مستند نقد فیلم',
    filterFn: s => s.category === 'نقد فیلم',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.layout],
    presetTags: ['نقد', 'فیلم', 'سینما', 'تاک‌شو', 'مستند'],
    searchFields: ['name', 'summary', 'style', 'layout'],
  },
  {
    id: 'ghanun', key: 'ghanun', nameFa: 'قانون اساسی', name: 'Constitution',
    aliases: ["قانون اساسی"],
    color: '#3B82F6', description: '۹ برنامه — مستند قانون اساسی کشورها',
    filterFn: s => s.category === 'قانون اساسی',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.layout],
    presetTags: ['قانون', 'اساسی', 'مستند', 'تاریخی', 'سیاسی'],
    searchFields: ['name', 'summary', 'style', 'layout'],
  },
  {
    id: 'pakhsh', key: 'pakhsh', nameFa: 'پخش زنده', name: 'Live Stream',
    aliases: ["پخش زنده"],
    color: '#0d9488', description: '۲۵ برنامه — پخش زنده دوربین‌های وب',
    filterFn: s => s.category === 'پخش زنده',
    tags: [],
    presetTags: ['زنده', 'دوربین', 'قطار', 'خیابان', 'حیات وحش', 'فضا', 'فرودگاه'],
    searchFields: ['name', 'summary', 'tags'],
  },
  {
    id: 'jasoosi', key: 'jasoosi', nameFa: 'ستون پنجم', name: 'The Fifth Column',
    aliases: ["جاسوسی"],
    color: '#4F46E5', description: '۱۵۴ برنامه — مستند جاسوسی و عملیات اطلاعاتی',
    filterFn: s => s.category === 'جاسوسی',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.lighting],
    presetTags: ['جاسوسی', 'مستند', 'اطلاعاتی', 'جنگ سرد', 'عملیات'],
    searchFields: ['name', 'summary', 'tags'],
  },
  // ----- 5 more new categories (zandan, ehda, tarikhi, radio, rusta) -----
  {
    id: 'zandan', key: 'zandan', nameFa: 'زندان و اصلاح', name: 'Prison & Reform',
    aliases: ["زندان"],
    color: '#6366F1', description: '۱۸ برنامه — مستند و واقع‌نمای زندان و اصلاح',
    filterFn: s => s.category === 'زندان',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.lighting],
    presetTags: ['زندان', 'مستند', 'سریال', 'اعدام', 'اصلاح'],
    searchFields: ['name', 'summary', 'tags'],
  },
  {
    id: 'ehda', key: 'ehda', nameFa: 'اهدا و پیوند اعضا', name: 'Organ Donation & Transplant',
    aliases: ["اهدای عضو"],
    color: '#dc2626', description: '۶۴ برنامه — سریال و فیلم پیوند و اهدای اعضا',
    filterFn: s => s.category === 'اهدای عضو',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.layout],
    presetTags: ['اهدای عضو', 'پزشکی', 'پیوند', 'بیمارستان', 'سریال', 'فیلم'],
    searchFields: ['name', 'summary', 'tags'],
  },
  {
    id: 'tarikhi', key: 'tarikhi', nameFa: 'تاریخ و تمدن', name: 'History & Civilisation',
    aliases: ["تاریخی"],
    color: '#F97316', description: '۱۵ برنامه — مستند و بازسازی تاریخی',
    filterFn: s => s.category === 'تاریخی',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.materials],
    presetTags: ['تاریخی', 'مستند', 'واقع‌نما', 'بازسازی', 'تمدن'],
    searchFields: ['name', 'summary', 'tags'],
  },
  {
    id: 'radio-podcast', key: 'radio-podcast', nameFa: 'رادیو و پادکست', name: 'Radio & Podcast',
    aliases: ["رادیو تصویری"],
    color: '#7c3aed', description: '۵۰ برنامه — رادیو تصویری، پادکست و رسانه شنیداری',
    filterFn: s => s.category === 'رادیو تصویری',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.layout],
    presetTags: ['رادیو', 'پادکست', 'تاک‌شو', 'موسیقی', 'خبری', 'طنز'],
    searchFields: ['name', 'summary', 'tags'],
  },
  {
    id: 'rusta', key: 'rusta', nameFa: 'روستا و کشاورزی', name: 'Rural & Agriculture',
    aliases: ["روستا"],
    color: '#65a30d', description: '۴۴ برنامه — مستند و رئالیتی روستایی و کشاورزی',
    filterFn: s => s.category === 'روستا',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.effects],
    presetTags: ['روستا', 'کشاورزی', 'مزرعه', 'طبیعت', 'دامداری', 'واقع‌نما'],
    searchFields: ['name', 'summary', 'tags'],
  },
  {
    id: 'ketab', key: 'ketab', nameFa: 'کتاب و کتاب‌خوانی', name: 'Books & Literature',
    aliases: ["کتاب و کتاب‌خوانی"],
    color: '#F59E0B', description: '۳۰ برنامه — تاک‌شو، مستند و مسابقه ادبی',
    filterFn: s => s.category === 'کتاب و کتاب‌خوانی',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.layout],
    presetTags: ['کتاب', 'ادبی', 'مصاحبه', 'باشگاه کتاب', 'مستند', 'مسابقه', 'کودک'],
    searchFields: ['name', 'summary', 'tags'],
  },
  {
    id: 'sarmaye', key: 'sarmaye', nameFa: 'سرمایه‌گذاری در تولید', name: 'Investment in Production',
    aliases: ["سرمایه‌گذاری در تولید"],
    color: '#0e7490', description: 'برنامه‌های مرتبط با سرمایه‌گذاری و تولید محتوا',
    filterFn: s => s.category === 'سرمایه‌گذاری در تولید',
    tags: [TAG_LIBRARY.style, TAG_LIBRARY.layout],
    presetTags: ['سرمایه‌گذاری', 'تولید', 'اقتصاد', 'صنعت', 'کارآفرینی'],
    searchFields: ['name', 'summary', 'tags'],
  },
];

// ============================================
// ISLAMIC COUNTRIES FILTER
// ~40 Persian country names — used to detect a show's country from its text.
// ============================================
const ISLAMIC_COUNTRIES: string[] = [
  'ایران', 'افغانستان', 'پاکستان', 'ترکیه', 'عربستان', 'عراق', 'سوریه', 'مصر',
  'یمن', 'عمان', 'قطر', 'کویت', 'بحرین', 'امارات', 'اردن', 'لبنان',
  'فلسطین', 'سودان', 'لیبی', 'تونس', 'الجزایر', 'مراکش', 'موریتانی', 'سومالی',
  'مالزی', 'اندونزی', 'برونئی', 'بنگلادش', 'مالدیو', 'کومور', 'ازبکستان', 'تاجیکستان',
  'ترکمنستان', 'قرقیزستان', 'قزاقستان', 'آذربایجان', 'مالی', 'نیجر', 'چاد', 'سنگال',
];

// Returns the list of Islamic countries mentioned in a show's text (description, summary, country).
function detectCountries(show: TalkShow): string[] {
  const text = `${show.descriptionFa || ''} ${show.summary || ''} ${show.country || ''} ${(show.tags || []).join(' ')} ${show.category || ''}`;
  const found: string[] = [];
  for (const c of ISLAMIC_COUNTRIES) {
    // Word-boundary-style match: country must not be part of a longer Persian word.
    const escaped = c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[^\\u0600-\\u06FFa-zA-Z])${escaped}([^\\u0600-\\u06FFa-zA-Z]|$)`);
    if (re.test(text)) found.push(c);
  }
  return Array.from(new Set(found));
}

// ============================================
// RELATED PROGRAMS
// Score: same category +5, same layout +3, shared elements (Jaccard up to +3),
//        same style +2, same effects +2, same country +2, same size +1, same viewers +1
// ============================================
function findRelated(show: TalkShow, allShows: TalkShow[], limit = 6): TalkShow[] {
  const showElements = (show.elements || '').split(/[,،\s]+/).filter(Boolean);
  const showTags = (show.tags || []);
  const candidates = allShows.filter(s => s.num !== show.num);
  const scored = candidates.map(s => {
    let score = 0;
    if (s.category === show.category) score += 5;
    if (s.layout === show.layout) score += 3;
    const sElements = (s.elements || '').split(/[,،\s]+/).filter(Boolean);
    if (showElements.length > 0 && sElements.length > 0) {
      const intersection = showElements.filter(e => sElements.includes(e)).length;
      const union = new Set([...showElements, ...sElements]).size || 1;
      score += Math.round((intersection / union) * 3);
    }
    // Match by tags (sub-genres)
    const sTags = (s.tags || []);
    if (showTags.length > 0 && sTags.length > 0) {
      const sharedTags = showTags.filter(t => sTags.includes(t)).length;
      score += sharedTags * 2;
    }
    if (s.style === show.style) score += 2;
    if (s.effects === show.effects) score += 2;
    if (s.country && show.country && s.country === show.country) score += 2;
    if (s.size === show.size) score += 1;
    if (s.viewers === show.viewers) score += 1;
    return { show: s, score };
  });
  return scored
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(x => x.show);
}

// ============================================
// CUSTOM GENRES — persisted in localStorage so user-added genres survive refresh
// ============================================
const CUSTOM_GENRES_KEY = 'bankresaneh_custom_genres_v1';

type StoredGenre = {
  id: string;
  nameFa: string;
  name?: string;
  color: string;
  description: string;
  aliases?: string[];
  isActive?: boolean;
};

/**
 * Legacy custom genres were auto-described as "ژانر سفارشی: <name>". That
 * placeholder must never appear on a genre card, so any description that
 * matches the old auto-generated pattern is dropped (empty string → the card
 * simply omits the description line). User-written descriptions pass through.
 */
function stripLegacyGenreDescription(description: string): string {
  const d = (description || '').trim();
  if (!d) return '';
  // Matches "ژانر سفارشی", "ژانر سفارشی:", "ژانر سفارشی :"
  // and "ژانر سفارشی: <name>" / "ژانر سفارشی : <name>" (legacy auto-filled placeholders).
  // The regex allows optional whitespace before the colon so BOTH variants are stripped.
  if (d === 'ژانر سفارشی' || /^ژانر\s*سفارشی\s*:/.test(d)) return '';
  return d;
}

function hydrateCustomGenres(items: StoredGenre[]): Genre[] {
  return items
    .filter((g: any) => g && typeof g === 'object' && typeof g.id === 'string' && typeof g.nameFa === 'string' && typeof g.color === 'string')
    .map((g: StoredGenre) => ({
      id: g.id, key: g.id, nameFa: g.nameFa, name: g.name || g.nameFa, color: g.color,
      description: stripLegacyGenreDescription(g.description || ''),
      aliases: Array.isArray(g.aliases) ? g.aliases : [],
      filterFn: (show: TalkShow) => [g.nameFa, g.name, ...(g.aliases || [])].some(name => !!name && show.category.includes(name)),
      isCustom: true, isActive: g.isActive !== false, tags: DEFAULT_GENRE_TAGS, presetTags: [],
      searchFields: ['name', 'summary', 'category', 'descriptionFa'] as (keyof TalkShow)[],
    }));
}

// Read only for one-time migration of legacy browser-local genres. Normal reads/writes use the API.
function loadCustomGenres(): Genre[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(CUSTOM_GENRES_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? hydrateCustomGenres(arr) : [];
  } catch {
    return [];
  }
}

// Render the section-specific tags (from genre.tags or DEFAULT_GENRE_TAGS) as small badges.
function renderGenreTags(show: TalkShow, genre?: Genre | null): { id: string; label: string }[] {
  // Films/series/documentaries should NOT get decor tags — they're not TV studio shows.
  // Instead, tag them by content type: فیلم/سریال/مستند.
  if (show.isFilm) {
    const filmTags: { id: string; label: string }[] = [];
    // Detect content type from user tags or category
    const userTags = show.tags || [];
    const cat = show.category || '';
    if (userTags.some(t => t.includes('سریال') || t.includes('series')) || cat.includes('اهدای')) {
      filmTags.push({ id: 'film-type', label: '🎬 سریال' });
    } else if (userTags.some(t => t.includes('مستند') || t.includes('doc')) || cat.includes('مستند')) {
      filmTags.push({ id: 'film-type', label: '🎬 مستند' });
    } else {
      filmTags.push({ id: 'film-type', label: '🎬 فیلم' });
    }
    // Keep user-defined tags (but not decor-style tags)
    for (const t of userTags.slice(0, 3)) {
      if (!['مدرن', 'کلاسیک', 'ترکیبی', 'مینیمال'].includes(t)) {
        filmTags.push({ id: 'user-' + t, label: t });
      }
    }
    return filmTags;
  }
  const specs = (genre && genre.tags) ? genre.tags : DEFAULT_GENRE_TAGS;
  const out: { id: string; label: string }[] = [];
  for (const spec of specs) {
    const label = spec.label(show);
    if (label) out.push({ id: spec.id, label });
  }
  return out;
}

function toFa(n: number | null | undefined): string {
  if (n === null || n === undefined || n === 0) return '-';
  return n.toLocaleString('fa-IR');
}

// Adjust a hex color brightness (-100 to +100)
function adjustColor(hex: string, amount: number): string {
  let r = parseInt(hex.slice(1, 3), 16);
  let g = parseInt(hex.slice(3, 5), 16);
  let b = parseInt(hex.slice(5, 7), 16);
  r = Math.max(0, Math.min(255, r + amount));
  g = Math.max(0, Math.min(255, g + amount));
  b = Math.max(0, Math.min(255, b + amount));
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

// Resolve the newest usable programme image for every archive card.
// Gallery images (URL, data URL, or uploaded /program-images path) take priority,
// then dedicated programme artwork, then the database-backed image endpoint.
// Decor classification and login state must never suppress an existing image.
function getShowThumbnail(show: TalkShow, preferDecor = false): { gradient: string; pattern: string; accent: string; image: string | null } {
  const thumb = generateThumbnailColors(show);
  const isRenderableImage = (value: unknown): value is string =>
    typeof value === 'string' && (
      /^https?:\/\//i.test(value) ||
      /^data:image\//i.test(value) ||
      /^\/api\/media\/[0-9a-f-]{36}$/i.test(value) ||
      /^\/program-images\/[a-zA-Z0-9._/-]+\.(?:png|jpe?g|webp|gif)$/i.test(value)
    );
  const decorImages = Array.isArray(show.images) ? show.images : [];
  const programmeImages = Array.isArray(show.programImages) ? show.programImages : [];

  // A single saved cover selection takes precedence in every card and genre.
  if (show.coverImageReference && isRenderableImage(show.coverImageReference)) {
    return { ...thumb, image: resolveMediaReference(show.coverImageReference) };
  }

  // In the Decor genre, show the selected decor/studio image first.
  if (preferDecor) {
    const selectedDecorImage = decorImages.find(isRenderableImage);
    if (selectedDecorImage) return { ...thumb, image: resolveMediaReference(selectedDecorImage) };
    // If no decor photo exists, use the selected programme poster instead.
    const posterFallback = programmeImages.find(isRenderableImage);
    if (posterFallback) return { ...thumb, image: resolveMediaReference(posterFallback) };
    return { ...thumb, image: null };
  }

  // Other genres retain programme-artwork-first behavior.
  const latestProgramImage = programmeImages.find(isRenderableImage);
  if (latestProgramImage) {
    const revision = Number(show.imageUpdatedAt || 0);
    const image = revision && !/^data:image\//i.test(latestProgramImage)
      ? latestProgramImage + (latestProgramImage.includes('?') ? '&' : '?') + 'v=' + revision
      : latestProgramImage;
    return { ...thumb, image: resolveMediaReference(image) };
  }
  if (show.decorIncluded !== true && (show.hasImage === true || (show.hasImage === undefined && !!show.imageSource))) {
    const cacheBuster = encodeURIComponent(String(show.imageUpdatedAt || show.imageSource || '0'));
    return { ...thumb, image: getShowImageUrl(show.num, cacheBuster) };
  }
  const latestGalleryImage = [...decorImages].reverse().find(isRenderableImage);
  if (latestGalleryImage) return { ...thumb, image: resolveMediaReference(latestGalleryImage) };
  return { ...thumb, image: null };
}

function generateThumbnailColors(show: TalkShow): { gradient: string; pattern: string; accent: string } {
  // Extract colors from show's color field
  const colorStr = show.colors || '';
  let primary = '#10b981';
  let secondary = '#0d7c4a';

  if (colorStr.includes('red') || colorStr.includes('قرمز')) primary = '#dc2626';
  else if (colorStr.includes('blue') || colorStr.includes('آبی')) primary = '#2563eb';
  else if (colorStr.includes('purple') || colorStr.includes('بنفش')) primary = '#7c3aed';
  else if (colorStr.includes('pink') || colorStr.includes('صورتی')) primary = '#db2777';
  else if (colorStr.includes('orange') || colorStr.includes('نارنجی')) primary = '#ea580c';
  else if (colorStr.includes('yellow') || colorStr.includes('زرد')) primary = '#f59e0b';
  else if (colorStr.includes('green') || colorStr.includes('سبز')) primary = '#10b981';
  else if (colorStr.includes('gold') || colorStr.includes('طلایی')) primary = '#b45309';
  else if (colorStr.includes('white') || colorStr.includes('سفید')) primary = '#5a6b4a';

  if (colorStr.includes('wood') || colorStr.includes('چوب')) secondary = '#92400e';
  else if (colorStr.includes('dark') || colorStr.includes('تاریک')) secondary = '#1a2e1a';
  else if (colorStr.includes('black') || colorStr.includes('مشکی')) secondary = '#0a0a0a';
  else secondary = primary + '88';

  const gradient = `linear-gradient(135deg, ${primary} 0%, ${secondary} 100%)`;
  const pattern = `radial-gradient(circle at 30% 40%, ${primary}40 0%, transparent 50%), radial-gradient(circle at 70% 60%, ${secondary}40 0%, transparent 50%)`;

  return { gradient, pattern, accent: primary };
}

// ============================================
// VIDEO HELPERS — platform detection + YouTube thumbnail extraction
// ============================================
function getYoutubeThumbnail(url: string): string | null {
  const patterns = [
    /youtube\.com\/watch\?v=([\w-]{11})/,
    /youtu\.be\/([\w-]{11})/,
    /youtube\.com\/embed\/([\w-]{11})/,
    /youtube\.com\/shorts\/([\w-]{11})/,
  ];
  for (const p of patterns) {
    const m = url.match(p);
    if (m) return `https://img.youtube.com/vi/${m[1]}/mqdefault.jpg`;
  }
  return null;
}

function getVideoPlatformInfo(url: string): { name: string; icon: string; color: string } {
  if (url.includes('youtube.com') || url.includes('youtu.be')) return { name: 'یوتیوب', icon: '▶', color: '#dc2626' };
  if (url.includes('aparat.com')) return { name: 'آپارات', icon: '🎬', color: '#ed1c24' };
  if (url.includes('vimeo.com')) return { name: 'Vimeo', icon: '🎥', color: '#19b7ea' };
  if (url.includes('dailymotion.com')) return { name: 'Dailymotion', icon: '📺', color: '#0066dc' };
  if (url.includes('t.me') || url.includes('telegram')) return { name: 'تلگرام', icon: '✈', color: '#0088cc' };
  if (url.includes('instagram.com')) return { name: 'اینستاگرام', icon: '📷', color: '#e1306c' };
  return { name: 'ویدیو', icon: '🎬', color: 'rgba(244, 255, 255, 0.7)' };
}

// ============================================
// SHOW IMAGE GALLERY — displays all images for a show in modal
// ============================================
function ShowImageGallery({ images, showName, title = 'تصاویر برنامه' }: { images: string[]; showName: string; title?: string }) {
  const [activeIdx, setActiveIdx] = useState(0);
  const [lightbox, setLightbox] = useState<string | null>(null);

  return (
    <div className="mb-6">
      <h4 className="font-bold mb-3" style={{ color: '#f0fdf4' }}>
        🖼 {title}
        <span className="text-xs font-normal mr-2" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
          ({images.length.toLocaleString('fa-IR')} تصویر)
        </span>
      </h4>

      {/* Main image */}
      <div
        className="rounded-xl overflow-hidden mb-3 relative cursor-pointer"
        style={{ aspectRatio: '16/9', background: 'rgba(232, 228, 216, 0.5)', border: '1px solid rgba(13, 124, 74, 0.3)' }}
        onClick={() => images[activeIdx] && setLightbox(resolveMediaReference(images[activeIdx]))}
      >
        <img
          src={resolveMediaReference(images[activeIdx] || '')}
          alt={`${showName} - تصویر ${(activeIdx + 1).toLocaleString('fa-IR')}`}
          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
          onError={(e) => { (e.target as HTMLImageElement).style.opacity = '0.3'; }}
        />
        {images.length > 1 && (
          <>
            <button
              onClick={(e) => { e.stopPropagation(); setActiveIdx((activeIdx - 1 + images.length) % images.length); }}
              className="absolute top-1/2 right-2 -translate-y-1/2 p-2 rounded-full"
              style={{ background: 'rgba(0,0,0,0.6)', color: 'white' }}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); setActiveIdx((activeIdx + 1) % images.length); }}
              className="absolute top-1/2 left-2 -translate-y-1/2 p-2 rounded-full"
              style={{ background: 'rgba(0,0,0,0.6)', color: 'white' }}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
            <div
              className="absolute bottom-2 left-1/2 -translate-x-1/2 px-3 py-1 rounded-full text-xs font-bold"
              style={{ background: 'rgba(0,0,0,0.7)', color: 'white' }}
            >
              {(activeIdx + 1).toLocaleString('fa-IR')} / {images.length.toLocaleString('fa-IR')}
            </div>
          </>
        )}
      </div>

      {/* Thumbnails strip */}
      {images.length > 1 && (
        <div className="flex gap-2 overflow-x-auto pb-2" style={{ scrollbarWidth: 'thin' }}>
          {images.map((img, idx) => (
            <button
              key={idx}
              onClick={() => setActiveIdx(idx)}
              className="rounded-lg overflow-hidden flex-shrink-0 transition-all"
              style={{
                width: '64px',
                height: '48px',
                border: idx === activeIdx ? '3px solid #10b981' : '2px solid rgba(13, 124, 74, 0.3)',
                opacity: idx === activeIdx ? 1 : 0.6,
              }}
            >
              <img
                src={resolveMediaReference(img)}
                alt={`تصویر ${(idx + 1).toLocaleString('fa-IR')}`}
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                onError={(e) => { (e.target as HTMLImageElement).style.opacity = '0.3'; }}
              />
            </button>
          ))}
        </div>
      )}

      {/* Lightbox — full size view */}
      {lightbox && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center p-4"
          style={{ background: 'rgba(0,0,0,0.9)', backdropFilter: 'blur(8px)' }}
          onClick={() => setLightbox(null)}
        >
          <button
            className="absolute top-4 left-4 p-3 rounded-full"
            style={{ background: 'rgba(255,255,255,0.15)', color: 'white' }}
            onClick={() => setLightbox(null)}
          >
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
          <img
            src={lightbox}
            alt={showName}
            style={{ maxWidth: '90vw', maxHeight: '90vh', objectFit: 'contain', borderRadius: '12px' }}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
}

// ============================================
// MAIN APP
// ============================================
// ============================================
// LOCAL PERSISTENCE — user edits are saved in localStorage so they survive a refresh.
// ============================================
type Overrides = {
  added: TalkShow[];                       // shows created by the user
  edited: Record<number, TalkShow>;        // edits to shows from the base JSON
  deleted: number[];                       // base shows hidden by the user
};

const OVERRIDES_KEY = 'bankresaneh_overrides_v1';

function loadOverrides(): Overrides {
  if (typeof window === 'undefined') return { added: [], edited: {}, deleted: [] };
  try {
    const raw = window.localStorage.getItem(OVERRIDES_KEY);
    if (!raw) return { added: [], edited: {}, deleted: [] };
    const o = JSON.parse(raw);
    return {
      added: Array.isArray(o.added) ? o.added : [],
      edited: o.edited && typeof o.edited === 'object' ? o.edited : {},
      deleted: Array.isArray(o.deleted) ? o.deleted : [],
    };
  } catch {
    return { added: [], edited: {}, deleted: [] };
  }
}

function saveOverrides(o: Overrides) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(OVERRIDES_KEY, JSON.stringify(o));
  } catch {
    // Storage full or unavailable — silently ignore (edits stay in-memory only).
  }
}

// Merge base shows with the user's overrides: drop deleted ones, replace edited ones, prepend added ones.
function applyOverrides(base: TalkShow[], o: Overrides): TalkShow[] {
  const deleted = new Set(o.deleted);
  const baseNums = new Set(base.map(show => show.num));
  const out: TalkShow[] = [];
  for (const s of base) {
    if (deleted.has(s.num)) continue;
    out.push(o.edited[s.num] || s);
  }
  // A legacy edit whose original record is absent from the server must remain
  // visible in the local recovery view until an administrator resolves it.
  const orphanedEdits = Object.values(o.edited).filter(show => !baseNums.has(show.num) && !deleted.has(show.num));
  return [...o.added.filter(show => !deleted.has(show.num)), ...out, ...orphanedEdits];
}

export default function Home() {
  // LangProvider wraps the whole app so every component can call useLang()
  // to get the current language + t() translation function.
  return (
    <LangProvider>
      <HomeInner />
    </LangProvider>
  );
}

function HomeInner() {
  const { theme, toggleTheme } = useTheme();
  // Language is now managed globally via LangContext (see i18n-context.tsx).
  // The toggle button calls toggleLang() which switches fa ↔ en and updates
  // <html lang/dir> + persists to localStorage.
  const { lang, toggleLang, t } = useLang();
  const [currentView, setCurrentView] = useState<'dashboard' | 'programs' | 'genre' | 'reports' | 'add' | 'suggestions' | 'favorites'>('dashboard');
  const [selectedGenre, setSelectedGenre] = useState<Genre | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [isMobile, setIsMobile] = useState(false);
  // Responsive detection — without this isMobile stays false forever and
  // the org badge crowds the mobile header (the reported mobile issue).
  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);
  const [talkShows, setTalkShows] = useState<TalkShow[]>([]);
  const [favoriteNums, setFavoriteNums] = useState<number[]>([]);
  const favoriteShows = useMemo(() => talkShows.filter(show => favoriteNums.includes(show.num)), [talkShows, favoriteNums]);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiveError, setArchiveError] = useState('');
  const [archiveReloadKey, setArchiveReloadKey] = useState(0);
  // Base archive data loaded from the authenticated shared API.
  const [baseShows, setBaseShows] = useState<TalkShow[]>([]);
  // Recovery-only local overrides retained solely for safe migration of legacy browser edits.
  const [overrides, setOverrides] = useState<Overrides>({ added: [], edited: {}, deleted: [] });
  const [uploadedShows, setUploadedShows] = useState<number[]>([]);
  const [selectedShow, setSelectedShow] = useState<TalkShow | null>(null);

  // Track "view_show" analytics whenever a show's details modal opens
  useEffect(() => {
    if (selectedShow) {
      api.trackAnalytics('view_show', 'show', String(selectedShow.num), `Viewed "${selectedShow.name}"`);
    }
  }, [selectedShow]);

  const [editingShow, setEditingShow] = useState<TalkShow | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  // When the session expires (401), the centralized handler in api.ts fires a
  // single "session-expired" event. We set this ref so every per-action
  // showToast(error…) that follows is silently suppressed — the user already
  // saw ONE "نشست منقضی شد" toast and was returned to the login screen.
  const sessionExpiredRef = useRef(false);
  const showToast = useCallback((msg: string) => {
    if (sessionExpiredRef.current) return;
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  }, []);
  const [publishShows, setPublishShows] = useState<TalkShow[] | null>(null);
  const [showBotConfig, setShowBotConfig] = useState(false);
  const [exportPreview, setExportPreview] = useState<{
    shows: TalkShow[];
    format: 'pdf' | 'excel';
    title?: string;
    subtitle?: string;
    organization?: string;
  } | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Navigation history so every view can navigate back to the previous one
  const [viewStack, setViewStack] = useState<Array<{ view: typeof currentView; genre: Genre | null }>>([]);
  // Real authenticated user (null = logged out → show login screen)
  const [currentUser, setCurrentUser] = useState<User | null>(null);

  // Load the signed-in user's private saved-programme list from QA D1.
  useEffect(() => {
    if (!currentUser) return;
    let cancelled = false;
    api.getFavorites().then((items) => {
      if (!cancelled) setFavoriteNums(items.map(Number).filter((num) => Number.isSafeInteger(num) && num > 0));
    }).catch((error: any) => {
      if (!cancelled) showToast(error?.message || 'دریافت برنامه‌های ذخیره‌شده ناموفق بود');
    });
    return () => { cancelled = true; };
  }, [currentUser?.id, showToast]);

  // Settings modal (admin only)
  const [showSettings, setShowSettings] = useState(false);
  const [showUserProfile, setShowUserProfile] = useState(false);
  // Server-backed genre records — merged with built-in genre definitions.
  const [customGenres, setCustomGenres] = useState<Genre[]>([]);
  // When the user clicks "+ افزودن برنامه" from inside a genre view, that genre's
  // Persian name is preset here so AddEditView's category field starts with it.
  const [presetCategory, setPresetCategory] = useState<string | undefined>(undefined);
  // When AddEditView opens with a preset genre, its preset tags are offered as quick-adds.
  const [presetGenre, setPresetGenre] = useState<Genre | null>(null);

  // One shared catalog drives both built-in and user-created genres.
  // Server records override built-in presentation and can deactivate any genre.
  const genres: Genre[] = useMemo(() => {
    const records = new Map(customGenres.map(g => [g.id, g]));
    const builtIn = GENRES.flatMap(base => {
      // Legacy combined labels are retained only to recognize historical data;
      // they must never appear as selectable genre cards.
      if (base.legacyOnly) return [];
      const record = records.get(base.id);
      if (record?.isActive === false) return [];
      if (!record) return [base];
      return [{
        ...base,
        nameFa: record.nameFa,
        name: record.name || record.nameFa,
        color: record.color,
        description: record.description,
        aliases: record.aliases || [],
        isCustom: false,
        filterFn: base.id === 'decor' ? base.filterFn : (show: TalkShow) =>
          [record.nameFa, record.name, ...(record.aliases || [])]
            .some(name => !!name && show.category.includes(name)),
      }];
    });
    const custom = customGenres.filter(g =>
      !GENRES.some(base => base.id === g.id) &&
      g.isActive !== false &&
      !['ریلیتی شو / مسابقه', 'ریلیتی‌شو / مسابقه', 'رئالیتی شو / مسابقه'].includes(String(g.nameFa || '').trim())
    );
    return [...builtIn, ...custom];
  }, [customGenres]);

  // Role helpers — enforce the effective server-issued permission set in the UI.
  const role = currentUser?.role || null;
  const hasPermission = (permission: string) =>
    currentUser?.isSuperAdmin === true ||
    role === 'manager' ||
    (role === 'admin' && Array.isArray(currentUser?.permissions) && currentUser.permissions.includes(permission)) ||
    (role === 'viewer' && permission === 'export_reports');
  const canEdit = hasPermission('add_shows') || hasPermission('edit_shows');
  const isAdmin = role === 'admin' || role === 'manager';

  // Shared genre catalog: every authenticated role can read; only admins can mutate.
  useEffect(() => {
    if (!currentUser) return;
    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled) { setArchiveLoading(true); setArchiveError(''); }
    });
    (async () => {
      const saved = loadOverrides();
      const remaining: Overrides = { added: [], edited: {}, deleted: [] };
      const hasLegacyChanges = saved.added.length > 0 || Object.keys(saved.edited).length > 0 || saved.deleted.length > 0;

      // One-time, loss-aware migration of old browser-only edits into the
      // shared database. Each failed item remains in the local recovery layer.
      if (hasLegacyChanges && (currentUser.role === 'admin' || currentUser.role === 'manager')) {
        for (const [key, show] of Object.entries(saved.edited)) {
          try { await api.updateShow(show); }
          catch (error) { remaining.edited[Number(key)] = show; console.warn('[migration] edited show retained locally:', key, error); }
        }
        for (const show of saved.added) {
          try { await api.saveShow(show); }
          catch (error) { remaining.added.push(show); console.warn('[migration] added show retained locally:', show.name, error); }
        }
        if (currentUser.role === 'admin' || currentUser.role === 'manager') {
          for (const num of saved.deleted) {
            try { await api.deleteShow(num); }
            catch (error) { remaining.deleted.push(num); console.warn('[migration] deleted show retained locally:', num, error); }
          }
        } else {
          remaining.deleted = saved.deleted.slice();
        }
      } else if (hasLegacyChanges) {
        // Read-only users cannot migrate or discard historical local edits.
        Object.assign(remaining, saved);
      }

      const migrationComplete = remaining.added.length === 0
        && Object.keys(remaining.edited).length === 0
        && remaining.deleted.length === 0;
      if (migrationComplete) {
        try { window.localStorage.removeItem(OVERRIDES_KEY); } catch {}
      } else {
        saveOverrides(remaining);
      }

      try {
        const data = await api.getAllShows() as TalkShow[];
        if (cancelled) return;
        setBaseShows(data);
        setOverrides(remaining);
        setTalkShows(applyOverrides(data, remaining));
        setArchiveLoading(false);
        setArchiveError(data.length === 0 ? 'سرور پاسخ داد اما آرشیو خالی است؛ داده‌های اولیه باید در API بارگذاری شوند.' : '');
        if (hasLegacyChanges && !migrationComplete) {
          console.warn('[migration] some legacy changes remain in local recovery storage');
        }
      } catch (error) {
        console.error('[shows] failed to load shared archive:', error);
        if (!cancelled) {
          setArchiveError(error instanceof Error ? error.message : 'اتصال به سرویس آرشیو ناموفق بود');
          showToast('دریافت آرشیو ناموفق بود؛ از دکمه تلاش مجدد استفاده کنید');
          setArchiveLoading(false);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [currentUser?.id, currentUser?.role, archiveReloadKey]);

  // On Electron desktop, require a fresh sign-in once per application launch.
  // sessionStorage survives in-app reloads but is cleared when the app process exits.
  // A successful first login remains active across browser reloads and
  // Electron launches. Never clear a token because the API is asleep,
  // unreachable, or temporarily returns a server error.
  useEffect(() => {
    const stored = localStorage.getItem('bankresaneh_token');
    if (!stored) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Resolve the initial auth gate when no persisted session exists.
      setAuthLoading(false);
      return;
    }
    const controller = new AbortController();
    const authTimeout = window.setTimeout(() => controller.abort(), 15000);
    api.getCurrentUser(controller.signal)
      .then((user) => {
        const restoredUser = localStorage.getItem('bankresaneh_token') ? (user || getCachedCurrentUser()) : null;
        if (restoredUser) setCurrentUser(restoredUser);
      })
      .catch(() => {
        const cachedUser = localStorage.getItem('bankresaneh_token') ? getCachedCurrentUser() : null;
        if (cachedUser) setCurrentUser(cachedUser);
      })
      .finally(() => {
        window.clearTimeout(authTimeout);
        setAuthLoading(false);
      });
  }, []);

  // Recompute the merged list whenever overrides change (e.g. after an edit).
  useEffect(() => {
    if (baseShows.length > 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Keep the displayed list synchronized with persisted edits.
      setTalkShows(applyOverrides(baseShows, overrides));
    }
  }, [baseShows, overrides]);


  // Persist a new set of overrides to state + localStorage in one place.
  const commitOverrides = (next: Overrides) => {
    setOverrides(next);
    saveOverrides(next);
  };

  // All new and existing shows are saved to the shared database.
  const handleSaveShow = async (show: TalkShow, isEdit: boolean) => {
    try {
      const saved = (isEdit ? await api.updateShow(show) : await api.saveShow(show)) as TalkShow;
      setBaseShows(prev => isEdit
        ? prev.map(item => item.num === saved.num ? saved : item)
        : [saved, ...prev.filter(item => item.num !== saved.num)]);
      const nextOverrides: Overrides = {
        added: overrides.added.filter(item => item.num !== show.num),
        edited: Object.fromEntries(Object.entries(overrides.edited).filter(([num]) => Number(num) !== show.num)),
        deleted: overrides.deleted.filter(num => num !== show.num),
      };
      commitOverrides(nextOverrides);
      showToast(isEdit ? `برنامه «${saved.name}» بروزرسانی شد` : `برنامه «${saved.name}» اضافه شد`);
    } catch (error: any) {
      showToast(error?.message || 'ذخیرهٔ برنامه ناموفق بود');
      throw error;
    }
  };

  // Deletion is authoritative and shared; it no longer hides records in one browser.
  const handleDeleteShow = async (num: number) => {
    try {
      await api.deleteShow(num);
      setBaseShows(prev => prev.filter(item => item.num !== num));
      const nextOverrides: Overrides = {
        added: overrides.added.filter(item => item.num !== num),
        edited: Object.fromEntries(Object.entries(overrides.edited).filter(([key]) => Number(key) !== num)),
        deleted: overrides.deleted.filter(item => item !== num),
      };
      commitOverrides(nextOverrides);
      showToast('برنامه حذف شد');
    } catch (error: any) {
      showToast(error?.message || 'حذف برنامه ناموفق بود');
    }
  };

  // Push the current view onto the history stack, then go to `to`.
  const navigate = (to: typeof currentView, genre: Genre | null = null) => {
    setViewStack(prev => [...prev, { view: currentView, genre: selectedGenre }]);
    setCurrentView(to);
    setSelectedGenre(genre);
    setDrawerOpen(false);
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Pop the history stack and restore the previous view (used by the back button).
  const goBack = () => {
    setViewStack(prev => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      setCurrentView(last.view);
      setSelectedGenre(last.genre);
      setDrawerOpen(false);
      if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
      return prev.slice(0, -1);
    });
  };

  const canGoBack = viewStack.length > 0;

  const handleToggleFavorite = async (show: TalkShow) => {
    const alreadySaved = favoriteNums.includes(show.num);
    try {
      if (alreadySaved) {
        await api.removeFavorite(show.num);
        setFavoriteNums((items) => items.filter((num) => num !== show.num));
        showToast(`«${show.name}» از برنامه‌های ذخیره‌شده حذف شد`);
      } else {
        await api.addFavorite(show.num);
        setFavoriteNums((items) => items.includes(show.num) ? items : [...items, show.num]);
        showToast(`«${show.name}» به برنامه‌های ذخیره‌شده اضافه شد`);
      }
    } catch (error: any) {
      showToast(error?.message || 'ذخیره‌سازی برنامه ناموفق بود');
    }
  };

  const handleNavigate = (v: 'dashboard' | 'programs' | 'reports' | 'add' | 'suggestions' | 'favorites') => {
    navigate(v, null);
  };

  const handleGenreSelect = (g: Genre) => {
    navigate('genre', g);
  };

  // User clicked "+ افزودن برنامه" from inside a genre view → preset the category
  // so AddEditView opens with this genre's Persian name already chosen.
  const handleAddFromGenre = (g: Genre) => {
    // The Decor view is a cross-category analysis view, not a real show category.
    setPresetCategory(g.id === 'decor' ? undefined : g.nameFa);
    setPresetGenre(g);
    setEditingShow(null);
    setViewStack(prev => [...prev, { view: currentView, genre: selectedGenre }]);
    setCurrentView('add');
    setSelectedGenre(null);
    setDrawerOpen(false);
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Add a custom genre to the shared server catalog (server enforces admin role).
  const handleAddGenre = async (g: Genre) => {
    if (!isAdmin) return;
    try {
      const result = await api.createCustomGenre({
        id: g.id, nameFa: g.nameFa, name: g.name, color: g.color, description: g.description, aliases: g.aliases,
      });
      setCustomGenres(prev => [...prev.filter(x => x.id !== g.id), ...hydrateCustomGenres([result.genre])]);
      showToast(`ژانر «${g.nameFa}» اضافه شد`);
    } catch (error: any) {
      showToast(error?.message || 'افزودن ژانر ناموفق بود');
    }
  };

  // Edit any genre (built-in or custom) through the shared server catalog.
  // The API migrates matching category references for every existing show atomically.
  const handleEditGenre = async (g: Genre) => {
    if (!isAdmin) return;
    const prev = customGenres.find(x => x.id === g.id) || GENRES.find(x => x.id === g.id);
    const aliases = Array.from(new Set([
      ...(prev?.aliases || g.aliases || []),
      ...(prev?.nameFa && prev.nameFa !== g.nameFa ? [prev.nameFa] : []),
    ])).filter(Boolean);
    try {
      const result = await api.updateCustomGenre({
        id: g.id, nameFa: g.nameFa, name: g.name, color: g.color,
        description: g.description, aliases,
      });
      const refreshedGenres = await api.getCustomGenres();
      setCustomGenres(hydrateCustomGenres(refreshedGenres.genres || [result.genre]));
      const refreshedShows = await api.getAllShows();
      setBaseShows(refreshedShows);
      setTalkShows(refreshedShows);
      showToast(`ژانر «${g.nameFa}» به‌روزرسانی شد — ${result.migratedCount || 0} برنامه همگام شد`);
    } catch (error: any) {
      showToast(error?.message || 'ویرایش ژانر ناموفق بود');
    }
  };

  // Deactivate a genre server-side; the API preserves programs and removes
  // only the matching genre label from their category field.
  const handleDeleteGenre = async (id: string) => {
    if (!isAdmin) return;
    const target = genres.find(x => x.id === id);
    try {
      const result = await api.deleteCustomGenre(id);
      const refreshedGenres = await api.getCustomGenres();
      setCustomGenres(hydrateCustomGenres(refreshedGenres.genres || []));
      const refreshedShows = await api.getAllShows();
      setBaseShows(refreshedShows);
      setTalkShows(refreshedShows);
      showToast(`ژانر «${target?.nameFa || id}» حذف شد — برنامه‌ها حفظ شدند؛ ${result.affectedShows || 0} برنامه به‌روزرسانی شد`);
    } catch (error: any) {
      showToast(error?.message || 'حذف ژانر ناموفق بود');
    }
  };

  const handleLogout = async () => {
    try { await api.logout(); } catch {}
    setCurrentUser(null);
    setDrawerOpen(false);
    // Reset navigation back to dashboard on logout.
    setCurrentView('dashboard');
    setSelectedGenre(null);
    setViewStack([]);
    setPresetCategory(undefined);
    setPresetGenre(null);
  };

  // Keep a ref to the latest logout so the session-expiry listener (which has
  // empty deps) can call it without capturing a stale closure.
  const logoutRef = useRef(handleLogout);
  useEffect(() => { logoutRef.current = handleLogout; });
  useEffect(() => {
    const onSessionExpired = () => {
      sessionExpiredRef.current = true;
      setToast('نشست شما منقضی شد؛ لطفاً دوباره وارد شوید');
      window.setTimeout(() => {
        setToast(null);
        sessionExpiredRef.current = false;
      }, 2500);
      // Return the user to the login screen. api.ts already cleared the token.
      void logoutRef.current();
    };
    window.addEventListener('bankresaneh:session-expired', onSessionExpired);
    return () => window.removeEventListener('bankresaneh:session-expired', onSessionExpired);
  }, []);

  const handleLoginSuccess = (user: User) => {
    // Authentication unlocks the shared API bootstrap effect above. Never
    // reload the static JSON here: it would overwrite server-side edits.
    sessionExpiredRef.current = false;
    setCurrentUser(user);
    setAuthLoading(false);
  };

  if (authLoading) {
    return (
      <div className="login-screen min-h-screen relative flex flex-col items-center justify-center">
        <div className="login-ambient-light green-1"></div>
        <div className="login-ambient-light green-2"></div>
        <div className="login-ambient-light green-3"></div>
        <div className="relative z-20 flex flex-col items-center" style={{ gap: '16px' }}>
          <div className="w-10 h-10 border-2 rounded-full animate-spin" style={{ borderColor: 'rgba(255,255,255,0.25)', borderTopColor: '#34d399' }}></div>
          <span style={{ color: 'rgba(134, 239, 172, 0.85)', fontSize: '14px' }}>در حال بارگذاری...</span>
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return <LoginScreen onLogin={handleLoginSuccess} />;
  }

  return (
    <div className="app-content min-h-screen flex flex-col">
      <TopAppBar
        onMenuClick={() => setDrawerOpen(true)}
        isMobile={isMobile}
        currentView={currentView}
        onBack={goBack}
        canGoBack={canGoBack}
        totalShows={talkShows.length}
        totalGenres={genres.length}
        theme={theme}
        onToggleTheme={toggleTheme}
        lang={lang}
        onToggleLang={toggleLang}
      />

      <DrawerMenu
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        currentView={currentView}
        onNavigate={handleNavigate}
        onGenreSelect={handleGenreSelect}
        onLogout={handleLogout}
        onOpenSettings={() => { setShowSettings(true); setDrawerOpen(false); }}
        onOpenProfile={() => { setShowUserProfile(true); setDrawerOpen(false); }}
        currentUser={currentUser}
        isAdmin={currentUser.role === 'admin' || currentUser.role === 'manager' || currentUser.isSuperAdmin === true}
        talkShows={talkShows}
        favoriteCount={favoriteNums.length}
        genres={genres}
      />

      <main key={currentView} className={`app-content animate-view-enter ${isMobile ? 'p-4 pt-24 pb-28' : 'p-8 pt-28'}`}>
        {archiveLoading && talkShows.length === 0 && <div role="status" className="max-w-3xl mx-auto mb-5 rounded-xl p-4 text-center" style={{ color: '#f0fdf4', background: 'rgba(0,65,48,.78)', border: '1px solid rgba(167,243,208,.35)' }}>در حال اتصال به سرور و دریافت آرشیو برنامه‌ها…</div>}
        {!!archiveError && <div role="alert" className="max-w-3xl mx-auto mb-5 rounded-xl p-4" style={{ color: '#fff', background: 'rgba(127,29,29,.78)', border: '1px solid rgba(252,165,165,.55)' }}><p className="font-bold mb-2">بارگذاری آرشیو با مشکل روبه‌رو شد</p><p className="text-sm mb-3" dir="auto">{archiveError}</p><button type="button" disabled={archiveLoading} onClick={() => setArchiveReloadKey(value => value + 1)} className="rounded-lg px-5 py-2 font-bold" style={{ color: '#052e24', background: '#a7f3d0', minHeight: 48 }}>{archiveLoading ? 'در حال تلاش…' : 'تلاش مجدد برای دریافت برنامه‌ها'}</button></div>}
        {currentView === 'dashboard' && <Dashboard onGenreClick={(g) => navigate('genre', g)} talkShows={talkShows} uploadedCount={uploadedShows.length} onAdd={() => { setPresetCategory(undefined); setPresetGenre(null); setEditingShow(null); navigate('add'); }} canEdit={canEdit} isAdmin={isAdmin} genres={genres} onAddGenre={handleAddGenre} onEditGenre={handleEditGenre} onDeleteGenre={handleDeleteGenre} onShowClick={setSelectedShow} onEditShow={(show) => { setEditingShow(show); setPresetGenre(null); setPresetCategory(undefined); navigate('add'); }} />}
        {currentView === 'programs' && <ProgramsView talkShows={talkShows} uploadedShows={uploadedShows} setUploadedShows={setUploadedShows} onShowClick={setSelectedShow} favoriteNums={favoriteNums} onToggleFavorite={handleToggleFavorite} onEdit={(s) => { setEditingShow(s); setPresetGenre(null); setPresetCategory(undefined); navigate('add'); }} showToast={showToast} onPublish={setPublishShows} onExport={(shows, fmt) => setExportPreview({ shows, format: fmt })} canEdit={canEdit} genres={genres} onGenreSelect={(g) => navigate('genre', g)} onNavigate={handleNavigate} />}
        {currentView === 'favorites' && (
          <section className="max-w-7xl mx-auto w-full">
            <div className="mb-5 rounded-2xl p-4" style={{ background: 'rgba(16,185,129,0.10)', border: '1px solid rgba(110,231,183,0.24)' }}>
              <h2 className="text-xl font-bold" style={{ color: '#f0fdf4' }}>★ برنامه‌های ذخیره‌شده</h2>
              <p className="text-sm mt-1" style={{ color: 'rgba(244,255,255,0.75)' }}>برنامه‌هایی که برای حساب کاربری خودت نشان کرده‌ای؛ این فهرست با ورود به دستگاه‌های دیگر هم همراهت می‌ماند.</p>
            </div>
            {favoriteShows.length > 0 ? (
              <ProgramsView talkShows={favoriteShows} uploadedShows={uploadedShows} setUploadedShows={setUploadedShows} onShowClick={setSelectedShow} favoriteNums={favoriteNums} onToggleFavorite={handleToggleFavorite} onEdit={(s) => { setEditingShow(s); setPresetGenre(null); setPresetCategory(undefined); navigate('add'); }} showToast={showToast} onPublish={setPublishShows} onExport={(shows, fmt) => setExportPreview({ shows, format: fmt })} canEdit={canEdit} genres={genres} onGenreSelect={(g) => navigate('genre', g)} onNavigate={handleNavigate} />
            ) : (
              <div className="rounded-2xl p-8 text-center" style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.14)' }}>
                <div className="text-4xl mb-3">☆</div>
                <h3 className="font-bold mb-2" style={{ color: '#f0fdf4' }}>هنوز برنامه‌ای ذخیره نکرده‌ای</h3>
                <p className="text-sm mb-4" style={{ color: 'rgba(244,255,255,0.7)' }}>روی دکمهٔ «ذخیره برای من» در کارت هر برنامه یا در صفحهٔ جزئیات آن بزن تا به این فهرست اضافه شود.</p>
                <button type="button" onClick={() => navigate('programs')} className="rounded-xl px-5 py-2.5 font-bold" style={{ background: 'rgba(16,185,129,0.18)', border: '1px solid rgba(110,231,183,0.35)', color: '#a7f3d0' }}>رفتن به آرشیو برنامه‌ها</button>
              </div>
            )}
          </section>
        )}
        {currentView === 'genre' && selectedGenre && <ProgramsView genre={selectedGenre} talkShows={talkShows} uploadedShows={uploadedShows} setUploadedShows={setUploadedShows} onShowClick={setSelectedShow} favoriteNums={favoriteNums} onToggleFavorite={handleToggleFavorite} onEdit={(s) => { setEditingShow(s); setPresetGenre(null); setPresetCategory(undefined); navigate('add'); }} showToast={showToast} onPublish={setPublishShows} onExport={(shows, fmt) => setExportPreview({ shows, format: fmt })} canEdit={canEdit} onAdd={() => handleAddFromGenre(selectedGenre)} genres={genres} onGenreSelect={(g) => navigate('genre', g)} onNavigate={handleNavigate} />}
        {currentView === 'reports' && <ReportsView talkShows={talkShows} uploadedShows={uploadedShows} showToast={showToast} canManageSettings={hasPermission('manage_settings') || isAdmin} onExport={(shows, format, meta) => setExportPreview({ shows, format, ...meta })} />}
        {currentView === 'suggestions' && currentUser && <SuggestionsView currentUser={currentUser} showToast={showToast} />}
        {currentView === 'add' && canEdit && <AddEditView key={editingShow?.num ?? 'new'} talkShows={talkShows} onSave={handleSaveShow} editingShow={editingShow} setEditingShow={setEditingShow} onDone={() => { setEditingShow(null); setSelectedGenre(null); setPresetCategory(undefined); setPresetGenre(null); setCurrentView('programs'); if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' }); }} showToast={showToast} presetCategory={presetCategory} presetGenre={presetGenre} genres={genres} canManageCapacity={isAdmin} canApproveInternalDecor={currentUser?.role === 'manager'} />}
        {currentView === 'add' && !canEdit && (
          <div className="premium-glass p-8 text-center">
            <h2 className="text-2xl font-bold mb-2" style={{ color: '#dc2626' }}>دسترسی غیرمجاز</h2>
            <p style={{ color: '#99f6e4' }}>شما اجازهٔ افزودن یا ویرایش برنامه‌ها را ندارید. برای دسترسی کامل با حساب مدیر یا ویراستار وارد شوید.</p>
          </div>
        )}
      </main>

      {isMobile && (
        <MobileBottomNav
          currentView={currentView}
          onNavigate={handleNavigate}
          onGenreSelect={handleGenreSelect}
          onLogout={handleLogout}
          onOpenDrawer={() => setDrawerOpen(true)}
          talkShows={talkShows}
          genres={genres}
          canEdit={canEdit}
        />
      )}

      {/* Show details modal — pass talkShows so the modal can compute related programs */}
      {selectedShow && (
        <ShowDetailsModal
          show={selectedShow}
          allShows={talkShows}
          onClose={() => setSelectedShow(null)}
          onEdit={(s) => { setSelectedShow(null); setEditingShow(s); setPresetGenre(null); setPresetCategory(undefined); navigate('add'); }}
          onDelete={handleDeleteShow}
          onPublish={(s) => {
            api.trackAnalytics('publish_show', 'show', String(s.num), `Published "${s.name}"`);
            setPublishShows([s]);
          }}
          onExport={(s, fmt) => {
            api.trackAnalytics(fmt === 'pdf' ? 'export_pdf' : 'export_excel', 'show', String(s.num), `Exported "${s.name}" as ${fmt.toUpperCase()}`);
            setExportPreview({ shows: [s], format: fmt });
          }}
          isUploaded={uploadedShows.includes(selectedShow.num)}
          canEdit={canEdit}
          onSwapShow={(s) => setSelectedShow(s)}
          isFavorite={favoriteNums.includes(selectedShow.num)}
          onToggleFavorite={handleToggleFavorite}
        />
      )}

      {/* Publish to social media modal */}
      {publishShows && (
        <PublishModal
          shows={publishShows}
          currentUser={currentUser}
          onClose={() => setPublishShows(null)}
          onConfirm={(platform) => {
            showToast(`${publishShows.length.toLocaleString('fa-IR')} برنامه به ${platform} منتشر شد`);
            setPublishShows(null);
          }}
          onOpenBotConfig={() => setShowBotConfig(true)}
        />
      )}

      {/* Personal bot settings are available to every signed-in account. */}
      {showBotConfig && (
        <BotConfigModal
          currentUser={currentUser}
          onClose={() => setShowBotConfig(false)}
          onSaved={() => { setShowBotConfig(false); showToast(t('publish.saved')); }}
        />
      )}

      {/* Settings modal (admin only) — server URL, users, change password */}
      {showSettings && (currentUser.role === 'admin' || currentUser.role === 'manager' || currentUser.isSuperAdmin === true) && (
        <SettingsModal
          currentUser={currentUser}
          onClose={() => setShowSettings(false)}
          showToast={showToast}
          onLogout={handleLogout}
          onPasswordChanged={(updatedUser) => { setCurrentUser(updatedUser); setShowSettings(false); }}
        />
      )}

      {/* User profile modal — for ALL users */}
      {showUserProfile && currentUser && (
        <UserProfileModal
          user={currentUser}
          onClose={() => setShowUserProfile(false)}
          showToast={showToast}
        />
      )}

      {/* Export preview modal */}
      {exportPreview && (
        <ExportPreviewModal
          shows={exportPreview.shows}
          format={exportPreview.format}
          title={exportPreview.title}
          subtitle={exportPreview.subtitle}
          organization={exportPreview.organization}
          canEditReport={isAdmin || hasPermission('manage_settings')}
          onClose={() => setExportPreview(null)}
          onDownload={() => {
            showToast(t('export.downloaded'));
            setExportPreview(null);
          }}
        />
      )}

      {/* Toast notification */}
      {toast && (
        <div
          style={{
            position: 'fixed',
            bottom: '32px',
            left: '50%',
            transform: 'translateX(-50%)',
            background: 'rgba(13, 124, 74, 0.95)',
            color: 'white',
            padding: '12px 24px',
            borderRadius: '12px',
            boxShadow: '0 8px 32px rgba(13, 124, 74, 0.4)',
            zIndex: 100,
            fontSize: '14px',
            fontWeight: 600,
            animation: 'fade-in 0.3s ease-out',
          }}
        >
          {toast}
        </div>
      )}
      <BrandFooter withBottomNav={isMobile} />
    </div>
  );
}

// ============================================
// LOGIN SCREEN — real auth (username + password)
// ============================================
function LoginScreen({ onLogin }: { onLogin: (user: User) => void }) {
  const { t } = useLang();
  const [isReady] = useState(true);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockoutSeconds, setLockoutSeconds] = useState(0);

  // Keep the server-enforced lockout visible as a live countdown.
  useEffect(() => {
    if (lockoutSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setLockoutSeconds((remaining) => Math.max(0, remaining - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [lockoutSeconds > 0]);

  const formatLockout = (seconds: number) => {
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
  };

   


  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading || lockoutSeconds > 0) return;
    setError(null);
    if (!username.trim() || !password) {
      setError(t('login.errorEmpty'));
      return;
    }
    setLoading(true);
    try {
      const data = await api.login(username.trim(), password);
      onLogin(data.user);
    } catch (err: any) {
      const message = err?.message || t('login.errorFailed');
      const seconds = message.match(/(\d+)\s*ثانیه/);
      if (seconds) {
        setLockoutSeconds(Number(seconds[1]));
        setError(null);
      } else {
        setError(message);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-screen min-h-screen relative flex flex-col items-center justify-center">
      <div className="login-ambient-light green-1"></div>
      <div className="login-ambient-light green-2"></div>
      <div className="login-ambient-light green-3"></div>

      <div
        className={`relative z-20 flex flex-1 flex-col justify-center items-center px-8 transition-all duration-1000 ${isReady ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-10'}`}
        style={{ maxWidth: '440px', width: '100%' }}
      >
        {/* Logo — gradient light beam sweeps ONLY across the logo pixels.
            The beam is masked to the logo's own shape via mask-image,
            so the "برق" appears only on the icon + "بانک رسانه" text. */}
        <div className="mb-10 flex justify-center">
          <div
            className="logo-shimmer"
            style={{ ['--logo-mask' as string]: 'url(/banke-rasane-logo.png)' }}
          >
            <Image
              src="/banke-rasane-logo.png"
              alt={t('app.title')}
              width={360}
              height={196}
              priority
            />
          </div>
        </div>

        {/* Login form */}
        <form onSubmit={handleSubmit} className="w-full" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {/* Username */}
          <div>
            <label htmlFor="login-username" className="block text-sm font-bold mb-2" style={{ color: 'rgba(134, 239, 172, 0.9)' }}>
              {t('login.username')}
            </label>
            <input
              id="login-username"
              type="text"
              autoComplete="username"
              dir="ltr"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder={t('login.usernamePlaceholder') || 'نام کاربری خود را وارد کنید'}
              disabled={loading || lockoutSeconds > 0}
              style={{
                width: '100%',
                background: 'rgba(255, 255, 255, 0.96)',
                border: '1px solid rgba(52, 211, 153, 0.5)',
                borderRadius: '12px',
                padding: '12px 16px',
                color: '#0d2218',
                fontSize: '15px',
                fontFamily: 'inherit',
                outline: 'none',
                textAlign: 'left',
                direction: 'ltr',
              }}
            />
          </div>

          {/* Password with show/hide */}
          <div>
            <label htmlFor="login-password" className="block text-sm font-bold mb-2" style={{ color: 'rgba(134, 239, 172, 0.9)' }}>
              {t('login.password')}
            </label>
            <div className="relative">
              <input
                id="login-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                dir="ltr"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t('login.passwordPlaceholder') || 'رمز عبور خود را وارد کنید'}
                disabled={loading || lockoutSeconds > 0}
                style={{
                  width: '100%',
                  background: 'rgba(255, 255, 255, 0.96)',
                  border: '1px solid rgba(52, 211, 153, 0.5)',
                  borderRadius: '12px',
                  padding: '12px 48px 12px 16px',
                  color: '#0d2218',
                  fontSize: '15px',
                  fontFamily: 'inherit',
                  outline: 'none',
                  textAlign: 'left',
                  direction: 'ltr',
                }}
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                aria-label={showPassword ? t('login.hidePassword') : t('login.showPassword')}
                disabled={loading || lockoutSeconds > 0}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-lg transition-colors"
                style={{ color: '#0d7c4a', background: 'transparent' }}
                onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(13, 124, 74, 0.1)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
              >
                {showPassword ? (
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.243 4.243L9.88 9.88" />
                  </svg>
                ) : (
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" />
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                  </svg>
                )}
              </button>
            </div>
          </div>

          {/* Error message */}
          {(error || lockoutSeconds > 0) && (
            <div
              className="p-3 rounded-xl text-sm font-medium animate-fade-in"
              style={{
                background: 'rgba(220, 38, 38, 0.18)',
                border: '1px solid rgba(220, 38, 38, 0.5)',
                color: '#fca5a5',
              }}
            >
              ⚠ {lockoutSeconds > 0 ? `به دلیل تلاش‌های ناموفق، ورود موقتاً قفل است. زمان باقی‌مانده: ${formatLockout(lockoutSeconds)}` : error}
            </div>
          )}

          {/* Submit — premium dark-green gradient button */}
          <button
            type="submit"
            disabled={loading || lockoutSeconds > 0}
            className="btn-enter-premium group"
            style={{ marginTop: '8px' }}
          >
            <span className="relative z-10 flex items-center gap-3 justify-center" style={{ color: '#ffffff' }}>
              {loading ? (
                <>
                  <div className="w-5 h-5 border-2 rounded-full animate-spin" style={{ borderColor: 'rgba(255,255,255,0.35)', borderTopColor: '#ffffff' }}></div>
                  <span>{t('login.loading')}</span>
                </>
              ) : (
                <>
                  <span>{lockoutSeconds > 0 ? `لطفاً ${formatLockout(lockoutSeconds)} صبر کنید` : t('login.submit')}</span>
                  <svg
                    className="w-5 h-5 rtl-flip group-hover:-translate-x-1.5 transition-transform"
                    fill="none"
                    stroke="#ffffff"
                    viewBox="0 0 24 24"
                    strokeWidth={2.5}
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" d="M14 5l7 7m0 0l-7 7m7-7H3" />
                  </svg>
                </>
              )}
            </span>
          </button>
        </form>

      </div>
      <BrandFooter variant="login" />
    </div>
  );
}

// ============================================
// TOP APP BAR — fixed at top, hamburger (3-line) on the right,
// logo + title in the center, visible on BOTH desktop and mobile
// ============================================
function TopAppBar({ onMenuClick, isMobile, currentView, onBack, canGoBack, totalShows, totalGenres, theme, onToggleTheme, lang, onToggleLang }: {
  onMenuClick: () => void;
  isMobile: boolean;
  currentView: string;
  onBack: () => void;
  canGoBack: boolean;
  totalShows?: number;
  totalGenres?: number;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  lang: 'fa' | 'en';
  onToggleLang: () => void;
}) {
  const { t } = useLang();
  const viewTitles: Record<string, string> = {
    dashboard: t('app.tagline'),
    programs: t('view.programs'),
    genre: t('programs.genrePrograms'),
    reports: t('view.reports'),
    add: t('view.add') + ' / ' + t('common.edit'),
  };

  return (
    <header
      className="fixed top-0 left-0 right-0 z-40"
      style={{
        /* Header: 2 shades darker than background, slightly glossy */
        background: 'linear-gradient(90deg, rgba(5, 80, 65, 0.82) 0%, rgba(0, 95, 75, 0.78) 50%, rgba(8, 110, 90, 0.75) 100%)',
        backdropFilter: 'blur(24px) saturate(135%)',
        WebkitBackdropFilter: 'blur(24px) saturate(135%)',
        borderBottom: '1px solid rgba(255, 255, 255, 0.2)',
        boxShadow: '0 4px 18px rgba(0, 0, 0, 0.2), inset 0 1px 0 rgba(255, 255, 255, 0.12)',
        borderBottomLeftRadius: '30px',
        borderBottomRightRadius: '30px',
        overflow: 'hidden',
      }}
    >
      <div
        className="flex items-center justify-between"
        style={{
          padding: isMobile ? '12px 16px' : '14px 28px',
          minHeight: '64px',
          gap: '12px',
        }}
      >
        {/* Hamburger button — 3 lines — opens the drawer from the right */}
        <button
          type="button"
          data-testid="top-hamburger"
          onClick={onMenuClick}
          aria-label={t('nav.openMenu')}
          className="flex flex-col justify-center items-center p-2.5 transition-all"
          style={{
            /* Liquid glass button — rounded */
            background: 'rgba(45, 212, 191, 0.1)',
            border: '1px solid rgba(45, 212, 191, 0.25)',
            color: '#5eead4',
            borderRadius: '14px',
            boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.12), 0 2px 10px rgba(0, 30, 25, 0.15)',
            minWidth: '44px',
            minHeight: '44px',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.background = 'rgba(45, 212, 191, 0.2)';
            e.currentTarget.style.transform = 'translateY(-1px)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.background = 'rgba(45, 212, 191, 0.1)';
            e.currentTarget.style.transform = 'translateY(0)';
          }}
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>

        {/* Center: logo + title */}
        <div
          className="flex items-center gap-3 flex-1 min-w-0"
          style={{ justifyContent: 'center' }}
        >
          <Image
            src="/banke-rasane-logo.png"
            alt={t('app.title')}
            /* Mobile: 88px keeps the squarish visual ratio while leaving enough
               room for the org identity pill and the toggles — the logo NEVER
               overlaps the hamburger button. */
            width={isMobile ? 88 : 160}
            height={isMobile ? 24 : 42}
            priority
            style={{
              /* Brighter, clearer logo — brighter shadow + slight brightness boost */
              filter: 'drop-shadow(0 3px 10px rgba(0, 0, 0, 0.45)) drop-shadow(0 0 8px rgba(84, 217, 192, 0.25)) brightness(1.15) saturate(1.15)',
              flexShrink: 0,
            }}
          />
          {/* Desktop: tagline + counts + organization name & logo */}
          {!isMobile && (
            <div
              className="flex flex-col"
              style={{ borderRight: '1px solid rgba(84, 217, 192, 0.2)', paddingRight: '12px' }}
            >
              <span style={{ color: '#f0fdf4', fontWeight: 800, fontSize: '14px', lineHeight: 1.2 }}>
                {t('app.tagline')}
              </span>
              <span style={{ color: '#54D9C0', fontSize: '11px', marginTop: '2px' }}>
                {t('app.title')} — {totalShows?.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US') || '0'} {t('dashboard.programs')} {t('dashboard.stripTitle').includes('ژانر') ? 'در' : 'in'} {totalGenres?.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US') || '0'} {t('drawer.genres')}
              </span>
              <div title={CLIENT_BRANDING.organizationFa} data-testid="header-organization-brand" dir="rtl" style={{ marginTop: '4px', display: 'flex', flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'flex-start', gap: '6px', opacity: 0.98, maxWidth: '260px' }}>
                <img data-testid="header-organization-logo" src={CLIENT_BRANDING.logoWhitePath} alt={CLIENT_BRANDING.organizationFa} width={30} height={30} style={{ opacity: 1, objectFit: 'contain', display: 'block', flexShrink: 0 }} />
                <span dir="rtl" style={{ color: 'rgba(167, 243, 208, 0.96)', fontSize: '10px', fontWeight: 700, lineHeight: 1.35, textAlign: 'right', whiteSpace: 'normal' }}>{CLIENT_BRANDING.organizationFa}</span>
              </div>
            </div>
          )}
          {/* Mobile: the center holds ONLY the app logo — the organization
              logo moved into the controls group next to the language and
              day/night toggles (same 36px size) so nothing crowds or
              overlaps the hamburger button. */}
        </div>

        {/* Left: organization identity pill (mobile, toggle-sized, beside the
            language and day/night toggles) + toggles, then back button (when
            there is history), else status badge */}
        <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? '6px' : '8px', minWidth: '44px', justifyContent: 'flex-end' }}>
          {/* Mobile: organization logo + compact name as a 36px pill beside the
              toggles — same height as the language/day-night buttons. Desktop
              keeps its richer inline identity block in the center. */}
          {isMobile && (
            <button
              type="button"
              data-testid="header-organization-brand"
              title={CLIENT_BRANDING.organizationFa}
              aria-label={CLIENT_BRANDING.organizationFa}
              className="flex items-center justify-center transition-all"
              style={{
                background: 'rgba(45, 212, 191, 0.1)',
                border: '1px solid rgba(45, 212, 191, 0.25)',
                borderRadius: '10px',
                minWidth: '36px',
                minHeight: '36px',
                padding: '2px 6px',
                gap: '4px',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(45, 212, 191, 0.2)'; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'rgba(45, 212, 191, 0.1)'; }}
            >
              <img
                data-testid="header-organization-logo"
                src={CLIENT_BRANDING.logoWhitePath}
                alt={CLIENT_BRANDING.organizationFa}
                width={26}
                height={26}
                style={{ opacity: 1, objectFit: 'contain', display: 'block', flexShrink: 0 }}
              />
              <span
                dir="rtl"
                style={{
                  color: 'rgba(167, 243, 208, 0.95)',
                  fontSize: '7.5px',
                  fontWeight: 700,
                  lineHeight: 1.15,
                  maxWidth: '58px',
                  whiteSpace: 'normal',
                  textAlign: 'right',
                }}
              >
                {CLIENT_BRANDING.organizationFa}
              </span>
            </button>
          )}
          {/* Language toggle — FA/EN */}
          <button
            onClick={onToggleLang}
            aria-label={t('nav.toggleLang')}
            title={lang === 'fa' ? 'Switch to English' : 'تغییر به فارسی'}
            className="flex items-center justify-center transition-all"
            style={{
              background: 'rgba(45, 212, 191, 0.1)',
              border: '1px solid rgba(45, 212, 191, 0.25)',
              color: '#5eead4',
              borderRadius: '10px',
              minWidth: '36px',
              minHeight: '36px',
              fontWeight: 800,
              fontSize: '12px',
              padding: '0 8px',
            }}
            onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(45, 212, 191, 0.2)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = 'rgba(45, 212, 191, 0.1)'; }}
          >
            {lang === 'fa' ? 'EN' : 'فا'}
          </button>

          {/* Theme toggle — sun/moon */}
          <button
            onClick={onToggleTheme}
            aria-label={t('nav.toggleTheme')}
            title={theme === 'dark' ? t('nav.theme.light') : t('nav.theme.dark')}
            className="flex items-center justify-center transition-all"
            style={{
              background: 'rgba(45, 212, 191, 0.1)',
              border: '1px solid rgba(45, 212, 191, 0.25)',
              color: '#5eead4',
              borderRadius: '10px',
              minWidth: '36px',
              minHeight: '36px',
            }}
            onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(45, 212, 191, 0.2)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = 'rgba(45, 212, 191, 0.1)'; }}
          >
            {theme === 'dark' ? (
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z" />
              </svg>
            ) : (
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
              </svg>
            )}
          </button>

          {canGoBack ? (
            <button
              onClick={onBack}
              aria-label={t('nav.back')}
              title={t('nav.back')}
              className="flex items-center gap-2 rounded-xl transition-all"
              style={{
                background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
                border: '1px solid rgba(255, 255, 255, 0.3)',
                color: '#ffffff',
                padding: isMobile ? '9px 12px' : '9px 16px',
                boxShadow: '0 4px 14px rgba(0, 107, 80, 0.4), inset 0 1px 0 rgba(255,255,255,0.3)',
                minWidth: '44px',
                minHeight: '44px',
                fontWeight: 700,
                fontSize: '14px',
              }}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
              {!isMobile && <span>{t('nav.backShort')}</span>}
            </button>
          ) : isMobile ? (
            /* Mobile: small connection-status dot only (the old app.title badge
               box was redundant next to the main logo and crowded the header). */
            <span
              className="flex items-center justify-center"
              style={{
                minWidth: '30px',
                minHeight: '30px',
              }}
              title={t('app.connected')}
              aria-label={t('app.connected')}
            >
              <span
                className="rounded-full"
                style={{
                  width: '8px',
                  height: '8px',
                  backgroundColor: '#10b981',
                  boxShadow: '0 0 8px #10b981',
                  animation: 'pulse 2s ease-in-out infinite',
                }}
              />
            </span>
          ) : (
            <div
              className="flex items-center gap-2 px-3 py-1.5 rounded-xl"
              style={{
                background: 'rgba(13, 124, 74, 0.08)',
                border: '1px solid rgba(13, 124, 74, 0.15)',
              }}
            >
              <span
                className="w-2 h-2 rounded-full"
                style={{
                  backgroundColor: '#10b981',
                  boxShadow: '0 0 8px #10b981',
                  animation: 'pulse 2s ease-in-out infinite',
                }}
              ></span>
              <span style={{ color: 'rgba(255, 255, 255, 0.9)', fontSize: '12px' }}>{t('app.connected')}</span>
            </div>
          )}
        </div>
      </div>

      {/* Inline keyframe for pulse — scoped to top bar */}
      <style>{`@keyframes pulse { 0%,100% { opacity: 1 } 50% { opacity: 0.45 } }`}</style>
    </header>
  );
}

// ============================================
// DRAWER MENU — slide-out from the right side
// Shared between desktop and mobile, opened by TopAppBar's hamburger
// ============================================
function DrawerMenu({
  open,
  onClose,
  currentView,
  onNavigate,
  onGenreSelect,
  onLogout,
  onOpenSettings,
  onOpenProfile,
  currentUser,
  isAdmin,
  talkShows,
  favoriteCount,
  genres = GENRES,
}: {
  open: boolean;
  onClose: () => void;
  currentView: string;
  onNavigate: (v: 'dashboard' | 'programs' | 'reports' | 'add' | 'suggestions' | 'favorites') => void;
  onGenreSelect: (g: Genre) => void;
  onLogout: () => void;
  onOpenSettings: () => void;
  onOpenProfile: () => void;
  currentUser: User | null;
  isAdmin: boolean;
  talkShows: TalkShow[];
  favoriteCount: number;
  genres?: Genre[];
}) {
  const { t, lang } = useLang();
  const [genresExpanded, setGenresExpanded] = useState(true);

  const canEditShows = !!currentUser && (
    currentUser.isSuperAdmin === true ||
    currentUser.role === 'manager' ||
    (currentUser.role === 'admin' && Array.isArray(currentUser.permissions) &&
      (currentUser.permissions.includes('add_shows') || currentUser.permissions.includes('edit_shows')))
  );
  const navItems = [
    { key: 'dashboard', label: t('view.dashboard'), icon: 'home', desc: t('view.dashboard.desc') },
    { key: 'programs', label: t('view.programs'), icon: 'grid', desc: t('view.programs.desc') + ' — ' + (talkShows.length).toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US') + ' ' + t('dashboard.programs') },
    { key: 'favorites', label: 'برنامه‌های ذخیره‌شده', icon: 'bookmark', desc: favoriteCount ? `${favoriteCount.toLocaleString('fa-IR')} برنامه انتخاب‌شده` : 'فهرست شخصی برنامه‌ها' },
    ...(canEditShows ? [{ key: 'add', label: t('view.add'), icon: 'plus', desc: t('view.add.desc') }] : []),
    { key: 'reports', label: t('view.reports'), icon: 'reports', desc: t('view.reports.desc') },
    { key: 'suggestions', label: 'پیام جدید', icon: 'mail-plus', desc: isAdmin ? 'صندوق پیام‌ها و پیگیری کاربران' : 'ارسال پیام مستقیم به مدیر' },
  ] as const;

  // Don't render anything if not open — keeps DOM clean
  if (!open) return null;

  const roleLabel: Record<string, string> = {
    admin: 'ادمین',
    manager: 'مدیر',
    viewer: 'کاربر مشاهده‌گر',
  };

  return (
    <div
      className="fixed inset-0 z-50"
      style={{ background: 'rgba(0, 0, 0, 0.6)', backdropFilter: 'blur(4px)', animation: 'fade-in 0.2s ease-out' }}
      onClick={onClose}
    >
      <aside
        className="fixed top-0 right-0 bottom-0 animate-drawer-slide-in flex flex-col"
        style={{
          width: 'min(340px, 88vw)',
          /* Drawer: SAME as header — 2 shades darker than bg, slightly glossy */
          background: 'linear-gradient(90deg, rgba(5, 80, 65, 0.82) 0%, rgba(0, 95, 75, 0.78) 50%, rgba(8, 110, 90, 0.75) 100%)',
          backdropFilter: 'blur(24px) saturate(135%)',
          WebkitBackdropFilter: 'blur(24px) saturate(135%)',
          borderLeft: '1px solid rgba(255, 255, 255, 0.2)',
          boxShadow: '-16px 0 56px rgba(0, 0, 0, 0.2), inset 1px 0 0 rgba(255, 255, 255, 0.12)',
          borderTopLeftRadius: '30px',
          borderBottomLeftRadius: '30px',
          overflow: 'hidden',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Drawer header — logo + close */}
        <div
          className="p-4 flex items-center justify-between flex-shrink-0"
          style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.15)' }}
        >
          <Image
            src="/banke-rasane-logo.png"
            alt={t('app.title')}
            width={130}
            height={34}
            priority
            style={{ filter: 'drop-shadow(0 2px 8px rgba(13, 124, 74, 0.25))' }}
          />
          <button
            onClick={onClose}
            className="p-2 rounded-lg transition-colors"
            style={{ color: 'rgba(244, 255, 255, 0.7)' }}
            onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(220, 38, 38, 0.1)'; e.currentTarget.style.color = '#dc2626'; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = 'rgba(244, 255, 255, 0.7)'; }}
            title={t('drawer.close')}
            aria-label={t('drawer.close')}
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Navigation + genres (scrollable) */}
        <nav
          className="flex-1 overflow-y-auto p-3"
          style={{ scrollbarWidth: 'thin' }}
        >
          <div className="space-y-1">
            {navItems.map((item) => {
              const isActive = currentView === item.key;
              return (
                <button
                  key={item.key}
                  onClick={() => onNavigate(item.key as any)}
                  className="flex items-center gap-3 px-3 py-3 rounded-xl transition-all w-full text-right"
                  style={item.key === 'suggestions' ? {
                    minHeight: 68,
                    background: isActive ? 'linear-gradient(110deg, rgba(6,95,70,.56), rgba(20,184,166,.20))' : 'rgba(16,185,129,.11)',
                    border: '1px solid rgba(110,231,183,.48)',
                    color: '#ecfdf5',
                    boxShadow: '0 4px 18px rgba(16,185,129,.13), inset 0 1px 0 rgba(255,255,255,.12)',
                  } : isActive ? {
                    minHeight: 64,
                    background: 'rgba(13, 124, 74, 0.25)',
                    border: '1px solid rgba(110,231,183,0.48)',
                    color: '#a7f3d0',
                    boxShadow: '0 2px 10px rgba(13, 124, 74, 0.18), inset 0 1px 0 rgba(255,255,255,0.12)',
                  } : {
                    minHeight: 64,
                    border: '1px solid rgba(255,255,255,.10)',
                    background: 'rgba(255,255,255,.035)',
                    color: '#f0fdf4',
                  }}
                  onMouseEnter={(e) => {
                    if (!isActive) {
                      e.currentTarget.style.background = item.key === 'suggestions' ? 'rgba(16,185,129,.20)' : 'rgba(13, 124, 74, 0.16)';
                      e.currentTarget.style.color = '#ecfdf5';
                    }
                  }}
                  onMouseLeave={(e) => {
                    if (!isActive) {
                      e.currentTarget.style.background = item.key === 'suggestions' ? 'rgba(16,185,129,.11)' : 'rgba(255,255,255,.035)';
                      e.currentTarget.style.color = '#f0fdf4';
                    }
                  }}
                >
                  <NavIcon name={item.icon} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <div className="font-bold text-sm">{item.label}</div>
                      {item.key === 'suggestions' && <span className="text-[10px] rounded-full px-2 py-0.5 font-bold animate-pulse" style={{ background: 'rgba(16,185,129,.18)', color: '#a7f3d0', border: '1px solid rgba(110,231,183,.35)' }}>ارسال پیام</span>}
                    </div>
                    <div className="text-xs" style={{ color: item.key === 'suggestions' ? '#c7f9e5' : 'rgba(244, 255, 255, 0.82)', marginTop: '3px' }}>{item.desc}</div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Genres section */}
          <div className="mt-6">
            <button
              onClick={() => setGenresExpanded(!genresExpanded)}
              className="flex items-center justify-between w-full px-3 mb-2 text-xs font-bold uppercase tracking-wider"
              style={{ color: 'rgba(138, 138, 122, 0.85)' }}
            >
              <span>{t('drawer.genres')} ({genres.length.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US')})</span>
              <svg
                className="w-4 h-4 transition-transform"
                style={{ transform: genresExpanded ? 'rotate(0deg)' : 'rotate(-90deg)' }}
                fill="none" stroke="currentColor" viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            </button>

            {genresExpanded && (
              <div className="space-y-0.5 animate-fade-in-up">
                {genres.map((g) => {
                  const count = talkShows.filter(g.filterFn).length;
                  return (
                    <button
                      key={g.id}
                      onClick={() => onGenreSelect(g)}
                      className="flex items-center gap-3 px-3 py-2 rounded-lg transition-all group w-full"
                      style={{ color: '#f0fdf4' }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = `${g.color}25`;
                        e.currentTarget.style.color = g.color;
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = 'transparent';
                        e.currentTarget.style.color = '#f0fdf4';
                      }}
                    >
                      <div
                        className="w-2.5 h-2.5 rounded-full flex-shrink-0 group-hover:scale-125 transition-transform"
                        style={{
                          backgroundColor: g.color,
                          /* No glow on dot in drawer */
                        }}
                      ></div>
                      <span className="text-sm flex-1 text-right truncate">{lang === 'fa' ? g.nameFa : g.name}</span>
                      <span
                        className="text-xs font-bold"
                        style={{ color: g.color }}
                      >
                        {count.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US')}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </nav>

        {/* User info + settings + logout footer */}
        <div
          className="p-3 flex-shrink-0"
          style={{ borderTop: '1px solid rgba(13, 124, 74, 0.1)' }}
        >
          {currentUser && (
            <div
              className="mb-2 p-3 rounded-xl"
              style={{
                /* Liquid glass user card */
                background: 'rgba(255, 255, 255, 0.12)',
                backdropFilter: 'blur(16px) saturate(135%)',
                WebkitBackdropFilter: 'blur(16px) saturate(135%)',
                border: '1px solid rgba(255, 255, 255, 0.25)',
                boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.15)',
              }}
            >
              <div className="flex items-center gap-3">
                <div
                  className="w-10 h-10 rounded-full flex items-center justify-center flex-shrink-0"
                  style={{
                    background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
                    color: '#ffffff',
                    border: '1px solid rgba(255, 255, 255, 0.3)',
                    fontWeight: 700,
                    fontSize: '14px',
                  }}
                >
                  {(currentUser.name || currentUser.username).charAt(0).toUpperCase()}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="font-bold text-sm" style={{ color: '#f0fdf4' }} title={currentUser.username}>
                    {currentUser.name || currentUser.username}
                  </div>
                  <div className="flex items-center gap-2 mt-0.5">
                    <span
                      className="text-xs px-1.5 py-0.5 rounded-md font-bold"
                      style={{
                        background: currentUser.role === 'admin' ? 'rgba(220, 38, 38, 0.3)' : currentUser.role === 'manager' ? 'rgba(245, 158, 11, 0.3)' : 'rgba(34, 185, 154, 0.3)',
                        color: currentUser.role === 'admin' ? '#fca5a5' : currentUser.role === 'manager' ? '#fcd34d' : '#54D9C0',
                        border: '1px solid rgba(255, 255, 255, 0.15)',
                      }}
                    >
                      {roleLabel[currentUser.role] || currentUser.role}
                    </span>
                    <span className="text-xs" style={{ color: 'rgba(255, 255, 255, 0.7)' }} dir="ltr">
                      @{currentUser.username}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Profile button — for ALL users */}
          <button
            onClick={onOpenProfile}
            className="flex items-center gap-3 px-3 py-2.5 rounded-lg transition-all w-full mb-1"
            style={{ color: '#f0fdf4' }}
          >
            <svg className="w-5 h-5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
            </svg>
            <span className="font-medium text-sm">{t('profile.title')}</span>
          </button>

          {/* Settings button — admin only */}
          {isAdmin && (
            <button
              onClick={onOpenSettings}
              className="flex items-center gap-3 px-3 py-2.5 rounded-lg transition-all w-full mb-1"
              style={{ color: '#f0fdf4' }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = 'rgba(13, 124, 74, 0.08)';
                e.currentTarget.style.color = '#54D9C0';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = 'transparent';
                e.currentTarget.style.color = '#f0fdf4';
              }}
            >
              <svg className="w-5 h-5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
              </svg>
              <span className="font-medium text-sm">⚙ {t('settings.title')}</span>
            </button>
          )}

          {currentUser && (currentUser.role === 'viewer' || (currentUser.isSuperAdmin && currentUser.username.trim().toLowerCase() === 'admin')) && <DeveloperSignature />}

          <button
            onClick={onLogout}
            className="flex items-center gap-3 px-3 py-2.5 rounded-lg transition-all w-full"
            style={{ color: '#f0fdf4' }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = 'rgba(220, 38, 38, 0.1)';
              e.currentTarget.style.color = '#dc2626';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'transparent';
              e.currentTarget.style.color = '#f0fdf4';
            }}
          >
            <NavIcon name="exit" />
            <span className="font-medium text-sm">{t('drawer.logout')}</span>
          </button>
        </div>
      </aside>
    </div>
  );
}

function NavIcon({ name }: { name: string }) {
  const icons: Record<string, import('react').ReactElement> = {
    bookmark: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 4.75A1.75 1.75 0 017.75 3h8.5A1.75 1.75 0 0118 4.75V21l-6-3.5L6 21V4.75z" />,
    home: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />,
    grid: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2V6zM14 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2V6zM4 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2zM14 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2v-2z" />,
    plus: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />,
    reports: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />,
    'mail-plus': <><rect x="3" y="5" width="18" height="14" rx="2" strokeWidth={2} /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="m4 7 8 6 8-6M16.5 3v5m-2.5-2.5h5" /></>,
    exit: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />,
  };
  return (
    <svg className="w-5 h-5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      {icons[name] || icons.home}
    </svg>
  );
}

// ============================================
// MOBILE BOTTOM NAV
// (the drawer menu is now shared & owned by the App level —
//  the bottom nav's "menu" button just calls onOpenDrawer)
// ============================================
function MobileBottomNav({
  currentView,
  onNavigate,
  onGenreSelect,
  onLogout,
  onOpenDrawer,
  talkShows,
  genres = GENRES,
  canEdit,
}: {
  currentView: string;
  onNavigate: (v: 'dashboard' | 'programs' | 'reports' | 'add' | 'suggestions') => void;
  onGenreSelect: (g: Genre) => void;
  onLogout: () => void;
  onOpenDrawer: () => void;
  talkShows: TalkShow[];
  genres?: Genre[];
  canEdit: boolean;
}) {
  const { t, lang } = useLang();
  const [showGenres, setShowGenres] = useState(false);

  return (
    <>
      {showGenres && (
        <div
          className="fixed inset-0 z-40"
          style={{ background: 'rgba(0, 0, 0, 0.4)' }}
          onClick={() => setShowGenres(false)}
        >
          <div
            className="fixed bottom-0 left-0 right-0 p-4 animate-slide-up-nav"
            style={{
              /* Same emerald glass as header */
              background: 'linear-gradient(90deg, rgba(0, 90, 72, 0.92) 0%, rgba(8, 127, 107, 0.88) 40%, rgba(22, 143, 135, 0.82) 65%, rgba(169, 214, 231, 0.65) 88%, rgba(230, 198, 224, 0.6) 100%)',
              backdropFilter: 'blur(28px) saturate(140%)',
              WebkitBackdropFilter: 'blur(28px) saturate(140%)',
              borderTop: '1px solid rgba(255, 255, 255, 0.3)',
              borderRadius: '30px 30px 0 0',
              boxShadow: '0 -8px 30px rgba(0, 30, 25, 0.25), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
              paddingBottom: '32px',
              maxHeight: '70vh',
              overflowY: 'auto',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-bold text-lg" style={{ color: '#f0fdf4' }}>{t('drawer.genres')} ({genres.length.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US')})</h3>
              <button
                onClick={() => setShowGenres(false)}
                className="p-2 rounded-lg"
                style={{ color: 'rgba(244, 255, 255, 0.7)', background: 'rgba(255, 255, 255, 0.6)' }}
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {genres.map((g) => {
                const count = talkShows.filter(g.filterFn).length;
                return (
                  <button
                    key={g.id}
                    onClick={() => { onGenreSelect(g); setShowGenres(false); }}
                    className="p-3 rounded-2xl text-right transition-all"
                    style={{
                      background: `${g.color}18`,
                      border: `1px solid ${g.color}40`,
                    }}
                  >
                    <div className="flex items-center gap-2">
                      <div
                        className="w-9 h-9 rounded-xl flex items-center justify-center"
                        style={{
                          backgroundColor: `${g.color}30`,
                          color: g.color,
                          border: `1px solid ${g.color}50`,
                        }}
                      >
                        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M7 4v16M17 4v16M3 8h4m10 0h4M3 12h18M3 16h4m10 0h4M4 20h16a1 1 0 001-1V5a1 1 0 00-1-1H4a1 1 0 00-1 1v14a1 1 0 001 1z" />
                        </svg>
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-bold truncate" style={{ color: '#f0fdf4' }}>{g.nameFa}</div>
                        <div className="text-xs font-bold" style={{ color: g.color }}>
                          {count.toLocaleString('fa-IR')} برنامه
                        </div>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      <nav data-testid="mobile-bottom-nav" aria-label="پیمایش اصلی موبایل" className="fixed bottom-0 left-0 right-0 z-30 px-3 pb-3" style={{ paddingBottom: 'max(12px, env(safe-area-inset-bottom))' }}>
        <div
          className="flex items-center justify-around no-scrollbar"
          style={{
            /* Explicit Liquid Glass dock: translucent surface, bright rim and deep blur. */
            background: 'linear-gradient(135deg, rgba(255,255,255,0.25) 0%, rgba(19,116,100,0.66) 42%, rgba(3,55,48,0.78) 100%)',
            backdropFilter: 'blur(32px) saturate(185%)',
            WebkitBackdropFilter: 'blur(32px) saturate(185%)',
            border: '1px solid rgba(255,255,255,0.34)',
            borderRadius: '30px',
            boxShadow: '0 10px 34px rgba(0,0,0,0.28), inset 0 1px 0 rgba(255,255,255,0.42), inset 0 -1px 0 rgba(0,0,0,0.12)',
            padding: '8px',
          }}
        >
          <MobileNavBtn label="منو" icon="menu" active={false} onClick={onOpenDrawer} highlight />
          <MobileNavBtn label="آرشیو" icon="home" active={currentView === 'dashboard'} onClick={() => onNavigate('dashboard')} />
          <MobileNavBtn label="برنامه‌ها" icon="grid" active={currentView === 'programs'} onClick={() => onNavigate('programs')} />
          <MobileNavBtn label={t('drawer.genres')} icon="genre" active={showGenres} onClick={() => setShowGenres(!showGenres)} highlight />
          {canEdit && <MobileNavBtn label="افزودن" icon="plus" active={currentView === 'add'} onClick={() => onNavigate('add')} />}
          <MobileNavBtn label="خروج" icon="exit" active={false} onClick={onLogout} />
        </div>
      </nav>
    </>
  );
}

function MobileNavBtn({ label, icon, active, onClick, highlight }: {
  label: string;
  icon: string;
  active: boolean;
  onClick: () => void;
  highlight?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className="flex flex-col items-center gap-1 px-3 py-2 rounded-xl transition-all"
      style={{
        background: active ? 'linear-gradient(135deg, rgba(34, 185, 154, 0.25) 0%, rgba(34, 185, 154, 0.1) 100%)' : 'transparent',
        border: active ? '1px solid rgba(255, 255, 255, 0.3)' : '1px solid transparent',
        minWidth: '56px',
      }}
    >
      <svg
        className="w-6 h-6"
        fill="none"
        stroke={active ? '#ffffff' : 'rgba(255, 255, 255, 0.9)'}
        viewBox="0 0 24 24"
        style={{ filter: 'none' }}
      >
        {icon === 'home' && <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />}
        {icon === 'grid' && <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2V6zM14 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2V6zM4 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2zM14 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2v-2z" />}
        {icon === 'genre' && <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 10h16M4 14h16M4 18h16" />}
        {icon === 'plus' && <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />}
        {icon === 'exit' && <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />}
        {icon === 'menu' && <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />}
      </svg>
      <span className="text-xs font-medium" style={{ color: active ? '#ffffff' : 'rgba(255, 255, 255, 0.8)' }}>
        {label}
      </span>
    </button>
  );
}

// ============================================
// FEATURED CAROUSEL — Cover Flow style (one card at a time, dots below)
// ============================================
const FEATURED_KEY = 'bankresaneh_featured_shows_v1';

function FeaturedCarousel({ talkShows, onShowClick, isAdmin }: {
  talkShows: TalkShow[];
  onShowClick: (s: TalkShow) => void;
  isAdmin?: boolean;
}) {
  const { t, lang } = useLang();
  const [featuredNums, setFeaturedNums] = useState<number[]>([]);
  const [showPicker, setShowPicker] = useState(false);
  const [search, setSearch] = useState('');
  const [currentIdx, setCurrentIdx] = useState(0);
  const [carouselHovered, setCarouselHovered] = useState(false);
  const trackRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(FEATURED_KEY);
      // One-time hydration of persisted featured-shows from localStorage.
      // eslint-disable-next-line react-hooks/set-state-in-effect -- runs once on mount, guarded by `raw` check, no cascading renders.
      if (raw) { const arr = JSON.parse(raw); if (Array.isArray(arr)) setFeaturedNums(arr); }
    } catch {}
  }, []);

  const saveFeatured = (nums: number[]) => {
    setFeaturedNums(nums);
    try { localStorage.setItem(FEATURED_KEY, JSON.stringify(nums)); } catch {}
  };

  const featuredShows = useMemo(() => {
    return featuredNums.map(n => talkShows.find(s => s.num === n)).filter((s): s is TalkShow => s !== undefined);
  }, [featuredNums, talkShows]);

  // Keep the existing Cover Flow and manual controls, while gently advancing
  // one card at a time. Respect reduced-motion and pause while users interact.
  useEffect(() => {
    if (featuredShows.length < 2 || carouselHovered || showPicker) return;
    const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) return;
    const timer = window.setInterval(() => {
      const el = trackRef.current;
      if (!el) return;
      const nextIndex = (currentIdx + 1) % featuredShows.length;
      const cards = el.querySelectorAll('[data-card-idx]');
      const card = cards[nextIndex] as HTMLElement | undefined;
      if (!card) return;
      const elRect = el.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      const offset = cardRect.left - elRect.left - (el.clientWidth / 2 - card.offsetWidth / 2);
      el.scrollBy({ left: offset, behavior: 'smooth' });
      setCurrentIdx(nextIndex);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [featuredShows.length, currentIdx, carouselHovered, showPicker]);

  useEffect(() => {
    if (featuredNums.length === 0 && talkShows.length > 0) {
      const defaults = talkShows.filter(s => s.programImages && s.programImages.length > 0).slice(0, 12).map(s => s.num);
      // Seed defaults only once when no user selection exists yet.
      // eslint-disable-next-line react-hooks/set-state-in-effect -- guarded by `featuredNums.length === 0`, stops re-running after first set.
      if (defaults.length > 0) saveFeatured(defaults);
    }
  }, [talkShows]);

  const scrollToCard = (idx: number) => {
    const el = trackRef.current;
    if (!el || featuredShows.length === 0) return;
    const clamped = Math.max(0, Math.min(featuredShows.length - 1, idx));
    const cards = el.querySelectorAll('[data-card-idx]');
    const card = cards[clamped] as HTMLElement;
    if (card) {
      const elRect = el.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      const offset = cardRect.left - elRect.left - (el.clientWidth / 2 - card.offsetWidth / 2);
      el.scrollBy({ left: offset, behavior: 'smooth' });
    }
    setCurrentIdx(clamped);
  };

  const next = () => scrollToCard(currentIdx + 1);
  const prev = () => scrollToCard(currentIdx - 1);

  const scrollTO = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleScroll = () => {
    if (scrollTO.current) clearTimeout(scrollTO.current);
    scrollTO.current = setTimeout(() => {
      const el = trackRef.current;
      if (!el || featuredShows.length === 0) return;
      const cards = el.querySelectorAll('[data-card-idx]');
      let closestIdx = 0, closestDist = Infinity;
      cards.forEach((card, i) => {
        const cardEl = card as HTMLElement;
        const elRect = el.getBoundingClientRect();
        const cardRect = cardEl.getBoundingClientRect();
        const dist = Math.abs((cardRect.left + cardRect.width / 2) - (elRect.left + el.clientWidth / 2));
        if (dist < closestDist) { closestDist = dist; closestIdx = i; }
      });
      setCurrentIdx(closestIdx);
    }, 80);
  };

  const removeShow = (num: number) => saveFeatured(featuredNums.filter(n => n !== num));
  const addShow = (num: number) => { if (!featuredNums.includes(num)) saveFeatured([...featuredNums, num]); };

  const filteredSearch = useMemo(() => {
    if (!search.trim()) return talkShows.slice(0, 30);
    const q = search.toLowerCase();
    return talkShows.filter(s => s.name.toLowerCase().includes(q) || s.category.includes(search)).slice(0, 30);
  }, [search, talkShows]);

  return (
    <div className="featured-carousel" onMouseEnter={() => setCarouselHovered(true)} onMouseLeave={() => setCarouselHovered(false)}>
      <div className="featured-carousel-header">
        <span className="featured-carousel-title">برنامه‌های منتخب</span>
        <div className="featured-carousel-nav">
          {isAdmin && (
            <button onClick={() => setShowPicker(true)} className="px-3 py-1.5 rounded-lg text-xs font-bold transition-all"
              style={{ background: 'rgba(255,255,255,0.12)', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)', border: '1px solid rgba(255,255,255,0.25)', color: 'rgba(255,255,255,0.9)' }}>+ {t('dashboard.manageStrip')}</button>
          )}
          <button className="featured-nav-btn" onClick={prev} disabled={currentIdx === 0} aria-label={t('dashboard.prev')}>
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg>
          </button>
          <button className="featured-nav-btn" onClick={next} disabled={currentIdx >= featuredShows.length - 1} aria-label={t('dashboard.next')}>
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" /></svg>
          </button>
        </div>
      </div>

      {featuredShows.length === 0 ? (
        <div className="featured-empty">{isAdmin ? (lang === 'fa' ? 'برنامه‌ای انتخاب نشده — روی «' + t('dashboard.manageStrip') + '» کلیک کنید' : 'No programs selected — click "' + t('dashboard.manageStrip') + '"') : (lang === 'fa' ? 'برنامه‌ای موجود نیست' : 'No programs available')}</div>
      ) : (
        <>
          <div className="featured-carousel-track" ref={trackRef} onScroll={handleScroll}>
            {featuredShows.map((show, idx) => {
              const thumb = getShowThumbnail(show);
              const isCenter = idx === currentIdx;
              return (
                <div key={show.num} data-card-idx={idx} className={`featured-card ${isCenter ? 'is-center' : ''}`}
                  onClick={() => { if (isCenter) onShowClick(show); else scrollToCard(idx); }}>
                  {isAdmin && <button className="featured-card-remove" onClick={(e) => { e.stopPropagation(); removeShow(show.num); }} title="حذف">×</button>}
                  {thumb.image ? <img className="featured-card-thumb" src={thumb.image} alt={show.name} /> : <div className="featured-card-thumb-placeholder" style={{ background: thumb.gradient }}>{show.name.charAt(0).toUpperCase()}</div>}
                  <div className="featured-card-info"><div className="featured-card-name">{show.name}</div><div className="featured-card-cat">{cleanReportCategory(show.category)}</div></div>
                </div>
              );
            })}
          </div>
          {featuredShows.length > 1 && (
            <div className="featured-dots">
              {featuredShows.map((_, i) => (<button key={i} className={`featured-dot ${i === currentIdx ? 'active' : ''}`} onClick={() => scrollToCard(i)} aria-label={`برنامه ${i + 1}`} />))}
            </div>
          )}
        </>
      )}

      {showPicker && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(4px)' }} onClick={() => setShowPicker(false)}>
          <div onClick={(e) => e.stopPropagation()} style={{ background: 'linear-gradient(135deg, rgba(0,60,48,0.95) 0%, rgba(8,90,75,0.92) 100%)', backdropFilter: 'blur(20px)', border: '1px solid rgba(255,255,255,0.3)', borderRadius: '20px', padding: '20px', maxWidth: '520px', width: '100%', maxHeight: '75vh', overflowY: 'auto', boxShadow: '0 12px 40px rgba(0,0,0,0.4)' }}>
            <h3 style={{ color: '#f0fdf4', marginBottom: '12px', fontWeight: 800, fontSize: '16px' }}>مدیریت برنامه‌های منتخب</h3>
            <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="جستجوی برنامه..." style={{ width: '100%', padding: '10px 14px', borderRadius: '12px', background: 'rgba(255,255,255,0.12)', border: '1px solid rgba(255,255,255,0.35)', color: '#f0fdf4', fontSize: '13px', outline: 'none', marginBottom: '12px', fontFamily: 'inherit' }} />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px', maxHeight: '400px', overflowY: 'auto' }}>
              {filteredSearch.map(show => {
                const isF = featuredNums.includes(show.num);
                return (<button key={show.num} onClick={() => isF ? removeShow(show.num) : addShow(show.num)} style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 10px', borderRadius: '10px', cursor: 'pointer', background: isF ? 'rgba(34,185,154,0.2)' : 'rgba(255,255,255,0.05)', border: isF ? '1px solid rgba(34,185,154,0.4)' : '1px solid rgba(255,255,255,0.1)', color: '#f0fdf4', fontSize: '12px', fontWeight: 600, textAlign: 'right' }}><span style={{ fontSize: '14px' }}>{isF ? '✓' : '+'}</span><span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{show.name}</span></button>);
              })}
            </div>
            <button onClick={() => setShowPicker(false)} style={{ marginTop: '12px', width: '100%', padding: '10px', borderRadius: '12px', background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)', color: 'white', fontWeight: 700, border: 'none', cursor: 'pointer' }}>✓ تأیید</button>
          </div>
        </div>
      )}
    </div>
  );
}
// Compress profile photos before the authenticated B2 upload. D1 stores only the verified media URL.
async function prepareProfileAvatar(file: File): Promise<File> {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error('لطفاً عکس را با فرمت JPG، PNG یا WebP انتخاب کنید.');
  if (file.size > 15 * 1024 * 1024) throw new Error('حجم عکس اولیه نباید بیشتر از ۱۵ مگابایت باشد.');
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 768 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d');
  if (!context) { bitmap.close(); throw new Error('پردازش تصویر در این مرورگر امکان‌پذیر نیست.'); }
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  let blob: Blob | null = null;
  for (const quality of [0.86, 0.78, 0.7, 0.62]) {
    blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (blob && blob.size <= 600_000) break;
  }
  if (!blob || blob.size > 600_000) throw new Error('حجم عکس پس از فشرده‌سازی هنوز زیاد است؛ عکس دیگری انتخاب کنید.');
  return new File([blob], 'profile-avatar.jpg', { type: 'image/jpeg', lastModified: Date.now() });
}

// USER PROFILE MODAL — iPhone Contacts style (for all users)
// ============================================
function UserProfileModal({ user, onClose, showToast }: {
  user: User;
  onClose: () => void;
  showToast: (msg: string) => void;
}) {
  const { t } = useLang();
  const [editing, setEditing] = useState(false);
  useEscapeKey(onClose, editing); // don't close on Escape while editing
  const [name, setName] = useState(user.name || '');
  const [username, setUsername] = useState(user.username || '');
  const [phone, setPhone] = useState(user.phone || '');
  const [jobTitle, setJobTitle] = useState(user.jobTitle || '');
  const [deputy, setDeputy] = useState(user.deputy || '');
  const [avatar, setAvatar] = useState(user.avatar || '');
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);

  const roleLabels: Record<string, string> = { admin: 'مدیر سیستم', manager: 'مدیر', viewer: 'بیننده' };

  const handleSave = async () => {
    setSaving(true);
    try {
      let avatarToSave = avatar;
      if (avatarFile) {
        const preparedFile = usesCentralApi() ? await api.prepareCentralMediaFile(avatarFile) : avatarFile;
        if (usesCentralApi()) {
          const formData = new FormData();
          formData.append('file', preparedFile);
          const uploadResponse = await fetchWithSessionRecovery(getCentralApiUrl('profile/avatar'), {
            method: 'POST', cache: 'no-store', headers: authHeaders(), body: formData,
          });
          if (await confirmSessionExpiry(uploadResponse)) return;
          const uploadResult = await uploadResponse.json().catch(() => ({}));
          if (!uploadResponse.ok || uploadResult.error) throw new Error(uploadResult.error || 'بارگذاری تصویر پروفایل ناموفق بود.');
          avatarToSave = String(uploadResult.avatar || '').trim();
          if (!avatarToSave.startsWith('/api/media/')) throw new Error('نشانی رسانهٔ پروفایل معتبر نیست.');
        } else {
          avatarToSave = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('خواندن تصویر ناموفق بود'));
            reader.onerror = () => reject(new Error('خواندن تصویر ناموفق بود'));
            reader.readAsDataURL(preparedFile);
          });
        }
      }
      const savedProfile = await api.updateProfile({ username, name, phone, jobTitle, deputy, avatar: avatarToSave });
      localStorage.setItem('bankresaneh_user', JSON.stringify(savedProfile));
      showToast(t('settings.profile.saved'));
      setEditing(false);
      window.location.reload();
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('toast.networkError'));
    } finally {
      setSaving(false);
    }
  };

  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const prepared = await prepareProfileAvatar(file);
      setAvatarFile(prepared);
      setAvatar(URL.createObjectURL(prepared));
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'پردازش عکس ناموفق بود');
    } finally {
      e.target.value = '';
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center p-4"
      style={{ background: 'rgba(0, 0, 0, 0.7)', backdropFilter: 'blur(8px)' }}
      onClick={onClose}
    >
      <div
        className="relative flex flex-col w-full"
        style={{
          maxWidth: '440px',
          maxHeight: '90vh',
          /* iPhone light grey liquid glass — entire card bright */
          background: 'linear-gradient(180deg, rgba(180, 180, 190, 0.45) 0%, rgba(160, 160, 170, 0.4) 50%, rgba(140, 140, 150, 0.35) 100%)',
          backdropFilter: 'blur(40px) saturate(180%) brightness(1.4)',
          WebkitBackdropFilter: 'blur(40px) saturate(180%) brightness(1.4)',
          borderRadius: '28px',
          border: '1px solid rgba(255, 255, 255, 0.3)',
          boxShadow: '0 24px 80px rgba(0, 0, 0, 0.2), inset 0 1px 0 rgba(255, 255, 255, 0.3)',
          overflow: 'hidden',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Full-width banner image — bigger, text overlays on it, bottom fades into card */}
        <div style={{ position: 'relative', width: '100%', height: '280px', flexShrink: 0 }}>
          {avatar ? (
            <img
              src={avatar}
              alt={name}
              style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
            />
          ) : (
            <div style={{
              width: '100%', height: '100%',
              background: 'linear-gradient(135deg, #6e6e73 0%, #8e8e93 50%, #aeaeb2 100%)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: '96px', fontWeight: 900, color: 'rgba(255, 255, 255, 0.9)',
            }}>
              {(name || user.username).charAt(0).toUpperCase()}
            </div>
          )}
          {/* Gradient overlay — bottom fades into grey card background */}
          <div style={{
            position: 'absolute', bottom: 0, left: 0, right: 0, height: '120px',
            background: 'linear-gradient(180deg, transparent 0%, rgba(180, 180, 190, 0.5) 50%, rgba(180, 180, 190, 0.9) 100%)',
          }} />
          {/* Top bar buttons — overlay on image */}
          <div className="flex items-center justify-between p-4" style={{ position: 'absolute', top: 0, left: 0, right: 0 }}>
            <button
              onClick={onClose}
              className="p-2 rounded-full"
              style={{ background: 'rgba(0, 0, 0, 0.4)', backdropFilter: 'blur(8px)', color: '#fff' }}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
            {editing ? (
              <button
                onClick={() => { setEditing(false); setName(user.name || ''); setPhone(user.phone || ''); setJobTitle(user.jobTitle || ''); setDeputy(user.deputy || ''); setAvatar(user.avatar || ''); setAvatarFile(null); }}
                style={{
                  padding: '6px 16px', borderRadius: '999px',
                  background: 'rgba(0, 0, 0, 0.4)', backdropFilter: 'blur(8px)',
                  border: '1px solid rgba(255, 255, 255, 0.3)',
                  color: '#fff', fontSize: '13px', fontWeight: 600, cursor: 'pointer',
                }}
              >
                انصراف
              </button>
            ) : (
              <button
                onClick={() => setEditing(true)}
                style={{
                  padding: '6px 16px', borderRadius: '999px',
                  background: 'rgba(0, 0, 0, 0.4)', backdropFilter: 'blur(8px)',
                  border: '1px solid rgba(255, 255, 255, 0.3)',
                  color: '#fff', fontSize: '13px', fontWeight: 700, cursor: 'pointer',
                }}
              >
                ویرایش
              </button>
            )}
          </div>
          {/* Upload button */}
          {editing && (
            <label style={{
              position: 'absolute', top: '60px', left: '12px',
              padding: '8px 14px', borderRadius: '999px',
              background: 'rgba(0, 0, 0, 0.5)', backdropFilter: 'blur(8px)',
              border: '1px solid rgba(255, 255, 255, 0.3)',
              display: 'flex', alignItems: 'center', gap: '6px',
              cursor: 'pointer', color: '#fff', fontSize: '12px', fontWeight: 600,
            }}>
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 9a2 2 0 012-2h.93a2 2 0 001.66-.9l.82-1.2A2 2 0 0110.07 4h3.86a2 2 0 011.66.9l.82 1.2a2 2 0 001.66.9H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 13a3 3 0 11-6 0 3 3 0 016 0z" />
              </svg>
              تغییر عکس
              <input type="file" accept="image/*,.heic,.heif,.tif,.tiff,.bmp,.svg,.jxl,.jp2" onChange={handleAvatarUpload} style={{ display: 'none' }} />
            </label>
          )}
          {/* Name + role + username — overlaid ON the image */}
          <div style={{
            position: 'absolute', bottom: '16px', left: 0, right: 0,
            display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px',
            padding: '0 16px',
          }}>
            <div style={{ fontSize: '26px', fontWeight: 800, color: '#ffffff', textShadow: '0 2px 8px rgba(0,0,0,0.6)' }}>
              {name || user.username}
            </div>
            <div style={{ fontSize: '14px', color: 'rgba(255, 255, 255, 0.85)', textShadow: '0 1px 4px rgba(0,0,0,0.6)' }}>
              @{username}
            </div>
            <span style={{
              fontSize: '12px', fontWeight: 700, padding: '5px 16px', borderRadius: '999px',
              background: user.role === 'admin' ? 'rgba(220, 38, 38, 0.85)' : user.role === 'manager' ? 'rgba(245, 158, 11, 0.85)' : 'rgba(34, 185, 154, 0.85)',
              color: '#fff',
              border: '1px solid rgba(255, 255, 255, 0.3)',
              marginTop: '4px',
              backdropFilter: 'blur(4px)',
            }}>
              {roleLabels[user.role] || user.role}
            </span>
          </div>
        </div>

        {/* Contact details — below the banner */}
        <div className="flex-1 overflow-y-auto px-4 pt-4 pb-4 space-y-2">
          <ContactRow icon="🆔" label="نام کاربری" value={username} editing={editing} onChange={setUsername} placeholder="نام کاربری" dir="ltr" />
          <ContactRow icon="👤" label="نام نمایشی" value={name} editing={editing} onChange={setName} placeholder="نام و نام خانوادگی" />
          <ContactRow icon="📱" label="شماره همراه" value={phone} editing={editing} onChange={setPhone} placeholder="0912xxxxxxx" dir="ltr" />
          <ContactRow icon="💼" label="عنوان شغلی" value={jobTitle} editing={editing} onChange={setJobTitle} placeholder="مثلاً: تهیه‌کننده" />
          <ContactRow icon="🏢" label="معاونت" value={deputy} editing={editing} onChange={setDeputy} placeholder="مثلاً: معاونت برنامه" />

          {editing && (
            <button
              onClick={handleSave}
              disabled={saving}
              style={{
                width: '100%', padding: '14px', borderRadius: '16px', marginTop: '8px',
                background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
                color: '#fff', fontWeight: 700, fontSize: '15px',
                border: '1px solid rgba(255, 255, 255, 0.3)',
                cursor: saving ? 'wait' : 'pointer',
                boxShadow: '0 4px 14px rgba(0, 107, 80, 0.4)',
              }}
            >
              {saving ? 'در حال ذخیره...' : '✓ ذخیره پروفایل'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// Reusable contact row — iPhone grey style
function ContactRow({ icon, label, value, editing, onChange, placeholder, dir }: {
  icon: string;
  label: string;
  value: string;
  editing: boolean;
  onChange: (v: string) => void;
  placeholder?: string;
  dir?: string;
}) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: '14px',
      padding: '14px 16px', borderRadius: '14px',
      background: 'rgba(160, 160, 170, 0.4)',
      backdropFilter: 'blur(10px) brightness(1.3)',
      WebkitBackdropFilter: 'blur(10px) brightness(1.3)',
      border: '1px solid rgba(255, 255, 255, 0.25)',
    }}>
      <span style={{ fontSize: '20px', flexShrink: 0 }}>{icon}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: '11px', color: 'rgba(255, 255, 255, 0.5)', marginBottom: '3px' }}>{label}</div>
        {editing ? (
          <input
            type="text"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            dir={dir}
            style={{
              width: '100%', background: 'transparent', border: 'none', outline: 'none',
              color: '#f0fdf4', fontSize: '15px', fontWeight: 600, fontFamily: 'inherit', padding: 0,
            }}
          />
        ) : (
          <div style={{ fontSize: '15px', fontWeight: 600, color: '#f0fdf4', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} dir={dir}>
            {value || '—'}
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================
// DASHBOARD
// ============================================
function Dashboard({ onGenreClick, talkShows, uploadedCount, onAdd, canEdit, isAdmin, genres = GENRES, onAddGenre, onEditGenre, onDeleteGenre, onShowClick, onEditShow }: {
  onGenreClick: (g: Genre) => void;
  talkShows: TalkShow[];
  uploadedCount: number;
  onAdd: () => void;
  canEdit: boolean;
  isAdmin?: boolean;
  genres?: Genre[];
  onAddGenre?: (g: Genre) => void;
  onEditGenre?: (g: Genre) => void;
  onDeleteGenre?: (id: string) => void;
  onShowClick?: (s: TalkShow) => void;
  onEditShow?: (s: TalkShow) => void;
}) {
  const { t, lang } = useLang();
  const [showAddGenre, setShowAddGenre] = useState(false);
  const [editingGenre, setEditingGenre] = useState<Genre | null>(null);
  const [deletingGenre, setDeletingGenre] = useState<Genre | null>(null);

  // ----- Analytics computation -----
  // Build ranked genre list with counts and percentages.
  const genreStats = useMemo(() => {
    return genres
      .map(g => ({ genre: g, count: talkShows.filter(g.filterFn).length, color: g.color }))
      .filter(x => x.count > 0)
      .sort((a, b) => b.count - a.count);
  }, [genres, talkShows]);

  const totalShows = talkShows.length;
  const totalGenres = genres.length;
  const withImages = talkShows.filter(s => (s.programImages && s.programImages.length > 0) || (s.images && s.images.length > 0)).length;
  const uploadedPct = totalShows > 0 ? Math.round((uploadedCount / totalShows) * 100) : 0;

  // Actionable completeness alerts: text, structure, capacity and missing media.
  // Media checks are independent, so one programme may appear in more than one list.
  const qualityAlerts = useMemo(() => talkShows.flatMap(show => {
    const alerts: Array<{ kind: 'text' | 'structure' | 'capacity' | 'cover' | 'decorImages' | 'video'; show: TalkShow; missing: string }> = [];
    const missingStructure = [
      !String(show.category || '').trim() ? 'دسته‌بندی' : '',
      !String(show.format || '').trim() ? 'ساختار اصلی' : '',
    ].filter(Boolean);
    if (missingStructure.length) alerts.push({ kind: 'structure', show, missing: missingStructure.join(' و ') });
    const missingText = [
      !String(show.descriptionFa || '').trim() ? 'توضیحات برنامه' : '',
      !String(show.summary || '').trim() ? 'خلاصه محتوایی' : '',
      ...(canAnalyzeDecor(show) ? [
        !String(show.decorSummary || '').trim() ? 'خلاصه دکور' : '',
        !String(show.decorDescription || '').trim() ? 'توضیحات دکور' : '',
      ] : []),
    ].filter(Boolean);
    if (missingText.length) alerts.push({ kind: 'text', show, missing: missingText.join('، ') });
    if (!String(show.operationalCapacity || '').trim()) alerts.push({ kind: 'capacity', show, missing: 'ظرفیت بهره‌برداری ثبت نشده است' });

    const hasCover = Boolean(String(show.coverImageReference || '').trim()) ||
      Boolean(show.programImages?.some(image => String(image || '').trim())) ||
      show.hasImage === true;
    if (!hasCover) alerts.push({ kind: 'cover', show, missing: 'عکس کاور ثبت نشده است' });
    if (canAnalyzeDecor(show) && !show.images?.some(image => String(image || '').trim())) {
      alerts.push({ kind: 'decorImages', show, missing: 'عکس دکور ثبت نشده است' });
    }
    if (!show.videos?.some(video => String(video || '').trim())) {
      alerts.push({ kind: 'video', show, missing: 'ویدیو ثبت نشده است' });
    }
    return alerts;
  }), [talkShows]);
  const textAlerts = qualityAlerts.filter(item => item.kind === 'text');
  const structureAlerts = qualityAlerts.filter(item => item.kind === 'structure');
  const capacityAlerts = qualityAlerts.filter(item => item.kind === 'capacity');
  const coverAlerts = qualityAlerts.filter(item => item.kind === 'cover');
  const decorImageAlerts = qualityAlerts.filter(item => item.kind === 'decorImages');
  const videoAlerts = qualityAlerts.filter(item => item.kind === 'video');
  const [qualityAlertsVisible, setQualityAlertsVisible] = useState(() => {
    if (typeof window === 'undefined') return true;
    try { return localStorage.getItem('bankresaneh_quality_alerts_visible_v1') !== 'false'; }
    catch { return true; }
  });
  const setQualityAlertsVisibility = (visible: boolean) => {
    setQualityAlertsVisible(visible);
    try { localStorage.setItem('bankresaneh_quality_alerts_visible_v1', visible ? 'true' : 'false'); } catch {}
  };

  // Donut chart geometry — 200×200 SVG, 16 segments max for readability
  const DONUT_SIZE = 200;
  const DONUT_STROKE = 26;
  const DONUT_R = (DONUT_SIZE - DONUT_STROKE) / 2;          // 87
  const DONUT_CIRC = 2 * Math.PI * DONUT_R;                  // ~546.6
  const DONUT_CENTER = DONUT_SIZE / 2;                       // 100
  // Default: top 4 genres — initialize once with useState lazy initializer
  const [selectedGenreIds, setSelectedGenreIds] = useState<string[]>(() => {
    if (typeof window === 'undefined') return [];
    try {
      const saved = JSON.parse(localStorage.getItem('bankresaneh_analytics_genres_v1') || '[]');
      return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
    } catch { return []; }
  });
  const [showGenrePicker, setShowGenrePicker] = useState(false);
  const [draftGenreIds, setDraftGenreIds] = useState<string[]>([]);
  const STRIP_COUNT = 5;

  // Use memo for default selection — computed from genreStats
  const defaultGenreIds = useMemo(
    () => genreStats.slice(0, STRIP_COUNT).map(g => g.genre.id),
    [genreStats]
  );

  useEffect(() => {
    if (selectedGenreIds.length === 0 && defaultGenreIds.length > 0) {
      // Default-select the top strip genres when the user hasn't picked any.
      // eslint-disable-next-line react-hooks/set-state-in-effect -- guarded by `selectedGenreIds.length === 0`, runs once.
      setSelectedGenreIds(defaultGenreIds);
    }
  }, [defaultGenreIds]);

  useEffect(() => {
    try { localStorage.setItem('bankresaneh_analytics_genres_v1', JSON.stringify(selectedGenreIds)); } catch { /* storage may be disabled */ }
  }, [selectedGenreIds]);

  const stripGenres = useMemo(() => {
    return selectedGenreIds
      .map(id => genreStats.find(g => g.genre.id === id))
      .filter((x): x is NonNullable<typeof x> => x !== undefined)
      .slice(0, STRIP_COUNT);
  }, [selectedGenreIds, genreStats]);

  const donutSegments = useMemo(() => {
    const segs: { color: string; dash: number; offset: number; pct: number }[] = [];
    let acc = 0;
    const items = stripGenres.map(g => ({ color: g.color, count: g.count }));
    const total = items.reduce((s, x) => s + x.count, 0) || 1;
    for (const it of items) {
      const frac = it.count / total;
      const dash = frac * DONUT_CIRC;
      segs.push({
        color: it.color,
        dash,
        offset: -acc * DONUT_CIRC,
        pct: Math.round(frac * 100),
      });
      acc += frac;
    }
    return segs;
  }, [stripGenres]);

  // ----- Render -----
  return (
    <>
      {/* ====== ANALYTICS CARD — replaces the 4 small stat cards ====== */}
      <div className="mb-8 animate-fade-in">
        <div className="analytics-card">
          <div className="analytics-card-glow" aria-hidden />
          {/* Header */}
          <div className="analytics-card-header">
            <div className="analytics-card-header-left">
              <div>
                <div className="analytics-card-eyebrow">
                  <span>بانک رسانه</span>
                  <span className="analytics-card-brand-pill">آمار زنده</span>
                </div>
                <h2 className="analytics-card-title">نمای آماری کلی</h2>
                <p className="analytics-card-subtitle">توزیع برنامه‌ها در ژانرهای مختلف</p>
                <button type="button" onClick={() => { setDraftGenreIds(selectedGenreIds); setShowGenrePicker(true); }} className="mt-3 inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-xs font-extrabold transition-all hover:-translate-y-0.5" style={{ color: '#ecfdf5', background: 'linear-gradient(135deg, rgba(16,185,129,.22), rgba(20,184,166,.12))', border: '1px solid rgba(110,231,183,.38)', boxShadow: '0 8px 24px rgba(2,44,34,.18)' }}><span aria-hidden>⚙</span><span>شخصی‌سازی ژانرهای آمار</span><span className="rounded-full px-2 py-0.5" style={{ background: 'rgba(16,185,129,.22)', color: '#a7f3d0' }}>{selectedGenreIds.length}/{STRIP_COUNT}</span></button>
              </div>
            </div>
          </div>

          {/* Body: donut LEFT, list RIGHT on desktop */}
          <div className="analytics-card-body">
            {/* ----- DONUT COL ----- */}
            <div className="analytics-donut-col">
              <div className="analytics-donut-wrap">
                <svg
                  className="analytics-donut-svg"
                  width={DONUT_SIZE}
                  height={DONUT_SIZE}
                  viewBox={`0 0 ${DONUT_SIZE} ${DONUT_SIZE}`}
                >
                  {/* Background ring */}
                  <circle
                    cx={DONUT_CENTER}
                    cy={DONUT_CENTER}
                    r={DONUT_R}
                    fill="none"
                    stroke="rgba(15, 64, 71, 0.18)"
                    strokeWidth={DONUT_STROKE}
                  />
                  {/* Segments — rotate -90deg so they start at 12 o'clock */}
                  <g transform={`rotate(-90 ${DONUT_CENTER} ${DONUT_CENTER})`}>
                    {donutSegments.map((seg, i) => (
                      <circle
                        key={i}
                        cx={DONUT_CENTER}
                        cy={DONUT_CENTER}
                        r={DONUT_R}
                        fill="none"
                        stroke={seg.color}
                        strokeWidth={DONUT_STROKE}
                        strokeDasharray={`${Math.max(seg.dash - 1.5, 0)} ${DONUT_CIRC}`}
                        strokeDashoffset={seg.offset}
                        strokeLinecap="round"
                        style={{
                          transition: 'stroke-dasharray 0.6s ease, stroke-dashoffset 0.6s ease',
                          /* No drop-shadow glow on donut segments */
                        }}
                      />
                    ))}
                  </g>
                </svg>
                <div className="analytics-donut-center">
                  <div className="analytics-donut-center-num">
                    {totalShows.toLocaleString('fa-IR')}
                  </div>
                  <div className="analytics-donut-center-label">برنامه</div>
                  <div className="analytics-donut-center-growth">
                    {totalGenres.toLocaleString('fa-IR')} ژانر
                  </div>
                </div>
              </div>

              {/* Mini stats row — vibrant colors */}
              <div className="analytics-mini-row">
                <div className="analytics-mini-stat" style={{ ['--mini-color' as string]: '#10E98B' }}>
                  <div className="analytics-mini-num">{totalShows.toLocaleString('fa-IR')}</div>
                  <div className="analytics-mini-label">کل برنامه‌ها</div>
                </div>
                <div className="analytics-mini-divider" />
                <div className="analytics-mini-stat" style={{ ['--mini-color' as string]: '#06B6D4' }}>
                  <div className="analytics-mini-num">{totalGenres.toLocaleString('fa-IR')}</div>
                  <div className="analytics-mini-label">ژانرها</div>
                </div>
                <div className="analytics-mini-divider" />
                <div className="analytics-mini-stat" style={{ ['--mini-color' as string]: '#F472B6' }}>
                  <div className="analytics-mini-num">{withImages.toLocaleString('fa-IR')}</div>
                  <div className="analytics-mini-label">با تصویر</div>
                </div>
              </div>
            </div>

            {/* ----- RANKED LIST — top 5 with rank/dot/name/bar/count/pct ----- */}
            <div className="analytics-list-col">
              <div className="analytics-list-header">
                <span>برترین ژانرها</span>
                <span className="analytics-list-header-count">
                  {totalGenres.toLocaleString('fa-IR')} دسته
                </span>
              </div>
              <div className="analytics-list-items">
                {stripGenres.map((g, i) => {
                  const pct = totalShows > 0 ? Math.round((g.count / totalShows) * 100) : 0;
                  return (
                    <button
                      key={g.genre.id}
                      onClick={() => onGenreClick(g.genre)}
                      className="analytics-list-row"
                      style={{ ['--row-color' as string]: g.color }}
                      title={g.genre.description}
                    >
                      <span className="analytics-list-rank">{(i + 1).toLocaleString('fa-IR')}</span>
                      <span className="analytics-list-dot" />
                      <span className="analytics-list-name">{g.genre.nameFa}</span>
                      <span className="analytics-list-bar-wrap">
                        <span
                          className="analytics-list-bar"
                          style={{ width: `${Math.min(pct, 100)}%` }}
                        />
                      </span>
                      <span className="analytics-list-count">{g.count.toLocaleString('fa-IR')}</span>
                      <span className="analytics-list-pct">{pct.toLocaleString('fa-IR')}٪</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Genre picker — staged selection with clear feedback and explicit apply/cancel */}
      {showGenrePicker && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(2, 12, 10, .76)', backdropFilter: 'blur(12px)' }}
          onClick={() => setShowGenrePicker(false)}
          role="presentation"
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="analytics-genre-picker-title"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl overflow-hidden"
            style={{
              background: 'linear-gradient(145deg, rgba(7, 39, 34, .98), rgba(9, 61, 51, .97))',
              border: '1px solid rgba(110, 231, 183, .24)',
              borderRadius: '24px',
              boxShadow: '0 28px 90px rgba(0,0,0,.48)',
              maxHeight: 'min(82vh, 760px)',
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <div className="px-5 pt-5 pb-4 sm:px-7 sm:pt-6" style={{ borderBottom: '1px solid rgba(167,243,208,.12)' }}>
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="mb-2 flex items-center gap-2 text-[11px] font-bold" style={{ color: '#6ee7b7' }}>
                    <span className="h-2 w-2 rounded-full" style={{ background: '#34d399', boxShadow: '0 0 12px #34d399' }} />
                    تنظیمات نمای آماری
                  </div>
                  <h3 id="analytics-genre-picker-title" className="text-lg sm:text-xl font-black" style={{ color: '#f0fdf4' }}>
                    ژانرهای موردنظر برای مقایسه
                  </h3>
                  <p className="mt-1 text-xs sm:text-sm" style={{ color: '#9bbdb3' }}>
                    حداکثر {STRIP_COUNT.toLocaleString('fa-IR')} ژانر را انتخاب کن؛ ترتیب انتخاب، ترتیب نمایش در نمودار است.
                  </p>
                </div>
                <button type="button" aria-label="بستن" onClick={() => setShowGenrePicker(false)} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-lg" style={{ color: '#d1fae5', background: 'rgba(255,255,255,.07)', border: '1px solid rgba(255,255,255,.1)' }}>×</button>
              </div>
              <div className="mt-4 flex items-center justify-between gap-3 rounded-2xl px-4 py-3" style={{ background: 'rgba(2, 20, 17, .38)', border: '1px solid rgba(110,231,183,.14)' }}>
                <div>
                  <div className="text-sm font-extrabold" style={{ color: '#ecfdf5' }}>انتخاب‌های فعلی</div>
                  <div className="mt-0.5 text-[11px]" style={{ color: '#8eafa4' }}>برای حذف، روی ژانر انتخاب‌شده دوباره بزن</div>
                </div>
                <div className="flex items-baseline gap-1">
                  <strong className="text-2xl tabular-nums" style={{ color: '#6ee7b7' }}>{draftGenreIds.length}</strong>
                  <span className="text-xs" style={{ color: '#8eafa4' }}>/ {STRIP_COUNT}</span>
                </div>
              </div>
            </div>
            <div className="overflow-y-auto px-5 py-4 sm:px-7">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {genreStats.map((g, index) => {
                  const checked = draftGenreIds.includes(g.genre.id);
                  const atLimit = draftGenreIds.length >= STRIP_COUNT && !checked;
                  return (
                    <button
                      key={g.genre.id}
                      type="button"
                      aria-pressed={checked}
                      disabled={atLimit}
                      onClick={() => setDraftGenreIds(prev => {
                        if (prev.includes(g.genre.id)) return prev.filter(id => id !== g.genre.id);
                        if (prev.length >= STRIP_COUNT) return prev;
                        return [...prev, g.genre.id];
                      })}
                      className="group flex min-w-0 items-center gap-3 rounded-2xl p-3 text-right transition-all duration-150"
                      style={{
                        background: checked ? 'linear-gradient(110deg, rgba(16,185,129,.2), rgba(20,184,166,.08))' : 'rgba(255,255,255,.035)',
                        border: checked ? `1px solid ${g.color}` : '1px solid rgba(255,255,255,.085)',
                        boxShadow: checked ? `inset 0 0 0 1px ${g.color}22, 0 6px 18px rgba(0,0,0,.12)` : 'none',
                        opacity: atLimit ? .42 : 1,
                        cursor: atLimit ? 'not-allowed' : 'pointer',
                      }}
                    >
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-xs font-black" style={{ background: `${g.color}20`, color: g.color, border: `1px solid ${g.color}55` }}>
                        {String(index + 1).padStart(2, '0')}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-extrabold" style={{ color: '#ecfdf5' }}>{g.genre.nameFa}</span>
                        <span className="mt-1 block text-[11px]" style={{ color: '#91b2a7' }}>{g.count.toLocaleString('fa-IR')} برنامه</span>
                      </span>
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-black" style={{ color: checked ? '#052e24' : '#a7c4b9', background: checked ? '#6ee7b7' : 'rgba(255,255,255,.07)', border: checked ? '1px solid #6ee7b7' : '1px solid rgba(255,255,255,.16)' }}>
                        {checked ? '✓' : '+'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="flex flex-col-reverse gap-2 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-7" style={{ borderTop: '1px solid rgba(167,243,208,.12)', background: 'rgba(1, 18, 15, .35)' }}>
              <button type="button" onClick={() => setDraftGenreIds(defaultGenreIds)} className="rounded-xl px-4 py-2.5 text-xs font-bold" style={{ color: '#a7f3d0', background: 'rgba(16,185,129,.08)', border: '1px solid rgba(110,231,183,.2)' }}>
                بازگشت به انتخاب پیش‌فرض
              </button>
              <div className="flex gap-2">
                <button type="button" onClick={() => setShowGenrePicker(false)} className="rounded-xl px-4 py-2.5 text-xs font-bold" style={{ color: '#c3d8d0', background: 'rgba(255,255,255,.06)', border: '1px solid rgba(255,255,255,.1)' }}>
                  انصراف
                </button>
                <button type="button" disabled={draftGenreIds.length === 0} onClick={() => { setSelectedGenreIds(draftGenreIds); setShowGenrePicker(false); }} className="rounded-xl px-5 py-2.5 text-xs font-extrabold transition-all disabled:opacity-40" style={{ color: '#042f24', background: 'linear-gradient(135deg, #6ee7b7, #2dd4bf)', boxShadow: '0 8px 22px rgba(16,185,129,.2)' }}>
                  اعمال تغییرات و نمایش
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* ====== FEATURED CAROUSEL — Netflix-style program row ====== */}
      <FeaturedCarousel
        talkShows={talkShows}
        onShowClick={(s) => onShowClick?.(s)}
        isAdmin={isAdmin}
      />

      {isAdmin && qualityAlerts.length > 0 && !qualityAlertsVisible && (
        <div className="mb-5 flex items-center justify-between gap-3 rounded-xl px-4 py-3"
          style={{ background: 'rgba(4,35,30,0.48)', border: '1px solid rgba(153,246,228,0.14)' }}>
          <span className="text-xs" style={{ color: 'rgba(240,253,244,0.72)' }}>هشدارهای تکمیل اطلاعات پنهان شده‌اند · {qualityAlerts.length.toLocaleString('fa-IR')} مورد</span>
          <button type="button" onClick={() => setQualityAlertsVisibility(true)}
            className="rounded-lg px-3 py-1.5 text-xs font-bold transition-colors hover:bg-white/10 focus-visible:outline focus-visible:outline-2"
            style={{ color: '#a7f3d0', border: '1px solid rgba(110,231,183,0.25)' }}>نمایش هشدارها</button>
        </div>
      )}
      {isAdmin && qualityAlerts.length > 0 && qualityAlertsVisible && (
        <section className="mb-7 rounded-2xl p-4 sm:p-5" aria-label="برنامه‌های نیازمند تکمیل"
          style={{ background: 'rgba(4,35,30,0.72)', border: '1px solid rgba(153,246,228,0.22)', boxShadow: '0 12px 32px rgba(0,0,0,0.14)' }}>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <div>
              <h2 className="text-lg font-extrabold" style={{ color: '#f0fdf4' }}>برنامه‌های نیازمند تکمیل</h2>
              <p className="text-xs mt-1" style={{ color: 'rgba(244,255,255,0.68)' }}>برای باز کردن ویرایش، روی هر برنامه بزنید.</p>
            </div>
            <button type="button" onClick={() => setQualityAlertsVisibility(false)}
              className="rounded-lg px-3 py-2 text-xs font-bold transition-colors hover:bg-white/10 focus-visible:outline focus-visible:outline-2"
              style={{ color: 'rgba(240,253,244,0.78)', border: '1px solid rgba(153,246,228,0.18)' }}>پنهان کردن این کارت</button>
            <span className="text-xs rounded-full px-3 py-1" style={{ color: '#a7f3d0', background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(110,231,183,0.22)' }}>
              {qualityAlerts.length.toLocaleString('fa-IR')} مورد نیازمند رسیدگی
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {([
              { kind: 'text' as const, title: 'کمبود متن', count: textAlerts.length, color: '#eab308', background: 'rgba(234,179,8,0.09)', border: 'rgba(234,179,8,0.28)', items: textAlerts },
              { kind: 'structure' as const, title: 'ساختار و دسته‌بندی', count: structureAlerts.length, color: '#f87171', background: 'rgba(239,68,68,0.09)', border: 'rgba(248,113,113,0.3)', items: structureAlerts },
              { kind: 'capacity' as const, title: 'ظرفیت بهره‌برداری', count: capacityAlerts.length, color: '#7dd3fc', background: 'rgba(56,189,248,0.08)', border: 'rgba(125,211,252,0.26)', items: capacityAlerts },
              { kind: 'cover' as const, title: 'برنامه‌های بدون عکس کاور', count: coverAlerts.length, color: '#f9a8d4', background: 'rgba(236,72,153,0.08)', border: 'rgba(249,168,212,0.26)', items: coverAlerts },
              { kind: 'decorImages' as const, title: 'برنامه‌های بدون عکس دکور', count: decorImageAlerts.length, color: '#5eead4', background: 'rgba(20,184,166,0.08)', border: 'rgba(94,234,212,0.26)', items: decorImageAlerts },
              { kind: 'video' as const, title: 'برنامه‌های بدون ویدیو', count: videoAlerts.length, color: '#c4b5fd', background: 'rgba(139,92,246,0.08)', border: 'rgba(196,181,253,0.26)', items: videoAlerts },
            ]).map(group => (
              <div key={group.kind} className="rounded-xl p-3 min-w-0" style={{ background: group.background, border: '1px solid ' + group.border }}>
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span className="text-sm font-bold" style={{ color: group.color }}>{group.title}</span>
                  <span className="text-sm font-extrabold tabular-nums" style={{ color: group.color }}>{group.count.toLocaleString('fa-IR')}</span>
                </div>
                {group.items.length ? (
                  <div className="space-y-1.5 max-h-64 overflow-y-auto pr-0.5">
                    {group.items.map(item => (
                      <button key={item.show.num + '-' + group.kind} type="button" onClick={() => onEditShow?.(item.show)}
                        className="w-full text-right rounded-lg px-2.5 py-2 transition-colors hover:bg-white/10 focus-visible:outline focus-visible:outline-2"
                        style={{ color: '#f0fdf4', background: 'rgba(255,255,255,0.035)' }}>
                        <span className="block text-xs font-bold truncate">{item.show.name}</span>
                        <span className="block text-[10px] mt-1 truncate" style={{ color: 'rgba(244,255,255,0.66)' }}>{item.missing}</span>
                      </button>
                    ))}
                  </div>
                ) : <p className="text-xs py-2" style={{ color: 'rgba(244,255,255,0.55)' }}>موردی وجود ندارد.</p>}
              </div>
            ))}
          </div>
        </section>
      )}

      <div className="flex items-center justify-between mb-4 flex-wrap gap-3">
        <h2 className="text-xl font-bold" style={{ color: '#f0fdf4' }}>همهٔ ژانرها</h2>
        <div className="flex items-center gap-2 flex-wrap">
          {isAdmin && onAddGenre && (
            <button
              onClick={() => setShowAddGenre(true)}
              className="px-4 py-2 rounded-xl text-sm font-bold transition-all"
              style={{
                /* Same style as add-program button — emerald glass */
                background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
                color: '#ffffff',
                border: '1px solid rgba(255, 255, 255, 0.4)',
                boxShadow: '0 4px 14px rgba(0, 107, 80, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.3)',
              }}
            >
              + افزودن ژانر
            </button>
          )}
          {canEdit && (
            <button
              onClick={onAdd}
              className="px-4 py-2 rounded-xl text-sm font-bold transition-all"
              style={{
                /* Same style as add-genre button — emerald glass */
                background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
                color: '#ffffff',
                border: '1px solid rgba(255, 255, 255, 0.4)',
                boxShadow: '0 4px 14px rgba(0, 107, 80, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.3)',
              }}
            >
              + افزودن برنامه
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {genres.map((g, idx) => {
          const count = talkShows.filter(g.filterFn).length;
          const genreDescription = (g.description || '').replace(/^[0-9۰-۹٠-٩]+[\s,٬]*برنامه\s*[—-]?\s*/, '').trim();
          const canManage = isAdmin && onEditGenre && onDeleteGenre;
          return (
            <div
              key={g.id}
              className="premium-genre-card animate-card-enter text-right relative"
              style={{
                animationDelay: `${idx * 50}ms`,
                ['--genre-color' as string]: g.color,
                ['--card-index' as string]: idx,
              }}
            >
              {canManage && (
                <div className="absolute top-3 left-3 z-10 flex items-center gap-1">
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); setEditingGenre(g); }}
                    className="w-7 h-7 rounded-lg flex items-center justify-center transition-all"
                    title="ویرایش ژانر"
                    aria-label="ویرایش ژانر"
                    style={{
                      background: 'rgba(255, 255, 255, 0.18)',
                      border: '1px solid rgba(255, 255, 255, 0.3)',
                      color: '#ffffff',
                      cursor: 'pointer',
                    }}
                  >
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); setDeletingGenre(g); }}
                    className="w-7 h-7 rounded-lg flex items-center justify-center transition-all"
                    title="حذف ژانر"
                    aria-label="حذف ژانر"
                    style={{
                      background: 'rgba(220, 38, 38, 0.25)',
                      border: '1px solid rgba(220, 38, 38, 0.45)',
                      color: '#fecaca',
                      cursor: 'pointer',
                    }}
                  >
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                    </svg>
                  </button>
                </div>
              )}
              <button
                type="button"
                onClick={() => onGenreClick(g)}
                className="w-full text-right"
                style={{ background: 'transparent', border: 'none', padding: '0', cursor: 'pointer', color: 'inherit', font: 'inherit' }}
              >
                <div className="flex items-start justify-between mb-4">
                  <div
                    className="w-14 h-14 rounded-2xl flex items-center justify-center"
                    style={{
                      /* Colored icon container — vibrant, no glow */
                      backgroundColor: 'rgba(255, 255, 255, 0.15)',
                      color: '#ffffff',
                      border: '1px solid rgba(255, 255, 255, 0.25)',
                    }}
                  >
                    <svg className="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M7 4v16M17 4v16M3 8h4m10 0h4M3 12h18M3 16h4m10 0h4M4 20h16a1 1 0 001-1V5a1 1 0 00-1-1H4a1 1 0 00-1 1v14a1 1 0 001 1z" />
                    </svg>
                  </div>
                  <div className="text-left">
                    <div className="text-4xl font-black" style={{ color: '#ffffff' }}>
                      {count.toLocaleString('fa-IR')}
                    </div>
                    <div className="text-xs" style={{ color: 'rgba(255, 255, 255, 0.85)' }}>برنامه</div>
                  </div>
                </div>
                <h3 className="font-bold text-lg mb-1" style={{ color: '#ffffff' }}>{g.nameFa}</h3>
                {genreDescription ? (
                  <p className="text-sm mt-3" style={{ color: 'rgba(255, 255, 255, 0.75)' }}>{genreDescription}</p>
                ) : null}
                <div className="mt-4 flex items-center text-sm font-bold text-white">
                  مشاهده و جستجو
                  <svg className="w-4 h-4 mr-1 rtl-flip" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M14 5l7 7m0 0l-7 7m7-7H3" />
                  </svg>
                </div>
              </button>
            </div>
          );
        })}
      </div>

      {showAddGenre && onAddGenre && (
        <AddGenreModal
          onClose={() => setShowAddGenre(false)}
          onSave={(g) => { onAddGenre(g); setShowAddGenre(false); }}
        />
      )}

      {editingGenre && onEditGenre && (
        <AddGenreModal
          editingGenre={editingGenre}
          onClose={() => setEditingGenre(null)}
          onSave={(g) => { onEditGenre(g); setEditingGenre(null); }}
        />
      )}

      {deletingGenre && onDeleteGenre && (
        <DeleteGenreConfirm
          genre={deletingGenre}
          count={talkShows.filter(deletingGenre.filterFn).length}
          onClose={() => setDeletingGenre(null)}
          onConfirm={() => { onDeleteGenre(deletingGenre.id); setDeletingGenre(null); }}
        />
      )}
    </>
  );
}

function StatIcon({ name }: { name: string }) {
  const icons: Record<string, import('react').ReactElement> = {
    film: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 4v16M17 4v16M3 8h4m10 0h4M3 12h18M3 16h4m10 0h4M4 20h16a1 1 0 001-1V5a1 1 0 00-1-1H4a1 1 0 00-1 1v14a1 1 0 001 1z" />,
    tag: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z" />,
    cloud: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 15a4 4 0 004 4h9a5 5 0 10-.1-9.999 5.002 5.002 0 10-9.78 2.096A4.001 4.001 0 003 15z" />,
    image: <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />,
  };
  return (
    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      {icons[name]}
    </svg>
  );
}

// ============================================
// GENRE FILE ATTACHMENT — admin uploads PDF/Excel, all users can download
// ============================================
function GenreFileAttachment({ genreId, genreName, canEdit }: {
  genreId: string;
  genreName: string;
  canEdit: boolean;
}) {
  const STORAGE_KEY = `bankresaneh_genre_file_${genreId}`;
  const [fileData, setFileData] = useState<{ name: string; type: string; size: number; updatedAt: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    let active = true;
    const loadSharedFile = async () => {
      setLoading(true);
      try {
        const remote = await api.getGenreFileInfo(genreId);
        if (active) setFileData(remote);
        return;
      } catch {
        // One-time migration: older releases stored this attachment only in
        // the uploader's localStorage. Move it to the shared API when possible.
        if (canEdit) {
          try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (raw) {
              const legacy = JSON.parse(raw);
              if (typeof legacy?.data === 'string' && typeof legacy?.name === 'string') {
                const blobResponse = await fetch(legacy.data);
                const blob = await blobResponse.blob();
                const file = new File([blob], legacy.name, { type: legacy.type || blob.type });
                await api.uploadGenreFile(genreId, file);
                localStorage.removeItem(STORAGE_KEY);
                const migrated = await api.getGenreFileInfo(genreId);
                if (active) setFileData(migrated);
                return;
              }
            }
          } catch {
            // Keep the local copy if the shared server is unavailable or rejects it.
          }
        }
        if (active) setFileData(null);
      } finally {
        if (active) setLoading(false);
      }
    };
    void loadSharedFile();
    return () => { active = false; };
  }, [genreId, canEdit]);

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      alert('حداکثر حجم فایل ۵ مگابایت');
      e.target.value = '';
      return;
    }
    setUploading(true);
    try {
      await api.uploadGenreFile(genreId, file);
      localStorage.removeItem(STORAGE_KEY);
      const saved = await api.getGenreFileInfo(genreId);
      setFileData(saved);
      alert('فایل برای همهٔ کاربران ثبت شد.');
    } catch (error) {
      alert(error instanceof Error ? error.message : 'بارگذاری فایل ناموفق بود');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  const handleDownload = async () => {
    try {
      const { blob, filename } = await api.downloadGenreFile(genreId);
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename || fileData?.name || 'genre-attachment';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (error) {
      alert(error instanceof Error ? error.message : 'دریافت فایل ناموفق بود');
    }
  };

  const handleDelete = async () => {
    if (!window.confirm(`فایل پیوست ژانر «${genreName}» حذف شود؟`)) return;
    try {
      await api.deleteGenreFile(genreId);
      localStorage.removeItem(STORAGE_KEY);
      setFileData(null);
    } catch (error) {
      alert(error instanceof Error ? error.message : 'حذف فایل ناموفق بود');
    }
  };

  return (
    <div className="flex items-center gap-2 mt-3 flex-wrap">
      {loading ? (
        <span className="text-xs" style={{ color: 'rgba(244,255,255,0.65)' }}>در حال بررسی پیوست...</span>
      ) : fileData ? (
        <>
          <button
            onClick={handleDownload}
            className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-bold transition-all"
            style={{
              background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
              color: '#fff',
              border: '1px solid rgba(255,255,255,0.3)',
            }}
          >
            {fileData.type.includes('pdf') ? '📄' : '📊'} دانلود {fileData.name.length > 20 ? fileData.name.substring(0, 20) + '...' : fileData.name}
          </button>
          {canEdit && (
            <button
              onClick={handleDelete}
              className="px-2 py-1.5 rounded-lg text-xs transition-all"
              style={{
                background: 'rgba(220, 38, 38, 0.2)',
                color: '#fca5a5',
                border: '1px solid rgba(220, 38, 38, 0.3)',
              }}
            >
              🗑 حذف
            </button>
          )}
        </>
      ) : canEdit ? (
        <label
          className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer"
          style={{
            background: 'rgba(255,255,255,0.1)',
            color: 'rgba(255,255,255,0.8)',
            border: '1px solid rgba(255,255,255,0.2)',
            opacity: uploading ? 0.6 : 1,
            cursor: uploading ? 'wait' : 'pointer',
          }}
        >
          {uploading ? '⏳ در حال بارگذاری...' : '📎 آپلود PDF/Excel'}
          <input type="file" accept=".pdf,.xls,.xlsx,.csv" onChange={handleUpload} disabled={uploading} style={{ display: 'none' }} />
        </label>
      ) : null}
    </div>
  );
}

// ============================================
// PROGRAMS VIEW — with search, filter, select, upload, PDF/Excel
// ============================================
function ProgramsView({
  genre,
  talkShows,
  uploadedShows,
  setUploadedShows,
  onShowClick,
  onEdit,
  showToast,
  onPublish,
  onExport,
  canEdit,
  onAdd,
  onGenreSelect,
  onNavigate,
  genres,
  favoriteNums = [],
  onToggleFavorite,
}: {
  genre?: Genre;
  talkShows: TalkShow[];
  uploadedShows: number[];
  setUploadedShows: (ids: number[]) => void;
  onShowClick: (s: TalkShow) => void;
  onEdit: (s: TalkShow) => void;
  showToast: (msg: string) => void;
  onPublish: (shows: TalkShow[]) => void;
  onExport: (shows: TalkShow[], format: 'pdf' | 'excel') => void;
  canEdit: boolean;
  onAdd?: () => void;
  onGenreSelect?: (g: Genre) => void;
  onNavigate?: (v: 'dashboard' | 'programs' | 'reports' | 'add') => void;
  genres?: Genre[];
  favoriteNums?: number[];
  onToggleFavorite?: (show: TalkShow) => void;
}) {
  const { t, lang } = useLang();
  const [search, setSearch] = useState('');
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [filterSize, setFilterSize] = useState('all');
  const [filterViewers, setFilterViewers] = useState('all');
  const [filterStyle, setFilterStyle] = useState('all');
  const [islamicOnly, setIslamicOnly] = useState(false);
  // How many shows to display — starts at 60, increases by 60 when user clicks "بیشتر"
  const [displayCount, setDisplayCount] = useState(60);

  const filteredShows = useMemo(() => {
    let shows = [...talkShows];
    if (genre) shows = shows.filter(genre.filterFn);
    if (filterSize !== 'all') shows = shows.filter(s => s.size === filterSize);
    if (filterViewers !== 'all') shows = shows.filter(s => s.viewers === filterViewers);
    if (filterStyle !== 'all') shows = shows.filter(s => s.style === filterStyle);
    if (islamicOnly) shows = shows.filter(s => detectCountries(s).length > 0);
    if (search) {
      const q = normalizeArchiveSearchText(search);
      // Keep the current genre filter, but search all useful archive metadata
      // as well as that genre's preferred fields. This avoids hiding a show
      // just because its country, source, tags or technical details live outside
      // the genre's default search fields.
      const fields = [...new Set<keyof TalkShow>([
        ...(genre?.searchFields || []),
        'name', 'summary', 'descriptionFa', 'category', 'country', 'source',
        'style', 'size', 'viewers', 'effects', 'layout', 'elements',
        'materials', 'colors', 'lighting', 'operationalCapacity', 'tags',
        'imdb', 'wikipedia', 'youtube', 'socialPost',
      ])];
      shows = shows.filter(s => {
        for (const f of fields) {
          const v = s[f];
          if (typeof v === 'string') {
            if (normalizeArchiveSearchText(v).includes(q)) return true;
          } else if (Array.isArray(v)) {
            if (v.some(item => normalizeArchiveSearchText(String(item)).includes(q))) return true;
          }
        }
        return false;
      });
    }
    return shows;
  }, [talkShows, genre, search, filterSize, filterViewers, filterStyle, islamicOnly]);

  const handleUploadSelected = () => {
    const selectedShows = filteredShows.filter(s => selectedIds.includes(s.num));
    selectedShows.forEach(s => api.trackAnalytics('publish_show', 'show', String(s.num), `Bulk published "${s.name}"`));
    onPublish(selectedShows);
    setSelectedIds([]);
    setSelectionMode(false);
  };

  const handlePDF = () => {
    const selectedShows = filteredShows.filter(s => selectedIds.includes(s.num));
    selectedShows.forEach(s => api.trackAnalytics('export_pdf', 'show', String(s.num), `Bulk PDF "${s.name}"`));
    onExport(selectedShows, 'pdf');
    setSelectedIds([]);
    setSelectionMode(false);
  };

  const handleExcel = () => {
    const selectedShows = filteredShows.filter(s => selectedIds.includes(s.num));
    selectedShows.forEach(s => api.trackAnalytics('export_excel', 'show', String(s.num), `Bulk Excel "${s.name}"`));
    onExport(selectedShows, 'excel');
    setSelectedIds([]);
    setSelectionMode(false);
  };

  const gc = genre?.color || '#10b981';

  return (
    <>
      <header className="mb-6">
        <h1 className="text-2xl sm:text-3xl font-bold mb-1" style={{ color: '#f0fdf4' }}>
          {genre ? (lang === 'fa' ? genre.nameFa : genre.name) : t('programs.allPrograms')}
        </h1>
        <p style={{ color: '#99f6e4' }}>
          {filteredShows.length.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US')} {t('programs.count')}
          {genre && ` • ${genre.description}`}
        </p>
      </header>

      {genre && (
        <div
          className="premium-glass mb-6 p-6"
          style={{
            /* Bright glass card for genre header — visible & readable */
            background: 'linear-gradient(135deg, rgba(255, 255, 255, 0.18) 0%, rgba(255, 255, 255, 0.08) 100%)',
            backdropFilter: 'blur(20px) saturate(135%)',
            WebkitBackdropFilter: 'blur(20px) saturate(135%)',
            border: '1px solid rgba(255, 255, 255, 0.3)',
            borderRadius: '24px',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.2), inset 0 1px 0 rgba(255, 255, 255, 0.2)',
          }}
        >
          <div className="flex items-center gap-4 relative z-10">
            <div
              className="w-16 h-16 sm:w-20 sm:h-20 rounded-2xl flex items-center justify-center text-3xl sm:text-4xl font-black"
              style={{
                /* Bright colored icon container — visible */
                backgroundColor: gc,
                color: '#ffffff',
                border: '1px solid rgba(255, 255, 255, 0.4)',
                boxShadow: '0 6px 20px rgba(0, 0, 0, 0.3)',
              }}
            >
              <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M7 4v16M17 4v16M3 8h4m10 0h4M3 12h18M3 16h4m10 0h4M4 20h16a1 1 0 001-1V5a1 1 0 00-1-1H4a1 1 0 00-1 1v14a1 1 0 001 1z" />
              </svg>
            </div>
            <div className="flex-1">
              <div className="flex items-center gap-3 flex-wrap">
                <h2 className="text-xl sm:text-2xl font-bold mb-1" style={{ color: '#ffffff' }}>{genre.nameFa}</h2>
                {canEdit && onAdd && (
                  <button
                    onClick={onAdd}
                    className="btn-enter-premium text-sm"
                    style={{ padding: '6px 16px', fontSize: '13px' }}
                  >
                    + افزودن برنامه
                  </button>
                )}
              </div>
              <p style={{ color: 'rgba(255, 255, 255, 0.85)' }} className="text-sm mt-1">{genre.description}</p>

              {/* Genre file attachment — admin uploads, all users download */}
              <GenreFileAttachment genreId={genre.id} genreName={genre.nameFa} canEdit={canEdit} />
            </div>
          </div>
        </div>
      )}

      {/* Search & toolbar — mobile-friendly: full-width search, actions row, horizontally scrollable filter chips */}
      <div className="p-3 sm:p-4 mb-6 space-y-3" style={{
        background: 'linear-gradient(90deg, rgba(5, 70, 58, 0.78) 0%, rgba(0, 85, 68, 0.74) 50%, rgba(8, 95, 78, 0.7) 100%)',
        backdropFilter: 'blur(24px) saturate(135%)',
        WebkitBackdropFilter: 'blur(24px) saturate(135%)',
        borderRadius: '20px',
        boxShadow: '0 4px 18px rgba(0, 0, 0, 0.2), inset 0 1px 0 rgba(255, 255, 255, 0.12)',
      }}>
        {/* Search — full width on every screen size */}
        <div className="relative">
          <svg
            className="w-5 h-5 absolute right-3 top-1/2 -translate-y-1/2"
            style={{ color: 'rgba(244, 255, 255, 0.7)' }}
            fill="none" stroke="currentColor" viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
          </svg>
          <input
            data-testid="archive-search-input"
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={`${t('programs.searchPlaceholder')} ${genre ? (lang === 'fa' ? genre.nameFa : genre.name) : t('programs.allPrograms')}...`}
            style={{
              /* Glass search box matching the theme */
              background: 'rgba(255, 255, 255, 0.12)',
              backdropFilter: 'blur(12px)',
              WebkitBackdropFilter: 'blur(12px)',
              border: '1px solid rgba(255, 255, 255, 0.3)',
              borderRadius: '12px',
              padding: '11px 36px 11px 16px',
              width: '100%',
              fontFamily: 'inherit',
              color: '#f0fdf4',
              outline: 'none',
              fontSize: '15px',
            }}
          />
        </div>

        {/* Actions row — view toggle + multi-select + Islamic filter */}
        <div className="flex items-center gap-2">
          <div
            className="flex items-center gap-1 rounded-xl p-1 flex-shrink-0"
            style={{
              background: 'rgba(255, 255, 255, 0.12)',
              backdropFilter: 'blur(12px)',
              WebkitBackdropFilter: 'blur(12px)',
              border: '1px solid rgba(255, 255, 255, 0.3)',
            }}
          >
            <button
              onClick={() => setView('grid')}
              className="p-2 rounded-lg transition-colors"
              style={view === 'grid' ? { background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)', color: 'white' } : { color: 'rgba(244, 255, 255, 0.7)' }}
              aria-label="نمایش شبکه‌ای"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2V6zM14 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2V6zM4 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2zM14 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2v-2z" />
              </svg>
            </button>
            <button
              onClick={() => setView('list')}
              className="p-2 rounded-lg transition-colors"
              style={view === 'list' ? { background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)', color: 'white' } : { color: 'rgba(244, 255, 255, 0.7)' }}
              aria-label="نمایش لیستی"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
          </div>

          {/* 🌍 Islamic-countries filter — toggles whether shows must mention an Islamic country */}
          <button
            onClick={() => setIslamicOnly(!islamicOnly)}
            className="px-3 py-2 rounded-xl text-sm font-medium transition-all flex-shrink-0"
            title="فقط برنامه‌های مرتبط با کشورهای اسلامی"
            style={islamicOnly ? {
              background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
              color: 'white',
              border: '1px solid rgba(255, 255, 255, 0.4)',
            } : {
              background: 'rgba(255, 255, 255, 0.12)',
              backdropFilter: 'blur(12px)',
              WebkitBackdropFilter: 'blur(12px)',
              color: 'rgba(255, 255, 255, 0.9)',
              border: '1px solid rgba(255, 255, 255, 0.35)',
            }}
          >
            🌍 اسلامی
          </button>

          {canEdit && (
            <button
              onClick={() => setSelectionMode(!selectionMode)}
              className="px-4 py-2 rounded-xl text-sm font-medium transition-all flex-1"
              style={selectionMode ? {
                background: 'rgba(13, 124, 74, 0.15)',
                border: '1px solid rgba(13, 124, 74, 0.3)',
                color: '#54D9C0',
              } : {
                background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
                border: '1px solid rgba(255, 255, 255, 0.35)',
                color: 'rgba(255, 255, 255, 0.9)',
              }}
            >
              {selectionMode ? `✓ ${t('common.ok')} (${selectedIds.length.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US')})` : t('programs.selectMultiple')}
            </button>
          )}
          {!canEdit && (
            <div
              className="px-4 py-2 rounded-xl text-sm font-medium flex-1 text-center"
              style={{
                background: 'rgba(107, 143, 122, 0.08)',
                color: 'rgba(244, 255, 255, 0.7)',
                border: '1px solid rgba(107, 143, 122, 0.2)',
              }}
              title="برای افزودن یا ویرایش برنامه‌ها با حساب مدیر یا ویراستار وارد شوید"
            >
              🔒 فقط مشاهده — برای افزودن یا ویرایش با حساب مدیر وارد شوید
            </div>
          )}
        </div>

        {/* Filters — two horizontally scrollable rows (no chaotic wrapping on mobile) */}
        <div className="space-y-2">
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
            <span className="text-sm flex-shrink-0" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>اندازه:</span>
            {[
              { key: 'all', label: 'همه' },
              { key: 'بزرگ/لوکس', label: 'بزرگ/لوکس' },
              { key: 'متوسط/استاندارد', label: 'متوسط' },
              { key: 'کوچک/اقتصادی', label: 'کوچک' },
            ].map(f => (
              <button
                key={f.key}
                onClick={() => setFilterSize(f.key)}
                className="px-3 py-1.5 rounded-lg text-sm font-medium flex-shrink-0"
                style={filterSize === f.key ? {
                  background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)', border: '1px solid rgba(255, 255, 255, 0.3)',
                  color: 'white',
                } : {
                  background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
                  color: 'rgba(255, 255, 255, 0.9)',
                }}
              >
                {f.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
            <span className="text-sm flex-shrink-0" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>سبک:</span>
            {[
              { key: 'all', label: 'همه' },
              { key: 'مدرن', label: 'مدرن' },
              { key: 'ترکیبی', label: 'ترکیبی' },
              { key: 'مینیمال', label: 'مینیمال' },
              { key: 'کلاسیک/سنتی', label: 'کلاسیک' },
            ].map(f => (
              <button
                key={f.key}
                onClick={() => setFilterStyle(f.key)}
                className="px-3 py-1.5 rounded-lg text-sm font-medium flex-shrink-0"
                style={filterStyle === f.key ? {
                  background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)', border: '1px solid rgba(255, 255, 255, 0.3)',
                  color: 'white',
                } : {
                  background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
                  color: 'rgba(255, 255, 255, 0.9)',
                }}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {selectionMode && selectedIds.length > 0 && (
          <div
            className="flex flex-wrap items-center gap-3 pt-3"
            style={{ borderTop: '1px solid rgba(13, 124, 74, 0.1)' }}
          >
            <span style={{ color: '#54D9C0' }} className="font-medium text-sm">
              {selectedIds.length.toLocaleString('fa-IR')} برنامه انتخاب شده
            </span>
            <button
              onClick={handleUploadSelected}
              className="px-4 py-2 rounded-xl text-sm font-bold"
              style={{ background: 'linear-gradient(135deg, #7c3aed 0%, #9333ea 100%)', color: '#fff', border: '1px solid rgba(255,255,255,0.3)', boxShadow: '0 4px 12px rgba(124, 58, 237, 0.4)' }}
            >
              📱 انتشار
            </button>
            <button
              onClick={handlePDF}
              className="px-4 py-2 rounded-xl text-sm font-bold"
              style={{ background: 'linear-gradient(135deg, #dc2626 0%, #ef4444 100%)', color: '#fff', border: '1px solid rgba(255,255,255,0.3)', boxShadow: '0 4px 12px rgba(220, 38, 38, 0.4)' }}
            >
              📄 PDF
            </button>
            <button
              onClick={handleExcel}
              className="px-4 py-2 rounded-xl text-sm font-bold"
              style={{ background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)', color: '#fff', border: '1px solid rgba(255,255,255,0.3)', boxShadow: '0 4px 12px rgba(0, 107, 80, 0.4)' }}
            >
              📊 Excel
            </button>
            <button
              onClick={() => { setSelectedIds([]); setSelectionMode(false); }}
              className="px-4 py-2 rounded-xl text-sm font-bold"
              style={{ background: 'rgba(255,255,255,0.12)', color: '#fff', border: '1px solid rgba(255,255,255,0.25)' }}
            >
              لغو
            </button>
          </div>
        )}
      </div>

      {/* Genre breadcrumb bar — elegant pill chips with color identity dots */}
      {genre && genres && genres.length > 0 && (
        <div className="mb-4">
          <div
            className="flex items-center gap-1.5 overflow-x-auto pb-2 pt-1"
            style={{
              scrollbarWidth: 'thin',
              scrollbarColor: 'rgba(255,255,255,0.3) transparent',
              WebkitOverflowScrolling: 'touch',
              scrollBehavior: 'smooth',
              scrollSnapType: 'x proximity',
              paddingBottom: '8px',
            }}
          >
            {genres.filter(g => g.id !== 'decor' && g.id !== 'psa' && g.id !== 'deepobs' && g.id !== 'ads').map(g => {
              const isActive = g.id === genre.id;
              const rgb = hexToRgb(g.color);
              return (
                <button
                  key={g.id}
                  onClick={() => onGenreSelect?.(g)}
                  className="group flex-shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold transition-all whitespace-nowrap"
                  style={isActive ? {
                    // Active: solid genre color with gradient + glow
                    background: `linear-gradient(135deg, ${g.color} 0%, rgba(${rgb}, 0.85) 100%)`,
                    color: '#ffffff',
                    border: `1px solid rgba(${rgb}, 0.6)`,
                    boxShadow: `0 4px 16px ${g.color}66, 0 0 0 2px rgba(${rgb}, 0.15), inset 0 1px 0 rgba(255,255,255,0.25)`,
                    scrollSnapAlign: 'center',
                  } : {
                    // Rest: dark frosted glass with a colored dot indicator
                    background: 'rgba(0, 0, 0, 0.35)',
                    color: 'rgba(255, 255, 255, 0.9)',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    backdropFilter: 'blur(12px) saturate(140%)',
                    WebkitBackdropFilter: 'blur(12px) saturate(140%)',
                    boxShadow: '0 2px 6px rgba(0, 0, 0, 0.2), inset 0 1px 0 rgba(255, 255, 255, 0.08)',
                    scrollSnapAlign: 'center',
                  }}
                  onMouseEnter={(e) => {
                    if (!isActive) {
                      // Hover: subtle color tint + glow, with the genre's own color bleeding through
                      e.currentTarget.style.background = `linear-gradient(135deg, rgba(${rgb}, 0.35) 0%, rgba(${rgb}, 0.15) 100%)`;
                      e.currentTarget.style.borderColor = `rgba(${rgb}, 0.5)`;
                      e.currentTarget.style.color = '#ffffff';
                      e.currentTarget.style.boxShadow = `0 4px 16px ${g.color}40, 0 0 0 2px rgba(${rgb}, 0.1)`;
                      e.currentTarget.style.transform = 'translateY(-1px)';
                      // Make the dot brighter on hover
                      const dot = e.currentTarget.querySelector('.genre-dot') as HTMLElement | null;
                      if (dot) {
                        dot.style.transform = 'scale(1.3)';
                        dot.style.boxShadow = `0 0 8px ${g.color}`;
                      }
                    }
                  }}
                  onMouseLeave={(e) => {
                    if (!isActive) {
                      e.currentTarget.style.background = 'rgba(0, 0, 0, 0.35)';
                      e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.12)';
                      e.currentTarget.style.color = 'rgba(255, 255, 255, 0.9)';
                      e.currentTarget.style.boxShadow = '0 2px 6px rgba(0, 0, 0, 0.2), inset 0 1px 0 rgba(255, 255, 255, 0.08)';
                      e.currentTarget.style.transform = 'translateY(0)';
                      const dot = e.currentTarget.querySelector('.genre-dot') as HTMLElement | null;
                      if (dot) {
                        dot.style.transform = 'scale(1)';
                        dot.style.boxShadow = 'none';
                      }
                    }
                  }}
                >
                  {/* Color identity dot — shows the genre's color at rest, glows on hover */}
                  <span
                    className="genre-dot inline-block rounded-full transition-all"
                    style={isActive ? {
                      width: '6px', height: '6px',
                      background: '#ffffff',
                      boxShadow: '0 0 6px rgba(255,255,255,0.8)',
                    } : {
                      width: '6px', height: '6px',
                      background: g.color,
                      boxShadow: `0 0 4px rgba(${rgb}, 0.5)`,
                    }}
                  />
                  {g.nameFa}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {filteredShows.length === 0 ? (
        <div className="text-center py-20" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
          <p>{t('programs.noResults')}</p>
        </div>
      ) : view === 'grid' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {filteredShows.slice(0, displayCount).map(s => (
            <ProgramCard
              key={s.num}
              show={s}
              genre={genre}
              selectionMode={selectionMode}
              selected={selectedIds.includes(s.num)}
              isUploaded={uploadedShows.includes(s.num)}
              isFavorite={favoriteNums.includes(s.num)}
              onToggleFavorite={() => onToggleFavorite?.(s)}
              onToggle={() => {
                if (selectedIds.includes(s.num)) setSelectedIds(selectedIds.filter(x => x !== s.num));
                else setSelectedIds([...selectedIds, s.num]);
              }}
              onClick={() => !selectionMode && onShowClick(s)}
            />
          ))}
        </div>
      ) : (
        <div className="space-y-2">
          {filteredShows.slice(0, displayCount).map(s => (
            <ProgramListRow
              key={s.num}
              show={s}
              genre={genre}
              selectionMode={selectionMode}
              selected={selectedIds.includes(s.num)}
              isUploaded={uploadedShows.includes(s.num)}
              isFavorite={favoriteNums.includes(s.num)}
              onToggleFavorite={() => onToggleFavorite?.(s)}
              onToggle={() => {
                if (selectedIds.includes(s.num)) setSelectedIds(selectedIds.filter(x => x !== s.num));
                else setSelectedIds([...selectedIds, s.num]);
              }}
              onClick={() => !selectionMode && onShowClick(s)}
            />
          ))}
        </div>
      )}

      {filteredShows.length > displayCount && (
        <div className="text-center mt-8">
          <button
            onClick={() => setDisplayCount(c => c + 60)}
            className="px-6 py-3 rounded-xl text-sm font-bold transition-all"
            style={{
              background: 'linear-gradient(135deg, #0d7c4a 0%, #0a6b40 100%)',
              color: '#ffffff',
              border: '1px solid rgba(255, 255, 255, 0.3)',
              boxShadow: '0 4px 14px rgba(13, 124, 74, 0.3)',
              cursor: 'pointer',
            }}
          >
            {lang === 'fa'
              ? `نمایش بیشتر (${(filteredShows.length - displayCount).toLocaleString('fa-IR')} برنامه باقی‌مانده)`
              : `Show more (${filteredShows.length - displayCount} remaining)`
            }
          </button>
          <p className="text-xs mt-2" style={{ color: 'rgba(244, 255, 255, 0.6)' }}>
            {lang === 'fa'
              ? `نمایش ${Math.min(displayCount, filteredShows.length).toLocaleString('fa-IR')} از ${filteredShows.length.toLocaleString('fa-IR')} برنامه`
              : `Showing ${Math.min(displayCount, filteredShows.length)} of ${filteredShows.length}`
            }
          </p>
        </div>
      )}
    </>
  );
}

function ProgramCard({ show, selectionMode, selected, isUploaded, isFavorite, onToggleFavorite, onToggle, onClick, genre }: {
  show: TalkShow;
  selectionMode: boolean;
  selected: boolean;
  isUploaded: boolean;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  onToggle: () => void;
  onClick: () => void;
  genre?: Genre | null;
}) {
  const thumb = getShowThumbnail(show, genre?.id === 'decor');
  // Section-specific tags derived from the genre (fallback to decor's style/size/viewers).
  const genreTags = renderGenreTags(show, genre);
  // User-defined tags on the show itself (purple badges).
  const userTags = show.tags && show.tags.length > 0 ? show.tags : [];
  return (
    <div
      onClick={selectionMode ? onToggle : onClick}
      className="premium-show-card"
      style={selected ? {
        border: '2px solid #10b981',
        boxShadow: '0 0 0 3px rgba(13, 124, 74, 0.3), 0 12px 40px rgba(0, 0, 0, 0.5)',
      } : undefined}
    >
      {/* Thumbnail — real image from PDF if available, otherwise gradient */}
      <div
        className="aspect-video relative overflow-hidden"
        style={{
          background: thumb.gradient,
          borderRadius: '16px 16px 0 0',
        }}
      >
        {thumb.image ? (
          <>
            <img
              src={thumb.image}
              alt={show.name}
              style={{ width: '100%', height: '100%', objectFit: 'cover' }}
              onError={(e) => {
                // Image failed to load (likely 404 from API) — fall back to the gradient placeholder.
                // Hide the <img> so the parent's background gradient shows through.
                (e.target as HTMLImageElement).style.display = 'none';
                // Also show the show name overlay so users still see what the program is.
                const parent = (e.target as HTMLImageElement).parentElement;
                if (parent) {
                  const overlay = parent.querySelector('.fallback-name-overlay') as HTMLElement | null;
                  if (overlay) overlay.style.display = 'flex';
                }
              }}
            />
            {/* Fallback overlay (hidden by default, shown if image fails to load) */}
            <div className="fallback-name-overlay absolute inset-0 items-center justify-center p-4" style={{ display: 'none' }}>
              <div className="text-center">
                <div
                  className="text-2xl font-black mb-1"
                  style={{ color: 'white', textShadow: '0 2px 8px rgba(0,0,0,0.5)', direction: 'rtl', textAlign: 'center' }}
                >
                  {show.name.length > 25 ? show.name.substring(0, 23) + '...' : show.name}
                </div>
                <div
                  className="text-xs font-medium px-2 py-0.5 rounded-full inline-block"
                  style={{ background: 'rgba(255,255,255,0.25)', color: 'white', backdropFilter: 'blur(8px)' }}
                >
                  {show.style}
                </div>
              </div>
            </div>
            {/* Dark gradient at bottom so the name is readable on the image */}
            <div className="absolute inset-x-0 bottom-0" style={{ background: 'linear-gradient(180deg, transparent 0%, rgba(0,0,0,0.8) 100%)', padding: '24px 12px 8px' }}>
              <div className="text-sm font-bold" style={{ color: 'white', textShadow: '0 1px 4px rgba(0,0,0,0.8)', direction: 'rtl', textAlign: 'right', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {show.name}
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="absolute inset-0" style={{ background: thumb.pattern }}></div>
            {show.materials && (
              <div
                className="absolute inset-0 opacity-20"
                style={{
                  backgroundImage: show.materials.includes('wood')
                    ? 'repeating-linear-gradient(90deg, transparent, transparent 4px, rgba(0,0,0,0.1) 4px, rgba(0,0,0,0.1) 5px)'
                    : show.materials.includes('glass')
                    ? 'linear-gradient(135deg, rgba(255,255,255,0.3) 0%, transparent 50%, rgba(255,255,255,0.2) 100%)'
                    : 'radial-gradient(circle at 50% 50%, rgba(255,255,255,0.1), transparent)',
                }}
              ></div>
            )}
            <div className="absolute inset-0 flex items-center justify-center p-4">
              <div className="text-center">
                <div
                  className="text-2xl font-black mb-1"
                  style={{ color: 'white', textShadow: '0 2px 8px rgba(0,0,0,0.5)', direction: 'rtl', textAlign: 'center' }}
                >
                  {show.name.length > 25 ? show.name.substring(0, 23) + '...' : show.name}
                </div>
                <div
                  className="text-xs font-medium px-2 py-0.5 rounded-full inline-block"
                  style={{ background: 'rgba(255,255,255,0.25)', color: 'white', backdropFilter: 'blur(8px)' }}
                >
                  {show.style}
                </div>
              </div>
            </div>
          </>
        )}

        {/* Multi-image badge — shows count when more than 1 image */}
        {((show.programImages?.length || 0) + (show.images?.length || 0)) > 1 && (
          <span
            className="absolute top-2 right-2 text-xs px-2 py-0.5 rounded-md backdrop-blur font-bold flex items-center gap-1"
            style={{ background: 'rgba(0, 0, 0, 0.75)', color: 'white' }}
          >
            🖼 {((show.programImages?.length || 0) + (show.images?.length || 0)).toLocaleString('fa-IR')}
          </span>
        )}

        {/* Video count badge — shows when show has video links */}
        {show.videos && show.videos.length > 0 && (
          <span
            className="absolute text-xs px-2 py-0.5 rounded-md backdrop-blur font-bold flex items-center gap-1"
            style={{
              background: 'rgba(220, 38, 38, 0.85)',
              color: 'white',
              top: ((show.programImages?.length || 0) + (show.images?.length || 0)) > 1 ? '36px' : '8px',
              right: '8px',
            }}
          >
            🎬 {show.videos.length.toLocaleString('fa-IR')}
          </span>
        )}

        {/* Uploaded badge */}
        {isUploaded && (
          <span
            className="absolute top-2 left-2 text-xs px-2 py-0.5 rounded-md backdrop-blur font-medium"
            style={{ background: 'rgba(124, 58, 237, 0.9)', color: 'white' }}
          >
            ☁ آپلود شده
          </span>
        )}

        {selectionMode && (
          <div
            className="absolute top-2 left-2 w-6 h-6 rounded-md border-2 flex items-center justify-center"
            style={selected ? {
              background: thumb.accent,
              borderColor: thumb.accent,
            } : {
              background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
              borderColor: `${thumb.accent}90`,
            }}
          >
            {selected && (
              <svg className="w-4 h-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
              </svg>
            )}
          </div>
        )}

        <div
          className="absolute bottom-2 right-2 text-xs px-2 py-0.5 rounded-md backdrop-blur font-medium"
          style={{ background: 'rgba(0, 0, 0, 0.75)', color: 'white' }}
        >
          {show.size}
        </div>
      </div>

      <div className="p-4">
        <div className="flex items-center gap-2 mb-2 flex-wrap">
          <span
            className="text-xs px-2 py-0.5 rounded-full font-medium"
            style={{ backgroundColor: 'rgba(13, 124, 74, 0.15)', color: '#54D9C0', border: '1px solid rgba(13, 124, 74, 0.3)' }}
          >
            {show.style}
          </span>
          {show.viewers === 'با تماشاگر' && (
            <span className="text-xs px-2 py-0.5 rounded-full font-medium" style={{ backgroundColor: 'rgba(13, 124, 74, 0.15)', color: '#54D9C0', border: '1px solid rgba(13, 124, 74, 0.3)' }}>
              👥 تماشاگر
            </span>
          )}
        </div>

        <h3 className="font-bold text-sm leading-snug mb-2 line-clamp-2" style={{ direction: 'rtl', textAlign: 'right', color: '#f0fdf4' }}>
          {show.name}
        </h3>

        <p className="text-xs line-clamp-2 mb-3" style={{ color: '#99f6e4' }}>
          {show.summary && show.summary !== '—' ? normalizePersianDisplay(show.summary) : cleanReportCategory(show.category)}
        </p>

        {/* Section-specific genre tags (emerald badges) */}
        {genreTags.length > 0 && (
          <div className="flex items-center gap-1 flex-wrap mb-2">
            {genreTags.map(t => (
              <span
                key={t.id}
                className="text-[10px] px-1.5 py-0.5 rounded-md font-medium"
                style={{ backgroundColor: 'rgba(13, 124, 74, 0.15)', color: '#54D9C0', border: '1px solid rgba(13, 124, 74, 0.3)' }}
              >
                {t.label}
              </span>
            ))}
          </div>
        )}

        {/* User-defined tags (purple badges) */}
        {userTags.length > 0 && (
          <div className="flex items-center gap-1 flex-wrap mb-2">
            {userTags.slice(0, 4).map((t, i) => (
              <span
                key={i}
                className="text-[10px] px-1.5 py-0.5 rounded-md font-medium"
                style={{ backgroundColor: 'rgba(124, 58, 237, 0.4)', color: '#c4b5fd', border: '1px solid rgba(168, 85, 247, 0.5)' }}
              >
                #{t}
              </span>
            ))}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 text-xs" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
          <span className="truncate" title={cleanReportCategory(show.category)}>
            {cleanReportCategory(show.category).substring(0, 18)}
          </span>
          <span className="font-bold" style={{ color: '#54D9C0' }}>#{show.num.toLocaleString('fa-IR')}</span>
        </div>
        {!selectionMode && <button type="button" onClick={(event) => { event.stopPropagation(); onToggleFavorite(); }} className="mt-3 w-full rounded-xl px-3 py-2 text-sm font-bold transition-all" style={{ background: isFavorite ? 'rgba(245,158,11,.2)' : 'rgba(16,185,129,.18)', color: isFavorite ? '#fde68a' : '#a7f3d0', border: `1px solid ${isFavorite ? 'rgba(251,191,36,.55)' : 'rgba(110,231,183,.5)'}`, minHeight: 42 }}>{isFavorite ? '★ ذخیره‌شده — حذف از فهرست' : '☆ ذخیره برای من'}</button>}
      </div>
    </div>
  );
}

function ProgramListRow({ show, selectionMode, selected, isUploaded, isFavorite, onToggleFavorite, onToggle, onClick, genre }: {
  show: TalkShow;
  selectionMode: boolean;
  selected: boolean;
  isUploaded: boolean;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  onToggle: () => void;
  onClick: () => void;
  genre?: Genre | null;
}) {
  const thumb = getShowThumbnail(show, genre?.id === 'decor');
  const genreTags = renderGenreTags(show, genre);
  const userTags = show.tags && show.tags.length > 0 ? show.tags : [];
  return (
    <div
      onClick={selectionMode ? onToggle : onClick}
      className="premium-show-card"
      style={{
        padding: '16px',
        display: 'flex',
        alignItems: 'center',
        gap: '16px',
        ...(selected ? {
          border: '2px solid #10b981',
          boxShadow: '0 0 0 3px rgba(13, 124, 74, 0.3), 0 8px 32px rgba(0, 0, 0, 0.4)',
        } : {}),
      }}
    >
      {selectionMode && (
        <div
          className="w-6 h-6 rounded-md border-2 flex items-center justify-center flex-shrink-0"
          style={selected ? {
            background: '#10b981',
            borderColor: '#10b981',
          } : {
            borderColor: 'rgba(13, 124, 74, 0.5)',
            background: 'rgba(255,255,255,0.05)',
          }}
        >
          {selected && (
            <svg className="w-4 h-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
            </svg>
          )}
        </div>
      )}

      <div
        className="w-14 h-14 rounded-xl flex-shrink-0 relative overflow-hidden"
        style={{ background: thumb.gradient }}
      >
        <div className="absolute inset-0" style={{ background: thumb.pattern }}></div>
        {thumb.image && (
          <img
            src={thumb.image}
            alt={show.name}
            loading="lazy"
            decoding="async"
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
            onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }}
          />
        )}
        <div className="absolute inset-0 flex items-center justify-center" style={{ display: thumb.image ? 'none' : 'flex' }}>
          <span className="text-lg font-black" style={{ color: 'white', textShadow: '0 1px 4px rgba(0,0,0,0.4)' }}>
            {show.name.charAt(0).toUpperCase()}
          </span>
        </div>
      </div>

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 mb-1 flex-wrap">
          <span
            className="text-xs px-2 py-0.5 rounded-full font-medium"
            style={{ backgroundColor: 'rgba(13, 124, 74, 0.15)', color: '#54D9C0', border: '1px solid rgba(13, 124, 74, 0.3)' }}
          >
            {show.style}
          </span>
          <span className="text-xs px-2 py-0.5 rounded-full" style={{ backgroundColor: 'rgba(13, 124, 74, 0.1)', color: '#54D9C0', border: '1px solid rgba(13, 124, 74, 0.25)' }}>
            {show.size}
          </span>
          {show.viewers === 'با تماشاگر' && (
            <span className="text-xs px-2 py-0.5 rounded-full" style={{ backgroundColor: 'rgba(13, 124, 74, 0.1)', color: '#54D9C0' }}>
              👥
            </span>
          )}
          {isUploaded && (
            <span className="text-xs px-2 py-0.5 rounded-full" style={{ backgroundColor: 'rgba(124, 58, 237, 0.3)', color: '#c4b5fd' }}>
              ☁
            </span>
          )}
        </div>
        <h3 className="font-bold text-sm mb-1 truncate" style={{ direction: 'rtl', textAlign: 'right', color: '#f0fdf4' }}>{show.name}</h3>
        <p className="text-xs truncate" style={{ color: '#99f6e4' }}>{show.summary && show.summary !== '—' ? normalizePersianDisplay(show.summary) : cleanReportCategory(show.category)}</p>
        {(genreTags.length > 0 || userTags.length > 0) && (
          <div className="flex items-center gap-1 flex-wrap mt-1.5">
            {genreTags.map(t => (
              <span
                key={t.id}
                className="text-[10px] px-1.5 py-0.5 rounded-md font-medium"
                style={{ backgroundColor: 'rgba(13, 124, 74, 0.15)', color: '#54D9C0', border: '1px solid rgba(13, 124, 74, 0.3)' }}
              >
                {t.label}
              </span>
            ))}
            {userTags.slice(0, 3).map((t, i) => (
              <span
                key={`u${i}`}
                className="text-[10px] px-1.5 py-0.5 rounded-md font-medium"
                style={{ backgroundColor: 'rgba(124, 58, 237, 0.4)', color: '#c4b5fd', border: '1px solid rgba(168, 85, 247, 0.5)' }}
              >
                #{t}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="text-center flex-shrink-0">
        {!selectionMode && <button type="button" onClick={(event) => { event.stopPropagation(); onToggleFavorite(); }} className="rounded-lg px-2.5 py-2 text-xs font-bold mb-2" style={{ background: isFavorite ? 'rgba(245,158,11,.2)' : 'rgba(16,185,129,.18)', color: isFavorite ? '#fde68a' : '#a7f3d0', border: `1px solid ${isFavorite ? 'rgba(251,191,36,.55)' : 'rgba(110,231,183,.5)'}` }}>{isFavorite ? '★ ذخیره' : '☆ ذخیره'}</button>}
        <div className="text-xs" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>شماره</div>
        <div className="font-bold text-sm" style={{ color: '#54D9C0' }}>#{show.num.toLocaleString('fa-IR')}</div>
      </div>
    </div>
  );
}

// ============================================
// SHOW DETAILS MODAL — with Persian description, links, publish, export
// ============================================
function ShowDetailsModal({ show, onClose, onEdit, onDelete, onPublish, onExport, isUploaded, canEdit, allShows = [], onSwapShow, isFavorite, onToggleFavorite }: {
  show: TalkShow;
  onClose: () => void;
  onEdit: (s: TalkShow) => void;
  onDelete: (num: number) => void;
  onPublish: (s: TalkShow) => void;
  onExport: (s: TalkShow, fmt: 'pdf' | 'excel') => void;
  isUploaded: boolean;
  canEdit: boolean;
  allShows?: TalkShow[];
  onSwapShow?: (s: TalkShow) => void;
  isFavorite: boolean;
  onToggleFavorite: (show: TalkShow) => void;
}) {
  const { t } = useLang();
  const thumb = getShowThumbnail(show);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Close on Escape — disabled while the delete-confirmation dialog is open
  // so the user must explicitly choose "بله" or "خیر".
  useEscapeKey(onClose, confirmDelete);
  // Related programs computed from the full list — capped at 6.
  const related = useMemo(
    () => allShows.length > 0 ? findRelated(show, allShows, 6) : [],
    [show, allShows]
  );
  // Detect Islamic-country mentions for the country badges.
  const countries = detectCountries(show);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-content animate-modal-enter" onClick={(e) => e.stopPropagation()}>
        {/* Header with thumbnail — real image if available */}
        <div
          className="relative overflow-hidden"
          style={{
            background: thumb.gradient,
            borderRadius: '24px 24px 0 0',
            minHeight: '200px',
          }}
        >
          {thumb.image && (
            <img
              src={thumb.image}
              alt={show.name}
              style={{
                width: '100%',
                height: '100%',
                objectFit: 'cover',
                position: 'absolute',
                top: 0,
                left: 0,
              }}
              onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
            />
          )}
          {!thumb.image && <div className="absolute inset-0" style={{ background: thumb.pattern }}></div>}
          <button
            onClick={onClose}
            className="absolute top-4 left-4 p-2.5 rounded-xl z-20"
            style={{ background: 'rgba(0,0,0,0.6)', color: 'white', backdropFilter: 'blur(8px)', border: '1px solid rgba(255,255,255,0.2)', cursor: 'pointer', minWidth: '40px', minHeight: '40px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
          <div className="relative z-10 text-white">
            <div className="flex items-center gap-2 mb-3 flex-wrap">
              <span
                className="text-xs px-2 py-1 rounded-full font-medium"
                style={{ background: 'rgba(255,255,255,0.25)', backdropFilter: 'blur(8px)' }}
              >
                {show.style}
              </span>
              <span
                className="text-xs px-2 py-1 rounded-full font-medium"
                style={{ background: 'rgba(255,255,255,0.25)', backdropFilter: 'blur(8px)' }}
              >
                {show.size}
              </span>
              {show.viewers === 'با تماشاگر' && (
                <span className="text-xs px-2 py-1 rounded-full font-medium" style={{ background: 'rgba(255,255,255,0.25)', backdropFilter: 'blur(8px)' }}>
                  👥 با تماشاگر
                </span>
              )}
            </div>
            <h2 className="text-2xl font-bold mb-2" style={{ direction: 'ltr', textAlign: 'right', textShadow: '0 2px 8px rgba(0,0,0,0.4)' }}>
              {show.name}
            </h2>
            <p className="text-sm opacity-90">برنامهٔ شمارهٔ {show.num.toLocaleString('fa-IR')}</p>
          </div>
        </div>

        {/* Content */}
        <div className="p-6">
          {/* Image gallery — all images, not just the cover */}
          {show.programImages && show.programImages.length > 0 && (
            <ShowImageGallery images={show.programImages} showName={show.name} title="تصاویر معرفی برنامه" />
          )}
          {show.images && show.images.length > 0 && (
            <ShowImageGallery images={show.images} showName={show.name} title="تصاویر دکور و استودیو" />
          )}

          {((show.keyCredits?.cast?.length || 0) + (show.keyCredits?.hosts?.length || 0) > 0) && (
            <section className="mb-6 p-4 rounded-xl" style={{ background: 'rgba(16,185,129,0.07)', border: '1px solid rgba(16,185,129,0.2)' }}>
              <h4 className="font-bold mb-3" style={{ color: '#f0fdf4' }}>چهره‌های اصلی برنامه</h4>
              {show.keyCredits?.hosts?.length ? <DetailField label="مجری یا مجریان" value={show.keyCredits.hosts.join('، ')} /> : null}
              {show.keyCredits?.cast?.length ? <DetailField label="بازیگران و شرکت‌کنندگان اصلی" value={show.keyCredits.cast.join('، ')} /> : null}
            </section>
          )}
          <div className="mb-6 p-4 rounded-xl" style={{ background: `${thumb.accent}10`, border: `1px solid ${thumb.accent}25` }}>
            <h4 className="font-bold mb-2" style={{ color: '#f0fdf4' }}>دربارهٔ برنامه</h4>
            <p dir="rtl" style={{ color: 'rgba(255, 255, 255, 0.9)', lineHeight: 1.9, whiteSpace: 'pre-wrap', textAlign: 'right', overflowWrap: 'anywhere' }}>{normalizePersianDisplay(show.descriptionFa || '')}</p>
          </div>

          <section className="mb-6 p-4 rounded-xl" style={{ background: 'rgba(16, 185, 129, 0.08)', border: '1px solid rgba(16, 185, 129, 0.24)' }}>
            <h4 className="font-bold mb-2" style={{ color: '#f0fdf4' }}>ظرفیت بهره‌برداری</h4>
            {show.operationalCapacity?.trim() ? (
              <p style={{ color: 'rgba(255, 255, 255, 0.9)', lineHeight: 1.9, whiteSpace: 'pre-wrap' }}>{normalizePersianDisplay(show.operationalCapacity || '')}</p>
            ) : (
              <p className="text-sm" style={{ color: 'rgba(244, 255, 255, 0.62)' }}>این بخش هنوز توسط مدیر تکمیل نشده است.</p>
            )}
          </section>

          {/* Video links gallery */}
          {show.videos && show.videos.length > 0 && (
            <div className="mb-6">
              <h4 className="font-bold mb-3" style={{ color: '#f0fdf4' }}>
                🎬 ویدیوهای برنامه
                <span className="text-xs font-normal mr-2" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
                  ({show.videos.length.toLocaleString('fa-IR')} ویدیو)
                </span>
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {show.videos.map((url, idx) => {
                  const platform = getVideoPlatformInfo(url);
                  const thumbUrl = getYoutubeThumbnail(url);
                  const playableMp4 = /^data:video\/mp4;base64,/i.test(url)
                    || /^\/api\/media\/[0-9a-f-]{36}$/i.test(url)
                    || (() => {
                      try {
                        const parsed = new URL(url);
                        return parsed.protocol === 'https:' && !parsed.username && !parsed.password && /\.mp4$/i.test(parsed.pathname);
                      } catch {
                        return false;
                      }
                    })();
                  if (playableMp4) {
                    return (
                      <div
                        key={idx}
                        className="p-3 rounded-xl space-y-2"
                        style={{
                          background: 'rgba(255, 255, 255, 0.12)',
                          backdropFilter: 'blur(12px)',
                          WebkitBackdropFilter: 'blur(12px)',
                          border: `1px solid ${platform.color}30`,
                        }}
                      >
                        <video
                          data-testid="saved-program-video"
                          src={resolveMediaReference(url)}
                          controls
                          playsInline
                          preload="metadata"
                          style={{ width: '100%', height: 'auto', maxHeight: 360, aspectRatio: '16/9', borderRadius: 10, background: '#000', objectFit: 'cover', display: 'block' }}
                          onError={(event) => {
                            const video = event.currentTarget;
                            console.error('[show-video] playback failed', {
                              code: video.error?.code || 0,
                              networkState: video.networkState,
                              readyState: video.readyState,
                            });
                          }}
                        />
                        <div className="text-xs" style={{ color: 'rgba(255,255,255,.82)' }}>
                          {platform.icon} ویدئوی ذخیره‌شدهٔ برنامه
                        </div>
                      </div>
                    );
                  }
                  return (
                    <a
                      key={idx}
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-3 p-3 rounded-xl transition-all"
                      style={{
                        background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
                        border: `1px solid ${platform.color}30`,
                        textDecoration: 'none',
                      }}
                    >
                      <div
                        className="w-20 h-14 rounded-lg flex items-center justify-center flex-shrink-0 overflow-hidden relative"
                        style={{ background: thumbUrl ? '#000' : `${platform.color}20` }}
                      >
                        {thumbUrl ? (
                          <img src={thumbUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
                        ) : (
                          <span className="text-2xl">{platform.icon}</span>
                        )}
                        <div
                          className="absolute inset-0 flex items-center justify-center"
                          style={{ background: 'rgba(0,0,0,0.3)' }}
                        >
                          <svg className="w-6 h-6 text-white" fill="currentColor" viewBox="0 0 24 24">
                            <path d="M8 5v14l11-7z" />
                          </svg>
                        </div>
                      </div>
                      <div className="flex-1 min-w-0">
                        <span
                          className="inline-block text-xs px-2 py-0.5 rounded-md font-bold mb-1"
                          style={{ background: `${platform.color}20`, color: platform.color }}
                        >
                          {platform.icon} {platform.name}
                        </span>
                        <div
                          className="text-xs truncate"
                          style={{ color: 'rgba(255, 255, 255, 0.9)', direction: 'ltr', textAlign: 'left' }}
                          title={url}
                        >
                          {url}
                        </div>
                      </div>
                    </a>
                  );
                })}
              </div>
            </div>
          )}

          {/* Access links */}
          <div className="mb-6">
            <h4 className="font-bold mb-3" style={{ color: '#f0fdf4' }}>دسترسی مستقیم</h4>
            <div className="flex flex-wrap gap-2">
              <a
                href={show.youtube}
                target="_blank"
                rel="noopener noreferrer"
                className="px-4 py-2 rounded-xl text-sm font-medium transition-all"
                style={{ background: 'rgba(220, 38, 38, 0.15)', color: '#dc2626', border: '1px solid rgba(220, 38, 38, 0.3)', textDecoration: 'none' }}
              >
                ▶ تماشا در یوتیوب
              </a>
              <a
                href={show.imdb}
                target="_blank"
                rel="noopener noreferrer"
                className="px-4 py-2 rounded-xl text-sm font-medium transition-all"
                style={{ background: 'rgba(245, 158, 11, 0.15)', color: '#d97706', border: '1px solid rgba(245, 158, 11, 0.3)', textDecoration: 'none' }}
              >
                🎬 صفحهٔ IMDb
              </a>
              <a
                href={show.wikipedia}
                target="_blank"
                rel="noopener noreferrer"
                className="px-4 py-2 rounded-xl text-sm font-medium transition-all"
                style={{ background: 'rgba(37, 99, 235, 0.15)', color: '#2563eb', border: '1px solid rgba(37, 99, 235, 0.3)', textDecoration: 'none' }}
              >
                📖 ویکی‌پدیا
              </a>
            </div>
          </div>

          {/* Action buttons */}
          <div className="flex flex-wrap gap-2 mb-6">
            <button
              type="button"
              onClick={() => onToggleFavorite(show)}
              className="px-4 py-2 rounded-xl text-sm font-bold"
              style={{ background: isFavorite ? 'rgba(245,158,11,0.16)' : 'rgba(16,185,129,0.14)', color: isFavorite ? '#fcd34d' : '#a7f3d0', border: `1px solid ${isFavorite ? 'rgba(245,158,11,0.35)' : 'rgba(110,231,183,0.3)'}` }}
            >
              {isFavorite ? '★ حذف از ذخیره‌شده‌ها' : '☆ ذخیره برای من'}
            </button>
            <button
              onClick={() => onPublish(show)}
              className="px-4 py-2 rounded-xl text-sm font-medium"
              style={{ background: 'linear-gradient(135deg, #7c3aed 0%, #5b21b6 100%)', color: 'white' }}
            >
              📱 انتشار در شبکه‌های اجتماعی
            </button>
            {canEdit && (
              <button
                onClick={() => onEdit(show)}
                className="px-4 py-2 rounded-xl text-sm font-medium"
                style={{ background: 'rgba(13, 124, 74, 0.15)', color: '#54D9C0', border: '1px solid rgba(13, 124, 74, 0.3)' }}
              >
                ✏ ویرایش
              </button>
            )}
            <button
              onClick={() => onExport(show, 'pdf')}
              className="px-4 py-2 rounded-xl text-sm font-medium"
              style={{ background: 'rgba(220, 38, 38, 0.15)', color: '#dc2626', border: '1px solid rgba(220, 38, 38, 0.3)' }}
            >
              📄 گزارش PDF
            </button>
            <button
              onClick={() => onExport(show, 'excel')}
              className="px-4 py-2 rounded-xl text-sm font-medium"
              style={{ background: 'rgba(13, 124, 74, 0.15)', color: '#54D9C0', border: '1px solid rgba(13, 124, 74, 0.3)' }}
            >
              📊 گزارش Excel
            </button>
            {canEdit && (
              <button
                onClick={() => setConfirmDelete(true)}
                className="px-4 py-2 rounded-xl text-sm font-medium"
                style={{ background: 'rgba(220, 38, 38, 0.12)', color: '#dc2626', border: '1px solid rgba(220, 38, 38, 0.3)' }}
              >
                🗑 حذف برنامه
              </button>
            )}
          </div>

          {/* Delete confirmation */}
          {confirmDelete && (
            <div
              className="mb-4 p-4 rounded-xl flex items-center justify-between gap-3"
              style={{ background: 'rgba(220, 38, 38, 0.08)', border: '1px solid rgba(220, 38, 38, 0.25)' }}
            >
              <span className="text-sm font-medium" style={{ color: '#dc2626' }}>
                این برنامه حذف شود؟ (قابل بازگشت نیست)
              </span>
              <div className="flex gap-2 flex-shrink-0">
                <button
                  onClick={() => setConfirmDelete(false)}
                  className="px-3 py-1.5 rounded-lg text-sm font-medium"
                  style={{ background: 'rgba(107, 143, 122, 0.15)', color: 'rgba(255, 255, 255, 0.9)', border: '1px solid rgba(107, 143, 122, 0.3)' }}
                >
                  انصراف
                </button>
                <button
                  onClick={() => { onDelete(show.num); onClose(); }}
                  className="px-3 py-1.5 rounded-lg text-sm font-bold"
                  style={{ background: 'linear-gradient(135deg, #dc2626 0%, #991b1b 100%)', color: 'white' }}
                >
                  بله، حذف کن
                </button>
              </div>
            </div>
          )}

          {/* Decor details */}
          <div>
            <h4 className="font-bold mb-3" style={{ color: '#f0fdf4' }}>مشخصات دکور و صحنه</h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <DetailField label="ساختار برنامه" value={show.format || ''} />
              <DetailField label="موضوع‌ها" value={(show.topicTags || []).join('، ')} />
              <DetailField label="دسته‌بندی" value={cleanReportCategory(show.category)} />
              <DetailField label="اندازهٔ استودیو" value={show.size} />
              <DetailField label="وضعیت حضور تماشاگر" value={show.viewers} />
              <DetailField label="نوع فضای اجرا" value={show.spaceType || ''} />
              <DetailField label="سبک دکور" value={show.style} />
              <DetailField label="حال‌وهوای بصری و رنگ غالب" value={show.colorMood || ''} />
              <DetailField label="نورپردازی" value={show.lighting} />
              <DetailField label="جلوه‌های صحنه" value={show.effects} />
              <DetailField label="خلاصه دکور" value={show.decorSummary || ''} />
              <DetailField label="توضیحات تفصیلی دکور" value={show.decorDescription || ''} />
            </div>
          </div>

          {/* Decor summary */}
          {show.summary && show.summary !== '—' && (
            <div className="mt-6 p-4 rounded-xl" style={{ background: `${thumb.accent}10`, border: `1px solid ${thumb.accent}25` }}>
              <h4 className="font-bold mb-2" style={{ color: '#f0fdf4' }}>خلاصه محتوایی برنامه</h4>
              <p dir="rtl" style={{ color: 'rgba(255, 255, 255, 0.9)', lineHeight: 1.9, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', textAlign: 'right' }}>{normalizePersianDisplay(show.summary || '')}</p>
            </div>
          )}

          {show.decorSummary?.trim() && (
            <div className="mt-4 p-4 rounded-xl" style={{ background: `${thumb.accent}08`, border: `1px solid ${thumb.accent}20` }}>
              <h4 className="font-bold mb-2" style={{ color: '#f0fdf4' }}>خلاصه دکور</h4>
              <p dir="rtl" style={{ color: 'rgba(255,255,255,0.9)', lineHeight: 1.9, whiteSpace: 'pre-wrap' }}>{normalizePersianDisplay(show.decorSummary)}</p>
            </div>
          )}

          {/* Tags section — user-defined tags + detected Islamic countries */}
          {((show.tags && show.tags.length > 0) || countries.length > 0 || show.country) && (
            <div className="mt-6 p-4 rounded-xl" style={{ background: 'rgba(124, 58, 237, 0.06)', border: '1px solid rgba(124, 58, 237, 0.2)' }}>
              <h4 className="font-bold mb-3" style={{ color: '#f0fdf4' }}>🏷 برچسب‌ها</h4>
              {show.tags && show.tags.length > 0 && (
                <div className="flex items-center gap-2 flex-wrap mb-2">
                  {show.tags.map((t, i) => (
                    <span
                      key={i}
                      className="text-xs px-2 py-1 rounded-md font-medium"
                      style={{ background: 'rgba(124, 58, 237, 0.18)', color: '#6d28d9', border: '1px solid rgba(124, 58, 237, 0.3)' }}
                    >
                      #{t}
                    </span>
                  ))}
                </div>
              )}
              {countries.length > 0 && (
                <div className="flex items-center gap-2 flex-wrap mb-2">
                  <span className="text-xs font-bold" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>🌍 کشورهای شناسایی‌شده:</span>
                  {countries.map((c, i) => (
                    <span
                      key={i}
                      className="text-xs px-2 py-1 rounded-md font-medium"
                      style={{ background: 'rgba(13, 124, 74, 0.15)', color: '#54D9C0', border: '1px solid rgba(13, 124, 74, 0.3)' }}
                    >
                      {c}
                    </span>
                  ))}
                </div>
              )}
              {show.country && (
                <div className="text-xs" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
                  کشور مبدا (وارد شده): <strong style={{ color: '#f0fdf4' }}>{show.country}</strong>
                </div>
              )}
            </div>
          )}

          {/* 🔗 Related programs — computed from allShows via findRelated */}
          {related.length > 0 && (
            <div className="mt-6" style={{ overflow: 'visible' }}>
              <h4 className="font-bold mb-3" style={{ color: '#f0fdf4' }}>🔗 برنامه‌های مرتبط</h4>
              <div className="flex items-center gap-3 overflow-x-auto pb-3" style={{ scrollbarWidth: 'thin', WebkitOverflowScrolling: 'touch' }}>
                {related.map(r => {
                  const rThumb = getShowThumbnail(r);
                  const rDark = adjustColor(rThumb.accent, -40);
                  return (
                    <button
                      key={r.num}
                      onClick={() => { if (onSwapShow) onSwapShow(r); setConfirmDelete(false); }}
                      className="flex-shrink-0 rounded-xl overflow-hidden text-right transition-all"
                      style={{
                        width: '180px',
                        background: `linear-gradient(135deg, ${rThumb.accent} 0%, ${rDark} 100%)`,
                        border: '1px solid rgba(255,255,255,0.3)',
                        boxShadow: `0 6px 18px ${rThumb.accent}40`,
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.transform = 'translateY(-2px)'; }}
                      onMouseLeave={(e) => { e.currentTarget.style.transform = 'translateY(0)'; }}
                    >
                      <div className="aspect-video relative overflow-hidden">
                        {rThumb.image ? (
                          <img src={rThumb.image} alt={r.name} style={{ width: '100%', height: '100%', objectFit: 'cover' }} onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
                        ) : (
                          <div className="absolute inset-0" style={{ background: rThumb.gradient }}></div>
                        )}
                      </div>
                      <div className="p-2">
                        <div className="text-xs font-bold text-white truncate" style={{ direction: 'ltr', textAlign: 'right', textShadow: '0 1px 3px rgba(0,0,0,0.3)' }}>{r.name}</div>
                        <div className="text-[10px] mt-1" style={{ color: 'rgba(255,255,255,0.75)' }}>{cleanReportCategory(r.category).substring(0, 18)}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function DetailField({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs font-bold mb-1" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>{label}</div>
      <div className="text-sm" style={{ color: '#f0fdf4' }}>{value ? normalizePersianDisplay(value) : '—'}</div>
    </div>
  );
}

// ============================================
// ADD/EDIT VIEW
// ============================================
function AddEditView({ talkShows, onSave, editingShow, setEditingShow, onDone, showToast, presetCategory, presetGenre, genres = GENRES, canManageCapacity = false, canApproveInternalDecor = false }: {
  talkShows: TalkShow[];
  onSave: (show: TalkShow, isEdit: boolean) => Promise<void> | void;
  editingShow: TalkShow | null;
  setEditingShow: (s: TalkShow | null) => void;
  onDone: () => void;
  showToast: (msg: string) => void;
  presetCategory?: string;
  presetGenre?: Genre | null;
  genres?: Genre[];
  canManageCapacity?: boolean;
  canApproveInternalDecor?: boolean;
}) {
  const { t } = useLang();
  const [form, setForm] = useState<Partial<TalkShow>>(
    editingShow
      ? { ...editingShow, decorIncluded: typeof editingShow.decorIncluded === 'boolean' ? editingShow.decorIncluded : hasDecor(editingShow) }
      : {
      num: Math.max(0, ...talkShows.map(s => s.num)) + 1,
      name: '',
      category: presetCategory || '',
      source: '',
      size: '',
      viewers: '',
      spaceType: '',
      style: '',
      colorMood: '',
      effects: 'ترکیبی',
      layout: '',
      elements: '',
      materials: '',
      colors: '',
      lighting: '',
      summary: '',
      decorSummary: '',
      decorDescription: '',
      decorSources: [],
      descriptionFa: '',
      operationalCapacity: '',
      releaseYear: '',
      runtime: '',
      broadcastStatus: '',
      keyCredits: { cast: [], directors: [], hosts: [] },
      programAnalysis: '',
      youtube: '',
      imdb: '',
      wikipedia: '',
      country: '',
      format: '',
      decorIncluded: presetGenre?.id === 'decor',
      tags: [],
      topicTags: [],
      purposeTags: [],
      featureTags: [],
    }
  );

  // Keep the form tied to the selected record even when the editor is reused
  // without a full route remount. Legacy rows derive their initial decor state
  // once; an explicit false/true value is always preserved.
  useEffect(() => {
    if (!editingShow) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- synchronize the form when the selected edit record changes.
    setForm({
      ...editingShow,
      decorIncluded: typeof editingShow.decorIncluded === 'boolean'
        ? editingShow.decorIncluded
        : hasDecor(editingShow),
    });
  }, [editingShow]);

  const [showRevisions, setShowRevisions] = useState<Array<{ id: number; username: string; createdAt: number; changedFields: string[]; before: Record<string, any>; after: Record<string, any> }>>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [restoringField, setRestoringField] = useState('');
  const loadShowRevisions = async () => {
    if (!editingShow?.num) return;
    setHistoryLoading(true);
    try {
      const result = await api.getShowHistory(editingShow.num);
      setShowRevisions(result.revisions || []);
    } catch (error: any) {
      showToast(error?.message || 'دریافت تاریخچه تغییرات ناموفق بود');
    } finally {
      setHistoryLoading(false);
    }
  };
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load revisions when the edited record changes.
    if (editingShow?.num) void loadShowRevisions();
    else setShowRevisions([]);
  }, [editingShow?.num]);

  const handleRestoreField = async (revisionId: number, field: string) => {
    if (!editingShow?.num || !window.confirm('فقط همین فیلد به مقدار قبلی برگردد؟')) return;
    setRestoringField(field);
    try {
      const result = await api.restoreShowField(editingShow.num, revisionId, field);
      setForm(current => ({ ...current, ...result.show }));
      setEditingShow({ ...editingShow, ...result.show });
      await loadShowRevisions();
      showToast('مقدار قبلی فیلد با موفقیت بازگردانی شد');
    } catch (error: any) {
      showToast(error?.message || 'بازگردانی مقدار قبلی ناموفق بود');
    } finally {
      setRestoringField('');
    }
  };

  const historyFieldLabels: Record<string, string> = {
    name: 'نام برنامه', category: 'دسته‌بندی', source: 'شبکه پخش', format: 'ساختار برنامه',
    topicTags: 'موضوع‌ها',
    size: 'اندازهٔ استودیو', viewers: 'وضعیت حضور تماشاگر', spaceType: 'نوع فضای اجرا',
    style: 'سبک دکور', colorMood: 'حال‌وهوای بصری و رنگ غالب', effects: 'جلوه‌های صحنه',
    lighting: 'نورپردازی', decorSummary: 'خلاصه دکور', decorDescription: 'توضیحات تفصیلی دکور', summary: 'خلاصه محتوایی برنامه',
    descriptionFa: 'توضیحات فارسی', operationalCapacity: 'ظرفیت بهره‌برداری', youtube: 'یوتیوب',
    imdb: 'IMDb', wikipedia: 'ویکی‌پدیا', socialPost: 'متن انتشار', images: 'تصاویر',
    programImages: 'تصاویر برنامه', videos: 'ویدئوها', tags: 'برچسب‌ها', isFilm: 'نوع اثر',
    country: 'کشور', decorIncluded: 'دارای دکور',
  };
  const completenessFields: Array<[keyof TalkShow, string]> = [
    ['name', 'نام برنامه'], ['category', 'دسته‌بندی'], ['summary', 'خلاصه محتوایی برنامه'], ['decorSummary', 'خلاصه دکور'], ['decorDescription', 'توضیحات تفصیلی دکور'], ['descriptionFa', 'درباره برنامه'],
    ['size', 'اندازهٔ استودیو'], ['viewers', 'وضعیت حضور تماشاگر'], ['spaceType', 'نوع فضای اجرا'], ['style', 'سبک دکور'], ['colorMood', 'حال‌وهوای بصری و رنگ غالب'], ['lighting', 'نورپردازی'], ['effects', 'جلوه‌های صحنه'], ['source', 'منبع اطلاعات'],
  ];
  const missingCompletenessFields = completenessFields.filter(([key]) => !String(form[key] ?? '').trim());
  const completenessPercent = Math.round(((completenessFields.length - missingCompletenessFields.length) / completenessFields.length) * 100);

  const [fetchUrl, setFetchUrl] = useState('');
  const [fetching, setFetching] = useState(false);
  const [specialistDecorLoading, setSpecialistDecorLoading] = useState(false);
  const [specialistDecorResult, setSpecialistDecorResult] = useState<{ source: string; title: string; url: string; excerpt: string; images: Array<{ url: string; sourceUrl: string; description: string; source?: string }>; reviewRequired?: boolean; providerStatus?: string; alternatives?: Array<{ source: string; title: string; url: string; excerpt?: string; provider?: string; reviewRequired?: boolean }>; reviewCandidates?: Array<{ source: string; title: string; url: string; excerpt?: string; provider?: string; reason: string }> } | null>(null);
  const [decorTextProvider, setDecorTextProvider] = useState<'tavily' | 'serper' | 'firecrawl'>('tavily');
  const [decorTextManualQuery, setDecorTextManualQuery] = useState('');
  const [decorTextLoading, setDecorTextLoading] = useState(false);
  const [decorTextStatus, setDecorTextStatus] = useState('');
  const [decorTextSuggestions, setDecorTextSuggestions] = useState<Array<{ title: string; translatedTitle?: string; url: string; excerpt: string; originalExcerpt?: string; translationStatus?: string; sourceType?: string; provider?: string; seasonLabel?: string }>>([]);
  const [decorTextSearchProgramme, setDecorTextSearchProgramme] = useState('');
  const [decorTextReviewCandidates, setDecorTextReviewCandidates] = useState<Array<{ title: string; translatedTitle?: string; url: string; domain?: string; snippet: string; reason: string; status?: string; provider?: string; cachedAt?: number; decision?: 'approved_for_recheck' | 'rejected' }>>([]);
  const [expandedDecorReviewUrl, setExpandedDecorReviewUrl] = useState('');
  const [decorCandidatePreviews, setDecorCandidatePreviews] = useState<Record<string, string>>({});
  const [decorCandidatePreviewKinds, setDecorCandidatePreviewKinds] = useState<Record<string, 'translated_full_text' | 'search_excerpt' | 'stale_cached_extraction'>>({});
  const [decorCandidateLoadingUrl, setDecorCandidateLoadingUrl] = useState('');
  const [decorTextOptimizationLoading, setDecorTextOptimizationLoading] = useState(false);
  const [decorTextOptimizationPreview, setDecorTextOptimizationPreview] = useState<{
    model: string; originalDecorDescription: string; originalDecorSummary: string;
    decorDescription: string; decorSummary: string; usedSourceUrls: string[];
    changes: string[]; warnings: string[];
  } | null>(null);
  const [translating, setTranslating] = useState(false);
  const [translatePreview, setTranslatePreview] = useState<Record<string, string> | null>(null);
  const [programAnalysisLoading, setProgramAnalysisLoading] = useState(false);
  const [qwenDecorLoading, setQwenDecorLoading] = useState(false);
  const [programTextOptimizationLoading, setProgramTextOptimizationLoading] = useState(false);
  const [programTextOptimizationPreview, setProgramTextOptimizationPreview] = useState<{
    model: string;
    originalDescription: string;
    originalSummary: string;
    descriptionFa: string;
    summary: string;
    changes: string[];
    warnings: string[];
  } | null>(null);
  const [programAnalysisPreview, setProgramAnalysisPreview] = useState<{
    providerLabel: string;
    modelLabel: string;
    usageLabel: string;
    overview: string;
    identityAssessment: string;
    formatAssessment: string;
    coherenceAssessment: string;
    productionAssessment: string;
    recommendations: string[];
    fieldReviews: Array<{ field: string; label: string; analysis: string; strengths: string[]; issues: string[]; confidence: string; suggestion: string }>;
    proposedFields: Array<{ field: string; label: string; proposedValue: string; rationale: string; evidence: string; sourceUrls: string[]; imageNumbers?: number[]; confidence: string }>;
    suggestions: Record<string, string>;
    warnings: string[];
    note: string;
    sources: Array<{ title: string; url: string; sourceType?: string; seasonLabel?: string }>;
    fullText: string;
  } | null>(null);
  const [programAnalysisNotice, setProgramAnalysisNotice] = useState('');

  const [assistantSourceInfo, setAssistantSourceInfo] = useState<Record<string, unknown> | null>(null);
  const [discoveredDecorCandidates, setDiscoveredDecorCandidates] = useState<{ scope: string; items: Array<{ url: string; sourceUrl?: string; description?: string; licenseStatus?: 'reusable' | 'unknown'; license?: string; licenseUrl?: string; creator?: string; date?: string; verificationStatus?: string; verificationReason?: string }> } | null>(null);
  const [selectedProgramProposalFields, setSelectedProgramProposalFields] = useState<string[]>([]);


  // Translate text fields to Persian via the /api/translate endpoint.
  // The endpoint is server-side only (the SDK key never reaches the client).
  // We show a PREVIEW first — the user can review, edit, or discard before
  // the translation is applied to the form.
  const handleTranslate = async () => {
    setTranslating(true);
    setTranslatePreview(null);
    try {
      // Send ONLY translatable text. The full form also contains image/video
      // data URLs (often several megabytes), which must never be posted to the
      // 100 KB translation endpoint.
      const translationKeys = [
        'summary', 'descriptionFa', 'elements', 'materials', 'colors',
        'lighting', 'layout', 'style', 'effects', 'viewers', 'size',
        'spaceType', 'colorMood', 'decorSummary', 'decorDescription',
        'operationalCapacity',
      ] as const;
      const translationFields: Record<string, string> = {};
      for (const key of translationKeys) {
        const value = form[key];
        if (typeof value === 'string' && value.trim()) {
          translationFields[key] = value;
        }
      }
      if (Object.keys(translationFields).length === 0) {
        showToast('متن قابل ترجمه‌ای وارد نشده است.');
        return;
      }
      const payloadBytes = new TextEncoder().encode(JSON.stringify({ fields: translationFields })).length;
      if (payloadBytes > 900 * 1024) {
        showToast('حجم درخواست ترجمه بیش از حد است (حداکثر ۹۰۰ کیلوبایت).');
        return;
      }
      // Keep authentication, edit permission and the persistent per-user quota
      // on our own server, but make the actual free Google GTX request from the
      // user's browser to avoid Cloudflare's shared egress-IP 429 limit.
      const authRoute = usesCentralApi() ? getCentralApiUrl('translate') : '/api/translate';
      const authorization = await fetchWithSessionRecovery(authRoute, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ authorizeOnly: true }),
      });
      if (await confirmSessionExpiry(authorization)) return;
      const authorizationData = await authorization.json().catch(() => ({}));
      if (!authorization.ok || !authorizationData.authorized) {
        showToast(`خطای دسترسی به ترجمه: ${authorizationData.error || `کد ${authorization.status}`}`);
        return;
      }

      const pipeline = await translateFieldsWithFallback(
        translationFields,
        async () => null,
        async () => null,
        translateWithGoogleFromBrowser,
      );
      const data = {
        translations: pipeline.translations,
        warnings: pipeline.warnings,
        serviceError: pipeline.serviceError,
      };
      if (data.translations) {
        // Only show fields that actually changed (different from original).
        const changed: Record<string, string> = {};
        for (const [k, v] of Object.entries(data.translations as Record<string,string>)) {
          if (v !== (form as Record<string, unknown>)[k]) changed[k] = v;
        }
        if (Object.keys(changed).length === 0) {
          // Distinguish a genuine "already Persian" result from a failed
          // translation service: when the backend flags serviceError (or the
          // per-field warnings say the service did not answer), say so —
          // never claim the text was already Persian.
          if (data.serviceError || (Array.isArray(data.warnings) && data.warnings.length > 0)) {
            showToast('ترجمه انجام نشد — سرویس ترجمه موقتاً در دسترس نیست؛ متن اصلی حفظ شد. لطفاً بعداً دوباره تلاش کنید.');
          } else {
            showToast('متن از قبل فارسی است — چیزی برای ترجمه نیست.');
          }
        } else {
          setTranslatePreview(changed);
          // Some fields may have failed (the backend pushes a warning per
          // failed field) — tell the user so they can retry instead of
          // silently leaving a foreign-language field in the form.
          const failedCount = Array.isArray(data.warnings) ? data.warnings.length : 0;
          showToast(failedCount > 0
            ? `${Object.keys(changed).length} فیلد ترجمه شد؛ ${failedCount} فیلد ترجمه نشد و متن اصلی حفظ شد — می‌توانید دوباره تلاش کنید.`
            : `${Object.keys(changed).length} فیلد ترجمه شد — پیش‌نمایش را بررسی کنید.`);
        }
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'خطای ناشناخته';
      showToast('خطا در ارتباط با سرویس ترجمه: ' + msg);
    } finally {
      setTranslating(false);
    }
  };

  const applyTranslation = () => {
    if (!translatePreview) return;
    setForm((prev) => ({ ...prev, ...translatePreview }));
    setTranslatePreview(null);
    showToast('ترجمه اعمال شد. برای ذخیره، دکمه ذخیره را بزنید.');
  };

  const cancelTranslation = () => {
    setTranslatePreview(null);
    showToast('ترجمه لغو شد — هیچ تغییری اعمال نشد.');
  };

  const buildAssistantSourceInfo = (info: any, sourceUrl: string) => {
    // Prioritize structured records so search snippets cannot crowd them out.
    const sourcePriority: Record<string, number> = {
      international_decor_image_candidate: 0, wikimedia_commons_decor: 1,
      international_page_metadata: 2, tv_catalogue: 3, imdb_title_metadata: 4,
      omdb_title_metadata: 5, wikipedia: 6, wikidata: 7,
      international_page_reader: 8, tvmaze_episode_sample: 9,
      ai_web_search: 10, international_web_search: 11,
    };
    const sourceRank = (source: any) =>
      source?.topic === 'decor' ? 20 :
      source?.topic === 'format' ? 6 :
      (sourcePriority[String(source?.type || '')] ?? 10);
    const rankedSources = Array.isArray(info?.research?.sources)
      ? [...info.research.sources].sort((a: any, b: any) => sourceRank(a) - sourceRank(b))
      : [];
    const sources = rankedSources.slice(0, 18).map((source: any) => ({
      type: String(source?.type || 'unknown').slice(0, 80),
      topic: String(source?.topic || '').slice(0, 40),
      url: String(source?.url || '').slice(0, 1500),
      title: String(source?.title || '').slice(0, 300),
      text: String(source?.text || '').slice(0, 3000),
    }));
    const rawFacts = info?.research?.facts && typeof info.research.facts === 'object'
      ? Object.entries(info.research.facts).slice(0, 16)
      : [];
    const facts = Object.fromEntries(rawFacts.map(([key, value]) => [
      String(key).slice(0, 100),
      String(value ?? '').slice(0, 250),
    ]));
    const addStructuredEvidence = (type: string, urlValue: unknown, title: string, textValue: unknown) => {
      const url = typeof urlValue === 'string' ? urlValue.trim().slice(0, 1500) : '';
      const text = typeof textValue === 'string' ? textValue.trim() : '';
      if (!url || !text) return;
      const existing = sources.find((source: any) => source.type === type && source.url === url);
      if (existing) {
        existing.text = [text, existing.text].filter(Boolean).join('\n\n').slice(0, 2200);
      } else if (sources.length < 18) {
        sources.push({ type, topic: type === 'wikipedia' ? 'format' : 'general', url, title: title.slice(0, 300), text: text.slice(0, 2200) });
      }
    };
    const researchFacts = info?.research?.facts || {};
    addStructuredEvidence(
      'wikipedia', researchFacts.wikipediaUrl, 'اطلاعات ساختاریافته ویکی‌پدیا',
      [researchFacts.wikipediaFormatSection, researchFacts.wikipediaFormat, researchFacts.wikipediaExtract].filter(Boolean).join('\n\n'),
    );
    addStructuredEvidence('wikidata', researchFacts.wikidataUrl, 'توضیح ساختاریافته ویکی‌داده', researchFacts.wikidataDescription);
    sources.sort((a: any, b: any) => sourceRank(a) - sourceRank(b));
    const selectedUrl = String(sourceUrl || info?.imdbUrl || info?.wikiUrl || '').slice(0, 1000);
    const result = {
      researchVersion: 'documentary-decor-v4-production-design-sources',
      title: String(info?.title || '').slice(0, 300),
      imdbUrl: String(info?.imdbUrl || '').slice(0, 1000),
      wikipediaUrl: String(info?.wikiUrl || info?.wikipediaUrl || '').slice(0, 1000),
      url: selectedUrl,
      sourceUrl: selectedUrl,
      facts,
      decorSearchRequested: info?.decorSearchRequested === true,
      research: { sources },
    };
    // Retain a genuinely multi-source research packet for automatic field extraction.
    // Trim long page excerpts before discarding independent sources.
    const sourceInfoSize = () => new TextEncoder().encode(JSON.stringify(result)).byteLength;
    if (sourceInfoSize() > 20_000) {
      for (const source of result.research.sources) source.text = String(source.text || '').slice(0, 1200);
    }
    while (sourceInfoSize() > 20_000 && result.research.sources.length > 8) result.research.sources.pop();
    return result;
  };
  const handleSpecialistDecorResearch = async (researchForm: Partial<TalkShow> = form, options: { silent?: boolean } = {}) => {
    const showName = String(researchForm.name || '').trim();
    if (!showName) { if (!options.silent) showToast('ابتدا نام کامل برنامه را وارد کنید.'); return; }
    setSpecialistDecorLoading(true);
    setSpecialistDecorResult(null);
    try {
      const response = await fetchWithSessionRecovery('/api/central/v1/decor-specialist-research', {
        method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ showName, networkName: researchForm.source || '', imdbUrl: researchForm.imdb || '' }),
        signal: AbortSignal.timeout(180000),
      });
      if (await confirmSessionExpiry(response)) return;
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'جست‌وجوی تخصصی دکور ناموفق بود.');
      const providerStatusParts = (Array.isArray(payload.providerDiagnostics) ? payload.providerDiagnostics : []).map((item: any) => {
        const provider = String(item?.provider || 'provider').toUpperCase();
        const configured = Array.isArray(item?.configured) && item.configured.length > 0;
        const errors = Array.isArray(item?.errors) ? item.errors.map((value: unknown) => String(value)).slice(0, 2) : [];
        const resultCount = Number(item?.results || 0);
        const cacheLabel = item?.cached ? ' · کش' : '';
        return provider + ': ' + (configured ? 'کلید موجود' : 'کلید تنظیم‌نشده') + '، ' + resultCount + ' نتیجه' + cacheLabel + (errors.length ? '، ' + errors.join('/') : '');
      });
      const directPublisher = payload.directPublisher || {};
      const directErrors = Array.isArray(directPublisher.errors) ? directPublisher.errors.map((value: unknown) => String(value)).slice(0, 2) : [];
      providerStatusParts.push('NEWCASTSTUDIO: ' + Number(directPublisher.accepted || 0) + ' منبع پذیرفته‌شده، ' + Number(directPublisher.needsReview || 0) + ' بررسی دستی' + (directErrors.length ? '، ' + directErrors.join('/') : ''));
      const providerStatus = providerStatusParts.join(' · ');
      if (!payload.found) {
        const reviewImages = (Array.isArray(payload.images) ? payload.images : [])
          .filter((item: any) => typeof item?.url === 'string' && /^https:\/\//i.test(item.url))
          .slice(0, 8)
          .map((item: any) => ({
            url: item.url,
            sourceUrl: typeof item.sourceUrl === 'string' && /^https:\/\//i.test(item.sourceUrl) ? item.sourceUrl : item.url,
            description: String(item.description || item.source || 'تصویر دکور برای بررسی دستی').slice(0, 500),
            source: String(item.source || 'منبع تخصصی'),
            licenseStatus: 'unknown' as const,
            license: String(item.license || 'مجوز بازنشر از صفحه ناشر تأیید نشده است'),
          }));
        if (reviewImages.length) {
          const scope = String(editingShow?.num ?? 'new') + ':' + showName;
          setDiscoveredDecorCandidates(current => {
            const existing = current?.scope === scope ? current.items : [];
            const known = new Set(existing.map(item => item.url));
            return { scope, items: [...existing, ...reviewImages.filter(item => !known.has(item.url))].slice(0, 20) };
          });
        }
        const reviewCandidates = (Array.isArray(payload.reviewCandidates) ? payload.reviewCandidates : [])
          .filter((item: any) => typeof item?.url === 'string' && /^https:\/\//i.test(item.url))
          .slice(0, 12)
          .map((item: any) => ({
            source: String(item.source || 'منبع پژوهشی'),
            title: String(item.title || 'صفحه برای بررسی دستی'),
            url: String(item.url),
            excerpt: String(item.excerpt || '').slice(0, 1800),
            provider: String(item.provider || ''),
            reason: String(item.reason || 'ارتباط صفحه با دکور هنوز قطعی نیست.'),
          }));
        setSpecialistDecorResult({
          source: 'نتیجهٔ نیازمند بررسی',
          title: String(payload.error || 'منبع قطعی پیدا نشد؛ وضعیت سرویس‌ها و نامزدهای بررسی در ادامه آمده است.'),
          url: '', excerpt: '', images: reviewImages, reviewRequired: true, providerStatus, reviewCandidates,
        });
        if (!options.silent) showToast(reviewCandidates.length
          ? reviewCandidates.length + ' صفحهٔ دارای نام برنامه برای بررسی دستی نگه داشته شد؛ هیچ فیلدی تغییر نکرد.'
          : reviewImages.length
            ? reviewImages.length + ' تصویر دارای تطبیق نام برنامه برای بررسی دستی پیدا شد؛ هیچ فیلدی تغییر نکرد.'
            : payload.error || 'در منابع تخصصی فهرست‌شده اطلاعات مرتبطی پیدا نشد.');
        return;
      }

      const needsManualReview = payload.reviewRequired === true;
      const fields = payload.fields && typeof payload.fields === 'object' ? payload.fields : {};
      const labels: Record<string, string> = {
        size: 'اندازهٔ استودیو', viewers: 'وضعیت حضور تماشاگر', spaceType: 'نوع فضای اجرا', style: 'سبک دکور',
        colorMood: 'حال‌وهوای بصری و رنگ غالب', colors: 'رنگ‌های صحنه', layout: 'چیدمان صحنه',
        elements: 'عناصر و اجزای صحنه', materials: 'مصالح و متریال', lighting: 'نورپردازی', effects: 'جلوه‌های صحنه',
      };
      const allowedSpecialistFields = new Set(['size', 'viewers', 'spaceType', 'style', 'colorMood', 'colors', 'layout', 'elements', 'materials', 'lighting', 'effects']);
      const proposedFields: Record<string, string> = {};
      if (!needsManualReview) {
        for (const [field, value] of Object.entries(fields)) {
          if (allowedSpecialistFields.has(field) && labels[field] && typeof value === 'string' && value.trim()) proposedFields[field] = value.trim();
        }
      }

      // Translate the specialist publisher excerpt into the décor description field,
      // never into the general programme summary.
      let translatedDecorDescription = '';
      if (!needsManualReview && !String(researchForm.decorDescription || '').trim() && typeof payload.excerpt === 'string' && payload.excerpt.trim()) {
        try {
          const translationResponse = await fetchWithSessionRecovery(getCentralApiUrl('translate'), {
            method: 'POST', cache: 'no-store',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({ fields: { decorDescription: payload.excerpt.slice(0, 50000) } }),
            signal: AbortSignal.timeout(90000),
          });
          if (!await confirmSessionExpiry(translationResponse) && translationResponse.ok) {
            const translationPayload = await translationResponse.json().catch(() => ({}));
            const translated = String(translationPayload?.translations?.decorDescription || '').trim();
            const persianCount = (translated.match(/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/g) || []).length;
            const latinCount = (translated.match(/[A-Za-z]/g) || []).length;
            if (translated && persianCount >= 3 && persianCount >= Math.ceil(latinCount * 0.25)) translatedDecorDescription = translated;
          }
        } catch (translationError) {
          console.warn('[decor-specialist] Persian décor description translation unavailable', translationError instanceof Error ? translationError.message : String(translationError));
        }
      }

      // Merge into the latest form state, not the snapshot from request start:
      // edits made while the research request was running always win.
      setForm(current => {
        const next = { ...current };
        if (!needsManualReview) {
          for (const [field, value] of Object.entries(proposedFields)) {
            if (!String((current as any)[field] || '').trim()) (next as any)[field] = value;
          }
          if (!String(current.decorDescription || '').trim() && translatedDecorDescription) next.decorDescription = translatedDecorDescription;
          const summaryCandidate = translatedDecorDescription.split(/(?<=[.!؟؛])\s+/).slice(0, 2).join(' ').trim().slice(0, 900);
          if (!String(current.decorSummary || '').trim() && summaryCandidate) next.decorSummary = summaryCandidate;
          const specialistSourceRows = [
            ...(typeof payload.url === 'string' && /^https:\/\//i.test(payload.url) ? [{
              title: String(payload.title || payload.source || 'منبع تخصصی دکور'),
              url: String(payload.url),
              sourceType: String(payload.source || 'specialist-archive'),
              seasonLabel: '',
            }] : []),
            ...(Array.isArray(payload.alternatives) ? payload.alternatives
              .filter((item: any) => typeof item?.url === 'string' && /^https:\/\//i.test(item.url))
              .map((item: any) => ({
                title: String(item.title || item.source || 'منبع تخصصی دکور'),
                url: String(item.url),
                sourceType: String(item.source || 'specialist-archive'),
                seasonLabel: '',
              })) : []),
          ];
          if (specialistSourceRows.length) {
            const existingSources = Array.isArray(current.decorSources) ? current.decorSources : [];
            const knownSourceUrls = new Set(existingSources.map(source => String(source.url || '')));
            const additions = specialistSourceRows.filter(source => !knownSourceUrls.has(source.url));
            if (additions.length) next.decorSources = [...existingSources, ...additions].slice(0, 40);
          }
        }
        return next;
      });
      const images = (Array.isArray(payload.images) ? payload.images : [])
        .filter((item: any) => typeof item?.url === 'string' && /^https:\/\//i.test(item.url))
        .slice(0, 8)
        .map((item: any) => ({
          url: item.url,
          sourceUrl: typeof item.sourceUrl === 'string' && /^https:\/\//i.test(item.sourceUrl) ? item.sourceUrl : payload.url,
          description: String(item.description || payload.title || 'تصویر پروژه دکور').slice(0, 500),
          source: String(item.source || 'منبع تخصصی'),
        }));
      if (images.length) {
        const scope = String(editingShow?.num ?? 'new') + ':' + showName;
        setDiscoveredDecorCandidates(current => {
          const existing = current?.scope === scope ? current.items : [];
          const known = new Set(existing.map(item => item.url));
          return {
            scope,
            items: [...existing, ...images.filter((item: any) => !known.has(item.url)).map((item: any) => ({
              ...item,
              licenseStatus: 'unknown' as const,
              license: 'مجوز بازنشر از صفحه ناشر تأیید نشده است',
            }))].slice(0, 20),
          };
        });
      }
      const alternatives = (Array.isArray(payload.alternatives) ? payload.alternatives : [])
        .filter((item: any) => typeof item?.url === 'string' && /^https:\/\//i.test(item.url))
        .slice(0, 3)
        .map((item: any) => ({
          source: String(item.source || 'منبع تخصصی'),
          title: String(item.title || 'صفحهٔ تکمیلی'),
          url: String(item.url),
          excerpt: String(item.excerpt || '').slice(0, 1800),
          provider: String(item.provider || ''),
          reviewRequired: item.reviewRequired === true,
        }));
      const reviewCandidates = (Array.isArray(payload.reviewCandidates) ? payload.reviewCandidates : [])
        .filter((item: any) => typeof item?.url === 'string' && /^https:\/\//i.test(item.url))
        .slice(0, 8)
        .map((item: any) => ({
          source: String(item.source || 'منبع پژوهشی'),
          title: String(item.title || 'صفحه برای بررسی دستی'),
          url: String(item.url),
          provider: String(item.provider || ''),
          reason: String(item.reason || 'ارتباط صفحه با دکور نیازمند بررسی است.'),
        }));
      setSpecialistDecorResult({
        source: String(payload.source || ''),
        title: String(payload.title || ''),
        url: String(payload.url || ''),
        excerpt: String(payload.excerpt || ''),
        images,
        reviewRequired: needsManualReview,
        providerStatus,
        alternatives,
        reviewCandidates,
      });
      if (!options.silent) showToast(needsManualReview
        ? 'منبع مرتبط پیدا شد، اما شواهد ناقص است؛ برای بررسی دستی نمایش داده شد و هیچ فیلدی خودکار تغییر نکرد.'
        : 'منبع تخصصی مرتبط: ' + String(payload.source || '') +
          '؛ فقط فیلدهای خالی تکمیل شدند و مقادیر قبلی حفظ شدند.' +
          (images.length ? '؛ ' + images.length + ' تصویر به صف بررسی دکور اضافه شد.' : '؛ تصویر قابل استخراجی در صفحه نبود.') +
          ' برای ذخیره دائمی، ذخیره برنامه را بزنید.');
    } catch (error) {
      if (!options.silent) showToast(error instanceof Error ? error.message : 'جست‌وجوی تخصصی دکور ناموفق بود.');
      else console.warn('[decor-specialist] automatic research failed', error instanceof Error ? error.message : String(error));
    } finally {
      setSpecialistDecorLoading(false);
    }
  };

  // Shared automatic Persian translation for manager and authorized admins.
  // Authentication/rate limiting stays on our API; Google GTX requests run in
  // the user's browser to avoid Cloudflare shared-egress throttling.
  const translateFieldsToPersianInBrowser = async (
    fields: Record<string, string>,
    preserveTerms: string[] = [],
  ): Promise<{ translations: Record<string, string>; failed: string[] }> => {
    const candidates = Object.entries(fields).filter(([, value]) => {
      const text = String(value || '').trim();
      const persianCount = (text.match(/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/g) || []).length;
      const latinCount = (text.match(/[A-Za-z]/g) || []).length;
      return text.length >= 8 && latinCount >= 4 && !(persianCount >= 3 && persianCount >= latinCount * 1.25);
    });
    if (!candidates.length || typeof window === 'undefined') return { translations: {}, failed: [] };

    const authRoute = usesCentralApi() ? getCentralApiUrl('translate') : '/api/translate';
    try {
      const authorization = await fetchWithSessionRecovery(authRoute, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ authorizeOnly: true }),
      });
      if (await confirmSessionExpiry(authorization)) {
        return { translations: {}, failed: candidates.map(([key]) => key) };
      }
      const authorizationData = await authorization.json().catch(() => ({}));
      if (!authorization.ok || !authorizationData.authorized) {
        console.warn('[auto-persian-translation] authorization failed', authorization.status, authorizationData.error || '');
        return { translations: {}, failed: candidates.map(([key]) => key) };
      }
    } catch (error) {
      console.warn('[auto-persian-translation] authorization request failed', error instanceof Error ? error.message : 'unknown');
      return { translations: {}, failed: candidates.map(([key]) => key) };
    }

    const translations: Record<string, string> = {};
    const failed: string[] = [];
    const protectedValues = [...new Set(
      preserveTerms.map(value => String(value || '').trim()).filter(value => value.length >= 2),
    )].sort((a, b) => b.length - a.length);

    for (const [key, original] of candidates) {
      let protectedText = String(original || '').trim();
      const replacements: Array<{ token: string; value: string }> = [];
      const values = [...protectedValues, ...(protectedText.match(/\b\d+(?:[.,]\d+)?\b/g) || [])]
        .filter((value, index, all) => all.indexOf(value) === index)
        .sort((a, b) => b.length - a.length);
      for (const value of values) {
        const escaped = value.replace(/[|\\{}()[\]^$+*?.]/g, char => '\\' + char);
        const pattern = new RegExp(escaped, 'gi');
        if (!pattern.test(protectedText)) continue;
        const token = 'ZXQKEEPTERM' + replacements.length + 'ZXQ';
        protectedText = protectedText.replace(pattern, token);
        replacements.push({ token, value });
      }
      try {
        const translated = await translateWithGoogleFromBrowser(protectedText);
        if (!translated || !/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/.test(translated)) {
          failed.push(key);
          continue;
        }
        let restored = translated.trim();
        for (const item of replacements) {
          const tokenIndex = item.token.match(/\d+/)?.[0] || '0';
          const flexibleToken = new RegExp('ZXQ\\s*KEEPTERM\\s*' + tokenIndex + '\\s*ZXQ', 'gi');
          restored = restored.replace(flexibleToken, item.value).replace(new RegExp(item.token, 'gi'), item.value);
        }
        restored = restored.replace(/ZXQ\s*KEEPTERM\s*\d+\s*ZXQ/gi, '').trim();
        translations[key] = fixZwnj(normalizePersianDisplay(restored));
      } catch (error) {
        console.warn('[auto-persian-translation] field translation failed', key, error instanceof Error ? error.message : 'unknown');
        failed.push(key);
      }
    }
    return { translations, failed };
  };

  const handleAutoFetch = async () => {
    const nameQuery = String(form.name || '').trim();
    const autoFetchInput = String(fetchUrl || '').trim();
    // The input accepts either a programme name or a source URL. Plain text
    // must go through the name-search branch, never into new URL(url).
    let sourceUrl = '';
    let lookupName = nameQuery;
    if (autoFetchInput) {
      try {
        const parsed = new URL(autoFetchInput);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          sourceUrl = autoFetchInput;
          const imageOnlyLink = /\.(?:jpe?g|png|webp|gif|avif|bmp|svg)$/i.test(parsed.pathname) ||
            /\/(?:image|images|poster|posters|cover|covers)\//i.test(parsed.pathname);
          if (imageOnlyLink) {
            showToast('لینک کاور یا پوستر را در بخش تصویر برنامه وارد کنید؛ برای دریافت اطلاعات و ساختار، لینک IMDb یا ویکی‌پدیا را بدهید.');
            return;
          }
        } else {
          lookupName = autoFetchInput;
        }
      } catch {
        // A non-URL value is a title search, not an invalid-link error.
        lookupName = autoFetchInput;
      }
    }
    if (!sourceUrl && !lookupName) {
      showToast('برای دریافت خودکار، نام برنامه یا لینک IMDb/ویکی‌پدیا را وارد کنید.');
      return;
    }
    setFetching(true);
    let imageFailure = '';
    console.info('[show-import] auto-fetch clicked ' + JSON.stringify({
      sourceHost: (() => { try { return new URL(sourceUrl).hostname; } catch { return 'name-search'; } })(),
      isDecor: hasDecor(form),
      existingImageCount: (hasDecor(form) ? form.images : form.programImages)?.length || 0,
    }));
    try {
      const metadataStartedAt = Date.now();
      const res = await fetchWithSessionRecovery(usesCentralApi() ? getCentralApiUrl('fetch-show-info') : '/api/fetch-show-info', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        // Fetch decor candidates independently of stale form state. The fetched
        // programme type below decides whether they may be added to its decor gallery.
        body: JSON.stringify({
          url: sourceUrl,
          category: form.category,
          showName: lookupName,
          isDecor: true,
          skipDecorSearch: true,
          // Search context is derived from existing form data; no manual decor tags are required.
          decorSearchContext: {
            format: form.format || '',
            category: form.category || '',
            genres: form.summary || '',
            description: form.descriptionFa || '',
            topics: [...(form.topicTags || []), ...(form.tags || [])].slice(0, 16),
            decorDetails: [form.style, form.layout, form.elements, form.materials, form.colors, form.lighting].filter(Boolean).join(' '),
          },
        }),
      });
      const metadataDurationMs = Date.now() - metadataStartedAt;
      const data = await res.json().catch(() => ({}));
      console.info('[show-import] metadata request completed ' + JSON.stringify({
        status: res.status,
        ok: res.ok,
        durationMs: metadataDurationMs,
        responseBytes: new TextEncoder().encode(JSON.stringify(data)).byteLength,
        sourceHost: (() => { try { return new URL(sourceUrl).hostname; } catch { return 'name-search'; } })(),
      }));
      if (await confirmSessionExpiry(res)) return;
      if (!res.ok || data.error) {
        const message = res.status === 401
          ? 'نشست برنامه معتبر است، اما سرویس دریافت اطلاعات این درخواست را نپذیرفت؛ فرم و اطلاعات قبلی حفظ شدند.'
          : (data.error || 'دریافت اطلاعات ناموفق بود');
        showToast(`خطا: ${message}`);
        return;
      }

      const info = data.info || {};
      const metadataTranslations = await translateFieldsToPersianInBrowser({
        description: String(info.description || ''),
        summary: String(info.summary || ''),
      }, [
        String(info.title || lookupName || form.name || ''),
        String(info.source || form.source || ''),
        ...(Array.isArray(info.hosts) ? info.hosts : []),
        ...(Array.isArray(info.actors) ? info.actors : []),
      ]);
      if (metadataTranslations.translations.description) info.description = metadataTranslations.translations.description;
      if (metadataTranslations.translations.summary) info.summary = metadataTranslations.translations.summary;
      if (metadataTranslations.failed.length) {
        console.info('[show-import] some metadata fields remain in source language', metadataTranslations.failed);
      }
      setAssistantSourceInfo(buildAssistantSourceInfo(info, sourceUrl || lookupName));
      // Restore the established import behavior: fill missing descriptive fields
      // from IMDb/Wikipedia without overwriting existing curated programme data.
      const updated = { ...form };
      if (info.title && !updated.name) updated.name = info.title;
      if (info.description && !updated.descriptionFa) {
        const cleanDescription = normalizePersianDisplay(info.description);
        updated.descriptionFa = cleanDescription;
      }
      if (info.country && !updated.country) updated.country = info.country;
      if (info.source && !String(updated.source || '').trim()) updated.source = normalizePersianDisplay(String(info.source));
      if (info.summary && !String(updated.summary || '').trim()) updated.summary = normalizePersianDisplay(String(info.summary));
      const splitImportedTags = (value: unknown): string[] => {
        const values = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,،;؛|\n]+/) : [];
        return [...new Set(values.map(item => normalizePersianDisplay(String(item || '').trim())).filter(Boolean))].slice(0, 24);
      };
      const incomingTopics = splitImportedTags(info.topicTags || info.imdbGenres || info.genres ||
        (info.research as any)?.facts?.tvmazeGenres || (info.research as any)?.facts?.wikidataGenres);
      if ((!Array.isArray(updated.topicTags) || updated.topicTags.length === 0) && incomingTopics.length) updated.topicTags = incomingTopics;
      if (info.country && updated.summary && normalizeComparableText(updated.summary) === normalizeComparableText(info.country)) updated.summary = '';
      // Import complete date spans (e.g. 2010–2018 or 2010–اکنون), not just
      // the first year. Keep curated values untouched.
      const rawYearSpan = Array.isArray(info.years) ? info.years.join('، ') : String(info.year || info.releaseYear || '').trim();
      if (rawYearSpan && !updated.releaseYear) {
        const cleanedYearSpan = rawYearSpan.replace(/[–—]/g, '-').replace(/\s*[-/]\s*/g, '–').replace(/\b(present|current|ongoing|now)\b/ig, 'اکنون');
        const yearMatch = cleanedYearSpan.match(/\b(19|20)\d{2}\b(?:–(?:\b(19|20)\d{2}\b|اکنون))?/);
        if (yearMatch) {
          const ongoing = /\b(?:running|returning series|in production|ongoing)\b/i.test(String(info.status || info.broadcastStatus || ''));
          const openEnded = /[-–—]\s*$/.test(rawYearSpan) || /\b(?:present|current|ongoing|now)\b/i.test(rawYearSpan);
          updated.releaseYear = openEnded && /^\d{4}$/.test(yearMatch[0])
            ? yearMatch[0] + '–اکنون'
            : (ongoing && /^\d{4}$/.test(yearMatch[0]) ? yearMatch[0] + '–اکنون' : yearMatch[0]);
        }
      }
      if (info.runtime && !updated.runtime) updated.runtime = String(info.runtime).trim();
      if (info.broadcastStatus && !updated.broadcastStatus) updated.broadcastStatus = String(info.broadcastStatus).trim();
      if (info.status && !updated.broadcastStatus) updated.broadcastStatus = String(info.status).trim();
      // The reference URL identifies the programme; independently researched international sources
      // enrich the remaining fields. Never overwrite user-entered values.
      const researchFacts = (info.research as any)?.facts || {};
      // Re-run evidence-based format inference at the form boundary if a provider
      // supplied evidence but the API did not return a precomputed structure.
      const structureSources = Array.isArray((info.research as any)?.sources) ? (info.research as any).sources : [];
      const structureEvidence = structureSources
        .filter((source: any) => ['imdb_title_metadata', 'omdb_title_metadata', 'tv_catalogue', 'wikipedia', 'wikidata', 'international_page_metadata'].includes(String(source?.type || '')))
        .map((source: any) => [source?.title, source?.text].filter(Boolean).join(' '))
        .join(' ').slice(0, 18000);
      const inferredStructure = info.format ? null : inferProgramStructure({
        imdbContentType: info.imdbContentType,
        imdbGenres: info.imdbGenres || info.genres,
        imdbDescription: info.description,
        tvmazeType: researchFacts.tvmazeType,
        tvmazeGenres: researchFacts.tvmazeGenres,
        wikipediaType: researchFacts.wikipediaType,
        wikipediaFormat: researchFacts.wikipediaFormat,
        wikidataDescription: researchFacts.wikidataDescription,
        researchEvidence: structureEvidence,
      });
      if (!updated.format && (info.format || inferredStructure?.label)) {
        updated.format = normalizePersianDisplay(String(info.format || inferredStructure?.label));
        updated.isFilm = Boolean(info.isFilm ?? inferredStructure?.isFilm);
      }
      // Fill the archive category only when a unique configured category is
      // supported by imported genre/topic evidence; never use the title alone.
      if (!String(updated.category || '').trim()) {
        const categoryTopics = [...new Set([
          ...splitImportedTags(info.topicTags),
          ...splitImportedTags(info.imdbGenres || info.genres),
          ...splitImportedTags(researchFacts.tvmazeGenres),
          ...splitImportedTags(researchFacts.wikidataGenres),
        ])];
        const categoryEvidence = [
          info.description, info.summary, researchFacts.wikidataDescription, researchFacts.wikipediaExtract,
          ...structureSources.map((source: any) => source?.text || ''),
        ].filter(Boolean).join(' ');
        const inferredCategory = inferArchiveCategory(categoryTopics, categoryEvidence, genres || []);
        if (inferredCategory) updated.category = inferredCategory;
      }
      if (!updated.source && researchFacts.tvmazeNetwork) updated.source = normalizePersianDisplay(String(researchFacts.tvmazeNetwork));
      if (!updated.country && (researchFacts.tvmazeCountry || researchFacts.wikidataCountry)) updated.country = normalizePersianDisplay(String(researchFacts.tvmazeCountry || researchFacts.wikidataCountry));
      if (!updated.summary && (researchFacts.wikipediaExtract || researchFacts.wikidataDescription)) updated.summary = normalizePersianDisplay(String(researchFacts.wikipediaExtract || researchFacts.wikidataDescription));
      if (!updated.runtime && researchFacts.tvmazeRuntime) updated.runtime = String(researchFacts.tvmazeRuntime).trim();
      if (!updated.broadcastStatus && researchFacts.tvmazeStatus) updated.broadcastStatus = String(researchFacts.tvmazeStatus).trim();
      if (!updated.releaseYear && researchFacts.tvmazeYearRange) updated.releaseYear = String(researchFacts.tvmazeYearRange).trim();
      if ((!updated.topicTags || updated.topicTags.length === 0) && researchFacts.wikidataGenres) {
        updated.topicTags = splitImportedTags(researchFacts.wikidataGenres);
      }
      const splitCredits = (value: unknown): string[] => Array.isArray(value)
        ? value.map((item) => String(item || '').trim()).filter(Boolean)
        : typeof value === 'string' ? value.split(/\s*,\s*|\s*;\s*|\s*\\|\s*/).map((item) => item.trim()).filter(Boolean) : [];
      const currentCredits = updated.keyCredits || { cast: [], directors: [], hosts: [] };
      const programmeIdentity = String(info.format || researchFacts.tvmazeType || researchFacts.tvmazeGenres || info.imdbGenres || info.genres || '');
      const presenterLedFormat = /talk|reality|competition|game.?show|contest|تاک.?شو|رئالیتی|مسابقه|مصاحبه|گفت.?وگو/i.test(programmeIdentity);
      const incomingCast = presenterLedFormat ? [] : splitCredits(info.actors || info.cast);
      const incomingHosts = splitCredits(info.host || info.hosts || info.presenter || info.presenters || researchFacts.tvmazeHosts);
      updated.keyCredits = {
        cast: currentCredits.cast?.length ? currentCredits.cast : incomingCast,
        directors: currentCredits.directors || [],
        hosts: currentCredits.hosts?.length ? currentCredits.hosts : incomingHosts,
      };
      if (!String(updated.source || '').trim() && String(info.source || researchFacts.tvmazeNetwork || '').trim()) {
        updated.source = String(info.source || researchFacts.tvmazeNetwork).trim();
      }
      if (info.format && !updated.isFilm && !updated.format) updated.isFilm = Boolean(info.isFilm);
      if (info.imdbUrl && !updated.imdb && !info.titleMismatch) updated.imdb = info.imdbUrl;
      if (info.titleMismatch && updated.imdb && sourceUrl && updated.imdb === sourceUrl) updated.imdb = '';
      if (info.wikiUrl && !updated.wikipedia) updated.wikipedia = info.wikiUrl;
      try {
        const parsedSourceUrl = new URL(sourceUrl);
        const sourceHost = parsedSourceUrl.hostname.toLowerCase();
        if (!updated.imdb && (sourceHost === 'imdb.com' || sourceHost.endsWith('.imdb.com'))) updated.imdb = parsedSourceUrl.href;
        if (!updated.wikipedia && (sourceHost === 'wikipedia.org' || sourceHost.endsWith('.wikipedia.org'))) updated.wikipedia = parsedSourceUrl.href;
      } catch {
        // Name-only lookups have no source URL.
      }
      if (updated.name && !updated.youtube) {
        updated.youtube = `https://www.youtube.com/results?search_query=${encodeURIComponent(updated.name)}`;
      }
      if (updated.name && !updated.socialPost) {
        updated.socialPost = `🎬 ${updated.name}\n\n📝 ${normalizePersianDisplay(updated.descriptionFa || '')}\n\n#بانک_رسانه #تاک_شو`;
      }
      // Re-check the final text after structured fallbacks (Wikipedia/Wikidata may
      // populate summary after the initial metadata translation step).
      const finalMetadataTranslations = await translateFieldsToPersianInBrowser({
        descriptionFa: String(updated.descriptionFa || ''),
        summary: String(updated.summary || ''),
      }, [
        String(updated.name || info.title || lookupName || ''),
        String(updated.source || info.source || ''),
        ...(updated.keyCredits?.hosts || []),
        ...(updated.keyCredits?.cast || []),
        String(updated.releaseYear || ''),
      ]);
      if (finalMetadataTranslations.translations.descriptionFa) updated.descriptionFa = finalMetadataTranslations.translations.descriptionFa;
      if (finalMetadataTranslations.translations.summary) updated.summary = finalMetadataTranslations.translations.summary;

      // Apply metadata first; automatic web décor research runs afterward using the final programme title.
      setForm(updated);

      // Select artwork by intent: decor imports populate the decor gallery;
      // programme imports populate the independent poster gallery.
      // A poster returned by IMDb/Wikipedia is programme artwork even when
      // the show is eligible for decor analysis. Only an explicitly identified
      // decorImage belongs in the decor gallery; otherwise keep it visible on
      // archive cards by storing it in programImages.
      const hasDecorGalleryCandidates = Array.isArray(info.decorImages) && info.decorImages.length > 0;
      const isDecorArtwork = !info.titleMismatch && !info.programImage && !!info.decorImage && canAnalyzeDecor(updated) && !hasDecorGalleryCandidates;
      // If the metadata parser did not expose an image, pass the original page URL
      // to the image resolver. It can extract og:image/twitter:image or use the
      // provider-specific Wikipedia/Commons/IMDb resolver. Never do this for a
      // mismatched IMDb title, to avoid attaching another programme's artwork.
      const pageImageFallback = !info.titleMismatch && /^https?:\/\//i.test(String(sourceUrl || '').trim())
        ? String(sourceUrl).trim()
        : undefined;
      const importedImage = info.programImage || info.image || (!hasDecorGalleryCandidates ? info.decorImage : undefined) || pageImageFallback;
      if (typeof importedImage === 'string' && importedImage) {
        let optimizedImage: string | undefined;
        if (/^https?:\/\//i.test(importedImage)) {
          const imageStartedAt = Date.now();
          try {
            const imageResponse = await requestImportedImage(importedImage);
            const imageDurationMs = Date.now() - imageStartedAt;
            const imageResult = await imageResponse.json().catch(() => ({}));
            const dataUrl = typeof imageResult.dataUrl === 'string' ? imageResult.dataUrl : '';
            const mediaUrl = typeof imageResult.mediaUrl === 'string' && /^\/api\/media\/[0-9a-f-]{36}$/i.test(imageResult.mediaUrl)
              ? imageResult.mediaUrl : '';
            const imageReference = mediaUrl || dataUrl;
            const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : '';
            const imageBytes = base64 ? Math.floor(base64.length * 3 / 4) : 0;
            console.info('[show-import] image request completed ' + JSON.stringify({
              status: imageResponse.status,
              ok: imageResponse.ok,
              durationMs: imageDurationMs,
              outputBytes: imageBytes,
              sourceHost: (() => { try { return new URL(importedImage).hostname; } catch { return 'invalid-url'; } })(),
              contentType: dataUrl.match(/^data:([^;,]+)/i)?.[1] || null,
            }));
            if (await confirmSessionExpiry(imageResponse)) return;
            if (!imageResponse.ok || (!dataUrl.startsWith('data:image/') && !mediaUrl)) {
              // Metadata resolvers regularly hand out artwork URLs that were
              // later deleted from the CDN (an OMDb poster URL 404s on
              // m.media-amazon.com while IMDb's suggestion feed still serves
              // the artwork). Retry once with the ORIGINAL page link so the
              // server-side candidate chain can pick artwork that exists.
              if (pageImageFallback && pageImageFallback !== importedImage) {
                try {
                  const retryResponse = await requestImportedImage(pageImageFallback);
                  if (await confirmSessionExpiry(retryResponse)) return;
                  const retryResult = await retryResponse.json().catch(() => ({}));
                  const retryDataUrl = typeof retryResult?.dataUrl === 'string' ? retryResult.dataUrl : '';
                  const retryMediaUrl = typeof retryResult?.mediaUrl === 'string' && /^\/api\/media\/[0-9a-f-]{36}$/i.test(retryResult.mediaUrl)
                    ? retryResult.mediaUrl : '';
                  if (retryResponse.ok && (retryDataUrl.startsWith('data:image/') || retryMediaUrl)) {
                    optimizedImage = retryMediaUrl || retryDataUrl;
                  }
                } catch {
                  // Fall through to the failure message below.
                }
              }
              if (!optimizedImage) {
                imageFailure = imageResponse.status === 401
                  ? 'نشست برنامه معتبر است، اما سرویس دریافت تصویر این درخواست را نپذیرفت؛ فرم و تصاویر قبلی حفظ شدند.'
                  : (imageResult.error || 'تصویر دریافت نشد؛ اطلاعات قبلی ویرایش حفظ شدند.');
              }
            } else {
              optimizedImage = imageReference;
            }
          } catch (error) {
            console.error('[show-import] image request failed', {
              durationMs: Date.now() - imageStartedAt,
              errorName: error instanceof Error ? error.name : 'UnknownError',
            });
            imageFailure = 'دریافت تصویر ناموفق بود؛ اطلاعات قبلی ویرایش حفظ شدند.';
          }
        } else if (/^data:image\//i.test(importedImage) || /^\/api\/media\/[0-9a-f-]{36}$/i.test(importedImage)) {
          optimizedImage = importedImage;
        }

        if (optimizedImage) {
          const targetKey = isDecorArtwork ? 'images' : 'programImages';
          const existingImages = Array.isArray(updated[targetKey]) ? updated[targetKey] as string[] : [];
          if (existingImages.includes(optimizedImage)) {
            showToast('این تصویر قبلاً در همین بخش ثبت شده است.');
          } else if (existingImages.length >= 8) {
            imageFailure = 'حداکثر ۸ تصویر در این بخش قابل ثبت است؛ اطلاعات قبلی حفظ شدند.';
          } else {
            setForm({ ...updated, [targetKey]: [...existingImages, optimizedImage] });
          }
        }
      }

      // Automatically discovered decor images are research candidates, not verified
      // photographs of this programme's actual set. Do not copy them into the
      // permanent decor gallery until an operator has inspected and selected them.
      const decorCandidates = Array.isArray(info.decorImages)
        ? info.decorImages
        : (info.decorImage ? [{ url: info.decorImage }] : []);
      const validDecorCandidates = decorCandidates
        .filter((item: any) => typeof item?.url === 'string' && /^https:\/\//i.test(item.url))
        .map((item: any) => ({
          url: item.url,
          sourceUrl: typeof item.sourceUrl === 'string' ? item.sourceUrl : '',
          description: typeof item.description === 'string' ? item.description.slice(0, 1200) : '',
          licenseStatus: item.licenseStatus === 'reusable' ? 'reusable' as const : 'unknown' as const,
          license: typeof item.license === 'string' ? item.license.slice(0, 160) : '',
          licenseUrl: typeof item.licenseUrl === 'string' ? item.licenseUrl.slice(0, 1000) : '',
          creator: typeof item.creator === 'string' ? item.creator.slice(0, 400) : '',
          date: typeof item.date === 'string' ? item.date.slice(0, 120) : '',
          details: typeof item.verificationReason === 'string' ? item.verificationReason.slice(0, 500) : '',
          label: item.verificationStatus === 'source_matched' ? 'صفحهٔ منبع تطبیق شد؛ تصویر نیازمند بررسی بصری' : 'نیازمند بررسی دستی',
          verificationStatus: typeof item.verificationStatus === 'string' ? item.verificationStatus : 'needs_review',
        }));
      if (validDecorCandidates.length) setDiscoveredDecorCandidates({ scope: String(editingShow?.num ?? 'new') + ':' + String(updated.name || form.name || ''), items: validDecorCandidates });
      if (validDecorCandidates.length && !imageFailure) {
        imageFailure = 'تصاویر پیدا‌شده فقط نامزد پژوهشی هستند؛ در صف بررسی گالری دکور قرار گرفتند و تا تأیید بینایی یا تأیید دستی وارد گالری نمی‌شوند.';
      }

      const autoDecorEligibilityText = [updated.category || '', updated.format || ''].join(' ');
      const skipAutomaticDecorResearch = updated.isFilm === true || /فیلم|سریال|مستند|film|series|documentary/i.test(autoDecorEligibilityText);
      if (!skipAutomaticDecorResearch && String(updated.name || '').trim()) {
        // The three direct specialist publishers are part of automatic import.
        // Tavily, Serper and Firecrawl remain in their existing independent,
        // user-invoked décor research controls and are not run by this button.
        await handleSpecialistDecorResearch(updated, { silent: true });
        await handleIndependentQwenDecorAnalysis(updated);
      }

      if (imageFailure) {
        showToast(imageFailure);
      } else if (info.titleMismatch) {
        showToast(`لینک IMDb مربوط به «${info.detectedTitle}» است؛ عنوان «${info.title}» حفظ شد و تصویر از منبع رسمی دریافت شد.`);
      } else {
        showToast(t('add.autoFetchSuccess'));
      }
    } catch (error) {
      console.error('[show-import] metadata request failed:', error);
      showToast(t('add.autoFetchError'));
    } finally {
      setFetching(false);
    }
  };

  const handleDecorTextSearch = async () => {
    const title = String(form.name || '').trim();
    if (!title) { showToast('ابتدا نام کامل برنامه را وارد کنید.'); return; }
    const manualTextQuery = decorTextManualQuery.replace(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 360);
    setDecorTextLoading(true);
    setDecorTextStatus('در حال جست‌وجوی مستقل منابع متن دکور با نام کامل برنامه…');
    setDecorTextSuggestions([]);
    setDecorTextReviewCandidates([]);
    setDecorTextSearchProgramme('');
    setDecorTextOptimizationPreview(null);
    try {
      const response = await fetchWithSessionRecovery(getCentralApiUrl('fetch-show-info'), {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          mode: 'decorTextOnly',
          clientTranslates: true,
          isDecor: true,
          showName: title,
          decorTextProvider,
          decorSearchContext: {
            manualTextQuery,
            textKeywords: ['set design', 'set decoration', 'production design', 'television studio', 'stage design', 'behind the scenes'],
            category: form.category || '',
            format: form.format || '',
            network: form.source || '',
            country: form.country || '',
            year: form.releaseYear || '',
            titleAliases: [title],
          },
        }),
        signal: AbortSignal.timeout(150000),
      });
      if (await confirmSessionExpiry(response)) return;
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.error) throw new Error(payload.error || 'جست‌وجوی متن دکور ناموفق بود.');
      const info = payload.info || {};
      const rawSuggestions = Array.isArray(info.decorTextSuggestions) ? info.decorTextSuggestions : [];
      const untranslatedFields: Record<string, string> = {};
      rawSuggestions.slice(0, 3).forEach((item: any, index: number) => {
        untranslatedFields['source_' + index] = String(item?.excerpt || item?.originalExcerpt || '').slice(0, 2200);
      });
      const browserTranslations = await translateFieldsToPersianInBrowser(untranslatedFields, [
        title, String(form.source || ''), ...(form.keyCredits?.hosts || []), ...(form.keyCredits?.cast || []),
      ]);
      const suggestions = rawSuggestions.map((item: any, index: number) => {
        const excerpt = String(item?.excerpt || item?.originalExcerpt || '');
        const persianCount = (excerpt.match(/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/g) || []).length;
        const latinCount = (excerpt.match(/[A-Za-z]/g) || []).length;
        const translated = browserTranslations.translations['source_' + index] || '';
        const isPersian = persianCount >= 3 && persianCount >= latinCount * 1.25;
        return {
          ...item,
          excerpt: translated || excerpt,
          translationStatus: translated || isPersian ? 'translated' : 'untranslated',
        };
      });
      const reviewCandidates = Array.isArray(info.decorResearch?.reviewCandidates) ? info.decorResearch.reviewCandidates : [];
      const diagnostics = info.decorResearch?.diagnostics || {};
      setDecorTextSuggestions(suggestions);
      setDecorTextReviewCandidates(reviewCandidates);
      setDecorTextSearchProgramme(suggestions.length ? title : '');
      const providerLabel = decorTextProvider.toUpperCase();
      const providerErrors = Array.isArray(diagnostics.providerErrors) ? diagnostics.providerErrors.map((value: unknown) => String(value)).slice(0, 3) : [];
      const directPublisher = diagnostics.directPublisher || {};
      const directPublisherErrors = Array.isArray(directPublisher.errors) ? directPublisher.errors.map((value: unknown) => String(value)).slice(0, 2) : [];
      const directPublisherStatus = directPublisher.searchSucceeded
        ? 'جست‌وجوی مستقیم NewscastStudio (بدون API Key): ' + Number(directPublisher.accepted || 0) + ' منبع پذیرفته‌شده، ' + Number(directPublisher.needsReview || 0) + ' نامزد بررسی دستی.'
        : directPublisherErrors.length
          ? 'خطای مسیر مستقیم NewscastStudio: ' + directPublisherErrors.join('، ') + '.'
          : 'مسیر مستقیم NewscastStudio اجرا شد اما نتیجهٔ قابل‌تطبیقی پیدا نشد.';
      setDecorTextStatus(providerLabel + ': ' + suggestions.length + ' منبع پذیرفته‌شده، ' + reviewCandidates.length + ' نامزد نیازمند بررسی. ' + directPublisherStatus + ' ' + (providerErrors.length ? 'خطای سرویس: ' + providerErrors.join('، ') + '. ' : '') + (diagnostics.translationWarnings?.length ? 'برخی ترجمه‌ها نیازمند بازبینی‌اند.' : ''));
      if (!suggestions.length) showToast('منبع متنِ قابل‌تطبیق پیدا نشد؛ نامزدهای نیازمند بررسی در پایین نمایش داده می‌شوند.');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'جست‌وجوی متن دکور ناموفق بود.';
      setDecorTextStatus(message);
      showToast(message);
    } finally {
      setDecorTextLoading(false);
    }
  };

  const handleNewscastStudioDirectTest = async () => {
    const title = String(form.name || '').trim();
    if (!title) { showToast('ابتدا نام کامل برنامه را وارد کنید.'); return; }
    setDecorTextLoading(true);
    setDecorTextStatus('در حال جست‌وجوی مستقیم NewscastStudio…');
    setDecorTextSuggestions([]);
    setDecorTextReviewCandidates([]);
    setDecorTextSearchProgramme('');
    setDecorTextOptimizationPreview(null);
    try {
      const response = await fetchWithSessionRecovery(getCentralApiUrl('fetch-show-info'), {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          mode: 'decorTextOnly',
          directPublisherOnly: true,
          clientTranslates: true,
          isDecor: true,
          showName: title,
          decorSearchContext: { titleAliases: [title] },
        }),
        signal: AbortSignal.timeout(60000),
      });
      if (await confirmSessionExpiry(response)) return;
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.error) throw new Error(payload.error || 'آزمون مستقیم NewscastStudio ناموفق بود.');
      const info = payload.info || {};
      const research = info.decorResearch || {};
      const diagnostics = research.diagnostics || {};
      const direct = diagnostics.directPublisher || {};
      const raw = Array.isArray(info.decorTextSuggestions) ? info.decorTextSuggestions : [];
      const reviews = Array.isArray(research.reviewCandidates) ? research.reviewCandidates : [];
      const translationInput: Record<string, string> = {};
      raw.slice(0, 3).forEach((item: any, index: number) => {
        translationInput['direct_' + index] = String(item?.excerpt || '').slice(0, 2200);
      });
      const translations = await translateFieldsToPersianInBrowser(translationInput, [title]);
      const suggestions = raw.map((item: any, index: number) => ({
        ...item,
        excerpt: translations.translations['direct_' + index] || String(item?.excerpt || ''),
        translationStatus: translations.translations['direct_' + index] ? 'translated' : 'untranslated',
      }));
      setDecorTextSuggestions(suggestions);
      setDecorTextReviewCandidates(reviews);
      setDecorTextSearchProgramme(suggestions.length ? title : '');
      const errors = Array.isArray(direct.errors) ? direct.errors.map((value: unknown) => String(value)).slice(0, 4) : [];
      setDecorTextStatus(
        'آزمون مستقل NewscastStudio (بدون Tavily/Serper/Firecrawl): ' +
        Number(direct.accepted || suggestions.length) + ' منبع پذیرفته‌شده، ' +
        Number(direct.needsReview || reviews.length) + ' نامزد بررسی دستی. ' +
        (errors.length ? 'جزئیات خطا: ' + errors.join('، ') : 'درخواست مستقیم پایان یافت.') +
        ''
      );
      if (!suggestions.length) showToast('منبع تأییدشده‌ای از مسیر مستقیم به دست نیامد؛ پیوندهای بررسی دستی در صورت وجود نمایش داده می‌شوند.');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'آزمون مستقیم NewscastStudio ناموفق بود.';
      setDecorTextStatus(message);
      showToast(message);
    } finally {
      setDecorTextLoading(false);
    }
  };

  const handleOptimizeDecorText = async () => {
    if (decorTextSearchProgramme !== String(form.name || '').trim()) {
      showToast('نتایج جست‌وجو مربوط به نام فعلی برنامه نیست؛ ابتدا جست‌وجوی متن دکور را دوباره اجرا کنید.');
      return;
    }
    const acceptedSources = decorTextSuggestions.filter(item =>
      typeof item?.url === 'string' && /^https:\/\//i.test(item.url) &&
      String(item.excerpt || item.originalExcerpt || '').trim().length >= 80
    );
    if (!acceptedSources.length) {
      showToast('ابتدا جست‌وجو کنید و دست‌کم یک منبع پذیرفته‌شده داشته باشید.');
      return;
    }
    if (!usesCentralApi()) {
      showToast('بهینه‌سازی متن دکور فقط از طریق سرور مرکزی Cloudflare در دسترس است.');
      return;
    }
    setDecorTextOptimizationLoading(true);
    setDecorTextOptimizationPreview(null);
    try {
      const originalDecorDescription = String(form.decorDescription || '').trim();
      const originalDecorSummary = String(form.decorSummary || '').trim();
      const response = await fetchWithSessionRecovery(getCentralApiUrl('optimize-decor-text'), {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          current: {
            name: String(form.name || ''),
            category: String(form.category || ''),
            format: String(form.format || ''),
            source: String(form.source || ''),
            country: String(form.country || ''),
            releaseYear: String(form.releaseYear || ''),
            decorDescription: originalDecorDescription,
            decorSummary: originalDecorSummary,
            sources: acceptedSources.map(item => ({
              title: item.title, url: item.url, originalExcerpt: item.originalExcerpt || item.excerpt,
              translatedExcerpt: item.translationStatus === 'translated' ? item.excerpt : '',
              provider: item.provider || item.sourceType,
            })),
          },
        }),
        signal: AbortSignal.timeout(120000),
      });
      if (await confirmSessionExpiry(response)) return;
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.error) throw new Error(result.error || 'بهینه‌سازی متن دکور ناموفق بود.');
      // The optimizer already returns Persian and validates protected facts.
      // Do not run a second translation pass that could alter names, numbers or citations.
      const decorDescription = String(result.decorDescription || '').trim();
      const decorSummary = String(result.decorSummary || '').trim();
      const usedSourceUrls = Array.isArray(result.usedSourceUrls)
        ? result.usedSourceUrls.filter((url: unknown) => acceptedSources.some(item => item.url === url))
        : [];
      setDecorTextOptimizationPreview({
        model: String(result.model || '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
        originalDecorDescription, originalDecorSummary, decorDescription, decorSummary, usedSourceUrls,
        changes: Array.isArray(result.changes) ? result.changes.filter((item: unknown) => typeof item === 'string').slice(0, 8) : [],
        warnings: [...(Array.isArray(result.warnings) ? result.warnings.filter((item: unknown) => typeof item === 'string').slice(0, 8) : []), ...((decorDescription === originalDecorDescription && decorSummary === originalDecorSummary && !usedSourceUrls.length) ? ['متن اصلی برای حفظ اطلاعات موجود نگه داشته شد؛ خروجی جدیدی با انتساب منبع تولید نشد.'] : [])],
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'بهینه‌سازی متن دکور انجام نشد.');
    } finally {
      setDecorTextOptimizationLoading(false);
    }
  };

  const applyDecorTextOptimization = () => {
    if (!decorTextOptimizationPreview) return;
    const preview = decorTextOptimizationPreview;
    setForm(current => ({
      ...current,
      ...(preview.decorDescription && String(current.decorDescription || '').trim() === preview.originalDecorDescription ? { decorDescription: preview.decorDescription } : {}),
      ...(preview.decorSummary && String(current.decorSummary || '').trim() === preview.originalDecorSummary ? { decorSummary: preview.decorSummary } : {}),
      decorSources: [...(Array.isArray(current.decorSources) ? current.decorSources : []),
        ...decorTextSuggestions.filter(item => preview.usedSourceUrls.includes(item.url)).map(item => ({
          title: String(item.title || 'منبع پژوهش دکور').slice(0, 300),
          url: String(item.url), sourceType: String(item.sourceType || item.provider || 'web'),
          seasonLabel: String(item.seasonLabel || ''),
        })).filter(source => !(Array.isArray(current.decorSources) ? current.decorSources : []).some(existing => existing.url === source.url))
      ].slice(0, 40),
    }));
    setDecorTextOptimizationPreview(null);
    showToast('پیشنهاد بهینه‌سازی دکور در فیلدهای خالی/بدون تغییر اعمال شد؛ متن‌های ویرایش‌شده حفظ شدند.');
  };

  // Automatic web décor research runs independent providers in a bounded fallback chain.
  // The full programme title is sent on every request; a provider is skipped only
  // after a previous provider returned at least one programme-specific accepted source.
  const handleAutomaticDecorResearch = async (researchForm: Partial<TalkShow>): Promise<Partial<TalkShow>> => {
    const title = String(researchForm.name || '').trim();
    if (!title || !usesCentralApi()) {
      setDecorTextStatus(!title ? 'نام کامل برنامه برای پژوهش دکور لازم است.' : 'پژوهش خودکار دکور به سرور مرکزی نیاز دارد.');
      return researchForm;
    }
    const providers = [decorTextProvider] as const;
    const collectedSources: any[] = [];
    const collectedReviews: any[] = [];
    const providerDiagnostics: Array<{ provider: string; sources: number; candidates: number; errors: string[]; error?: string }> = [];
    let enrichedForm: Partial<TalkShow> = { ...researchForm };
    setDecorTextLoading(true);
    setDecorTextStatus('در حال پژوهش خودکار دکور با نام کامل برنامه از سرویس‌های تخصصی…');
    setDecorTextSuggestions([]);
    setDecorTextReviewCandidates([]);
    setDecorTextSearchProgramme('');
    setDecorTextOptimizationPreview(null);
    try {
      const providerResults = await Promise.all(providers.map(async provider => {
        try {
          const response = await fetchWithSessionRecovery(getCentralApiUrl('fetch-show-info'), {
            method: 'POST',
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({
              mode: 'decorTextOnly',
              clientTranslates: true,
              isDecor: true,
              showName: title,
              decorTextProvider: provider,
              includeDirectPublisher: false,
              decorSearchContext: {
                titleAliases: [title],
                category: String(researchForm.category || ''),
                format: String(researchForm.format || ''),
                network: String(researchForm.source || ''),
                country: String(researchForm.country || ''),
                year: String(researchForm.releaseYear || ''),
                textKeywords: ['set design', 'set decoration', 'production design', 'television studio', 'stage design', 'behind the scenes', 'lighting design'],
              },
            }),
            signal: AbortSignal.timeout(150000),
          });
          if (await confirmSessionExpiry(response)) return { provider, sources: [], reviews: [], candidates: 0, errors: [], error: 'session_expired' };
          const payload = await response.json().catch(() => ({}));
          if (!response.ok || payload.error) {
            return { provider, sources: [], reviews: [], candidates: 0, errors: [String(payload.error || 'HTTP_' + response.status)], error: '' };
          }
          const info = payload.info || {};
          const diagnostics = info.decorResearch?.diagnostics || {};
          const sources = (Array.isArray(info.decorTextSuggestions) ? info.decorTextSuggestions : [])
            .filter((item: any) => typeof item?.url === 'string' && /^https:\/\//i.test(item.url) &&
              typeof item?.excerpt === 'string' && item.excerpt.trim().length >= 80)
            .map((item: any) => ({ ...item, provider }));
          const reviews = Array.isArray(info.decorResearch?.reviewCandidates) ? info.decorResearch.reviewCandidates : [];
          const errors = Array.isArray(diagnostics.errors) ? diagnostics.errors.map((value: unknown) => String(value)) : [];
          return {
            provider, sources, reviews,
            candidates: Number(diagnostics.rawCandidates ?? diagnostics.searchResults ?? diagnostics.rawSearchResults ?? 0),
            errors, error: '',
          };
        } catch (error) {
          return {
            provider, sources: [], reviews: [], candidates: [], errors: [],
            error: error instanceof Error ? error.name + ': ' + error.message : String(error),
          };
        }
      }));
      for (const result of providerResults) {
        providerDiagnostics.push({
          provider: result.provider, sources: result.sources.length, candidates: Number(result.candidates || 0),
          errors: result.errors, ...(result.error ? { error: result.error } : {}),
        });
        collectedSources.push(...result.sources);
        collectedReviews.push(...result.reviews);
      }

      const decorSourceScore = (item: any) => {
        const titleText = String(item.title || '').toLowerCase();
        const urlText = String(item.url || '').toLowerCase();
        return (/(?:broadcast|television|tv)\s+(?:set|studio)\s+design|(?:set|studio|stage)\s+(?:design|gallery|tour|reveal)|production design/.test(titleText) ? 100 : 0)
          + (/(?:newscaststudio|setstudio|scottfleary|jackmorton|consortiumstudios|goodnight)/.test(urlText) ? 25 : 0)
          + (/(?:designed by|production designer|set designer|scenic designer|fabricated by|built by)/i.test(String(item.originalExcerpt || item.excerpt || '')) ? 10 : 0);
      };
      const rawUniqueSources = [...new Map(collectedSources.map(item => [item.url, item])).values()]
        .sort((a, b) => decorSourceScore(b) - decorSourceScore(a)).slice(0, 20);
      const automaticTranslationFields: Record<string, string> = {};
      rawUniqueSources.slice(0, 3).forEach((item: any, index: number) => {
        automaticTranslationFields['source_' + index] = String(item?.excerpt || item?.originalExcerpt || '').slice(0, 2200);
      });
      const automaticTranslations = await translateFieldsToPersianInBrowser(automaticTranslationFields, [
        title, String(researchForm.source || ''), ...(researchForm.keyCredits?.hosts || []), ...(researchForm.keyCredits?.cast || []),
      ]);
      const uniqueSources = rawUniqueSources.map((item: any, index: number) => {
        const excerpt = String(item?.excerpt || item?.originalExcerpt || '');
        const persianCount = (excerpt.match(/[\u0600-\u06FF\u0750-\u077F\uFE70-\uFEFF]/g) || []).length;
        const latinCount = (excerpt.match(/[A-Za-z]/g) || []).length;
        const translated = automaticTranslations.translations['source_' + index] || '';
        const isPersian = persianCount >= 3 && persianCount >= latinCount * 1.25;
        return {
          ...item,
          excerpt: translated || excerpt,
          translationStatus: translated || isPersian ? 'translated' : 'untranslated',
        };
      });
      const uniqueReviews = [...new Map(collectedReviews.filter(item => item?.url).map(item => [item.url, item])).values()].slice(0, 72);
      const titleRows = [
        ...uniqueReviews.map((item: any, index: number) => ({ key: 'review_' + index, title: String(item.title || item.url || '').trim().slice(0, 500) })),
        ...uniqueSources.slice(4).map((item: any, index: number) => ({ key: 'source_' + index, title: String(item.title || item.url || '').trim().slice(0, 500) })),
      ].filter(item => item.title);
      const titleMarkers = titleRows.map((_, index) => 'ZXQTITLESEP' + index + 'ZXQ');
      const combinedDecorTitles = titleRows.map((item, index) => item.title + ' ' + titleMarkers[index]).join(' | ');
      const translatedDecorTitles = titleRows.length
        ? await translateFieldsToPersianInBrowser({ combinedDecorTitles }, [
            title, String(researchForm.source || ''), ...(researchForm.keyCredits?.hosts || []), ...(researchForm.keyCredits?.cast || []), ...titleMarkers,
          ])
        : { translations: {}, failed: [] };
      const translatedTitleSegments = String(translatedDecorTitles.translations.combinedDecorTitles || '').split(/ZXQTITLESEP\d+ZXQ/);
      const translatedTitleByKey: Record<string, string> = {};
      titleRows.forEach((item, index) => {
        const translatedTitle = String(translatedTitleSegments[index] || '').replace(/^[\s|,;:]+|[\s|,;:]+$/g, '').trim();
        translatedTitleByKey[item.key] = translatedTitle || item.title;
      });
      const reviewsWithPersianTitles = uniqueReviews.map((item: any, index: number) => ({
        ...item,
        translatedTitle: translatedTitleByKey['review_' + index] || String(item.title || item.url || ''),
      }));
      const sourcesWithPersianTitles = uniqueSources.map((item: any, index: number) => ({
        ...item,
        ...(index >= 4 ? { translatedTitle: translatedTitleByKey['source_' + (index - 4)] || String(item.title || item.url || '') } : {}),
      }));
      setDecorTextSuggestions(sourcesWithPersianTitles);
      setDecorTextReviewCandidates(reviewsWithPersianTitles);
      setExpandedDecorReviewUrl('');
      setDecorTextSearchProgramme(uniqueSources.length ? title : '');

      if (uniqueSources.length) {
        let summary = '';
        let description = '';
        let optimizationWarning = '';
        const hasEmptyDecorField = !String(researchForm.decorSummary || '').trim() ||
          !String(researchForm.decorDescription || '').trim();
        if (hasEmptyDecorField && usesCentralApi()) {
          try {
            const optimizationResponse = await fetchWithSessionRecovery(getCentralApiUrl('optimize-decor-text'), {
              method: 'POST',
              cache: 'no-store',
              headers: { 'Content-Type': 'application/json', ...authHeaders() },
              body: JSON.stringify({
                current: {
                  name: title,
                  category: String(researchForm.category || ''),
                  format: String(researchForm.format || ''),
                  source: String(researchForm.source || ''),
                  country: String(researchForm.country || ''),
                  releaseYear: String(researchForm.releaseYear || ''),
                  keyCredits: researchForm.keyCredits || {},
                  decorSummary: String(researchForm.decorSummary || ''),
                  decorDescription: String(researchForm.decorDescription || ''),
                  sources: uniqueSources.slice(0, 12).map((item: any) => ({
                    title: item.title,
                    url: item.url,
                    originalExcerpt: item.originalExcerpt || item.excerpt,
                    translatedExcerpt: item.translationStatus === 'translated' ? item.excerpt : '',
                    provider: item.provider || item.sourceType,
                  })),
                },
              }),
              signal: AbortSignal.timeout(120000),
            });
            if (await confirmSessionExpiry(optimizationResponse)) throw new Error('نشست کاربری منقضی شده است.');
            const optimizationPayload = await optimizationResponse.json().catch(() => ({}));
            if (!optimizationResponse.ok || optimizationPayload.error) {
              optimizationWarning = String(optimizationPayload.error || 'بهینه‌سازی مستند متن دکور انجام نشد.');
            } else {
              summary = String(optimizationPayload.decorSummary || '').trim();
              description = String(optimizationPayload.decorDescription || '').trim();
              const used = Array.isArray(optimizationPayload.usedSourceUrls)
                ? optimizationPayload.usedSourceUrls.filter((url: unknown) => uniqueSources.some(item => item.url === url))
                : [];
              if (!used.length || (!summary && !description)) {
                summary = '';
                description = '';
                optimizationWarning = 'منابع پیدا شدند، اما شواهد کافی برای تولید متن دکورِ مستند وجود نداشت؛ متن خام وارد فیلدها نشد.';
              }
              const optimizerWarnings = Array.isArray(optimizationPayload.warnings)
                ? optimizationPayload.warnings.map((value: unknown) => String(value)).filter(Boolean).slice(0, 3)
                : [];
              if (optimizerWarnings.length) optimizationWarning = [optimizationWarning, ...optimizerWarnings].filter(Boolean).join('؛ ');
            }
          } catch (error) {
            optimizationWarning = error instanceof Error ? error.message : 'بهینه‌سازی متن دکور ناموفق بود.';
          }
        }
        const existingSources = Array.isArray(researchForm.decorSources) ? researchForm.decorSources : [];
        const knownUrls = new Set(existingSources.map(source => source.url));
        const additions = uniqueSources
          .filter((item: any) => !knownUrls.has(item.url))
          .map((item: any) => ({
            title: String(item.title || 'منبع پژوهش دکور').slice(0, 300),
            url: String(item.url),
            sourceType: String(item.sourceType || item.provider || 'web'),
            seasonLabel: String(item.seasonLabel || ''),
          }));
        enrichedForm = {
          ...researchForm,
          decorSummary: String(researchForm.decorSummary || '').trim() || summary,
          decorDescription: String(researchForm.decorDescription || '').trim() || description,
          decorSources: [...existingSources, ...additions].slice(0, 40),
        };
        setForm(current => {
          const next = { ...current };
          if (!String(current.decorSummary || '').trim() && summary) next.decorSummary = summary;
          if (!String(current.decorDescription || '').trim() && description) next.decorDescription = description;
          const currentSources = Array.isArray(current.decorSources) ? current.decorSources : [];
          const currentUrls = new Set(currentSources.map(source => source.url));
          const currentAdditions = additions.filter(source => !currentUrls.has(source.url));
          next.decorSources = [...currentSources, ...currentAdditions].slice(0, 40);
          return next;
        });

        const scope = String(editingShow?.num ?? 'new') + ':' + title;
        const sourceImages = uniqueSources.flatMap((item: any) =>
          (Array.isArray(item.decorImages) ? item.decorImages : [])
            .filter((image: any) => typeof image?.url === 'string' && /^https:\/\//i.test(image.url))
            .map((image: any) => ({
              url: image.url,
              sourceUrl: /^https:\/\//i.test(String(image.sourceUrl || '')) ? image.sourceUrl : item.url,
              description: String(image.description || item.title || 'تصویر استخراج‌شده از منبع پژوهش دکور').slice(0, 1200),
              licenseStatus: 'unknown' as const,
              license: 'مجوز بازنشر از صفحهٔ ناشر تأیید نشده است',
            }))
        );
        if (sourceImages.length) {
          setDiscoveredDecorCandidates(current => {
            const existing = current?.scope === scope ? current.items : [];
            const known = new Set(existing.map(item => item.url));
            return { scope, items: [...existing, ...sourceImages.filter(item => !known.has(item.url))].slice(0, 20) };
          });
        }
        setDecorTextStatus('پژوهش خودکار: ' + uniqueSources.length.toLocaleString('fa-IR') +
          ' منبع دارای شواهد مستقیم؛ هر سه سرویس مستقل بررسی شدند. ' +
          ((summary || description) ? 'متن فارسیِ مستند با مسیر بهینه‌سازی تولید شد و فقط فیلدهای خالی تکمیل شدند.' :
            hasEmptyDecorField ? 'منابع برای بررسی ذخیره شدند؛ شواهد کافی برای تولید متن مستند به دست نیامد یا بهینه‌سازی ناموفق بود، بنابراین متن خام وارد فیلدها نشد.' :
              'مقادیر قبلی خلاصه و توضیحات حفظ شدند و فقط منابع جدید به فهرست منابع افزوده شدند.') +
          (optimizationWarning ? ' هشدار: ' + optimizationWarning : '') + ' ' +
          providerDiagnostics.map(item => item.provider + ': ' + item.sources + ' منبع' +
            (item.errors.length ? ' (' + item.errors.join('، ') + ')' : item.error ? ' (' + item.error + ')' : '')).join('؛ '));
      } else {
        setDecorTextStatus('منبع مرتبط و قابل‌تطبیق برای این برنامه پیدا نشد. ' +
          providerDiagnostics.map(item => item.provider + ': ' +
            (item.error || (item.candidates + ' نامزد خام، ' + item.sources + ' منبع پذیرفته‌شده') +
              (item.errors.length ? '؛ ' + item.errors.join('، ') : ''))).join('؛ '));
      }
      return enrichedForm;
    } finally {
      setDecorTextLoading(false);
    }
  };

  const appendDecorSuggestionToField = (item: { title: string; url: string; excerpt: string; sourceType?: string; seasonLabel?: string }, target: 'decorSummary' | 'decorDescription') => {
    const excerpt = String(item.excerpt || '').trim();
    const sourceLine = '\nمنبع: ' + (item.title || 'منبع دکور') + ' — ' + item.url;
    const addition = (excerpt + sourceLine).trim();
    if (!addition) return;
    setForm(current => {
      const existing = String(current[target] || '').trim();
      const nextText = existing ? existing + '\n\n' + addition : addition;
      const sources = Array.isArray(current.decorSources) ? current.decorSources : [];
      const alreadySaved = sources.some(source => source.url === item.url);
      return {
        ...current,
        [target]: nextText.slice(0, target === 'decorSummary' ? 5000 : 100000),
        decorSources: alreadySaved ? sources : [...sources, { title: item.title, url: item.url, sourceType: item.sourceType || 'web', seasonLabel: item.seasonLabel || '' }].slice(0, 40),
      };
    });
    showToast(target === 'decorSummary' ? 'منبع به خلاصه دکور افزوده شد.' : 'منبع به توضیحات تفصیلی دکور افزوده شد.');
  };

  const handleOptimizeProgramText = async () => {
    const originalDescription = String(form.descriptionFa || '').trim();
    const originalSummary = String(form.summary || '').trim();
    if (!originalDescription && !originalSummary) {
      showToast('ابتدا متن «دربارهٔ برنامه» یا «خلاصه محتوایی برنامه» را وارد کنید.');
      return;
    }
    if (!usesCentralApi()) {
      showToast('بهینه‌سازی متن فقط از طریق سرور مرکزی Cloudflare در دسترس است.');
      return;
    }
    setProgramTextOptimizationLoading(true);
    setProgramTextOptimizationPreview(null);
    try {
      const response = await fetchWithSessionRecovery(getCentralApiUrl('optimize-program-text'), {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          current: {
            name: String(form.name || ''),
            category: String(form.category || ''),
            format: String(form.format || ''),
            source: String(form.source || ''),
            country: String(form.country || ''),
            releaseYear: String(form.releaseYear || ''),
            keyCredits: form.keyCredits || { cast: [], directors: [], hosts: [] },
            descriptionFa: originalDescription,
            summary: originalSummary,
          },
        }),
        signal: AbortSignal.timeout(90000),
      });
      if (await confirmSessionExpiry(response)) return;
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.error) throw new Error(result.error || 'بهینه‌سازی متن ناموفق بود.');
      // Do not translate model output a second time: exact names, dates and
      // protected facts have already been checked by the server-side optimizer.
      const nextDescription = String(result.descriptionFa || '').trim();
      const nextSummary = String(result.summary || '').trim();
      if ((originalDescription && !nextDescription) || (originalSummary && !nextSummary)) {
        throw new Error('مدل برای یکی از فیلدهای دارای متن، خروجی معتبر نداد؛ متن اصلی حفظ شد.');
      }
      setProgramTextOptimizationPreview({
        model: String(result.model || '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
        originalDescription,
        originalSummary,
        descriptionFa: nextDescription,
        summary: nextSummary,
        changes: Array.isArray(result.changes) ? result.changes.filter((item: unknown) => typeof item === 'string').slice(0, 8) : [],
        warnings: Array.isArray(result.warnings) ? result.warnings.filter((item: unknown) => typeof item === 'string').slice(0, 8) : [],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'بهینه‌سازی متن انجام نشد.';
      showToast(message);
    } finally {
      setProgramTextOptimizationLoading(false);
    }
  };

  const applyProgramTextOptimization = () => {
    if (!programTextOptimizationPreview) return;
    const preview = programTextOptimizationPreview;
    setForm(current => ({
      ...current,
      ...(String(current.descriptionFa || '').trim() === preview.originalDescription ? { descriptionFa: preview.descriptionFa } : {}),
      ...(String(current.summary || '').trim() === preview.originalSummary ? { summary: preview.summary } : {}),
    }));
    setProgramTextOptimizationPreview(null);
    showToast('فقط فیلدهایی که از زمان پیش‌نمایش تغییر نکرده‌اند بهینه شدند؛ متن‌های ویرایش‌شده حفظ شدند. برای ثبت نهایی، برنامه را ذخیره کنید.');
  };

  const handleProgramAnalysis = async (analysisForm: Partial<TalkShow> = form, options: { autoApply?: boolean } = {}) => {
    setProgramAnalysisLoading(true);
    setProgramAnalysisPreview(null);
    setProgramAnalysisNotice('');
    try {
      if (!usesCentralApi()) {
        const notice = 'برای تحلیل وب‌محور دکور، ابتدا اتصال سرور مرکزی را در تنظیمات سرور فعال کنید.';
        setProgramAnalysisNotice(notice);
        showToast(notice);
        return;
      }
      const analysisCurrent: Record<string, any> = {
        name: String(analysisForm.name || '').trim(),
        size: analysisForm.size || '',
        viewers: analysisForm.viewers || '',
        spaceType: analysisForm.spaceType || '',
        style: analysisForm.style || '',
        colorMood: analysisForm.colorMood || '',
              effects: analysisForm.effects || '',
        lighting: analysisForm.lighting || '',
          decorSummary: analysisForm.decorSummary || '',
        decorDescription: analysisForm.decorDescription || '',
      };
      if (!analysisCurrent.name) {
        const notice = 'برای پژوهش وب‌محور، ابتدا نام برنامه را وارد کنید.';
        setProgramAnalysisNotice(notice);
        showToast(notice);
        return;
      }
      let discoveryInfo: Record<string, any> | null = null;
      let discoveryHash = 2166136261;
      const discoveryFingerprint = 'decor-web-research-v1|' + analysisCurrent.name.normalize('NFKC').toLocaleLowerCase().trim();
      for (let index = 0; index < discoveryFingerprint.length; index += 1) {
        discoveryHash = Math.imul(discoveryHash ^ discoveryFingerprint.charCodeAt(index), 16777619);
      }
      const discoveryCacheKey = 'bankresaneh_decor_web_research_' + (discoveryHash >>> 0).toString(36);
      try {
        const cachedDiscovery = JSON.parse(localStorage.getItem(discoveryCacheKey) || 'null');
        if (cachedDiscovery?.info && Number.isFinite(cachedDiscovery.savedAt) && Date.now() - cachedDiscovery.savedAt < 12 * 60 * 60 * 1000) {
          discoveryInfo = cachedDiscovery.info;
          showToast('منابع وبِ ذخیره‌شده بازیابی شدند؛ جست‌وجوی تکراری انجام نشد.');
        }
      } catch { /* Continue with a live web search when the local cache is unavailable. */ }
      if (!discoveryInfo) {
        showToast('در حال جست‌وجوی منابع وب، فصل‌ها و تصاویر دکور…');
        const discoveryResponse = await fetchWithSessionRecovery(getCentralApiUrl('fetch-show-info'), {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({
            showName: analysisCurrent.name,
            mode: 'decorResearch',
            decorTextProvider,
            isDecor: true,
            decorSearchContext: { titleAliases: [analysisCurrent.name] },
          }),
          signal: AbortSignal.timeout(45000),
        });
        if (await confirmSessionExpiry(discoveryResponse)) return;
        const discoveryData = await discoveryResponse.json().catch(() => ({}));
        if (!discoveryResponse.ok || discoveryData.error) {
          const notice = discoveryData.error || 'جست‌وجوی منابع وب برای دکور ناموفق بود.';
          setProgramAnalysisNotice(notice);
          showToast(notice);
          return;
        }
        discoveryInfo = discoveryData.info && typeof discoveryData.info === 'object' ? discoveryData.info : {};
        try { localStorage.setItem(discoveryCacheKey, JSON.stringify({ savedAt: Date.now(), info: discoveryInfo })); }
        catch { /* A full or disabled localStorage must not block analysis. */ }
      }
      const resolvedDiscoveryInfo = discoveryInfo || {};
      const webImages = Array.isArray(resolvedDiscoveryInfo.decorImages) ? resolvedDiscoveryInfo.decorImages.slice(0, 3) : [];
      const webResearch = resolvedDiscoveryInfo.decorResearch && typeof resolvedDiscoveryInfo.decorResearch === 'object'
        ? resolvedDiscoveryInfo.decorResearch : { sources: [] };
      // Always ask the central analysis endpoint to classify the discovery result.
      // It either runs documentary-only synthesis when valid text exists, or returns
      // precise search diagnostics when neither text nor verified decor images exist.
      analysisCurrent.webImages = webImages;
      analysisCurrent.webResearch = webResearch;
      let selectedAnalysisModel = 'deepseek-v4-pro';
      let selectedAnalysisProvider = 'deepseek';
      let selectedAnalysisFallbackMode: 'manual' | 'workers-ai' = 'workers-ai';
      let canUseAnalysisCache = true;
      if (usesCentralApi()) {
        try {
          const settingsResponse = await fetchWithSessionRecovery(getCentralApiUrl('settings/ai'), {
            method: 'GET', cache: 'no-store', headers: authHeaders(),
          });
          if (await confirmSessionExpiry(settingsResponse)) return;
          const settingsData = await settingsResponse.json().catch(() => ({}));
          if (!settingsResponse.ok || !['deepseek', 'gemini', 'openai', 'qwen-workers-ai'].includes(settingsData.textProvider || 'deepseek')) {
            canUseAnalysisCache = false;
          } else {
            selectedAnalysisProvider = settingsData.decorProvider || settingsData.textProvider || 'qwen-workers-ai';
            selectedAnalysisFallbackMode = settingsData.fallbackMode === 'manual' ? 'manual' : 'workers-ai';
            selectedAnalysisModel = selectedAnalysisProvider === 'gemini'
              ? (settingsData.geminiModel || 'gemini-2.5-flash')
              : selectedAnalysisProvider === 'openai'
                ? (settingsData.openaiModel || 'gpt-4.1-mini')
                : selectedAnalysisProvider === 'qwen-workers-ai'
                  ? (settingsData.qwenWorkersAiModel || '@cf/qwen/qwen3.8-27b')
                  : (settingsData.deepSeekModel || 'deepseek-v4-pro');
            if (selectedAnalysisProvider === 'deepseek' && !['deepseek-v4-pro', 'deepseek-flash'].includes(selectedAnalysisModel)) canUseAnalysisCache = false;
          }
        } catch { canUseAnalysisCache = false; }
      }
      const primaryResultProvider = selectedAnalysisProvider === 'qwen-workers-ai' ? 'cloudflare-workers-ai-qwen' : selectedAnalysisProvider;
      const fallbackResultProviders = selectedAnalysisProvider === 'qwen-workers-ai'
        ? ['cloudflare-workers-ai-moondream', 'cloudflare-workers-ai-mistral']
        : ['cloudflare-workers-ai-qwen', 'cloudflare-workers-ai-moondream', 'cloudflare-workers-ai-mistral'];
      const expectedResultProviders = selectedAnalysisFallbackMode === 'manual' ? [primaryResultProvider] : [primaryResultProvider, ...fallbackResultProviders];
      const expectedResultModels = selectedAnalysisFallbackMode === 'manual'
        ? [selectedAnalysisModel]
        : [selectedAnalysisModel, '@cf/qwen/qwen3.8-27b', '@cf/moondream/moondream3.1-9B-A2B', '@cf/mistralai/mistral-small-3.1-24b-instruct'];
      const cachePayload = JSON.stringify({ promptVersion: 'decor-web-only-season-aware-v1', selectedAnalysisProvider, selectedAnalysisModel, selectedAnalysisFallbackMode, current: analysisCurrent });
      let cacheHash = 2166136261;
      for (let index = 0; index < cachePayload.length; index += 1) {
        cacheHash = Math.imul(cacheHash ^ cachePayload.charCodeAt(index), 16777619);
      }
      let cacheUserKey = 'user';
      try {
        const cachedUser = JSON.parse(localStorage.getItem('bankresaneh_user') || 'null');
        if (cachedUser?.id !== undefined && cachedUser?.id !== null) cacheUserKey = String(cachedUser.id);
      } catch { /* Keep a browser-local cache key when the user cache is unavailable. */ }
      const cacheKey = 'bankresaneh_program_analysis_cache_' + cacheUserKey;
      let result: any = null;
      try {
        const cached = JSON.parse(localStorage.getItem(cacheKey) || 'null');
        if (canUseAnalysisCache && cached?.fingerprint === (cacheHash >>> 0).toString(36) &&
            Number.isFinite(cached?.savedAt) && Date.now() - cached.savedAt < 24 * 60 * 60 * 1000 &&
            cached?.result && expectedResultProviders.includes(cached.result.provider) && expectedResultModels.includes(cached.result.model)) {
          result = cached.result;
          showToast('تحلیل قبلی همین اطلاعات بازیابی شد؛ درخواست هوش مصنوعی جدیدی ارسال نشد.');
        }
      } catch { /* Ignore unavailable or malformed local cache. */ }

      if (!result) {
        showToast('منابع وب آماده شدند؛ در حال تحلیل تصاویر و تدوین گزارش دکور…');
        const response = await fetchWithSessionRecovery(getCentralApiUrl('program-analysis'), {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ current: analysisCurrent }),
          signal: AbortSignal.timeout(90000),
        });
        if (await confirmSessionExpiry(response)) return;
        result = await response.json().catch(() => ({}));
        if (!response.ok || result.error) {
          const notice = result.error || 'تحلیل دکور انجام نشد؛ اطلاعات فرم بدون تغییر ماند.';
          setProgramAnalysisNotice(notice);
          showToast(notice);
          return;
        }
        if (result.analysisAvailable === false) {
          const diagnosticLines = Array.isArray(result.warnings)
            ? result.warnings.filter((item: unknown) => typeof item === 'string' && item.trim())
            : [];
          const notice = diagnosticLines.length
            ? diagnosticLines.join('\n')
            : 'برای تحلیل وب‌محور، منبع معتبر کافی از وب پیدا نشد؛ هیچ فیلدی تغییر نکرد.';
          setProgramAnalysisNotice(notice);
          showToast(diagnosticLines[0] || notice);
          return;
        }
        if (canUseAnalysisCache && expectedResultProviders.includes(result.provider) && expectedResultModels.includes(result.model)) {
          try {
            localStorage.setItem(cacheKey, JSON.stringify({
              fingerprint: (cacheHash >>> 0).toString(36),
              savedAt: Date.now(),
              result,
            }));
          } catch { /* A full or disabled localStorage must not block analysis. */ }
        }
      }
      setProgramAnalysisNotice('');
      const overview = typeof result.overview === 'string' ? result.overview.trim() : '';
      const identityAssessment = typeof result.identityAssessment === 'string' ? result.identityAssessment.trim() : '';
      const formatAssessment = typeof result.formatAssessment === 'string' ? result.formatAssessment.trim() : '';
      const coherenceAssessment = typeof result.coherenceAssessment === 'string' ? result.coherenceAssessment.trim() : '';
      const productionAssessment = typeof result.productionAssessment === 'string' ? result.productionAssessment.trim() : '';
      const recommendations = Array.isArray(result.recommendations) ? result.recommendations.filter((item: unknown) => typeof item === 'string' && item.trim()) : [];
      const fieldReviews = Array.isArray(result.fieldReviews) ? result.fieldReviews : [];
      const proposedFields = Array.isArray(result.proposedFields) ? result.proposedFields.filter((item: any) => item && typeof item.field === 'string' && typeof item.proposedValue === 'string' && item.proposedValue.trim() && ((Array.isArray(item.sourceUrls) && item.sourceUrls.length) || (Array.isArray(item.imageNumbers) && item.imageNumbers.length))) : [];
      setSelectedProgramProposalFields(proposedFields.map((item: any) => item.field));
      const warnings = Array.isArray(result.warnings) ? result.warnings.filter((item: unknown) => typeof item === 'string' && item.trim()) : [];
      const sources = Array.isArray(result.sources) ? result.sources.filter((item: any) => item && typeof item.url === 'string' && item.url.startsWith('https://')).slice(0, 12) : [];
      if (typeof result.providerWarning === 'string' && result.providerWarning.trim()) warnings.unshift(result.providerWarning.trim());
      const note = typeof result.note === 'string' ? result.note.trim() : '';
      const providerLabel = result.provider === 'deepseek' ? 'DeepSeek' :
        result.provider === 'cloudflare-workers-ai' ? 'Cloudflare Workers AI (Llama)' :
          result.provider === 'cloudflare-workers-ai-qwen' ? 'Qwen روی Cloudflare Workers AI' :
            result.provider === 'cloudflare-workers-ai-moondream' ? 'Moondream روی Cloudflare Workers AI' :
              result.provider === 'cloudflare-workers-ai-mistral' ? 'Mistral روی Cloudflare Workers AI' :
                result.provider === 'gemini' ? 'Google Gemini' :
                  result.provider === 'openai' ? 'OpenAI' : 'نامشخص';
      const modelLabel = typeof result.model === 'string' ? result.model : 'مدل اعلام نشده';
      const usage = result.usage && typeof result.usage === 'object' ? result.usage : null;
      const totalTokens = Number(usage?.totalTokens || 0);
      const usageLabel = usage
        ? (usage.usageAvailable && Number.isFinite(totalTokens) && totalTokens > 0 ? totalTokens.toLocaleString('fa-IR') + ' توکن' : 'مصرف توکن از سرویس گزارش نشد') +
          ' · ' + Number(usage.totalCalls || 0).toLocaleString('fa-IR') + ' فراخوانی (' + Number(usage.visionCalls || 0).toLocaleString('fa-IR') + ' تصویری + ' + Number(usage.synthesisCalls || 0).toLocaleString('fa-IR') + ' جمع‌بندی)'
        : '';
      const fullText = [
        'تحلیل دکور — موتور: ' + providerLabel + ' — مدل: ' + modelLabel,
        productionAssessment ? 'خلاصه شواهد دکور\n' + productionAssessment : '',
        ...proposedFields.map((item: any) => [
          (item.label || item.field) + ': ' + item.proposedValue,
          item.rationale ? 'دلیل: ' + item.rationale : '',
          item.evidence ? 'شاهد: ' + item.evidence : '',
          item.imageNumbers?.length ? 'تصاویر شاهد: ' + item.imageNumbers.join('، ') : '',
        ].filter(Boolean).join('\n')),
        warnings.length ? 'محدودیت شواهد\n' + warnings.join('\n') : '',
        note,
        sources.length ? 'منابع وب\n' + sources.map((item: any) => (item.title || 'منبع') + (item.seasonLabel ? ' — ' + item.seasonLabel : '') + '\n' + item.url).join('\n') : '',
      ].filter(Boolean).join('\n\n');
      if (!fullText.trim()) {
        showToast('تحلیل قابل ثبت تولید نشد؛ اطلاعات برنامه بدون تغییر ماند.');
        return;
      }
      setProgramAnalysisPreview({
        providerLabel, modelLabel, usageLabel,
        overview, identityAssessment, formatAssessment, coherenceAssessment, productionAssessment,
        recommendations, fieldReviews, proposedFields,
        suggestions: result.suggestions && typeof result.suggestions === 'object' ? result.suggestions : {},
        warnings, note, sources, fullText,
      });
      if (options.autoApply) {
        const allowedAutoFields = new Set(['size', 'viewers', 'spaceType', 'style', 'colorMood', 'effects', 'lighting', 'decorSummary', 'decorDescription']);
        const reportText = productionAssessment.slice(0, 5000);
        const reportSummary = reportText.split(/(?<=[.!؟؛])\s+/).slice(0, 2).join(' ').trim().slice(0, 900);
        setForm(current => {
          const next = { ...current };
          for (const item of proposedFields) {
            if (!allowedAutoFields.has(item.field) || !String(item.proposedValue || '').trim()) continue;
            if (!String((current as any)[item.field] || '').trim()) (next as any)[item.field] = item.proposedValue.trim();
          }
          if (!String((next as any).decorSummary || '').trim() && reportSummary) next.decorSummary = reportSummary;
          if (!String((next as any).decorDescription || '').trim() && reportText) next.decorDescription = reportText;
          if ((!Array.isArray(current.decorSources) || current.decorSources.length === 0) && sources.length) {
            next.decorSources = sources.map(item => ({ title: item.title, url: item.url, sourceType: item.sourceType || '', seasonLabel: item.seasonLabel || '' }));
          }
          return next;
        });
      }
    } catch (error) {
      console.error('[program-analysis] request failed', error);
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      const notice = timedOut
        ? 'زمان مجاز جست‌وجو یا تحلیل تمام شد؛ هیچ فیلدی تغییر نکرد. دوباره تلاش کن؛ اگر جست‌وجو کامل شده باشد، منابع وب بازیابی می‌شوند.'
        : 'تحلیل دکور ناموفق بود؛ اطلاعات برنامه تغییر نکردند.';
      setProgramAnalysisNotice(notice);
      showToast(notice);
    } finally {
      setProgramAnalysisLoading(false);
    }
  };

  const handleIndependentQwenDecorAnalysis = async (analysisForm: Partial<TalkShow> = form) => {
    setQwenDecorLoading(true);
    setProgramAnalysisPreview(null);
    setProgramAnalysisNotice('');
    try {
      if (!usesCentralApi()) throw new Error('برای تحلیل مستقل Qwen، اتصال سرور مرکزی را فعال کنید.');
      const current = {
        name: String(analysisForm.name || '').trim(),
        category: String(analysisForm.category || ''),
        format: String(analysisForm.format || ''),
        descriptionFa: String(analysisForm.descriptionFa || ''),
        summary: String(analysisForm.summary || ''),
        releaseYear: String(analysisForm.releaseYear || ''),
        country: String(analysisForm.country || ''),
        source: String(analysisForm.source || ''),
        topicTags: Array.isArray(analysisForm.topicTags) ? analysisForm.topicTags : [],
        size: String(analysisForm.size || ''),
        viewers: String(analysisForm.viewers || ''),
        spaceType: String(analysisForm.spaceType || ''),
        style: String(analysisForm.style || ''),
        colorMood: String(analysisForm.colorMood || ''),
        effects: String(analysisForm.effects || ''),
        lighting: String(analysisForm.lighting || ''),
        decorSummary: String(analysisForm.decorSummary || ''),
        decorDescription: String(analysisForm.decorDescription || ''),
      };
      if (!current.name) throw new Error('ابتدا نام برنامه را وارد کنید.');
      const response = await fetchWithSessionRecovery('/api/central/v1/decor-ai-analysis', {
        method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ current }),
        signal: AbortSignal.timeout(45000),
      });
      if (await confirmSessionExpiry(response)) return;
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.error) throw new Error(result.error || 'تحلیل مستقل Qwen ناموفق بود.');
      const proposedFields = Array.isArray(result.proposedFields) ? result.proposedFields.filter((item: any) =>
        item && typeof item.field === 'string' && typeof item.proposedValue === 'string' &&
        item.proposedValue.trim() && item.contextEvidence === true
      ) : [];
      const warnings = Array.isArray(result.warnings) ? result.warnings.filter((item: unknown) => typeof item === 'string' && item.trim()) : [];
      if (!proposedFields.length && !String(result.overview || result.productionAssessment || '').trim()) {
        const notice = warnings.join('\n') || 'Qwen از متن موجود شاهد مستقیمی برای تکمیل فیلدهای خالی پیدا نکرد؛ فرم بدون تغییر ماند.';
        setProgramAnalysisNotice(notice);
        showToast(notice);
        return;
      }
      setSelectedProgramProposalFields(proposedFields.map((item: any) => item.field));
      const providerLabel = 'Qwen مستقل · بدون جست‌وجوی وب';
      const modelLabel = String(result.model || '@cf/qwen/qwen3.8-27b');
      const usage = result.usage && typeof result.usage === 'object' ? result.usage : null;
      const usageLabel = usage
        ? (usage.usageAvailable && Number(usage.totalTokens || 0) > 0 ? Number(usage.totalTokens).toLocaleString('fa-IR') + ' توکن' : 'مصرف توکن از سرویس گزارش نشد') + ' · فقط ۱ فراخوانی متنی'
        : '';
      const overview = String(result.overview || '').trim();
      const productionAssessment = String(result.productionAssessment || '').trim();
      const fullText = [
        'تحلیل مستقل دکور — موتور: Qwen روی Cloudflare Workers AI',
        overview,
        productionAssessment,
        ...proposedFields.map((item: any) => [item.label + ': ' + item.proposedValue, 'دلیل: ' + item.rationale, 'شاهد از متن فرم: ' + item.evidence].join('\n')),
        warnings.length ? 'محدودیت‌ها:\n' + warnings.join('\n') : '',
        String(result.note || ''),
      ].filter(Boolean).join('\n\n');
      setProgramAnalysisPreview({
        providerLabel, modelLabel, usageLabel, overview,
        identityAssessment: '', formatAssessment: '', coherenceAssessment: '',
        productionAssessment, recommendations: [], fieldReviews: [], proposedFields,
        suggestions: {}, warnings, note: String(result.note || ''),
        sources: [], fullText,
      });
      if (warnings.length) setProgramAnalysisNotice(warnings.join('\n'));
      showToast(proposedFields.length
        ? 'Qwen مستقل پیشنهادهای مستند از متن فرم را آماده کرد؛ برای انتقال، آن‌ها را بررسی و تأیید کن.'
        : 'Qwen فقط گزارش محدود از متن فرم تولید کرد؛ هیچ فیلدی خودکار تغییر نکرد.');
    } catch (error) {
      const notice = error instanceof Error ? error.message : 'تحلیل مستقل Qwen ناموفق بود.';
      setProgramAnalysisNotice(notice);
      showToast(notice);
    } finally {
      setQwenDecorLoading(false);
    }
  };

  const goToProgramAnalysisSection = (section: 'content' | 'format' | 'decor') => {
    const targetId = section === 'content' ? 'program-content-fields' : section === 'format' ? 'program-format-fields' : 'program-decor-fields';
    document.getElementById(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const applyProgramAnalysisSection = (section: 'decor') => {
    const allowed = new Set(['size', 'viewers', 'spaceType', 'style', 'colorMood', 'effects', 'lighting', 'decorSummary', 'decorDescription']);
    const selectedItems = (programAnalysisPreview?.proposedFields || [])
      .filter(item => allowed.has(item.field) && typeof item.proposedValue === 'string' && item.proposedValue.trim());
    if (selectedItems.length === 0) {
      showToast('برای این بخش پیشنهاد مستقلِ دارای منبع و مقدار قابل اعمال وجود ندارد؛ هیچ فیلدی تغییر نکرد.');
      return;
    }
    const updates: Record<string, string> = {};
    const tagUpdates: Partial<Record<'topicTags', string[]>> = {};
    const keyCreditUpdates: Partial<Record<'cast' | 'directors' | 'hosts', string[]>> = {};
    let categorySkipped = false;
    let categoryCloseSuggestion = '';
    let categoryAmbiguous = false;
    let existingFieldSkipped = false;
    for (const item of selectedItems) {
      const existingValue = (form as any)[item.field];
      const alreadyFilled = Array.isArray(existingValue) ? existingValue.length > 0 : String(existingValue ?? '').trim().length > 0;
      if (alreadyFilled) { existingFieldSkipped = true; continue; }
      let proposedValue = item.proposedValue.trim();
      if (item.field === 'category') {
        const normalizeGenreCategory = (value: unknown) => normalizeComparableText(cleanReportCategory(value || ''))
          .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/[ۀة]/g, 'ه').replace(/[‌‍﻿]/g, ' ');
        const proposedCategory = normalizeGenreCategory(proposedValue);
        // The form's genre list can be filtered or loaded from a partial remote
        // response. Resolve against both the active list and the canonical
        // archive catalogue, then deduplicate aliases by canonical category.
        const genreCatalog = [...genres, ...GENRES].filter((genre: any) => !genre.legacyOnly);
        const matchingByCanonical = new Map<string, any>();
        for (const genre of genreCatalog) {
          const canonical = normalizeGenreCategory(genre.nameFa || genre.name || '');
          const candidates = [genre.nameFa, genre.name, ...(Array.isArray(genre.aliases) ? genre.aliases : [])]
            .map(normalizeGenreCategory).filter(Boolean);
          if (canonical && candidates.includes(proposedCategory)) matchingByCanonical.set(canonical, genre);
        }
        const matchingGenres = [...matchingByCanonical.values()];
        let matchingGenre = matchingGenres.length === 1 ? matchingGenres[0] : null;
        if (!matchingGenre && matchingGenres.length > 1) {
          categoryAmbiguous = true;
          categorySkipped = true;
          continue;
        }
        if (!matchingGenre) {
          const canonicalOptions = [...new Map<string, any>(genreCatalog
            .map((genre: any): [string, any] => [normalizeGenreCategory(genre.nameFa || genre.name || ''), genre])
            .filter(([key]) => !!key)).values()];
          const tokenSet = (value: string) => new Set(value.split(' ').filter((token) => token.length > 1));
          const proposalTokens = tokenSet(proposedCategory);
          const ranked = canonicalOptions.map((genre: any) => {
            const canonical = normalizeGenreCategory(genre.nameFa || genre.name || '');
            const candidates = [canonical, ...(Array.isArray(genre.aliases) ? genre.aliases.map(normalizeGenreCategory) : [])].filter(Boolean);
            const score = Math.max(0, ...candidates.map((candidate: string) => {
              const tokens = tokenSet(candidate);
              const intersection = [...proposalTokens].filter((token) => tokens.has(token)).length;
              const union = new Set([...proposalTokens, ...tokens]).size || 1;
              const overlap = intersection / union;
              const prefix = candidate.startsWith(proposedCategory) || proposedCategory.startsWith(candidate);
              const lengthRatio = Math.min(candidate.length, proposedCategory.length) / Math.max(candidate.length, proposedCategory.length, 1);
              return prefix && lengthRatio >= 0.72 ? Math.max(overlap, 0.74) : overlap;
            }));
            return { genre, score };
          }).sort((a: any, b: any) => b.score - a.score);
          if (ranked[0]?.score >= 0.72 && (!ranked[1] || ranked[0].score - ranked[1].score >= 0.12)) {
            matchingGenre = ranked[0].genre;
            categoryCloseSuggestion = matchingGenre.nameFa;
          } else {
            categorySkipped = true;
            categoryAmbiguous = ranked[0]?.score >= 0.55;
            continue;
          }
        }
        proposedValue = matchingGenre.nameFa;
      }
      if (item.field === 'topicTags') {
        const tagField = 'topicTags' as const;
        const tags = [...new Set(proposedValue.split(/[,،;؛|\n]+/).map(value => value.trim()).filter(Boolean))].slice(0, 24);
        if (tags.length) tagUpdates[tagField] = tags;
      } else if (item.field.startsWith('keyCredits.')) {
        const role = item.field.slice('keyCredits.'.length) as 'cast' | 'directors' | 'hosts';
        if (['cast', 'directors', 'hosts'].includes(role)) {
          const names = proposedValue.split(/[،,;؛\n]+/).map(value => value.trim()).filter(Boolean);
          if (names.length) keyCreditUpdates[role] = names;
        }
      } else {
        updates[item.field] = proposedValue;
      }
    }
    if (Object.keys(updates).length === 0 && Object.keys(tagUpdates).length === 0 && Object.keys(keyCreditUpdates).length === 0) {
      showToast(existingFieldSkipped
        ? 'فیلدهای از قبل تکمیل‌شده دست‌نخورده ماندند؛ هیچ فیلد خالیِ قابل اعمالی باقی نماند.'
        : 'هیچ پیشنهاد قابل اعمالی باقی نماند؛ فرم بدون تغییر ماند.');
      return;
    }
    setForm(current => ({
      ...current,
      ...updates,
      ...tagUpdates,
      keyCredits: {
        ...(current as any).keyCredits || { cast: [], directors: [], hosts: [] },
        ...keyCreditUpdates,
      },
    } as TalkShow));
    const appliedLabels = selectedItems.filter(item => Object.prototype.hasOwnProperty.call(updates, item.field) ||
      Object.prototype.hasOwnProperty.call(tagUpdates, item.field) ||
      (item.field.startsWith('keyCredits.') && Object.prototype.hasOwnProperty.call(keyCreditUpdates, item.field.slice('keyCredits.'.length))))
      .map(item => item.label || item.field).join('، ');
    showToast('پیشنهادهای همین بخش به فیلدهای فرم منتقل شدند: ' + appliedLabels +
      (categoryCloseSuggestion ? '؛ عنوان پیشنهادی دقیقاً منطبق نبود و نزدیک‌ترین دستهٔ آرشیو «' + categoryCloseSuggestion + '» پیشنهاد شد.' : '') +
      (categorySkipped ? (categoryAmbiguous ? '؛ دسته‌بندی مبهم بود و اعمال نشد.' : '؛ دسته‌بندی مناسبی پیدا نشد و اعمال نشد.') : '') +
      '. برای ثبت در آرشیو، ذخیره برنامه را بزنید.' + (existingFieldSkipped ? ' فیلدهایی که پس از تحلیل تکمیل شده بودند دست‌نخورده ماندند.' : ''));
  };

  const loadDecorCandidateText = async (candidate: { title: string; url: string; snippet?: string; reason?: string; cachedAt?: number }) => {
    if (decorCandidatePreviews[candidate.url] || decorCandidateLoadingUrl === candidate.url) return;
    setDecorCandidateLoadingUrl(candidate.url);
    try {
      const response = await fetchWithSessionRecovery(getCentralApiUrl('decor-source-preview'), {
        method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ title: candidate.title, url: candidate.url, snippet: candidate.snippet || '', cachedAt: candidate.cachedAt || 0 }),
        signal: AbortSignal.timeout(55000),
      });
      if (await confirmSessionExpiry(response)) return;
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.error) throw new Error(payload.error || 'دریافت متن منبع ناموفق بود.');
      if (payload.sourceUnavailable === true) {
        const fallbackExcerpt = String(payload.previewText || '').trim();
        if (fallbackExcerpt) {
          const fallbackTranslation = await translateFieldsToPersianInBrowser({ candidateText: fallbackExcerpt.slice(0, 12000) }, [
            String(candidate.title || ''),
          ]).catch(() => ({ translations: {} as Record<string, string> }));
          const translatedFallback = String(fallbackTranslation.translations?.candidateText || '').trim();
          setDecorCandidatePreviews(current => ({ ...current, [candidate.url]: translatedFallback || fallbackExcerpt }));
          setDecorCandidatePreviewKinds(current => ({
            ...current,
            [candidate.url]: payload.previewKind === 'stale_cached_extraction' ? 'stale_cached_extraction' : 'search_excerpt',
          }));
        }
        showToast(String(payload.message || 'استخراج متن کامل در دسترس نیست؛ فقط گزیدهٔ جست‌وجو نمایش داده شد.'));
        return;
      }
      const sourceText = String(payload.text || '').trim();
      if (!sourceText) throw new Error('متن قابل‌استخراج از ناشر دریافت نشد.');
      const translated = await translateFieldsToPersianInBrowser({ candidateText: sourceText.slice(0, 12000) }, [
        String(candidate.title || ''),
      ]);
      const persianText = String(translated.translations.candidateText || '').trim();
      setDecorCandidatePreviews(current => ({ ...current, [candidate.url]: persianText || sourceText }));
      setDecorCandidatePreviewKinds(current => ({ ...current, [candidate.url]: 'translated_full_text' }));
      showToast(persianText ? 'متن منبع دریافت و به فارسی ترجمه شد؛ برای افزودن، مقصد را خودت انتخاب کن.' : 'متن منبع دریافت شد؛ ترجمه در دسترس نبود و متن اصلی حفظ شد.');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'دریافت متن منبع ناموفق بود.');
    } finally {
      setDecorCandidateLoadingUrl('');
    }
  };

  const reviewDecorSourceCandidate = async (
    candidate: { title: string; url: string; domain?: string; reason: string },
    decision: 'approved_for_recheck' | 'rejected',
  ) => {
    if (!candidate.url || !String(form.name || '').trim()) return;
    try {
      const response = await fetchWithSessionRecovery(getCentralApiUrl('decor-source-reviews'), {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          showName: String(form.name || '').trim(),
          title: candidate.title,
          url: candidate.url,
          domain: candidate.domain || '',
          reason: candidate.reason,
          decision,
        }),
      });
      if (await confirmSessionExpiry(response)) return;
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'ثبت تصمیم منبع ناموفق بود.');
      setDecorTextReviewCandidates(current => current.map(item =>
        item.url === candidate.url ? { ...item, decision } : item));
      showToast(decision === 'approved_for_recheck'
        ? 'تأیید مدیر برای بررسی مجدد منبع در D1 ثبت شد؛ این تأیید به‌تنهایی منبع را شاهد معتبر نمی‌کند.'
        : 'رد منبع در D1 ثبت شد.');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'ثبت تصمیم منبع ناموفق بود.');
    }
  };

  const approveProgramAnalysis = () => {
    if (!programAnalysisPreview?.fullText.trim()) return;
    setForm(current => ({ ...current, programAnalysis: programAnalysisPreview.fullText }));
    setProgramAnalysisPreview(null);
    showToast('گزارش تحلیل دکور ثبت شد؛ هیچ‌کدام از اطلاعات محتوایی برنامه تغییر نکرد. برای ذخیره نهایی برنامه، دکمه ذخیره را بزنید.');
  };


  const handleSubmit = async () => {
    if (!form.name?.trim()) {
      showToast(t('add.field.required'));
      return;
    }

    // Prevent duplicate entries regardless of whether the admin used an
    // IMDb/Wikipedia import or entered the record manually. Compare normalized
    // Persian/Arabic titles and stable IMDb title IDs; exclude the record being
    // edited so ordinary edits are never blocked.
    const normalizeShowName = (value: string) => value
      .normalize('NFKC')
      .toLocaleLowerCase()
      .replace(/[يى]/g, 'ی')
      .replace(/ك/g, 'ک')
      .replace(/[ۀة]/g, 'ه')
      .replace(/[\u064B-\u065F\u0670]/g, '')
      .replace(/[\u200c\u200d\uFEFF]/g, ' ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const imdbId = (value?: string) => value?.match(/\btt\d+\b/i)?.[0]?.toLowerCase() || '';
    const candidateName = normalizeShowName(form.name);
    const candidateImdb = imdbId(form.imdb || '') || imdbId(fetchUrl);
    // A record can reach this form from both the details modal and the list.
    // Treat a form whose stable number already exists in the archive as an edit,
    // even if a caller failed to pass editingShow; the API PUT route remains the
    // authoritative duplicate check and excludes this same record number.
    const isEditing = Boolean(editingShow) || talkShows.some(existing => Number(existing.num) === Number(form.num));
    const duplicate = isEditing ? undefined : talkShows.find(existing => {
      const sameName = normalizeShowName(existing.name) === candidateName;
      const existingImdb = imdbId(existing.imdb);
      return sameName || (!!candidateImdb && !!existingImdb && candidateImdb === existingImdb);
    });
    if (duplicate) {
      const rawMainGenre = duplicate.category?.split('|').map(value => value.trim()).filter(Boolean)[0] || 'نامشخص';
      const mainGenre = rawMainGenre === 'سفر جاده‌ای' ? 'سفرنامه و ماجراجویی' : rawMainGenre;
      showToast(`این برنامه قبلاً در آرشیو ثبت شده است؛ ژانر اصلی: «${mainGenre}». ثبت مجدد امکان‌پذیر نیست.`);
      return;
    }

    // Create a clean copy — never mutate state directly.
    const finalForm = { ...form };

    // Auto-generate links if not set
    if (!finalForm.youtube && finalForm.name) {
      finalForm.youtube = `https://www.youtube.com/results?search_query=${encodeURIComponent(finalForm.name)}`;
    }
    if (!finalForm.imdb && finalForm.name) {
      finalForm.imdb = `https://www.imdb.com/find?q=${encodeURIComponent(finalForm.name)}`;
    }
    if (!finalForm.wikipedia && finalForm.name) {
      finalForm.wikipedia = `https://fa.wikipedia.org/w/index.php?search=${encodeURIComponent(finalForm.name)}`;
    }
    if (!finalForm.descriptionFa) {
      finalForm.descriptionFa = 'برنامهٔ گفتگومی تلویزیونی با مصاحبه، بحث و بررسی موضوعات متنوع.';
    }
    if (!finalForm.socialPost) {
      finalForm.socialPost = `🎬 ${finalForm.name}

📝 ${fixZwnj(finalForm.descriptionFa)}

#بانک_رسانه #تاک‌شو`;
    }
    // Normalize the programme format field for both new and legacy records.
    if (typeof finalForm.format !== 'string') finalForm.format = '';
    // Ensure images and tags arrays exist
    if (!finalForm.images) finalForm.images = [];
    if (!finalForm.programImages) finalForm.programImages = [];
    if (!finalForm.tags) finalForm.tags = [];
    if (!Array.isArray(finalForm.topicTags)) finalForm.topicTags = [];

    // Update state with the final form
    setForm(finalForm);

    try {
      await onSave(finalForm as TalkShow, isEditing);
      onDone();
    } catch {
      // The parent displays the server error; keep the form open for correction.
    }
  };

  return (
    <>
      <header className="mb-6">
        <h1 className="text-2xl sm:text-3xl font-bold mb-1" style={{ color: '#f0fdf4' }}>
          {editingShow ? 'ویرایش برنامه' : 'افزودن برنامهٔ جدید'}
        </h1>
        <p style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
          {editingShow ? `ویرایش برنامهٔ شمارهٔ ${editingShow.num.toLocaleString('fa-IR')}` : 'فرم زیر را پر کنید'}
        </p>
      </header>

      <section className="mb-4 rounded-xl p-4" style={{ background: 'rgba(255,255,255,0.045)', border: '1px solid rgba(255,255,255,0.13)' }}>
        <div className="flex items-center justify-between gap-3 mb-2">
          <div className="font-bold text-sm" style={{ color: '#f0fdf4' }}>وضعیت تکمیل اطلاعات</div>
          <div className="text-sm font-bold tabular-nums" style={{ color: completenessPercent === 100 ? '#6ee7b7' : '#fbbf24' }}>{completenessPercent}٪</div>
        </div>
        <div className="h-2 rounded-full overflow-hidden mb-2" style={{ background: 'rgba(255,255,255,0.12)' }}>
          <div className="h-full rounded-full" style={{ width: completenessPercent + '%', background: completenessPercent === 100 ? '#34d399' : '#d6ae52', transition: 'width 180ms ease' }} />
        </div>
        <p className="text-xs" style={{ color: 'rgba(244,255,255,0.68)' }}>
          {missingCompletenessFields.length === 0 ? 'فیلدهای اصلی تکمیل شده‌اند؛ صحت اطلاعات همچنان باید با منبع معتبر بررسی شود.' : 'فیلدهای خالی: ' + missingCompletenessFields.map(([, label]) => label).join('، ')}
        </p>
      </section>

      <div className="premium-glass p-6 space-y-4">
        {/* Auto-fetch from IMDb/Wikipedia */}
        <div className="p-4 rounded-xl" style={{ background: 'rgba(13, 124, 74,0.06)', border: '1px solid rgba(13, 124, 74,0.15)' }}>
          <h4 className="font-bold mb-2" style={{ color: '#f0fdf4' }}>⚡ دریافت خودکار اطلاعات</h4>
          <p className="text-xs mb-3" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
لینک IMDb یا ویکی‌پدیا را وارد کنید تا نام برنامه، توضیحات، کشور و تصویر مرتبط دریافت شود. اگر برنامه اطلاعات ساختاری دارد، فیلدهای ساختاری و تصویر دکور آن حفظ می‌شوند. اطلاعات متنی موجود بدون اجازه جایگزین نمی‌شوند.
          </p>
          <div className="flex gap-2 auto-fetch-row">
            <input
              type="text"
              value={fetchUrl}
              onChange={(e) => setFetchUrl(e.target.value)}
              placeholder="نام برنامه را بالا وارد کنید یا لینک IMDb / Wikipedia / Wikimedia Commons"
              style={{
                flex: 1,
                padding: '10px 16px',
                borderRadius: '12px',
                border: '1px solid rgba(13, 124, 74,0.15)',
                background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
                color: '#f0fdf4',
                fontFamily: 'inherit',
                outline: 'none',
                direction: 'ltr',
                textAlign: 'left',
              }}
            />
            <button
              type="button"
              onClick={handleAutoFetch}
              disabled={fetching}
              className="btn-enter-premium auto-fetch-button"
              style={{ padding: '10px 24px', fontSize: '14px', whiteSpace: 'nowrap', minHeight: '48px', fontWeight: 800, boxShadow: '0 4px 16px rgba(16,185,129,0.35)', border: '1px solid rgba(167,243,208,0.75)' }}
            >
              {fetching ? '⏳ در حال دریافت...' : '⚡ دریافت'}
            </button>
          </div>
          {(canManageCapacity || canApproveInternalDecor) && (
          <div className="mt-3 rounded-xl p-3 space-y-2" style={{ background: 'rgba(56,169,177,0.08)', border: '1px solid rgba(56,169,177,0.28)' }}>
            <div className="text-sm font-bold" style={{ color: '#a5f3fc' }}>جست‌وجوی تخصصی دکور از آرشیو طراحان صحنه</div>
            <p className="text-xs leading-6" style={{ color: 'rgba(244,255,255,0.72)' }}>با نام برنامهٔ واردشده، منابع تخصصی معرفی‌شده به‌ترتیب بررسی می‌شوند. به‌محض یافتن نخستین صفحهٔ مرتبط، جست‌وجو متوقف می‌شود؛ فیلدهای دارای مقدار قبلی تغییر نمی‌کنند.</p>
            <button type="button" onClick={() => handleSpecialistDecorResearch()} disabled={specialistDecorLoading || fetching || !String(form.name || '').trim()} className="rounded-xl px-4 py-2.5 text-sm font-bold disabled:opacity-50" style={{ background: 'rgba(56,169,177,0.2)', border: '1px solid rgba(56,169,177,0.5)', color: '#a5f3fc' }}>
              {specialistDecorLoading ? '⏳ بررسی منابع تخصصی به‌ترتیب…' : '⌕ جست‌وجوی خودکار اطلاعات و تصاویر دکور'}
            </button>
            {specialistDecorResult ? <div className="rounded-lg p-3 space-y-2" style={{ background: 'rgba(0,0,0,0.16)' }}>
              <div className="text-xs font-bold" style={{ color: specialistDecorResult.reviewRequired ? '#fcd34d' : '#a7f3d0' }}>
                {specialistDecorResult.reviewRequired ? 'نتیجهٔ نیازمند بررسی دستی' : 'منبع تخصصی برتر'}: {specialistDecorResult.source}
              </div>
              <div className="text-xs" style={{ color: '#f0fdf4' }}>{specialistDecorResult.title}</div>
              {specialistDecorResult.providerStatus ? <p className="text-[10px] leading-5" style={{ color: 'rgba(244,255,255,0.64)' }}>{specialistDecorResult.providerStatus}</p> : null}
              {specialistDecorResult.url ? <a href={specialistDecorResult.url} target="_blank" rel="noreferrer" className="text-xs underline break-all" style={{ color: '#7dd3fc' }}>مشاهدهٔ صفحهٔ اصلی</a> : null}
              {specialistDecorResult.excerpt ? <p className="text-xs leading-6 whitespace-pre-wrap" style={{ color: 'rgba(244,255,255,0.78)' }}>{specialistDecorResult.excerpt.slice(0, 2600)}</p> : null}
              {specialistDecorResult.reviewRequired ? <p className="text-[11px]" style={{ color: '#fcd34d' }}>به‌دلیل ناقص‌بودن شواهد، هیچ فیلدی به‌صورت خودکار تغییر نکرده است. صفحه‌ها را بازبینی کن و فقط اطلاعات تأییدشده را وارد کن.</p> : null}
              {specialistDecorResult.images.length ? <div className="flex flex-wrap gap-2">
                {specialistDecorResult.images.slice(0, 8).map(image => <a key={image.url} href={image.sourceUrl || image.url} target="_blank" rel="noreferrer" title={image.source || image.description} className="flex flex-col gap-1">
                  <img src={image.url} alt={image.description} className="h-16 w-20 rounded-md object-cover" />
                  <span className="max-w-20 truncate text-[9px]" style={{ color: 'rgba(244,255,255,0.68)' }}>{image.source || 'منبع تصویر'}</span>
                </a>)}
              </div> : null}
              {specialistDecorResult.images.length ? <p className="text-[11px]" style={{ color: '#fcd34d' }}>تصاویر فقط نامزد پژوهشی هستند؛ مجوز بازنشر آن‌ها تأیید نشده است.</p> : null}
              {specialistDecorResult.alternatives?.length ? <div className="space-y-1">
                <div className="text-[11px] font-bold" style={{ color: '#a5f3fc' }}>منابع تخصصی تکمیلی</div>
                {specialistDecorResult.alternatives.map(item => <div key={item.url} className="text-[11px]">
                  <a href={item.url} target="_blank" rel="noreferrer" className="underline" style={{ color: '#7dd3fc' }}>{item.title}</a>
                  <span style={{ color: 'rgba(244,255,255,0.6)' }}> · {item.source}{item.reviewRequired ? ' · نیازمند بررسی' : ''}</span>
                  {item.excerpt ? <p className="mt-1 text-[10px] leading-5" style={{ color: 'rgba(244,255,255,0.68)' }}>{item.excerpt.slice(0, 900)}</p> : null}
                </div>)}
              </div> : null}
              {specialistDecorResult.reviewCandidates?.length ? <div className="space-y-1">
                <div className="text-[11px] font-bold" style={{ color: '#fcd34d' }}>صفحات ناقصِ حفظ‌شده برای بررسی دستی</div>
                {specialistDecorResult.reviewCandidates.map(item => <div key={item.url} className="text-[11px]">
                  <a href={item.url} target="_blank" rel="noreferrer" className="underline" style={{ color: '#7dd3fc' }}>{item.title}</a>
                  <span style={{ color: 'rgba(244,255,255,0.6)' }}> · {item.source} · {item.reason}</span>
                  {item.excerpt ? <p className="mt-1 text-[10px] leading-5" style={{ color: 'rgba(244,255,255,0.68)' }}>{item.excerpt.slice(0, 900)}</p> : null}
                </div>)}
              </div> : null}
            </div> : null}
          </div>
          )}
          {(canManageCapacity || canApproveInternalDecor) && (
          <div>
          <ProgramAIEngineStatus />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleProgramAnalysis()}
              disabled={programAnalysisLoading || fetching}
              className="px-4 py-2 rounded-xl text-sm font-bold"
              style={{ background: 'rgba(16,185,129,0.16)', color: '#a7f3d0', border: '1px solid rgba(16,185,129,0.42)', opacity: programAnalysisLoading ? 0.6 : 1 }}
            >
              {programAnalysisLoading ? '⏳ در حال جست‌وجوی وب و تحلیل دکور…' : '✦ تحلیل تخصصی دکور'}
            </button>
            <button type="button" onClick={() => handleIndependentQwenDecorAnalysis()} disabled={qwenDecorLoading || programAnalysisLoading || fetching || !String(form.name || '').trim()} className="rounded-xl px-3 py-2 text-sm font-bold disabled:opacity-50" style={{ background: 'rgba(99,102,241,0.18)', border: '1px solid rgba(129,140,248,0.45)', color: '#c7d2fe' }}>{qwenDecorLoading ? 'در حال تحلیل Qwen…' : 'تحلیل مستقل Qwen · بدون وب'}</button>
            <span className="text-[11px]" style={{ color: 'rgba(244,255,255,0.68)' }}>تحلیل وب‌محور از منابع طراحی صحنه و تصاویر اینترنتی؛ Qwen مستقل فقط متن همین فرم را می‌خواند.</span>
          </div>
          {programAnalysisNotice && (
            <div role="status" aria-live="polite" className="mt-3 rounded-xl px-4 py-3 text-sm leading-7 whitespace-pre-line" style={{ background: 'rgba(245,158,11,0.10)', border: '1px solid rgba(245,158,11,0.35)', color: '#fde68a' }}>
              {programAnalysisNotice}
            </div>
          )}
          {programAnalysisPreview && (
            <div className="mt-4 p-4 rounded-xl space-y-3" style={{ background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(16,185,129,0.35)' }}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <h5 className="font-bold text-sm" style={{ color: '#a7f3d0' }}>پیش‌نمایش تحلیل تخصصی دکور</h5>
                  <p className="text-xs mt-1" style={{ color: 'rgba(244,255,255,0.72)' }}>در دریافت خودکار، پیشنهادهای مستند به فیلدهای خالی منتقل می‌شوند؛ مقادیر موجود و ویرایش‌های هم‌زمان حفظ می‌شوند.</p>
                  <p className="text-xs mt-1" style={{ color: '#a7f3d0' }}>موتور تحلیل: {programAnalysisPreview.providerLabel} · مدل: {programAnalysisPreview.modelLabel}{programAnalysisPreview.usageLabel ? ' · مصرف: ' + programAnalysisPreview.usageLabel : ''}</p>
                </div>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setProgramAnalysisPreview(null)} className="px-3 py-1.5 rounded-lg text-xs" style={{ background: 'rgba(255,255,255,0.1)', color: '#f0fdf4' }}>رد تحلیل</button>
                  <button type="button" onClick={approveProgramAnalysis} className="px-3 py-1.5 rounded-lg text-xs font-bold" style={{ background: 'rgba(16,185,129,0.85)', color: '#10251c' }}>ثبت گزارش تحلیل دکور</button>
                </div>
              </div>
              {programAnalysisPreview.overview && (
                <div className="space-y-2">
                  <h6 className="text-sm font-bold" style={{ color: '#a7f3d0' }}>خلاصه شواهد دکور</h6>
                  <p className="text-sm leading-8 whitespace-pre-wrap" style={{ color: '#f0fdf4' }}>{programAnalysisPreview.overview}</p>
                </div>
              )}
              {(programAnalysisPreview.productionAssessment || programAnalysisPreview.proposedFields.some(item => ['size','viewers','spaceType','style','colorMood','effects','lighting','decorSummary','decorDescription'].includes(item.field))) && (
                <div className="space-y-2">
                  <h6 className="text-sm font-bold" style={{ color: '#a7f3d0' }}>تحلیل دکور و روند فصل‌ها</h6>
                  {programAnalysisPreview.productionAssessment && <p className="text-sm leading-8 whitespace-pre-wrap" style={{ color: '#f0fdf4' }}>{programAnalysisPreview.productionAssessment}</p>}
                  <button type="button" onClick={() => goToProgramAnalysisSection('decor')} className="px-3 py-1.5 rounded-lg text-xs" style={{ background: 'rgba(255,255,255,0.1)', color: '#a7f3d0' }}>رفتن به فیلدهای دکور</button>
                  {programAnalysisPreview.proposedFields.some(item => ['size','viewers','spaceType','style','colorMood','effects','lighting','decorSummary','decorDescription'].includes(item.field)) && (
                    <div className="rounded-lg p-3 space-y-2" style={{ background: 'rgba(16,185,129,0.08)' }}>
                      {programAnalysisPreview.proposedFields.filter(item => ['size','viewers','spaceType','style','colorMood','effects','lighting','decorSummary','decorDescription'].includes(item.field)).map(item => (
                        <div key={item.field} className="text-xs leading-6" style={{ color: '#f0fdf4' }}>
                          <strong>{item.label}</strong>: {item.proposedValue}
                          <div style={{ color: 'rgba(244,255,255,0.72)' }}>دلیل: {item.rationale} · شاهد: {item.evidence}</div>
                          {item.sourceUrls?.length > 0 && <div className="break-all" style={{ color: '#a7f3d0' }}>{item.sourceUrls.map((url, index) => <a key={url} href={url} target="_blank" rel="noreferrer" className="underline">{index ? ' · ' : ''}{url}</a>)}</div>}
                          {(item.imageNumbers?.length || 0) > 0 && <div style={{ color: '#a7f3d0' }}>شواهد تصویری: تصویر شمارهٔ {item.imageNumbers?.join('، ')}</div>}
                        </div>
                      ))}
                      <button type="button" onClick={() => applyProgramAnalysisSection('decor')} className="px-3 py-1.5 rounded-lg text-xs font-bold" style={{ background: 'rgba(16,185,129,0.85)', color: '#10251c' }}>اعمال پیشنهادهای دکور به فیلدهای مربوط</button>
                    </div>
                  )}
                </div>
              )}
              {programAnalysisPreview.warnings.length > 0 && (
                <div className="space-y-2">
                  <h6 className="text-sm font-bold" style={{ color: '#fcd34d' }}>هشدارها</h6>
                  {programAnalysisPreview.warnings.map((item, index) => <p key={index} className="text-sm leading-7" style={{ color: '#f0fdf4' }}>{item}</p>)}
                </div>
              )}
              {programAnalysisPreview.note && <p className="text-xs leading-6" style={{ color: 'rgba(244,255,255,0.7)' }}>{programAnalysisPreview.note}</p>}
              {programAnalysisPreview.sources.length > 0 && (
                <div className="space-y-2">
                  <h6 className="text-sm font-bold" style={{ color: '#a7f3d0' }}>منابع وب بررسی‌شده</h6>
                  {programAnalysisPreview.sources.map((item, index) => (
                    <p key={item.url} className="text-xs leading-6 break-all" style={{ color: 'rgba(244,255,255,0.82)' }}>
                      {index + 1}. {item.title || 'منبع وب'}{item.seasonLabel ? ' — ' + item.seasonLabel : ''} · <a href={item.url} target="_blank" rel="noreferrer" className="underline" style={{ color: '#a7f3d0' }}>{item.url}</a>
                    </p>
                  ))}
                </div>
              )}
            </div>
          )}
          </div>
          )}

        </div>

        {/* 🌐 Translate to Persian — server-side LLM translation.
            Shows a preview before applying. Original title, URLs, and other
            protected fields are preserved by the API. */}
        <div
          className="p-4 rounded-2xl"
          style={{ background: 'rgba(99, 102, 241, 0.08)', border: '1px solid rgba(99, 102, 241, 0.25)' }}
        >
          <h4 className="font-bold mb-2" style={{ color: '#f0fdf4' }}>🌐 ترجمه هوشمند به فارسی</h4>
          <p className="text-xs mb-3" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
            توضیحات، خلاصه و سایر فیلدهای متنی برنامه به فارسی روان ترجمه می‌شوند. عنوان اصلی و لینک‌ها تغییر نمی‌کنند. نتیجه را قبل از ذخیره بررسی می‌کنید.
          </p>
          <button
            onClick={handleTranslate}
            disabled={translating}
            className="btn-enter-premium"
            style={{ padding: '10px 24px', fontSize: '14px', whiteSpace: 'nowrap' }}
          >
            {translating ? '⏳ در حال ترجمه...' : '🌐 ترجمه به فارسی'}
          </button>

          {/* Preview dialog — shown after translation completes */}
          {translatePreview && (
            <div
              className="mt-4 p-4 rounded-xl"
              style={{ background: 'rgba(0, 0, 0, 0.3)', border: '1px solid rgba(99, 102, 241, 0.4)' }}
            >
              <div className="flex items-center justify-between mb-3">
                <h5 className="font-bold text-sm" style={{ color: '#c7d2fe' }}>
                  📝 پیش‌نمایش ترجمه ({Object.keys(translatePreview).length} فیلد)
                </h5>
                <div className="flex gap-2">
                  <button
                    onClick={cancelTranslation}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
                    style={{ background: 'rgba(255, 255, 255, 0.1)', color: '#f0fdf4' }}
                  >
                    لغو
                  </button>
                  <button
                    onClick={applyTranslation}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold transition-colors"
                    style={{ background: 'rgba(99, 102, 241, 0.8)', color: 'white' }}
                  >
                    ✓ اعمال ترجمه
                  </button>
                </div>
              </div>
              <div className="space-y-2 max-h-60 overflow-y-auto">
                {Object.entries(translatePreview).map(([field, translated]) => {
                  const original = (form as Record<string, unknown>)[field];
                  const fieldName = field === 'summary' ? 'خلاصه' :
                                    field === 'descriptionFa' ? 'توضیحات فارسی' :
                                    field === 'elements' ? 'عناصر' :
                                    field === 'colors' ? 'رنگ‌ها' :
                                    field === 'lighting' ? 'نورپردازی' :
                                    field === 'layout' ? 'چیدمان' :
                                    field === 'style' ? 'سبک' :
                                    field === 'effects' ? 'افکت‌ها' :
                                    field === 'viewers' ? 'تماشاگران' :
                                    field === 'size' ? 'سایز' : field;
                  return (
                    <div key={field} className="p-2 rounded-lg" style={{ background: 'rgba(255, 255, 255, 0.05)' }}>
                      <div className="text-xs font-bold mb-1" style={{ color: '#a5b4fc' }}>{fieldName}</div>
                      <div className="text-xs mb-1" style={{ color: 'rgba(244, 255, 255, 0.5)' }}>
                        <span className="opacity-60">اصلی:</span> {String(original || '').substring(0, 80)}{String(original || '').length > 80 ? '...' : ''}
                      </div>
                      <div className="text-xs" style={{ color: '#f0fdf4' }}>
                        <span className="opacity-60">ترجمه:</span> {translated.substring(0, 80)}{translated.length > 80 ? '...' : ''}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div id="program-format-fields" className="sm:col-span-2">
          <FormField label="ساختار برنامه (یک ساختار اصلی)" value={form.format || ''} onChange={v => setForm({ ...form, format: v })} placeholder="تشخیص از لینک: فیلم، سریال، مستند، تاک‌شو، مسابقه و...؛ همچنین گزارش، مصاحبه، مناظره و ویدئوپادکست" />
        </div>
        <FormField label="نام برنامه *" value={form.name || ''} onChange={v => setForm({ ...form, name: v })} placeholder="مثلاً: BBC Breakfast" />
        <MultiTagField label="موضوع‌ها" values={form.topicTags || []} onChange={values => setForm({ ...form, topicTags: values })} placeholder="موضوع را بنویسید و Enter بزنید؛ مثل تاریخی، سیاسی، اجتماعی" />
        {String(form.programAnalysis || '').trim() && (
          <div className="sm:col-span-2 rounded-xl p-4" style={{ background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.28)' }}>
            <label className="block text-sm font-bold mb-2" style={{ color: '#a7f3d0' }}>گزارش تحلیل دکور</label>
            <textarea value={form.programAnalysis || ''} readOnly rows={12} className="w-full rounded-lg p-3 text-sm leading-8" style={{ background: 'rgba(0,0,0,0.22)', color: '#f0fdf4', border: '1px solid rgba(255,255,255,0.12)', resize: 'vertical' }} />
            <p className="text-xs mt-2" style={{ color: 'rgba(244,255,255,0.62)' }}>این فیلد فقط پس از تأیید تحلیل پر می‌شود و همراه پرونده برنامه ذخیره خواهد شد.</p>
          </div>
        )}

        <section id="program-identity-fields" className="grid grid-cols-1 sm:grid-cols-2 gap-4 rounded-xl p-4" style={{ background: 'rgba(16,185,129,0.06)', border: '1px solid rgba(16,185,129,0.2)' }}>
          <h3 className="sm:col-span-2 font-bold" style={{ color: '#a7f3d0' }}>اطلاعات هویتی و عوامل اصلی</h3>
          <FormField label="سال تولید" value={form.releaseYear || ''} onChange={v => setForm({ ...form, releaseYear: v })} placeholder="مثلاً ۲۰۲۵" />
          <FormField label="مدت زمان هر قسمت" value={form.runtime || ''} onChange={v => setForm({ ...form, runtime: v })} placeholder="مثلاً ۶۰ دقیقه" />
          <FormField label="وضعیت پخش" value={form.broadcastStatus || ''} onChange={v => setForm({ ...form, broadcastStatus: v })} placeholder="در حال پخش، پایان‌یافته، نامشخص" />
          <FormField label="شبکه پخش" value={form.source || ''} onChange={v => setForm({ ...form, source: v })} placeholder="نام شبکه یا پلتفرم پخش" />
          <FormField label="مجری یا مجریان" value={(form.keyCredits?.hosts || []).join('، ')} onChange={v => setForm({ ...form, keyCredits: { cast: form.keyCredits?.cast || [], directors: form.keyCredits?.directors || [], hosts: v.split(/[،,]/).map(x => x.trim()).filter(Boolean) } })} placeholder="نام مجری‌ها" />
          <FormField label="بازیگران و شرکت‌کنندگان اصلی (در صورت اهمیت)" value={(form.keyCredits?.cast || []).join('، ')} onChange={v => setForm({ ...form, keyCredits: { cast: v.split(/[،,]/).map(x => x.trim()).filter(Boolean), directors: form.keyCredits?.directors || [], hosts: form.keyCredits?.hosts || [] } })} placeholder="نام‌ها را با ویرگول جدا کنید" />
        </section>

        <div id="program-decor-fields" className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <FormSelect
            label="دسته‌بندی"
            value={cleanReportCategory(form.category || '')}
            onChange={v => setForm({ ...form, category: v })}
            options={genres.filter(g => !g.legacyOnly || cleanReportCategory(form.category || '') === g.nameFa).map(g => ({ value: g.nameFa, label: g.legacyOnly ? g.nameFa + ' (سوابق قدیمی)' : g.nameFa }))}
          />
          <FormField label="کشور مبدا" value={form.country || ''} onChange={v => setForm({ ...form, country: v })} placeholder="مثلاً: ایران، ترکیه" />
          <label className="flex items-center gap-3 rounded-xl p-3 sm:col-span-2" style={{ background: 'rgba(16, 185, 129, 0.12)', border: '1px solid rgba(255,255,255,0.22)', color: '#f0fdf4', cursor: 'pointer' }}>
            <input type="checkbox" checked={canAnalyzeDecor(form) && (form.decorIncluded ?? (editingShow ? hasDecor(editingShow) : false))} disabled={!canAnalyzeDecor(form)} onChange={e => setForm({ ...form, decorIncluded: e.target.checked })} />
            <span><strong>قرار دادن در ژانر «دکور برنامه‌ها»</strong><span className="block text-xs opacity-75 mt-1">{canAnalyzeDecor(form) ? 'فقط با انتخاب این گزینه، برنامه در بخش دکور نمایش داده می‌شود.' : 'این ژانر یا نوع برنامه برای تحلیل دکور استودیویی مناسب نیست و در بخش دکور قرار نمی‌گیرد.'}</span></span>
          </label>

          <FormSelect label="اندازهٔ استودیو" value={form.size || ''} onChange={v => setForm({ ...form, size: v })} options={[
            { value: 'بزرگ/لوکس', label: 'بزرگ/لوکس' }, { value: 'متوسط/استاندارد', label: 'متوسط/استاندارد' },
            { value: 'کوچک/اقتصادی', label: 'کوچک/اقتصادی' }, { value: 'نامشخص', label: 'نامشخص' },
          ]} />
          <FormSelect label="وضعیت حضور تماشاگر" value={form.viewers || ''} onChange={v => setForm({ ...form, viewers: v })} options={[
            { value: 'با تماشاگر', label: 'با تماشاگر' }, { value: 'بدون تماشاگر', label: 'بدون تماشاگر' }, { value: 'نامشخص', label: 'نامشخص' },
          ]} />
          <FormSelect label="نوع فضای اجرا" value={form.spaceType || ''} onChange={v => setForm({ ...form, spaceType: v })} options={[
            { value: 'استودیویی', label: 'استودیویی' }, { value: 'صحنه‌ای', label: 'صحنه‌ای' },
            { value: 'محیط واقعی', label: 'محیط واقعی' }, { value: 'ترکیبی', label: 'ترکیبی' }, { value: 'نامشخص', label: 'نامشخص' },
          ]} />
          <FormSelect label="سبک دکور" value={form.style || ''} onChange={v => setForm({ ...form, style: v })} options={[
            { value: 'مدرن', label: 'مدرن' }, { value: 'ترکیبی', label: 'ترکیبی' }, { value: 'مینیمال', label: 'مینیمال' },
            { value: 'کلاسیک/سنتی', label: 'کلاسیک/سنتی' }, { value: 'فاخر/تزئینی', label: 'فاخر/تزئینی' }, { value: 'نامشخص', label: 'نامشخص' },
          ]} />
          <FormSelect label="حال‌وهوای بصری و رنگ غالب" value={form.colorMood || ''} onChange={v => setForm({ ...form, colorMood: v })} options={[
            { value: 'گرم', label: 'گرم' }, { value: 'سرد', label: 'سرد' }, { value: 'خنثی', label: 'خنثی' },
            { value: 'رنگارنگ', label: 'رنگارنگ' }, { value: 'تیره', label: 'تیره' }, { value: 'روشن', label: 'روشن' }, { value: 'نامشخص', label: 'نامشخص' },
          ]} />
          <FormSelect label="نورپردازی" value={form.lighting || ''} onChange={v => setForm({ ...form, lighting: v })} options={[
            { value: 'خنثی', label: 'خنثی' }, { value: 'گرم', label: 'گرم' }, { value: 'سرد', label: 'سرد' },
            { value: 'ترکیبی', label: 'ترکیبی' }, { value: 'دراماتیک', label: 'دراماتیک' }, { value: 'نامشخص', label: 'نامشخص' },
          ]} />
          <FormSelect label="جلوه‌های ویژهٔ صحنه" value={form.effects || ''} onChange={v => setForm({ ...form, effects: v })} options={[
            { value: 'فیزیکی/واقعی', label: 'فیزیکی/واقعی' }, { value: 'دیجیتال/پروژکشن', label: 'دیجیتال/پروژکشن' },
            { value: 'حرکتی/مکانیکی', label: 'حرکتی/مکانیکی' }, { value: 'نور و لیزر', label: 'نور و لیزر' },
            { value: 'مه و دود', label: 'مه و دود' }, { value: 'ترکیبی', label: 'ترکیبی' }, { value: 'نامشخص', label: 'نامشخص' },
          ]} />
        </div>

        <div className="space-y-2">
          <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>خلاصه دکور</label>
          <textarea value={form.decorSummary || ''} onChange={(e) => setForm({ ...form, decorSummary: e.target.value })} placeholder="خلاصهٔ مستند محیط، چیدمان و طراحی صحنه..." rows={4} style={{ width: '100%', padding: '12px 16px', borderRadius: '12px', border: '1px solid rgba(13, 124, 74, 0.15)', background: 'rgba(255,255,255,0.12)', color: '#f0fdf4', fontFamily: 'inherit', resize: 'vertical' }} />
          <label className="text-sm font-bold block pt-2" style={{ color: '#f0fdf4' }}>توضیحات تفصیلی دکور</label>
          <textarea value={form.decorDescription || ''} onChange={(e) => setForm({ ...form, decorDescription: e.target.value })} placeholder="شرح مستند طراحی صحنه، ساختار فضا، نورپردازی و روند تغییرات دکور..." rows={7} style={{ width: '100%', padding: '12px 16px', borderRadius: '12px', border: '1px solid rgba(13, 124, 74, 0.15)', background: 'rgba(255,255,255,0.96)', color: '#17352c', direction: 'rtl', lineHeight: 1.9 }} />
        </div>

        <div className="mt-4 rounded-xl p-3 space-y-3" style={{ background: 'rgba(56,169,177,0.08)', border: '1px solid rgba(56,169,177,0.28)' }}>
          <div className="text-sm font-bold" style={{ color: '#a5f3fc' }}>جست‌وجوی مستقل متن دکور</div>
          <p className="text-xs leading-6" style={{ color: 'rgba(244,255,255,0.72)' }}>نام کامل برنامه در تمام Queryها اجباری است. هر سرویس مستقل اجرا می‌شود؛ نتایج این جست‌وجوی دستی با Google Translate ترجمه می‌شوند و فقط با انتخاب شما به فیلدها افزوده خواهند شد.</p>
          <div className="flex flex-wrap gap-2">
            {([
              ['tavily', 'Tavily'],
              ['serper', 'Serper'],
              ['firecrawl', 'Firecrawl'],
            ] as const).map(([provider, label]) => (
              <button key={provider} type="button" onClick={() => setDecorTextProvider(provider)} className="rounded-full px-3 py-1.5 text-xs font-bold" style={{ background: decorTextProvider === provider ? 'rgba(16,185,129,0.24)' : 'rgba(255,255,255,0.08)', color: decorTextProvider === provider ? '#a7f3d0' : '#eafff6', border: decorTextProvider === provider ? '1px solid rgba(16,185,129,0.6)' : '1px solid rgba(56,169,177,0.25)' }}>{label}</button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <input value={decorTextManualQuery} onChange={event => setDecorTextManualQuery(event.target.value)} placeholder="عبارت تکمیلی انگلیسی (اختیاری)، مثل studio set behind the scenes" dir="ltr" className="min-w-[220px] flex-1 rounded-lg px-3 py-2 text-sm" style={{ background: '#fff', color: '#17352c', textAlign: 'left' }} />
            <button type="button" onClick={handleDecorTextSearch} disabled={decorTextLoading || !String(form.name || '').trim()} className="rounded-xl px-4 py-2 text-sm font-bold disabled:opacity-50" style={{ background: 'linear-gradient(135deg,#0d7c4a,#0a6b40)', color: 'white' }}>{decorTextLoading ? 'در حال جست‌وجو…' : 'جست‌وجوی متن دکور'}</button>
            <button type="button" onClick={handleNewscastStudioDirectTest} disabled={decorTextLoading || !String(form.name || '').trim()} className="rounded-xl px-4 py-2 text-sm font-bold disabled:opacity-50" style={{ background: 'rgba(56,189,248,0.14)', border: '1px solid rgba(125,211,252,0.45)', color: '#bae6fd' }}>{decorTextLoading ? 'در حال آزمون…' : 'جست‌وجوی مستقیم NewscastStudio'}</button>
          </div>
          {decorTextStatus ? <p className="text-xs leading-6" style={{ color: '#bae6fd' }}>{decorTextStatus}</p> : null}
          {decorTextSuggestions.length ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-bold" style={{ color: '#a7f3d0' }}>منابع پذیرفته‌شده برای بررسی</div>
                <button type="button" onClick={handleOptimizeDecorText} disabled={decorTextOptimizationLoading || !decorTextSuggestions.length || decorTextSearchProgramme !== String(form.name || '').trim()} className="rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-50" style={{ background: 'linear-gradient(135deg,#0d7c4a,#0a6b40)', color: 'white' }}>
                  {decorTextOptimizationLoading ? 'در حال بهینه‌سازی مستند…' : 'بهینه‌سازی متن دکور با منابع'}
                </button>
              </div>
              {decorTextOptimizationPreview ? (
                <div className="rounded-xl p-3 space-y-3" style={{ background: 'rgba(0,0,0,0.22)', border: '1px solid rgba(56,169,177,0.35)' }}>
                  <div className="text-xs font-bold" style={{ color: '#a7f3d0' }}>پیش‌نمایش متن پیشنهادی — مدل {decorTextOptimizationPreview.model}</div>
                  <div>
                    <div className="text-xs font-bold mb-1" style={{ color: '#bae6fd' }}>خلاصه دکور</div>
                    <p className="text-xs leading-6 whitespace-pre-wrap" style={{ color: '#f0fdfa' }}>{decorTextOptimizationPreview.decorSummary || 'شواهد کافی برای خلاصه مستقل پیدا نشد.'}</p>
                  </div>
                  <div>
                    <div className="text-xs font-bold mb-1" style={{ color: '#bae6fd' }}>توضیحات تفصیلی دکور</div>
                    <p className="text-xs leading-6 whitespace-pre-wrap" style={{ color: '#f0fdfa' }}>{decorTextOptimizationPreview.decorDescription || 'شواهد کافی برای توضیح تفصیلی پیدا نشد.'}</p>
                  </div>
                  {decorTextOptimizationPreview.usedSourceUrls.length ? (
                    <div className="space-y-1">
                      <div className="text-[11px] font-bold" style={{ color: '#a7f3d0' }}>منابع استفاده‌شده در متن پیشنهادی</div>
                      {decorTextOptimizationPreview.usedSourceUrls.map(url => {
                        const source = decorTextSuggestions.find(item => item.url === url);
                        return <a key={url} href={url} target="_blank" rel="noreferrer" className="block text-[11px] underline break-all" style={{ color: '#7dd3fc' }}>{source?.title || url}</a>;
                      })}
                    </div>
                  ) : null}
                  {decorTextOptimizationPreview.warnings.length ? <ul className="list-disc pr-5 text-[11px] leading-5" style={{ color: '#fcd34d' }}>{decorTextOptimizationPreview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul> : null}
                  <div className="flex flex-wrap gap-2">
                    <button type="button" onClick={applyDecorTextOptimization} disabled={!decorTextOptimizationPreview.decorDescription && !decorTextOptimizationPreview.decorSummary} className="rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-40" style={{ background: 'rgba(16,185,129,0.22)', color: '#a7f3d0' }}>تأیید و اعمال متن</button>
                    <button type="button" onClick={() => setDecorTextOptimizationPreview(null)} className="rounded-lg px-3 py-2 text-xs" style={{ background: 'rgba(255,255,255,0.08)', color: '#e2e8f0' }}>رد پیشنهاد</button>
                  </div>
                </div>
              ) : null}
              {decorTextSuggestions.map((item, index) => {
                const compact = index >= 4;
                const expanded = expandedDecorReviewUrl === item.url;
                const canReview = canManageCapacity || canApproveInternalDecor;
                const expandedText = String(decorCandidatePreviews[item.url] || item.excerpt || '');
                return (
                  <div key={item.url + '-' + index} className="rounded-lg p-3 space-y-2" style={{ background: 'rgba(0,0,0,0.16)', border: '1px solid rgba(56,169,177,0.18)' }}>
                    {compact ? (
                      <button type="button" onClick={() => {
                        setExpandedDecorReviewUrl(expanded ? '' : item.url);
                        if (!expanded && canReview) void loadDecorCandidateText({ title: String(item.title || item.url), url: item.url, snippet: String(item.excerpt || '') });
                      }} className="w-full text-right text-xs font-bold underline leading-6" style={{ color: '#7dd3fc' }}>
                        {item.translatedTitle || item.title || item.url} {decorCandidateLoadingUrl === item.url ? '…' : expanded ? '−' : '+'}
                      </button>
                    ) : (
                      <a href={item.url} target="_blank" rel="noreferrer" className="text-xs font-bold underline break-all" style={{ color: '#7dd3fc' }}>{item.title || item.url}</a>
                    )}
                    {(!compact || expanded) ? (
                      <>
                        <p className="text-xs leading-6 whitespace-pre-wrap" style={{ color: 'rgba(244,255,255,0.82)' }}>{compact && decorCandidateLoadingUrl === item.url ? 'در حال دریافت متن کامل ناشر و ترجمه…' : expandedText.slice(0, compact ? 12000 : 1800)}</p>
                        <div className="flex flex-wrap gap-2 items-center">
                          <span className="text-[10px]" style={{ color: item.translationStatus === 'translated' || decorCandidatePreviews[item.url] ? '#86efac' : '#fcd34d' }}>{decorCandidatePreviewKinds[item.url] === 'stale_cached_extraction' ? 'استخراج ذخیره‌شدهٔ قبلی؛ تازه نیست و فقط برای بررسی است' : decorCandidatePreviewKinds[item.url] === 'search_excerpt' ? 'گزیدهٔ موتور جست‌وجو؛ متن کامل دریافت نشده' : decorCandidatePreviewKinds[item.url] === 'translated_full_text' ? 'متن کامل دریافت و ترجمه‌شده با Google' : item.translationStatus === 'translated' ? 'ترجمه‌شده با Google' : 'متن اصلی / نیازمند بازبینی ترجمه'}</span>
                          {item.seasonLabel ? <span className="text-[10px]" style={{ color: '#c4b5fd' }}>{item.seasonLabel}</span> : null}
                          <a href={item.url} target="_blank" rel="noreferrer" className="text-[10px] underline" style={{ color: '#7dd3fc' }}>مشاهده منبع اصلی</a>
                          {canReview ? (
                            <>
                              <button type="button" onClick={() => appendDecorSuggestionToField({ ...item, excerpt: expandedText }, 'decorSummary')} className="rounded-lg px-2 py-1 text-[11px]" style={{ background: 'rgba(16,185,129,0.18)', color: '#a7f3d0' }}>افزودن به خلاصه</button>
                              <button type="button" onClick={() => appendDecorSuggestionToField({ ...item, excerpt: expandedText }, 'decorDescription')} className="rounded-lg px-2 py-1 text-[11px]" style={{ background: 'rgba(56,169,177,0.18)', color: '#a5f3fc' }}>افزودن به توضیحات</button>
                            </>
                          ) : null}
                        </div>
                      </>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
          {decorTextReviewCandidates.length ? (
            <div className="space-y-2">
              <div className="text-xs font-bold" style={{ color: '#fcd34d' }}>نامزدهای نیازمند بررسی دستی</div>
              {decorTextReviewCandidates.map((item, index) => {
                const expanded = expandedDecorReviewUrl === item.url;
                const candidateText = String(decorCandidatePreviews[item.url] || item.snippet || item.reason || '').trim();
                const canReview = canManageCapacity || canApproveInternalDecor;
                const candidateSuggestion = {
                  title: String(item.translatedTitle || item.title || item.url),
                  url: item.url,
                  excerpt: candidateText,
                  sourceType: 'manual-review',
                };
                return (
                  <div key={item.url + '-' + index} className="rounded-lg p-2 space-y-2" style={{ background: 'rgba(120,80,0,0.12)' }}>
                    <button type="button" onClick={() => {
                      setExpandedDecorReviewUrl(expanded ? '' : item.url);
                      if (!expanded && (canManageCapacity || canApproveInternalDecor)) void loadDecorCandidateText(item);
                    }} className="w-full text-right text-xs font-bold underline leading-6" style={{ color: '#fde68a' }}>
                      {item.translatedTitle || item.title || item.url} {decorCandidateLoadingUrl === item.url ? '…' : expanded ? '−' : '+'}
                    </button>
                    {expanded ? (
                      <>
                        <p className="text-[11px] leading-6 whitespace-pre-wrap" style={{ color: '#fef3c7' }}>{decorCandidateLoadingUrl === item.url ? 'در حال دریافت متن صفحهٔ ناشر و ترجمه…' : candidateText || 'متن قابل‌استخراج از نتیجه در پاسخ موتور جست‌وجو موجود نیست؛ منبع اصلی را باز کنید.'}</p>
                        <a href={item.url} target="_blank" rel="noreferrer" className="text-[10px] underline break-all" style={{ color: '#fde68a' }}>{item.provider === 'newscaststudio-direct' ? 'بازکردن جستجو در NewscastStudio' : 'بازکردن منبع اصلی در وب‌سایت ناشر'}</a>
                        {canReview ? (
                          <div className="flex flex-wrap items-center gap-2 pt-1">
                            <button type="button" disabled={!candidateText} onClick={() => appendDecorSuggestionToField(candidateSuggestion, 'decorSummary')} className="rounded-lg px-2 py-1 text-[11px] disabled:opacity-50" style={{ background: 'rgba(16,185,129,0.18)', color: '#a7f3d0' }}>افزودن متن به خلاصه دکور</button>
                            <button type="button" disabled={!candidateText} onClick={() => appendDecorSuggestionToField(candidateSuggestion, 'decorDescription')} className="rounded-lg px-2 py-1 text-[11px] disabled:opacity-50" style={{ background: 'rgba(56,169,177,0.18)', color: '#a5f3fc' }}>افزودن متن به توضیحات دکور</button>
                          </div>
                        ) : null}
                      </>
                    ) : null}
                    {canReview ? (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button type="button" disabled={item.decision === 'approved_for_recheck'} onClick={() => reviewDecorSourceCandidate(item, 'approved_for_recheck')} className="rounded-lg px-2 py-1 text-[11px] disabled:opacity-50" style={{ background: 'rgba(16,185,129,0.18)', color: '#a7f3d0' }}>تأیید برای بررسی مجدد</button>
                        <button type="button" disabled={item.decision === 'rejected'} onClick={() => reviewDecorSourceCandidate(item, 'rejected')} className="rounded-lg px-2 py-1 text-[11px] disabled:opacity-50" style={{ background: 'rgba(239,68,68,0.14)', color: '#fecaca' }}>رد منبع</button>
                        {item.decision ? <span className="text-[10px]" style={{ color: item.decision === 'approved_for_recheck' ? '#86efac' : '#fca5a5' }}>{item.decision === 'approved_for_recheck' ? 'تأیید شده برای بررسی مجدد' : 'رد شده'}</span> : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>

        {/* Admin-maintained operational capacity — intentionally separate from imported show descriptions. */}
        <div className="p-4 rounded-xl" style={{ background: 'rgba(16, 185, 129, 0.08)', border: '1px solid rgba(16, 185, 129, 0.24)' }}>
          <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>ظرفیت بهره‌برداری</label>
          <p className="text-xs mb-3" style={{ color: 'rgba(244, 255, 255, 0.68)' }}>{canManageCapacity ? 'این بخش مستقل از اطلاعات ویکی‌پدیا و IMDb است و فقط مدیر می‌تواند آن را تکمیل و به‌روزرسانی کند.' : 'این بخش مستقل از اطلاعات ویکی‌پدیا و IMDb است و تکمیل آن فقط در اختیار مدیر قرار دارد.'}</p>
          <textarea
            value={form.operationalCapacity || ''}
            onChange={(e) => setForm({ ...form, operationalCapacity: e.target.value })}
            placeholder={canManageCapacity ? 'اطلاعات ظرفیت بهره‌برداری این برنامه را وارد کنید...' : 'تکمیل این بخش فقط توسط مدیر انجام می‌شود'}
            disabled={!canManageCapacity}
            rows={4}
            style={{ width: '100%', padding: '12px 16px', borderRadius: '12px', border: '1px solid rgba(13, 124, 74, 0.2)', background: 'rgba(255, 255, 255, 0.12)', color: '#f0fdf4', fontFamily: 'inherit', outline: 'none', resize: 'vertical' }}
          />
        </div>

        {/* Persian description */}
        <div id="program-content-fields">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl p-3" style={{ background: 'rgba(56,169,177,0.10)', border: '1px solid rgba(56,169,177,0.28)' }}>
            <div>
              <div className="text-sm font-bold" style={{ color: '#eafff6' }}>بهینه‌سازی نگارش متن برنامه</div>
              <p className="text-[11px] mt-1" style={{ color: 'rgba(244,255,255,0.72)' }}>دو فیلد مستقل با حفظ نام‌ها، اعداد و اطلاعات واقعی؛ بدون جست‌وجوی وب یا تغییر اطلاعات دکور.</p>
            </div>
            <button type="button" onClick={() => handleOptimizeProgramText()} disabled={programTextOptimizationLoading || (!String(form.descriptionFa || '').trim() && !String(form.summary || '').trim())} className="rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-50" style={{ background: 'linear-gradient(135deg,#0d7c4a,#0a6b40)', color: 'white' }}>
              {programTextOptimizationLoading ? 'در حال بهینه‌سازی…' : '✦ بهینه‌سازی متن'}
            </button>
          </div>
          <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>دربارهٔ برنامه</label>
          <textarea
            value={normalizePersianDisplay(form.descriptionFa || '')}
            onChange={(e) => setForm({ ...form, descriptionFa: e.target.value })}
            placeholder="توضیحات فارسی دربارهٔ برنامه — چه برنامه‌ای است، چه محتوایی دارد..."
            rows={3}
            style={{
              width: '100%',
              padding: '12px 16px',
              borderRadius: '12px',
              border: '1px solid rgba(13, 124, 74, 0.15)',
              background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
              color: '#f0fdf4',
              fontFamily: 'inherit',
              outline: 'none',
              resize: 'vertical',
              direction: 'rtl',
              textAlign: 'right',
              lineHeight: 1.9,
              whiteSpace: 'pre-wrap',
            }}
          />
        </div>

        <div>
          <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>خلاصه محتوایی برنامه</label>
          <textarea
            value={form.summary || ''}
            onChange={(e) => setForm({ ...form, summary: e.target.value })}
            placeholder="خلاصه‌ای از موضوع، محتوای اصلی و شیوه اجرای برنامه..."
            rows={4}
            style={{
              width: '100%',
              padding: '12px 16px',
              borderRadius: '12px',
              border: '1px solid rgba(13, 124, 74, 0.15)',
              background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
              color: '#f0fdf4',
              fontFamily: 'inherit',
              outline: 'none',
              resize: 'vertical',
            }}
          />
        </div>
        {programTextOptimizationPreview && (
          <div className="mt-3 rounded-xl p-4 space-y-3" style={{ background: 'rgba(0,0,0,0.24)', border: '1px solid rgba(56,169,177,0.45)' }}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-bold text-sm" style={{ color: '#d1fae5' }}>پیش‌نمایش بهینه‌سازی متن</div>
              <span className="text-[10px]" style={{ color: 'rgba(244,255,255,0.65)' }}>مدل: {programTextOptimizationPreview.model}</span>
            </div>
            {programTextOptimizationPreview.descriptionFa && (
              <div>
                <div className="text-xs font-bold mb-1" style={{ color: '#a7f3d0' }}>دربارهٔ برنامه — متن پیشنهادی</div>
                <p dir="rtl" className="text-sm leading-8 whitespace-pre-wrap" style={{ color: '#f0fdf4' }}>{programTextOptimizationPreview.descriptionFa}</p>
              </div>
            )}
            {programTextOptimizationPreview.summary && (
              <div>
                <div className="text-xs font-bold mb-1" style={{ color: '#a5f3fc' }}>خلاصه محتوایی برنامه — متن پیشنهادی</div>
                <p dir="rtl" className="text-sm leading-8 whitespace-pre-wrap" style={{ color: '#f0fdf4' }}>{programTextOptimizationPreview.summary}</p>
              </div>
            )}
            {programTextOptimizationPreview.changes.length > 0 && (
              <ul className="list-disc pr-5 text-xs leading-6" style={{ color: 'rgba(244,255,255,0.78)' }}>
                {programTextOptimizationPreview.changes.map((item, index) => <li key={index}>{item}</li>)}
              </ul>
            )}
            {programTextOptimizationPreview.warnings.length > 0 && (
              <p className="text-xs leading-6" style={{ color: '#fde68a' }}>{programTextOptimizationPreview.warnings.join('؛ ')}</p>
            )}
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={applyProgramTextOptimization} className="rounded-lg px-3 py-2 text-xs font-bold" style={{ background: '#059669', color: 'white' }}>تأیید و اعمال متن پیشنهادی</button>
              <button type="button" onClick={() => setProgramTextOptimizationPreview(null)} className="rounded-lg px-3 py-2 text-xs font-bold" style={{ background: 'rgba(255,255,255,0.10)', color: '#f0fdf4' }}>رد پیشنهاد</button>
            </div>
            <p className="text-[10px]" style={{ color: 'rgba(244,255,255,0.58)' }}>متن اصلی تا زمان تأیید شما تغییر نمی‌کند؛ بعد از اعمال، برای ثبت در آرشیو باید برنامه را ذخیره کنید.</p>
          </div>
        )}

        {/* Multi-image upload section — up to 8 images per show */}
        <ImageGalleryEditor
          key={String(editingShow?.num ?? 'new') + ':' + String(form.name || '') + ':' + (discoveredDecorCandidates?.scope === String(editingShow?.num ?? 'new') + ':' + String(form.name || '') ? discoveredDecorCandidates.items.map((item) => item.url).join('|') : '')}
          title="تصاویر دکور و استودیو"
          imageKind="decor"
          discoveredCandidates={discoveredDecorCandidates?.scope === String(editingShow?.num ?? 'new') + ':' + String(form.name || '') ? discoveredDecorCandidates.items : []}
          allowInternalArchiveApproval={canApproveInternalDecor}
          images={form.images || []}
          selectedCoverImage={form.coverImageReference || ''}
          onCoverSelect={(reference) => setForm((prev) => ({ ...prev, coverImageReference: reference }))}
          onChange={(imgs) => setForm((prev) => ({ ...prev, images: imgs }))}
          programLogo={form.programLogo || ''}
          onProgramLogoChange={(logo) => setForm((prev) => ({ ...prev, programLogo: logo }))}
          showToast={showToast}
          showName={form.name || ''}
          category={form.category || ''}
          imdbUrl={form.imdb || ''}
          onMoveToProgramGallery={(imageReference) => {
            const current = form.programImages || [];
            const key = normalizeGalleryReference(imageReference);
            if (current.some(item => normalizeGalleryReference(item) === key)) return true;
            if (current.length >= 8) {
              showToast('گالری کاور برنامه ظرفیت ۸ تصویر دارد؛ ابتدا یک تصویر را حذف کنید.');
              return false;
            }
            setForm((prev) => {
              const next = prev.programImages || [];
              if (next.some(item => normalizeGalleryReference(item) === key) || next.length >= 8) return prev;
              return { ...prev, programImages: [...next, imageReference] };
            });
            return true;
          }}
          onMetadata={(info) => setForm((prev) => ({
            ...prev,
            name: prev.name || info.title || '',
            format: prev.format || info.format || '',
            descriptionFa: prev.descriptionFa || normalizePersianDisplay(info.description || ''),
            summary: prev.summary || normalizePersianDisplay(info.summary || (info.description || '').slice(0, 200)),
            country: prev.country || info.country || '',
            releaseYear: prev.releaseYear || info.year || '',
            runtime: prev.runtime || info.duration || '',
            keyCredits: {
              cast: prev.keyCredits?.cast?.length ? prev.keyCredits.cast : String(info.actors || '').split(',').map((name: string) => name.trim()).filter(Boolean),
              directors: prev.keyCredits?.directors || [],
              hosts: prev.keyCredits?.hosts || (Array.isArray(info.hosts) ? info.hosts : []),
            },
            imdb: prev.imdb || info.imdbUrl || '',
            wikipedia: prev.wikipedia || info.wikiUrl || '',
          }))}
        />
        <ImageGalleryEditor
          title="تصاویر معرفی و پوستر برنامه"
          imageKind="program"
          images={form.programImages || []}
          selectedCoverImage={form.coverImageReference || ''}
          onCoverSelect={(reference) => setForm((prev) => ({ ...prev, coverImageReference: reference }))}
          onChange={(imgs) => setForm((prev) => ({ ...prev, programImages: imgs }))}
          programLogo=""
          onProgramLogoChange={() => {}}
          showToast={showToast}
          showLogoPicker={false}
          showName={form.name || ''}
          category={form.category || ''}
          onMoveToDecorGallery={(imageReference) => {
            const current = form.images || [];
            const key = normalizeGalleryReference(imageReference);
            if (current.some(item => normalizeGalleryReference(item) === key)) return true;
            if (current.length >= 8) {
              showToast('گالری دکور ظرفیت ۸ تصویر دارد؛ ابتدا یک تصویر را حذف کنید.');
              return false;
            }
            setForm((prev) => {
              const next = prev.images || [];
              if (next.some(item => normalizeGalleryReference(item) === key) || next.length >= 8) return prev;
              return { ...prev, images: [...next, imageReference] };
            });
            return true;
          }}
          onMetadata={(info) => setForm((prev) => ({
            ...prev,
            name: prev.name || info.title || '',
            format: prev.format || info.format || '',
            descriptionFa: prev.descriptionFa || normalizePersianDisplay(info.description || ''),
            summary: prev.summary || normalizePersianDisplay(info.summary || (info.description || '').slice(0, 200)),
            country: prev.country || info.country || '',
            releaseYear: prev.releaseYear || info.year || '',
            runtime: prev.runtime || info.duration || '',
            keyCredits: {
              cast: prev.keyCredits?.cast?.length ? prev.keyCredits.cast : String(info.actors || '').split(',').map((name: string) => name.trim()).filter(Boolean),
              directors: prev.keyCredits?.directors || [],
              hosts: prev.keyCredits?.hosts || (Array.isArray(info.hosts) ? info.hosts : []),
            },
            imdb: prev.imdb || info.imdbUrl || '',
            wikipedia: prev.wikipedia || info.wikiUrl || '',
          }))}
        />

        {/* Tags editor — comma-separated input + quick-add preset buttons */}
        <TagsEditor
          tags={form.tags || []}
          onChange={(t) => setForm({ ...form, tags: t })}
          presetTags={presetGenre?.presetTags}
        />

        {/* Video links section — multiple URLs */}
        <VideoLinksEditor
          videos={form.videos || []}
          youtube={form.youtube || ''}
          onVideosChange={(vids) => setForm({ ...form, videos: vids })}
          onYoutubeChange={(url) => setForm({ ...form, youtube: url })}
          showToast={showToast}
        />

        {editingShow && (
          <section className="p-4 rounded-xl space-y-3" style={{ background: 'rgba(255,255,255,0.045)', border: '1px solid rgba(255,255,255,0.13)' }}>
            <div className="flex items-center justify-between gap-3">
              <div>
                <h4 className="font-bold text-sm" style={{ color: '#f0fdf4' }}>تاریخچه تغییرات این برنامه</h4>
                <p className="text-xs mt-1" style={{ color: 'rgba(244,255,255,0.62)' }}>مقدار قبلی هر فیلد را جداگانه بازگردانی کن؛ سایر فیلدها تغییر نمی‌کنند.</p>
              </div>
              <button type="button" onClick={loadShowRevisions} disabled={historyLoading} className="text-xs rounded-lg px-3 py-2" style={{ background: 'rgba(16,185,129,0.14)', color: '#a7f3d0' }}>
                {historyLoading ? 'در حال دریافت…' : '↻ تازه‌سازی'}
              </button>
            </div>
            {showRevisions.length === 0 && <p className="text-xs" style={{ color: 'rgba(244,255,255,0.62)' }}>{historyLoading ? 'در حال دریافت تاریخچه…' : 'برای این برنامه هنوز نسخه تاریخی ثبت نشده است. تغییرات بعدی از اینجا ثبت می‌شوند.'}</p>}
            <div className="space-y-2">
              {showRevisions.map(revision => (
                <div key={revision.id} className="rounded-lg p-3 space-y-2" style={{ background: 'rgba(0,0,0,0.12)' }}>
                  <div className="text-xs" style={{ color: 'rgba(244,255,255,0.72)' }}>
                    {revision.username} · {new Date(revision.createdAt * 1000).toLocaleString('fa-IR')}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {revision.changedFields.map(field => (
                      <div key={field} className="flex items-center gap-2 rounded-md px-2 py-1" style={{ background: 'rgba(255,255,255,0.07)' }}>
                        <span className="text-xs" style={{ color: '#f0fdf4' }}>{historyFieldLabels[field] || field}</span>
                        <button
                          type="button"
                          disabled={!!restoringField}
                          onClick={() => handleRestoreField(revision.id, field)}
                          className="text-xs font-bold"
                          style={{ color: '#6ee7b7', opacity: restoringField ? 0.55 : 1 }}
                        >
                          {restoringField === field ? 'در حال بازگردانی…' : 'بازگردانی مقدار قبلی'}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
        <div className="flex gap-3 pt-4">
          <button
            onClick={handleSubmit}
            className="btn-enter-premium"
            style={{ padding: '12px 32px', fontSize: '15px' }}
          >
            {editingShow ? '✓ بروزرسانی' : '+ افزودن برنامه'}
          </button>
          <button
            onClick={() => { setEditingShow(null); onDone(); }}
            className="px-6 py-3 rounded-xl text-sm font-medium"
            style={{ background: 'rgba(107, 143, 122, 0.15)', color: 'rgba(255, 255, 255, 0.9)', border: '1px solid rgba(107, 143, 122, 0.3)' }}
          >
            انصراف
          </button>
        </div>
      </div>
    </>
  );
}

function FormField({ label, value, onChange, placeholder }: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <div>
      <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>{label}</label>
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        style={{
          width: '100%',
          padding: '10px 16px',
          borderRadius: '12px',
          border: '1px solid rgba(13, 124, 74, 0.15)',
          background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
          color: '#f0fdf4',
          fontFamily: 'inherit',
          outline: 'none',
        }}
      />
    </div>
  );
}

function MultiTagField({ label, values, onChange, placeholder }: {
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState('');
  const addValues = (raw: string) => {
    const incoming = raw.split(/[،,;؛]+/).map(value => value.trim()).filter(Boolean);
    if (!incoming.length) return;
    const merged = [...values];
    for (const value of incoming) {
      if (!merged.some(item => item.localeCompare(value, 'fa', { sensitivity: 'base' }) === 0)) merged.push(value);
    }
    onChange(merged);
    setDraft('');
  };
  return (
    <div>
      <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>{label} <span className="font-normal opacity-70">(چند انتخاب)</span></label>
      <div className="rounded-xl p-3" style={{ border: '1px solid rgba(13, 124, 74, 0.25)', background: 'rgba(255,255,255,0.08)' }}>
        {values.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-2">
            {values.map((value, index) => (
              <span key={value + index} className="inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs" style={{ background: 'rgba(56,169,177,0.18)', color: '#eaffff', border: '1px solid rgba(56,169,177,0.35)' }}>
                {value}
                <button type="button" aria-label={`حذف ${value}`} onClick={() => onChange(values.filter((_, i) => i !== index))} className="font-bold" style={{ color: '#ffd7df' }}>×</button>
              </span>
            ))}
          </div>
        )}
        <div className="flex gap-2">
          <input
            type="text"
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' || event.key === ',') { event.preventDefault(); addValues(draft); }
            }}
            placeholder={placeholder}
            className="min-w-0 flex-1 bg-transparent outline-none text-sm"
            style={{ color: '#f0fdf4', fontFamily: 'inherit' }}
          />
          <button type="button" onClick={() => addValues(draft)} disabled={!draft.trim()} className="rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-40" style={{ background: 'rgba(56,169,177,0.2)', color: '#eaffff' }}>افزودن</button>
        </div>
      </div>
    </div>
  );
}

function FormSelect({ label, value, onChange, options }: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <div>
      <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>{label}</label>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        style={{
          width: '100%',
          padding: '10px 16px',
          borderRadius: '12px',
          border: '1px solid rgba(13, 124, 74, 0.15)',
          background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
          color: '#f0fdf4',
          colorScheme: 'dark',
          fontFamily: 'inherit',
          outline: 'none',
        }}
      >
        {options.map(o => (
          <option key={o.value} value={o.value} style={{ background: '#07372f', color: '#f0fdf4' }}>{o.label}</option>
        ))}
      </select>
    </div>
  );
}


// Shows the exact shared providers selected by the manager before an analysis starts.
function ProgramAIEngineStatus() {
  const [settings, setSettings] = useState<{ deepSeekModel?: string; textProvider?: string; decorProvider?: string; geminiModel?: string; openaiModel?: string; visionProvider?: string; fallbackMode?: string } | null>(null);
  const [loadError, setLoadError] = useState(false);
  useEffect(() => {
    let active = true;
    fetch(getCentralApiUrl('settings/ai'), { headers: authHeaders(), cache: 'no-store' })
      .then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'settings unavailable');
        if (active) setSettings(data);
      })
      .catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, []);
  const selectedDecorProvider = settings?.decorProvider || settings?.visionProvider || settings?.textProvider;
  const decorModel = selectedDecorProvider === 'qwen-workers-ai'
    ? 'Cloudflare Qwen 3.8 27B'
    : selectedDecorProvider === 'gemini'
      ? (settings?.geminiModel === 'gemini-2.5-pro' ? 'Google Gemini 2.5 Pro' : 'Google Gemini 2.5 Flash')
      : selectedDecorProvider === 'openai'
        ? (settings?.openaiModel === 'gpt-4.1' ? 'OpenAI GPT-4.1' : 'OpenAI GPT-4.1 mini')
        : 'مدل پیش‌فرض Qwen 3.8 27B';
  return (
    <div className="mt-3 rounded-xl p-3 space-y-1" style={{ background: 'rgba(0,0,0,0.18)', border: '1px solid rgba(56,169,177,0.28)' }}>
      <div className="text-xs font-bold" style={{ color: '#99f6e4' }}>موتورهای فعال این تحلیل</div>
      {loadError || !settings ? (
        <p className="text-[11px]" style={{ color: '#fcdba5' }}>تنظیمات موتور در دسترس نیست؛ پیش از تحلیل، اتصال تنظیمات هوش مصنوعی را بررسی کنید. نام موتور حدس زده نمی‌شود.</p>
      ) : (
        <>
          <p className="text-[11px]" style={{ color: '#f0fdf4' }}>مدل اصلی تمام مراحل تحلیل دکور: <strong>{decorModel}</strong></p>
          <p className="text-[11px]" style={{ color: settings.fallbackMode === 'workers-ai' ? '#fcdba5' : 'rgba(240,253,244,0.65)' }}>
            جایگزینی خودکار در خطای فنی: {settings.fallbackMode === 'workers-ai' ? (selectedDecorProvider === 'qwen-workers-ai' ? 'Moondream 3.1 سپس Mistral Small 3.1' : 'Qwen 3.8 سپس Moondream 3.1 و Mistral Small 3.1') : 'خاموش — فقط پیام خطا نمایش داده می‌شود'}
          {selectedDecorProvider === 'qwen-workers-ai' ? <p className="text-[11px]" style={{ color: '#fcdba5' }}>پس از اتمام سهمیهٔ مشترک Cloudflare Workers AI: DeepSeek Flash Vision برای تصاویر باقی‌مانده و DeepSeek Flash برای گزارش متنی؛ بدون اجرای مدل Cloudflare دیگر.</p> : null}
          </p>
        </>
      )}
    </div>
  );
}

function normalizeGalleryReference(value: string): string {
  const reference = String(value || '').trim();
  if (!reference || /^data:image\//i.test(reference)) return reference;
  const mediaMatch = reference.match(/^\/?api\/media\/([0-9a-f-]{36})$/i);
  if (mediaMatch) return '/api/media/' + mediaMatch[1].toLowerCase();
  try {
    const url = new URL(reference);
    const mediaPath = url.pathname.match(/^\/api\/media\/([0-9a-f-]{36})$/i);
    if (mediaPath) return '/api/media/' + mediaPath[1].toLowerCase();
    url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    url.searchParams.sort();
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString();
  } catch {
    return reference;
  }
}

function DecorCandidatePreviewImage({ url, mediaRef, sourceUrl }: { url: string; mediaRef?: string; sourceUrl?: string }) {
  const key = url + '|' + String(mediaRef || '') + '|' + String(sourceUrl || '');
  const [loaded, setLoaded] = useState<{ key: string; src: string } | null>(null);
  const [failedKey, setFailedKey] = useState('');
  const directSrc = mediaRef ? resolveMediaReference(mediaRef) : !usesCentralApi() ? url : '';
  const src = directSrc || (loaded?.key === key ? loaded.src : '');
  const failed = failedKey === key;

  useEffect(() => {
    if (mediaRef || !usesCentralApi()) return;
    let active = true;
    let ownedObjectUrl = '';

    fetchWithSessionRecovery(getCentralApiUrl('decor-image-preview'), {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ url, sourceUrl: sourceUrl || '' }),
      signal: AbortSignal.timeout(20000),
    }).then(async response => {
      if (!response.ok) throw new Error('IMAGE_PREVIEW_FAILED');
      const blob = await response.blob();
      if (!blob.type.startsWith('image/') || blob.size < 1) throw new Error('IMAGE_PREVIEW_INVALID');
      const nextUrl = URL.createObjectURL(blob);
      if (active) {
        ownedObjectUrl = nextUrl;
        setLoaded({ key, src: nextUrl });
      } else {
        URL.revokeObjectURL(nextUrl);
      }
    }).catch(() => {
      // Keep a browser-direct fallback for sources that allow hotlinking.
      if (active) setLoaded({ key, src: url });
    });

    return () => {
      active = false;
      if (ownedObjectUrl) URL.revokeObjectURL(ownedObjectUrl);
    };
  }, [url, mediaRef, sourceUrl, key]);

  return (
    <div className="w-20 h-16 rounded-lg shrink-0 overflow-hidden flex items-center justify-center" style={{ background: 'rgba(255,255,255,0.08)' }}>
      {src && !failed ? (
        <img src={src} alt="پیش‌نمایش نامزد دکور" className="w-full h-full object-cover"
          referrerPolicy="no-referrer"
          onError={() => setFailedKey(key)} />
      ) : (
        <span className="px-1 text-center text-[9px] leading-4" style={{ color: 'rgba(244,255,255,0.55)' }}>
          {failed ? 'تصویر در دسترس نیست' : 'در حال دریافت…'}
        </span>
      )}
    </div>
  );
}

// ============================================
// IMAGE GALLERY EDITOR — up to 8 images per show
// Supports both URL paste and file upload (base64 for offline storage)
// ============================================
function ImageGalleryEditor({ images, onChange, selectedCoverImage = '', onCoverSelect, programLogo, onProgramLogoChange, showToast, title = 'تصاویر دکور و استودیو', imageKind = 'decor', showLogoPicker = true, showName = '', category = '', imdbUrl = '', onMetadata, onMoveToProgramGallery, onMoveToDecorGallery, discoveredCandidates = [], allowInternalArchiveApproval = false }: {
  images: string[];
  onChange: (imgs: string[]) => void;
  selectedCoverImage?: string;
  onCoverSelect?: (reference: string) => void;
  programLogo: string;
  onProgramLogoChange: (logo: string) => void;
  showToast: (msg: string) => void;
  title?: string;
  imageKind?: 'decor' | 'program';
  showLogoPicker?: boolean;
  showName?: string;
  category?: string;
  imdbUrl?: string;
  onMetadata?: (info: Record<string, string>) => void;
  onMoveToProgramGallery?: (imageReference: string) => boolean;
  onMoveToDecorGallery?: (imageReference: string) => boolean;
  discoveredCandidates?: Array<{ url: string; sourceUrl?: string; description?: string; licenseStatus?: 'reusable' | 'unknown'; license?: string; licenseUrl?: string; creator?: string; date?: string; verificationStatus?: string; verificationReason?: string }>;
  allowInternalArchiveApproval?: boolean;
}) {
  const [urlInput, setUrlInput] = useState('');
  const defaultDecorTerms = ['television studio', 'television set decor', 'set design', 'production design'];
  const [decorSearchTerms, setDecorSearchTerms] = useState<string[]>(imageKind === 'decor' ? defaultDecorTerms : []);
  const [decorSearchQuery, setDecorSearchQuery] = useState(() => imageKind === 'decor' ? [showName, ...defaultDecorTerms].filter(Boolean).join(' ') : '');
  const [decorImageProvider, setDecorImageProvider] = useState<'tavily' | 'serper' | 'firecrawl' | 'newscaststudio'>('tavily');
  const [searchingDecor, setSearchingDecor] = useState(false);
  const [importingUrl, setImportingUrl] = useState(false);
  const [movingImageReference, setMovingImageReference] = useState('');
  const [failedUrls, setFailedUrls] = useState<Set<number>>(new Set());
  type PendingDecorCandidate = { url: string; mediaRef?: string; sourceUrl?: string; sourceDescription?: string; discovered?: boolean; licenseStatus?: 'reusable' | 'unknown'; license?: string; licenseUrl?: string; creator?: string; date?: string; status?: string; label?: string; details?: string; verificationStatus?: string };
  const [pendingCandidates, setPendingCandidates] = useState<PendingDecorCandidate[]>(() => imageKind === 'decor' ? discoveredCandidates.map((item) => ({ ...item, sourceDescription: item.description, discovered: true, licenseStatus: item.licenseStatus === 'reusable' ? 'reusable' as const : 'unknown' as const, status: 'pending', label: item.verificationStatus === 'source_matched' ? 'صفحهٔ منبع تطبیق شد؛ تصویر نیازمند بررسی بصری' : 'نیازمند بررسی دستی', details: item.verificationReason, verificationStatus: item.verificationStatus })).slice(0, 24) : []);
  const [checkingCandidate, setCheckingCandidate] = useState('');
  const autoReviewedCandidates = useRef(new Set<string>());
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Keep a ref to the latest images array so async FileReader callbacks always see current state
  const imagesRef = useRef<string[]>(images);
  // eslint-disable-next-line react-hooks/refs -- Async FileReader callbacks need the latest render's image list.
  imagesRef.current = images;
  const MAX_IMAGES = 8;

  useEffect(() => {
    if (imageKind !== 'decor' || !discoveredCandidates.length) return;
    setPendingCandidates((previous) => {
      const known = new Set(previous.map((item) => item.url));
      const incoming = discoveredCandidates
        .filter((item) => !known.has(item.url))
        .map((item) => ({
          ...item,
          sourceDescription: item.description,
          discovered: true,
          licenseStatus: item.licenseStatus === 'reusable' ? 'reusable' as const : 'unknown' as const,
          status: 'pending',
          label: item.verificationStatus === 'source_matched' ? 'صفحهٔ منبع تطبیق شد؛ تصویر نیازمند بررسی بصری' : 'نیازمند بررسی دستی',
          details: item.verificationReason,
          verificationStatus: item.verificationStatus,
        }));
      return [...previous, ...incoming].slice(0, 24);
    });
  }, [discoveredCandidates, imageKind]);

  const searchDecorImages = async () => {
    if (imageKind !== 'decor' || searchingDecor) return;
    if (!showName.trim()) {
      showToast('ابتدا نام برنامه را از بخش اطلاعات برنامه وارد کنید.');
      return;
    }
    const query = decorSearchQuery.trim();
    if (!query) {
      showToast('عبارت جست‌وجوی تصاویر دکور را وارد کنید.');
      return;
    }
    setSearchingDecor(true);
    try {
      const response = await fetchWithSessionRecovery(usesCentralApi() ? getCentralApiUrl('fetch-show-info') : '/api/fetch-show-info', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          mode: 'decorOnly',
          isDecor: true,
          showName,
          imdbUrl,
          decorSearchContext: {
            manualSearchQuery: query,
            searchTerms: decorSearchTerms,
            category,
          },
          decorImageProvider,
        }),
      });
      if (await confirmSessionExpiry(response)) return;
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.error) throw new Error(payload.error || 'جست‌وجوی تصاویر دکور ناموفق بود');
      const info = payload.info || {};
      const candidates = Array.isArray(info.decorImages) ? info.decorImages : [];
      const valid = candidates
        .filter((item: any) => typeof item?.url === 'string' && /^https:\/\//i.test(item.url))
        .map((item: any) => ({
          url: item.url,
          sourceUrl: typeof item.sourceUrl === 'string' ? item.sourceUrl : '',
          sourceDescription: typeof item.description === 'string' ? item.description.slice(0, 1200) : '',
          description: typeof item.description === 'string' ? item.description.slice(0, 1200) : '',
          licenseStatus: item.licenseStatus === 'reusable' ? 'reusable' as const : 'unknown' as const,
          license: typeof item.license === 'string' ? item.license.slice(0, 160) : '',
          licenseUrl: typeof item.licenseUrl === 'string' ? item.licenseUrl.slice(0, 1000) : '',
          creator: typeof item.creator === 'string' ? item.creator.slice(0, 400) : '',
          date: typeof item.date === 'string' ? item.date.slice(0, 120) : '',
          details: typeof item.verificationReason === 'string' ? item.verificationReason.slice(0, 500) : '',
          verificationStatus: typeof item.verificationStatus === 'string' ? item.verificationStatus : 'needs_review',
          discovered: true,
          status: 'pending',
          label: item.verificationStatus === 'source_matched' ? 'صفحهٔ منبع تطبیق شد؛ تصویر نیازمند بررسی بصری' : 'نیازمند بررسی دستی',
        }));
      if (!valid.length) {
        const diagnostics = info.decorSearchDiagnostics || {};
        const providerErrors = Array.isArray(diagnostics.providerErrors) ? diagnostics.providerErrors : [];
        const providerError = String(diagnostics.error || providerErrors[0] || '');
        const providerConfigured = diagnostics.configured === true;
        const providerErrorHint = providerError.includes('HTTP_402') && providerConfigured
          ? 'کلید موجود است؛ سرویس پاسخ 402 داده و مشکل از اعتبار یا سهمیهٔ سرویس است، نه نبود کلید.'
          : providerError.includes('NOT_CONFIGURED') || !providerConfigured
            ? 'کلید این سرویس در محیط QA تنظیم نشده است.'
            : 'پاسخ سرویس ناموفق بوده؛ کد خطا برای بررسی ثبت شد.';
        showToast(providerError
          ? decorImageProvider === 'newscaststudio'
            ? 'جست‌وجوی مستقیم NewscastStudio نتیجهٔ تازه نداد (' + providerError + '). این مسیر کلید نمی‌خواهد؛ دسترسی خروجی Worker ممکن است مسدود باشد یا صفحه نتیجه‌ای نداشته باشد.'
            : 'سرویس ' + decorImageProvider.toUpperCase() + ' تصویر قابل استفاده برنگرداند (' + providerError + '). ' + providerErrorHint
          : 'برای این عبارت، تصویر دکور قابل تطبیق با نام برنامه پیدا نشد. عبارت جست‌وجو را تغییر دهید.');
        return;
      }
      setPendingCandidates((previous) => {
        const known = new Set(previous.map((item) => item.url));
        return [...previous, ...valid.filter((item: any) => !known.has(item.url))].slice(0, 24);
      });
      const imageProviderErrors = Array.isArray(info.decorSearchDiagnostics?.providerErrors) ? info.decorSearchDiagnostics.providerErrors : [];
      const imageProviderWarning = imageProviderErrors.includes('NEWSCASTSTUDIO_DIRECT_BLOCKED_USING_CACHED_GALLERY')
        ? 'جست‌وجوی زندهٔ NewscastStudio مسدود بود؛ این تصاویر از کش قبلی بازیابی شده‌اند و فقط برای بررسی دستی هستند.'
        : imageProviderErrors.length ? 'هشدار سرویس: ' + String(imageProviderErrors[0]) : '';
      showToast(valid.length.toLocaleString('fa-IR') + ' نامزد تصویر پیدا شد؛ پس از بررسی و تأیید وارد گالری می‌شوند.' + (imageProviderWarning ? ' ' + imageProviderWarning : ''));
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'جست‌وجوی تصاویر دکور ناموفق بود.');
    } finally {
      setSearchingDecor(false);
    }
  };

  const toggleDecorSearchTerm = (term: string) => {
    const next = decorSearchTerms.includes(term)
      ? decorSearchTerms.filter((item) => item !== term)
      : [...decorSearchTerms, term].slice(0, 8);
    setDecorSearchTerms(next);
    setDecorSearchQuery([showName, ...next].filter(Boolean).join(' '));
  };

  const addUrl = async () => {
    const trimmed = urlInput.trim();
    if (!trimmed || importingUrl) return;
    if (images.length >= MAX_IMAGES) {
      showToast(`حداکثر ${MAX_IMAGES.toLocaleString('fa-IR')} تصویر مجاز است`);
      return;
    }
    if (images.includes(trimmed)) {
      showToast('این تصویر قبلاً اضافه شده');
      return;
    }
    if (trimmed.startsWith('data:image/')) {
      if (imageKind === 'decor') {
        await classifyDecorImage(trimmed, trimmed);
      } else {
        onChange([...images, trimmed]);
        showToast(`✓ تصویر اضافه شد (${(images.length + 1).toLocaleString('fa-IR')} از ${MAX_IMAGES.toLocaleString('fa-IR')})`);
      }
      setUrlInput('');
      return;
    }

    setImportingUrl(true);
    try {
      let sourceUrl = trimmed;
      let gallerySourceUrls: string[] = [];
      let gallerySourceMetadata: Array<{ url: string; sourceUrl: string; description: string; licenseStatus: 'reusable' | 'unknown'; license: string; licenseUrl: string; creator: string; date: string }> = [];
      // Page URLs can also enrich programme metadata. Merge only empty fields,
      // then import all verified decor candidates into the selected gallery.
      if (!trimmed.startsWith('data:image/')) {
        try {
          const infoResponse = await fetchWithSessionRecovery(usesCentralApi() ? getCentralApiUrl('fetch-show-info') : '/api/fetch-show-info', {
            method: 'POST',
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({ url: trimmed, category, showName, isDecor: imageKind === 'decor' }),
          });
          if (await confirmSessionExpiry(infoResponse)) return;
          const infoPayload = await infoResponse.json().catch(() => ({}));
          if (infoResponse.ok && infoPayload.info) {
            const info = infoPayload.info as Record<string, any>;
            onMetadata?.(info as Record<string, string>);
            if (imageKind === 'decor' && Array.isArray(info.decorImages)) {
              gallerySourceMetadata = info.decorImages
                .filter((item: any) => typeof item?.url === 'string' && /^https:\/\//i.test(item.url))
                .map((item: any) => ({
                  url: item.url,
                  sourceUrl: typeof item.sourceUrl === 'string' ? item.sourceUrl : '',
                  description: typeof item.description === 'string' ? item.description.slice(0, 1200) : '',
                  licenseStatus: item.licenseStatus === 'reusable' ? 'reusable' as const : 'unknown' as const,
                  license: typeof item.license === 'string' ? item.license.slice(0, 160) : '',
                  licenseUrl: typeof item.licenseUrl === 'string' ? item.licenseUrl.slice(0, 1000) : '',
                  creator: typeof item.creator === 'string' ? item.creator.slice(0, 400) : '',
                  date: typeof item.date === 'string' ? item.date.slice(0, 120) : '',
                }));
              gallerySourceUrls = gallerySourceMetadata.map((item) => item.url);
            }
            // Decor mode must never fall back to IMDb/Wikipedia page artwork.
            // Only explicitly resolved decor candidates are eligible for this gallery.
            const preferredImage = imageKind === 'decor'
              ? info.decorImage
              : (info.programImage || info.image || info.decorImage);
            if (gallerySourceUrls.length) {
              sourceUrl = gallerySourceUrls[0];
            } else if (typeof preferredImage === 'string' && /^https:\/\//i.test(preferredImage)) {
              sourceUrl = preferredImage;
            } else {
              showToast(imageKind === 'decor'
                ? 'برای این برنامه تصویر مستقل دکور پیدا نشد؛ پوستر برنامه به گالری دکور اضافه نمی‌شود.'
                : 'اطلاعات برنامه خوانده شد، اما تصویر مناسب برای این بخش پیدا نشد.');
              return;
            }
          } else {
            // Never pass a failed IMDb/Wikipedia page to the generic image
            // resolver: in decor mode that could accidentally import an IMDb poster.
            try {
              const pageHost = new URL(trimmed).hostname.toLowerCase();
              if (pageHost === 'imdb.com' || pageHost.endsWith('.imdb.com')
                || pageHost === 'wikipedia.org' || pageHost.endsWith('.wikipedia.org')
                || pageHost === 'commons.wikimedia.org') {
                showToast(infoPayload.error || 'خواندن اطلاعات از این صفحه ناموفق بود؛ تصویر نامرتبط وارد نشد.');
                return;
              }
            } catch {
              // Invalid URL will be rejected by the image importer below.
            }
          }
        } catch {
          // Direct image URLs are not metadata pages; continue with image import.
        }
      }
      const importViaUrl = async (candidateUrl: string): Promise<{ stopped: true; imageReference?: undefined; error?: undefined } | { stopped?: false; imageReference?: string; error?: string }> => {
        const attemptResponse = await requestImportedImage(candidateUrl);
        if (await confirmSessionExpiry(attemptResponse)) return { stopped: true };
        const attemptPayload = await attemptResponse.json().catch(() => ({}));
        const dataUrl = typeof attemptPayload?.dataUrl === 'string' ? attemptPayload.dataUrl : '';
        const mediaUrl = typeof attemptPayload?.mediaUrl === 'string' && /^\/api\/media\/[0-9a-f-]{36}$/i.test(attemptPayload.mediaUrl)
          ? attemptPayload.mediaUrl : '';
        if (!attemptResponse.ok || (!dataUrl.startsWith('data:image/') && !mediaUrl)) {
          return { error: typeof attemptPayload?.error === 'string' ? attemptPayload.error : 'دریافت تصویر از لینک ناموفق بود' };
        }
        return { imageReference: mediaUrl || dataUrl };
      };
      if (gallerySourceUrls.length) {
        // Search results are only candidates. Never persist them in the decor
        // gallery until the vision classifier confirms the image or an operator
        // explicitly approves an uncertain result.
        setPendingCandidates((previous) => {
          const known = new Set(previous.map((item) => item.url));
          return [...previous, ...gallerySourceUrls.filter((url) => !known.has(url)).map((url) => {
            const metadata = gallerySourceMetadata.find((item) => item.url === url);
            return {
              url, sourceUrl: metadata?.sourceUrl, sourceDescription: metadata?.description,
              licenseStatus: metadata?.licenseStatus || 'unknown', license: metadata?.license,
              licenseUrl: metadata?.licenseUrl, creator: metadata?.creator, date: metadata?.date,
              discovered: true, status: 'pending', label: 'نیازمند بررسی',
            };
          })].slice(0, 24);
        });
        setUrlInput('');
        showToast('تصاویر پیدا‌شده فقط نامزد پژوهشی هستند؛ هنوز وارد گالری دکور نشده‌اند. برای هر تصویر بررسی نوع را اجرا کنید.');
        return;
      }
      let importOutcome = await importViaUrl(sourceUrl);
      // Metadata resolvers regularly hand out artwork URLs that were later
      // deleted from the CDN (an OMDb poster URL 404s on m.media-amazon.com
      // while IMDb's suggestion feed still serves the artwork). When the
      // resolved direct URL fails and the ORIGINAL page link is still known,
      // retry once with the page URL so the server-side candidate chain
      // (OMDb poster → IMDb suggestion → og:image → Wikidata) can pick
      // artwork that actually exists.
      if (!importOutcome.stopped && !importOutcome.imageReference && sourceUrl !== trimmed && imageKind !== 'decor') {
        importOutcome = await importViaUrl(trimmed);
      }
      if (importOutcome.stopped) return;
      if (typeof importOutcome.imageReference !== 'string') {
        showToast(importOutcome.error || 'دریافت تصویر از لینک ناموفق بود');
        return;
      }
      const result = { imageReference: importOutcome.imageReference };
      if (imageKind === 'decor') {
        await classifyDecorImage(result.imageReference, trimmed);
        setUrlInput('');
        return;
      }
      if (images.length >= MAX_IMAGES) {
        showToast(`حداکثر ${MAX_IMAGES.toLocaleString('fa-IR')} تصویر مجاز است`);
        return;
      }
      if (images.includes(result.imageReference)) {
        showToast('این تصویر قبلاً در این بخش ثبت شده است.');
        return;
      }
      onChange([...images, result.imageReference]);
      setUrlInput('');
      showToast(`✓ تصویر دریافت و بهینه شد (${(images.length + 1).toLocaleString('fa-IR')} از ${MAX_IMAGES.toLocaleString('fa-IR')})`);
    } catch {
      showToast('خطا در دریافت تصویر؛ لینک مستقیم و اتصال اینترنت را بررسی کنید.');
    } finally {
      setImportingUrl(false);
    }
  };

  const classifyDecorImage = async (imageReference: string, sourceUrl: string, sourceContext?: { sourceUrl?: string; description?: string }) => {
    try {
      const response = await fetchWithSessionRecovery(getCentralApiUrl('program-analysis'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ action: 'classify-image', imageReference }),
        cache: 'no-store',
      });
      if (await confirmSessionExpiry(response)) return;
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'بررسی نوع تصویر ناموفق بود');
      if (payload.classification === 'decor') {
        const current = imagesRef.current;
        if (current.length >= MAX_IMAGES) {
          setPendingCandidates((previous) => previous.map((item) => item.url === sourceUrl
            ? { ...item, mediaRef: imageReference, status: 'approved', label: 'دکور تأیید شد', details: payload.description || '' } : item));
          showToast('تصویر دکور تأیید شد، اما ظرفیت گالری پر است.');
          return;
        }
        if (!current.includes(imageReference)) {
          const nextImages = [...current, imageReference];
          imagesRef.current = nextImages;
          onChange(nextImages);
        }
        setPendingCandidates((previous) => previous.filter((item) => item.url !== sourceUrl));
        showToast('تصویر با شواهد بصری به‌عنوان دکور همین برنامه تأیید و به گالری دکور اضافه شد.');
        return;
      }
      const label = payload.label || (payload.classification === 'program' ? 'تصویر برنامه' : 'نیازمند تأیید');
      setPendingCandidates((previous) => {
        const exists = previous.some((item) => item.url === sourceUrl);
        const next = exists
          ? previous.map((item) => item.url === sourceUrl ? { ...item, mediaRef: imageReference, status: payload.classification || 'needs_review', label, details: payload.description || '' } : item)
          : [...previous, { url: sourceUrl, mediaRef: imageReference, discovered: !!sourceContext, sourceUrl: sourceContext?.sourceUrl, sourceDescription: sourceContext?.description, status: payload.classification || 'needs_review', label, details: payload.description || '' }];
        return next.slice(0, 24);
      });
      showToast(payload.classification === 'program'
        ? 'این تصویر پوستر یا تصویر معرفی برنامه تشخیص داده شد؛ به گالری دکور اضافه نشد.'
        : 'نوع تصویر قطعی نیست؛ در وضعیت نیازمند تأیید باقی ماند.');
    } catch (error) {
      setPendingCandidates((previous) => {
        const exists = previous.some((item) => item.url === sourceUrl);
        const next = exists
          ? previous.map((item) => item.url === sourceUrl ? { ...item, mediaRef: imageReference, status: 'needs_review', label: 'نیازمند تأیید', details: error instanceof Error ? error.message : '' } : item)
          : [...previous, { url: sourceUrl, mediaRef: imageReference, discovered: !!sourceContext, sourceUrl: sourceContext?.sourceUrl, sourceDescription: sourceContext?.description, status: 'needs_review', label: 'نیازمند تأیید', details: error instanceof Error ? error.message : '' }];
        return next.slice(0, 24);
      });
      showToast('بررسی خودکار تصویر کامل نشد؛ تصویر به گالری دکور اضافه نشد و برای تأیید دستی باقی ماند.');
    }
  };

  const approveInternalArchiveCandidate = async (candidate: PendingDecorCandidate) => {
    if (!allowInternalArchiveApproval || checkingCandidate) return;
    if (imagesRef.current.length >= MAX_IMAGES && !imagesRef.current.includes(candidate.mediaRef || candidate.url)) {
      showToast('گالری دکور پر است؛ ابتدا یک تصویر را حذف کنید.');
      return;
    }
    const sourceUrl = candidate.sourceUrl || candidate.url;
    if (!/^https:\/\//i.test(sourceUrl)) {
      showToast('صفحهٔ منبع معتبر برای ثبت داخلی این تصویر موجود نیست.');
      return;
    }
    setCheckingCandidate(candidate.url);
    try {
      const response = await requestImportedImage(candidate.url, {
        sourceUrl,
        license: 'UNKNOWN — internal archive only; not licensed for redistribution',
        licenseUrl: candidate.licenseUrl || '',
        creator: candidate.creator || '',
        date: candidate.date || '',
      });
      if (await confirmSessionExpiry(response)) return;
      const payload = await response.json().catch(() => ({}));
      const mediaReference = typeof payload.mediaUrl === 'string' && /^\/api\/media\/[0-9a-f-]{36}$/i.test(payload.mediaUrl)
        ? payload.mediaUrl : '';
      if (!response.ok || !mediaReference) throw new Error(payload.error || 'ثبت داخلی تصویر در فضای مرکزی ناموفق بود');
      const current = imagesRef.current;
      if (!current.includes(mediaReference)) {
        const nextImages = [...current, mediaReference];
        imagesRef.current = nextImages;
        onChange(nextImages);
      }
      setPendingCandidates((previous) => previous.map((item) => item.url === candidate.url
        ? { ...item, mediaRef: mediaReference, status: 'approved_internal', label: 'تأیید مدیر؛ فقط آرشیو داخلی' }
        : item));
      showToast('تصویر با تأیید مدیر در گالری دکور ذخیره شد؛ مجوز بازنشر عمومی ندارد و برای انتشار اجتماعی استفاده نخواهد شد.');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'ثبت داخلی تصویر ناموفق بود.');
    } finally {
      setCheckingCandidate('');
    }
  };

  const reviewPendingCandidate = async (candidate: PendingDecorCandidate) => {
    if (checkingCandidate) return;
    if (candidate.discovered && candidate.licenseStatus !== 'reusable') {
      showToast('برای ذخیرهٔ این تصویر، مدیر باید گزینهٔ «تأیید مدیر و ثبت داخلی» را انتخاب کند؛ این تأیید مجوز بازنشر عمومی ایجاد نمی‌کند.');
      return;
    }
    setCheckingCandidate(candidate.url);
    try {
      let imageReference = candidate.mediaRef || '';
      if (!imageReference) {
        const response = await requestImportedImage(candidate.url, candidate.discovered && candidate.licenseStatus === 'reusable' ? {
          sourceUrl: candidate.sourceUrl,
          license: candidate.license,
          licenseUrl: candidate.licenseUrl,
          creator: candidate.creator,
          date: candidate.date,
        } : undefined);
        if (await confirmSessionExpiry(response)) return;
        const payload = await response.json().catch(() => ({}));
        imageReference = typeof payload.mediaUrl === 'string' && /^\/api\/media\/[0-9a-f-]{36}$/i.test(payload.mediaUrl)
          ? payload.mediaUrl : typeof payload.dataUrl === 'string' && payload.dataUrl.startsWith('data:image/') ? payload.dataUrl : '';
        if (!response.ok || !imageReference) throw new Error(payload.error || 'دریافت تصویر ناموفق بود');
      }
      await classifyDecorImage(imageReference, candidate.url, candidate.discovered ? { sourceUrl: candidate.sourceUrl, description: candidate.sourceDescription } : undefined);
    } catch (error) {
      setPendingCandidates((previous) => previous.map((item) => item.url === candidate.url
        ? { ...item, status: 'needs_review', label: 'نیازمند تأیید', details: error instanceof Error ? error.message : '' } : item));
      showToast('تصویر در وضعیت نیازمند تأیید باقی ماند؛ به گالری دکور اضافه نشد.');
    } finally {
      setCheckingCandidate('');
    }
  };

  useEffect(() => {
    if (checkingCandidate) return;
    const nextLicensedCandidate = pendingCandidates.find((candidate) =>
      candidate.discovered &&
      candidate.licenseStatus === 'reusable' &&
      candidate.status === 'pending' &&
      !candidate.mediaRef &&
      !autoReviewedCandidates.current.has(candidate.url)
    );
    if (!nextLicensedCandidate) return;
    autoReviewedCandidates.current.add(nextLicensedCandidate.url);
    void reviewPendingCandidate(nextLicensedCandidate);
  }, [pendingCandidates, checkingCandidate, reviewPendingCandidate]);

  const moveCandidateToProgramGallery = (candidate: { url: string; mediaRef?: string; status?: string }) => {
    if (!candidate.mediaRef || candidate.status !== 'program' || !onMoveToProgramGallery) return;
    const moved = onMoveToProgramGallery(candidate.mediaRef);
    if (moved === false) return;
    setPendingCandidates((previous) => previous.filter((item) => item.url !== candidate.url));
    showToast('تصویر پوستر/معرفی از صف دکور به گالری تصاویر برنامه منتقل شد.');
  };

  const approveUncertainDecorCandidate = (candidate: PendingDecorCandidate) => {
    if (!candidate.mediaRef || candidate.status === 'program') return;
    if (candidate.discovered && candidate.licenseStatus !== 'reusable') {
      showToast('این تصویر مجوز بازنشر تأییدشده ندارد و فقط برای پیش‌نمایش باقی می‌ماند.');
      return;
    }
    const current = imagesRef.current;
    if (current.length >= MAX_IMAGES) {
      showToast('ظرفیت گالری دکور تکمیل است.');
      return;
    }
    if (!current.includes(candidate.mediaRef)) {
      const nextImages = [...current, candidate.mediaRef];
      imagesRef.current = nextImages;
      onChange(nextImages);
    }
    setPendingCandidates((previous) => previous.filter((item) => item.url !== candidate.url));
    showToast('تصویر با تأیید دستی به گالری دکور اضافه شد.');
  };

  // A human reviewer may approve a relevant, explicitly reusable discovery
  // directly into the decor gallery without waiting for the visual classifier.
  // This is a relevance approval only; source licence and attribution stay intact.
  const approveDiscoveredDecorCandidate = async (candidate: PendingDecorCandidate) => {
    if (checkingCandidate) return;
    if (!candidate.discovered || !candidate.sourceUrl?.startsWith('https://')) {
      showToast('منبع معتبر تصویر ثبت نشده است؛ امکان ذخیرهٔ این نامزد وجود ندارد.');
      return;
    }
    if (imagesRef.current.length >= MAX_IMAGES) {
      showToast('ظرفیت گالری دکور تکمیل است.');
      return;
    }
    setCheckingCandidate(candidate.url);
    try {
      let imageReference = candidate.mediaRef || '';
      if (!imageReference) {
        const response = await requestImportedImage(candidate.url, {
          sourceUrl: candidate.sourceUrl,
          license: candidate.licenseStatus === 'reusable' ? candidate.license : 'UNKNOWN — internal archive only; not licensed for redistribution',
          licenseUrl: candidate.licenseStatus === 'reusable' ? candidate.licenseUrl : '',
          creator: candidate.creator,
          date: candidate.date,
        });
        if (await confirmSessionExpiry(response)) return;
        const payload = await response.json().catch(() => ({}));
        imageReference = typeof payload.mediaUrl === 'string' && /^\/api\/media\/[0-9a-f-]{36}$/i.test(payload.mediaUrl)
          ? payload.mediaUrl : typeof payload.dataUrl === 'string' && payload.dataUrl.startsWith('data:image/') ? payload.dataUrl : '';
        if (!response.ok || !imageReference) throw new Error(payload.error || 'دریافت تصویر ناموفق بود');
      }
      const current = imagesRef.current;
      if (!current.includes(imageReference)) {
        const nextImages = [...current, imageReference];
        imagesRef.current = nextImages;
        onChange(nextImages);
      }
      setPendingCandidates((previous) => previous.filter((item) => item.url !== candidate.url));
      showToast(candidate.licenseStatus === 'reusable'
        ? 'تصویر با تأیید شما به گالری دکور اضافه شد؛ منبع و مجوز بازنشر آن حفظ شد.'
        : 'تصویر با تأیید داخلی به گالری دکور اضافه شد؛ مجوز بازنشر عمومی همچنان نامشخص است.');
    } catch (error) {
      setPendingCandidates((previous) => previous.map((item) => item.url === candidate.url
        ? { ...item, status: 'needs_review', label: 'آمادهٔ تأیید دستی', details: error instanceof Error ? error.message : '' } : item));
      showToast('افزودن تصویر تأییدشده ناموفق بود؛ نامزد در صف بررسی باقی ماند.');
    } finally {
      setCheckingCandidate('');
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const fileArr = Array.from(files);
    const remaining = Math.max(0, MAX_IMAGES - imagesRef.current.length);
    const toAdd = fileArr.slice(0, remaining);
    const failures: string[] = [];
    let successCount = 0;
    if (toAdd.length < fileArr.length) {
      showToast(`فقط ${toAdd.length.toLocaleString('fa-IR')} تصویر اضافه می‌شود (حداکثر ${MAX_IMAGES.toLocaleString('fa-IR')})`);
    }

    // Upload through the selected server; never send image bytes directly to B2 from the browser.
    for (const file of toAdd) {
      try {
        const response = await requestImportedImageFile(file);
        if (await confirmSessionExpiry(response)) break;
        const result = await response.json().catch(() => ({}));
        const dataUrl = typeof result.dataUrl === 'string' ? result.dataUrl : '';
        const mediaUrl = typeof result.mediaUrl === 'string' && /^\/api\/media\/[0-9a-f-]{36}$/i.test(result.mediaUrl)
          ? result.mediaUrl : '';
        const imageReference = mediaUrl || dataUrl;
        if (!response.ok || (!dataUrl.startsWith('data:image/') && !mediaUrl)) {
          const diagnostic = [result.stage, result.code].filter((value: unknown) => typeof value === 'string' && value).join('/');
          throw new Error((result.error || `پردازش تصویر ${file.name} ناموفق بود`) + (diagnostic ? ` [${diagnostic}]` : ''));
        }
        if (imageKind === 'decor') {
          await classifyDecorImage(imageReference, file.name);
          successCount++;
        } else {
          const current = imagesRef.current;
          if (current.length < MAX_IMAGES && !current.includes(imageReference)) {
            onChange([...current, imageReference]);
            successCount++;
          }
        }
      } catch (error) {
        failures.push(error instanceof Error ? error.message : `خطا در پردازش تصویر: ${file.name}`);
      }
    }
    if (successCount > 0) {
      showToast(`${successCount.toLocaleString('fa-IR')} تصویر با موفقیت در فضای رسانه مرکزی ذخیره شد.`);
    }
    if (failures.length > 0) {
      showToast(failures.slice(0, 2).join('؛ '));
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const selectAsCover = (idx: number) => {
    if (idx < 0 || idx >= images.length) return;
    const selected = images[idx];
    if (!selected) return;
    onCoverSelect?.(selected);
    if (idx > 0) onChange([selected, ...images.filter((_, imageIndex) => imageIndex !== idx)]);
    showToast('این تصویر به‌عنوان کاور اصلی برنامه انتخاب شد؛ انتخاب در هر دو گالری و انتشار اعمال می‌شود.');
  };

  const removeImage = (idx: number) => {
    const removed = images[idx];
    if (!removed || !window.confirm(imageKind === 'program'
      ? 'این تصویر از گالری کاور برنامه حذف شود؟ فایل اصلی در فضای B2 باقی می‌ماند.'
      : 'این تصویر از گالری دکور حذف شود؟ فایل اصلی در فضای B2 باقی می‌ماند.')) return;
    const nextImages = images.filter((_, i) => i !== idx);
    onChange(nextImages);
    if (selectedCoverImage === removed) onCoverSelect?.(nextImages[0] || '');
    if (programLogo && programLogo === removed) {
      onProgramLogoChange('');
      showToast(nextImages.length
        ? 'تصویر لوگوی انتخاب‌شده حذف شد؛ انتخاب لوگو پاک شد. لطفاً لوگوی درست را از تصاویر باقی‌مانده دوباره انتخاب کنید.'
        : 'تصویر لوگوی انتخاب‌شده حذف شد؛ انتخاب لوگو پاک شد.');
      return;
    }
    if (imageKind === 'program' && idx === 0) {
      showToast(nextImages.length
        ? 'کاور اصلی حذف شد؛ اولین تصویر باقی‌مانده به‌طور خودکار کاور اصلی شد.'
        : 'کاور اصلی حذف شد؛ گالری کاور اکنون خالی است.');
      return;
    }
    showToast('تصویر از گالری حذف شد؛ فایل اصلی در B2 حفظ شد.');
  };

  const moveImageToOtherGallery = async (idx: number) => {
    const imageReference = images[idx];
    if (!imageReference || movingImageReference) return;
    const move = imageKind === 'decor' ? onMoveToProgramGallery : onMoveToDecorGallery;
    if (!move) {
      showToast('انتقال به گالری مقصد در دسترس نیست.');
      return;
    }
    setMovingImageReference(imageReference);
    try {
      if (imageKind === 'program') {
        const response = await fetchWithSessionRecovery(getCentralApiUrl('program-analysis'), {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ action: 'classify-image', imageReference }),
        });
        if (await confirmSessionExpiry(response)) return;
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || 'بررسی تصویر برای انتقال به گالری دکور ناموفق بود.');
        if (payload.classification !== 'decor') {
          showToast(payload.classification === 'program'
            ? 'این تصویر پوستر یا تصویر معرفی برنامه تشخیص داده شد و به گالری دکور منتقل نشد.'
            : 'مدل نتوانست دکور بودن تصویر را تأیید کند؛ تصویر در گالری کاور باقی ماند.');
          return;
        }
      }
      if (!move(imageReference)) return;
      const nextImages = images.filter((_, imageIndex) => imageIndex !== idx);
      const selectedLogoMoved = programLogo === imageReference;
      const primaryCoverMoved = imageKind === 'program' && idx === 0;
      onChange(nextImages);
      if (selectedLogoMoved) onProgramLogoChange('');
      showToast(selectedLogoMoved
        ? 'تصویر لوگوی انتخاب‌شده منتقل شد؛ انتخاب لوگو پاک شد. لطفاً لوگوی درست را از تصاویر باقی‌مانده دوباره انتخاب کنید.'
        : primaryCoverMoved
          ? 'کاور اصلی پس از تأیید بصری به گالری دکور منتقل شد؛ اولین تصویر باقی‌مانده در گالری کاور به‌طور خودکار کاور اصلی شد.'
          : imageKind === 'decor'
            ? 'تصویر به گالری کاور برنامه منتقل شد؛ فایل اصلی در B2 جابه‌جا یا حذف نشد.'
            : 'تصویر پس از تأیید بصری به گالری دکور منتقل شد؛ فایل اصلی در B2 جابه‌جا یا حذف نشد.');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'انتقال تصویر ناموفق بود؛ تصویر در گالری مبدأ باقی ماند.');
    } finally {
      setMovingImageReference('');
    }
  };

  const moveImage = (idx: number, dir: 'left' | 'right') => {
    const newIdx = dir === 'left' ? idx - 1 : idx + 1;
    if (newIdx < 0 || newIdx >= images.length) return;
    const newImages = [...images];
    [newImages[idx], newImages[newIdx]] = [newImages[newIdx], newImages[idx]];
    onChange(newImages);
  };

  return (
    <div className="p-4 rounded-xl" style={{ background: 'rgba(13, 124, 74,0.06)', border: '1px solid rgba(13, 124, 74,0.15)' }}>
      <div className="flex items-center justify-between mb-3">
        <h4 className="font-bold" style={{ color: '#f0fdf4' }}>
          🖼 {title}
          <span className="text-xs font-normal mr-2" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
            ({images.length.toLocaleString('fa-IR')} از ۸ تصویر تأییدشده · {pendingCandidates.length.toLocaleString('fa-IR')} نامزد در صف بررسی)
          </span>
        </h4>
        {showLogoPicker && images.length > 0 && (
          <span className="text-xs" style={{ color: programLogo ? '#fbbf24' : '#54D9C0' }}>
            {programLogo ? 'لوگوی برنامه انتخاب شده' : 'برای تعیین لوگوی برنامه، روی تصویر موردنظر بزنید'}
          </span>
        )}
      </div>

      {imageKind === 'decor' && (
        <div className="mb-3 rounded-xl p-3 space-y-3" style={{ background: 'rgba(56,169,177,0.08)', border: '1px solid rgba(56,169,177,0.28)' }}>
          <div className="font-bold text-sm" style={{ color: '#f0fdf4' }}>جست‌وجوی تصاویر دکور همین برنامه</div>
          <p className="text-xs" style={{ color: 'rgba(244,255,255,0.72)' }}>نام کامل برنامه در عبارت جست‌وجو حفظ می‌شود. چهار مسیر تصویر مستقل‌اند؛ Tavily، Serper و Firecrawl از کلیدهای جداگانه استفاده می‌کنند و NewscastStudio مستقیماً سایت ناشر را بدون کلید جست‌وجو می‌کند. نامزدها پیش از ورود به گالری نیازمند بررسی‌اند.</p>
          <div className="flex flex-wrap gap-2">
            {([['newscaststudio', 'NewscastStudio · جست‌وجوی مستقیم'], ['tavily', 'Tavily Images'], ['serper', 'Serper Images'], ['firecrawl', 'Firecrawl Images']] as const).map(([provider, label]) => (
              <button key={provider} type="button" onClick={() => setDecorImageProvider(provider)} className="rounded-full px-3 py-1.5 text-xs font-bold" style={{ background: decorImageProvider === provider ? 'rgba(16,185,129,0.24)' : 'rgba(255,255,255,0.08)', color: decorImageProvider === provider ? '#a7f3d0' : '#eafff6', border: decorImageProvider === provider ? '1px solid rgba(16,185,129,0.6)' : '1px solid rgba(56,169,177,0.25)' }}>{label}</button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            {['television studio', 'set design', 'studio interior', 'production design', 'stage design', 'filming location', 'talk show set', 'behind the scenes studio', 'studio decor', 'television set decor', 'set interior', 'broadcast studio'].map((term) => (
              <label key={term} className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] cursor-pointer" style={{ background: decorSearchTerms.includes(term) ? 'rgba(16,185,129,0.22)' : 'rgba(255,255,255,0.08)', color: '#eafff6', border: '1px solid rgba(56,169,177,0.25)' }}>
                <input type="checkbox" checked={decorSearchTerms.includes(term)} onChange={() => toggleDecorSearchTerm(term)} />
                {term}
              </label>
            ))}
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={decorSearchQuery}
              onChange={(e) => setDecorSearchQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), searchDecorImages())}
              placeholder="Program name + studio / set design / interior"
              disabled={searchingDecor}
              style={{ flex: 1, minWidth: 0, padding: '10px 12px', borderRadius: '10px', background: '#fff', color: '#0d2818', border: '1px solid rgba(13,124,74,0.25)', direction: 'ltr', textAlign: 'left', fontSize: '13px', fontFamily: 'inherit' }}
            />
            <button type="button" onClick={searchDecorImages} disabled={searchingDecor || !showName.trim() || !decorSearchQuery.trim()} className="px-4 py-2 rounded-xl text-sm font-bold disabled:opacity-50" style={{ background: 'linear-gradient(135deg,#0d7c4a,#0a6b40)', color: 'white', whiteSpace: 'nowrap' }}>
              {searchingDecor ? 'در حال جست‌وجو…' : '🔎 جست‌وجو'}
            </button>
          </div>
        </div>
      )}

      {/* URL input + file upload */}
      <div className="flex gap-2 mb-3">
        <input
          type="text"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), addUrl())}
          placeholder="لینک مستقیم تصویر یا صفحهٔ برنامه در ویکی‌پدیا/IMDb را وارد کنید..."
          disabled={images.length >= MAX_IMAGES}
          style={{
            flex: 1,
            padding: '10px 16px',
            borderRadius: '12px',
            border: '1px solid rgba(13, 124, 74,0.25)',
            // Use a SOLID white background so the typed URL is clearly visible.
            // The previous semi-transparent 0.8 alpha over the dark premium-glass
            // produced a near-white background that competed with the #f0fdf4
            // light text → made the typed URL nearly invisible (user reported
            // "با لینک عکس رو اضافه نمیکنه اصلا" because they couldn't see what
            // they pasted).
            background: images.length >= MAX_IMAGES ? 'rgba(220, 230, 220, 0.85)' : 'rgb(255, 255, 255)',
            // DARK text on white background for maximum readability of the URL.
            color: '#0d2818',
            fontFamily: 'inherit',
            outline: 'none',
            direction: 'ltr',
            textAlign: 'left',
            fontSize: '13px',
            fontWeight: 500,
          }}
        />
        <button
          onClick={addUrl}
          disabled={images.length >= MAX_IMAGES || !urlInput.trim() || importingUrl}
          className="px-4 py-2 rounded-xl text-sm font-medium transition-all"
          style={{
            background: images.length >= MAX_IMAGES || !urlInput.trim() ? 'rgba(255, 255, 255, 0.6)' : 'linear-gradient(135deg, #0d7c4a 0%, #0a6b40 100%)',
            color: images.length >= MAX_IMAGES || !urlInput.trim() ? '#999' : 'white',
            border: '1px solid rgba(13, 124, 74,0.3)',
            whiteSpace: 'nowrap',
          }}
        >
          {importingUrl ? '⏳ دریافت تصویر...' : '+ افزودن لینک'}
        </button>
        <button
          onClick={() => fileInputRef.current?.click()}
          disabled={images.length >= MAX_IMAGES}
          className="px-4 py-2 rounded-xl text-sm font-medium transition-all"
          style={{
            background: images.length >= MAX_IMAGES ? 'rgba(255, 255, 255, 0.6)' : 'rgba(13, 124, 74,0.1)',
            color: images.length >= MAX_IMAGES ? '#999' : '#0d7c4a',
            border: '1px solid rgba(13, 124, 74,0.3)',
            whiteSpace: 'nowrap',
          }}
        >
          📁 آپلود فایل
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          onChange={handleFileUpload}
          style={{ display: 'none' }}
        />
      </div>


      {imageKind === 'decor' && pendingCandidates.length > 0 && (
        <div className="mb-4 rounded-xl p-3 space-y-3" style={{ background: 'rgba(211,142,175,0.10)', border: '1px solid rgba(211,142,175,0.35)' }}>
          <div className="font-bold text-sm" style={{ color: '#f0fdf4' }}>بررسی تصاویر پیش از ورود به گالری دکور</div>
          <p className="text-xs" style={{ color: 'rgba(244,255,255,0.72)' }}>هیچ نامزد پژوهشی یا تصویر نامطمئنی بدون بررسی وارد گالری دکور نمی‌شود.</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {pendingCandidates.map((candidate) => (
              <div key={candidate.url} className="rounded-lg p-2 flex gap-3 items-center" style={{ background: 'rgba(0,0,0,0.18)' }}>
                <DecorCandidatePreviewImage url={candidate.url} mediaRef={candidate.mediaRef} sourceUrl={candidate.sourceUrl} />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-xs font-bold" style={{ color: candidate.status === 'decor' ? '#6ee7b7' : '#fcdba5' }}>{candidate.label || 'نیازمند بررسی'}</div>
                  {candidate.sourceDescription && <p className="text-[11px] line-clamp-2" style={{ color: 'rgba(244,255,255,0.68)' }}>شرح منبع: {candidate.sourceDescription}</p>}
                  {candidate.discovered && <p className="text-[11px]" style={{ color: candidate.licenseStatus === 'reusable' ? '#86efac' : '#fcdba5' }}>مجوز بازنشر: {candidate.licenseStatus === 'reusable' ? (candidate.license || 'مجوز آزاد قابل بازنشر') : 'نامشخص؛ ثبت داخلی مجاز است اما بازنشر عمومی مجاز نیست'}</p>}
                  {candidate.creator && <p className="text-[10px]" style={{ color: 'rgba(244,255,255,0.68)' }}>پدیدآور: {candidate.creator}{candidate.date ? ' — تاریخ: ' + candidate.date : ''}</p>}
                  {candidate.sourceUrl && <a href={candidate.sourceUrl} target="_blank" rel="noreferrer" className="text-[10px] underline break-all" style={{ color: '#a7f3d0' }}>مشاهده صفحهٔ منبع تصویر</a>}
                  {candidate.licenseUrl && <a href={candidate.licenseUrl} target="_blank" rel="noreferrer" className="text-[10px] underline break-all" style={{ color: '#a7f3d0' }}>مشاهده متن مجوز</a>}
                  {candidate.details && <p className="text-[11px] line-clamp-2" style={{ color: 'rgba(244,255,255,0.68)' }}>{candidate.details}</p>}
                  <div className="flex flex-wrap gap-2">
                    {candidate.discovered && candidate.licenseStatus !== 'reusable' ? (
                      <>
                        <span className="rounded-md px-2 py-1 text-[11px]" style={{ color: '#fcdba5' }}>مجوز نامشخص؛ بازنشر عمومی ممنوع</span>
                        {allowInternalArchiveApproval && candidate.status !== 'approved_internal' && (
                          <button type="button" onClick={() => approveInternalArchiveCandidate(candidate)} disabled={!!checkingCandidate} className="rounded-md px-2 py-1 text-[11px] font-bold disabled:opacity-50" style={{ background: 'rgba(211,142,175,0.22)', color: '#ffe4f1' }}>
                            {checkingCandidate === candidate.url ? 'در حال ثبت…' : 'تأیید مدیر و ثبت داخلی'}
                          </button>
                        )}
                      </>
                    ) : (
                      <button type="button" onClick={() => reviewPendingCandidate(candidate)} disabled={!!checkingCandidate} className="rounded-md px-2 py-1 text-[11px] font-bold disabled:opacity-50" style={{ background: 'rgba(56,169,177,0.2)', color: '#d8ffff' }}>
                        {checkingCandidate === candidate.url ? 'در حال بررسی…' : candidate.mediaRef ? 'بررسی دوباره' : 'بررسی نوع تصویر'}
                      </button>
                    )}
                    {candidate.mediaRef && candidate.status === 'program' && onMoveToProgramGallery && (
                      <button type="button" onClick={() => moveCandidateToProgramGallery(candidate)} className="rounded-md px-2 py-1 text-[11px] font-bold" style={{ background: 'rgba(56,169,177,0.20)', color: '#d8ffff' }}>انتقال به تصاویر برنامه</button>
                    )}
                    {candidate.discovered && candidate.status !== 'program' && candidate.status !== 'decor' && (
                      <button type="button" onClick={() => approveDiscoveredDecorCandidate(candidate)} disabled={!!checkingCandidate} className="rounded-md px-2 py-1 text-[11px] font-bold disabled:opacity-50" style={{ background: 'rgba(16,185,129,0.22)', color: '#a7f3d0' }}>
                        {checkingCandidate === candidate.url ? 'در حال افزودن…' : candidate.licenseStatus === 'reusable' ? 'تأیید و افزودن به دکور' : 'تأیید داخلی و افزودن به دکور'}
                      </button>
                    )}
                    {candidate.mediaRef && candidate.status !== 'program' && candidate.status !== 'decor' && !candidate.discovered && (
                      <button type="button" onClick={() => approveUncertainDecorCandidate(candidate)} className="rounded-md px-2 py-1 text-[11px] font-bold" style={{ background: 'rgba(16,185,129,0.18)', color: '#a7f3d0' }}>تأیید دستی به‌عنوان دکور</button>
                    )}
                    <button type="button" onClick={() => setPendingCandidates((previous) => previous.filter((item) => item.url !== candidate.url))} className="rounded-md px-2 py-1 text-[11px]" style={{ color: '#ffd7df' }}>رد نامزد</button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
      {/* Image grid */}
      {images.length === 0 ? (
        <div
          className="text-center py-8 rounded-xl"
          style={{ background: 'rgba(255,255,255,0.5)', border: '2px dashed rgba(13, 124, 74,0.2)' }}
        >
          <div className="text-3xl mb-2 opacity-40">🖼</div>
          <p className="text-xs" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
            هنوز تصویری اضافه نشده. می‌تونید لینک بچسبانید یا فایل آپلود کنید.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {images.map((img, idx) => (
            <div
              key={idx}
              className="relative group rounded-xl overflow-hidden"
              style={{
                aspectRatio: '4/3',
                border: idx === 0 ? '3px solid #10b981' : '1px solid rgba(13, 124, 74, 0.3)',
                background: 'rgba(232, 228, 216, 0.5)',
              }}
            >
              <img
                src={resolveMediaReference(img)}
                alt={`تصویر ${(idx + 1).toLocaleString('fa-IR')}`}
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                onLoad={() => {
                  // Image loaded successfully — clear any previous failure flag.
                  setFailedUrls((prev) => {
                    if (!prev.has(idx)) return prev;
                    const next = new Set(prev);
                    next.delete(idx);
                    return next;
                  });
                }}
                onError={(e) => {
                  // Image failed to load. Show a clear "broken image" indicator
                  // instead of just dimming the broken <img> — the previous
                  // opacity:0.3 made the slot look like an empty placeholder,
                  // which is why users thought "nothing was added".
                  (e.target as HTMLImageElement).style.visibility = 'hidden';
                  setFailedUrls((prev) => new Set(prev).add(idx));
                }}
              />
              {/* Broken-image overlay — only shown when this specific slot
                  failed to load. Displays the URL snippet so the user can see
                  WHAT link failed (and copy/fix it). */}
              {failedUrls.has(idx) && (
                <div
                  className="absolute inset-0 flex flex-col items-center justify-center p-2 text-center"
                  style={{ background: 'rgba(127, 29, 29, 0.85)', color: '#fee2e2' }}
                  dir="ltr"
                >
                  <div className="text-2xl mb-1">⚠️</div>
                  <div className="text-[10px] font-bold mb-1" dir="rtl">تصویر بارگذاری نشد</div>
                  <div className="text-[9px] font-mono opacity-80 break-all line-clamp-2" title={img}>
                    {img.length > 40 ? img.slice(0, 40) + '…' : img}
                  </div>
                </div>
              )}
              {/* The explicit primary cover is shared by both galleries. */}
              {(selectedCoverImage ? selectedCoverImage === img : imageKind === 'program' && idx === 0) && (
                <span
                  className="absolute top-1 right-1 text-xs px-2 py-0.5 rounded-md font-bold"
                  style={{ background: '#10b981', color: 'white' }}
                >
                  کاور اصلی برنامه
                </span>
              )}
              <button
                type="button"
                onClick={() => selectAsCover(idx)}
                disabled={selectedCoverImage === img}
                className="absolute bottom-1 right-1 text-[10px] px-2 py-1 rounded-md font-bold"
                style={{
                  background: selectedCoverImage === img ? '#10b981' : 'rgba(7, 63, 59, 0.94)',
                  color: 'white',
                  border: '1px solid rgba(255,255,255,0.65)',
                  cursor: selectedCoverImage === img ? 'default' : 'pointer',
                }}
                title={selectedCoverImage === img ? 'این تصویر کاور اصلی برنامه است' : 'انتخاب این تصویر به‌عنوان کاور اصلی برنامه'}
              >
                {selectedCoverImage === img ? 'کاور اصلی' : 'انتخاب کاور'}
              </button>
              {programLogo === img && (
                <span
                  className="absolute bottom-1 right-1 text-[10px] px-2 py-1 rounded-md font-bold"
                  style={{ background: '#f59e0b', color: '#1f2937' }}
                >
                  لوگوی برنامه
                </span>
              )}
              {/* Number badge */}
              <span
                className="absolute top-1 left-1 text-xs px-1.5 py-0.5 rounded-md font-bold"
                style={{ background: 'rgba(0,0,0,0.7)', color: 'white' }}
              >
                {(idx + 1).toLocaleString('fa-IR')}
              </span>
              {/* Controls overlay */}
              <div
                className="absolute inset-x-1 bottom-1 flex items-center justify-center gap-1 opacity-100 transition-opacity flex-wrap rounded-lg p-1"
                style={{ background: 'rgba(0,0,0,0.72)', backdropFilter: 'blur(5px)' }}
              >
                <button
                  onClick={() => moveImage(idx, 'left')}
                  disabled={idx === 0}
                  className="p-1.5 rounded-lg transition-colors"
                  style={{
                    background: idx === 0 ? 'rgba(255,255,255,0.2)' : 'rgba(255, 255, 255, 0.8)',
                    color: idx === 0 ? 'rgba(255,255,255,0.5)' : '#1a2e1a',
                    cursor: idx === 0 ? 'not-allowed' : 'pointer',
                  }}
                  title="به چپ"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
                  </svg>
                </button>
                <button
                  onClick={() => onProgramLogoChange(programLogo === img ? '' : img)}
                  className="px-2 py-1.5 rounded-lg text-[10px] font-bold"
                  style={{ background: programLogo === img ? '#f59e0b' : 'rgba(255,255,255,0.9)', color: '#1a2e1a' }}
                  title={programLogo === img ? 'حذف انتخاب لوگو' : 'انتخاب به‌عنوان لوگوی برنامه'}
                >
                  {programLogo === img ? '★ انتخاب شد' : '★ لوگو'}
                </button>
                {(imageKind === 'decor' && onMoveToProgramGallery) || (imageKind === 'program' && onMoveToDecorGallery) ? (
                  <button
                    type="button"
                    onClick={() => void moveImageToOtherGallery(idx)}
                    disabled={movingImageReference === img || !!movingImageReference}
                    className="px-2 py-1.5 rounded-lg text-[10px] font-bold disabled:opacity-50"
                    style={{ background: 'rgba(56,169,177,0.95)', color: '#073F3B' }}
                    title={imageKind === 'decor' ? 'انتقال تصویر به گالری کاور برنامه' : 'ابتدا تصویر از نظر بصری برای دکور بررسی می‌شود'}
                  >
                    {movingImageReference === img ? 'بررسی…' : '↔ انتقال'}
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => removeImage(idx)}
                  className="p-1.5 rounded-lg"
                  style={{ background: 'rgba(220,38,38,0.9)', color: 'white' }}
                  title="حذف"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
                <button
                  onClick={() => moveImage(idx, 'right')}
                  disabled={idx === images.length - 1}
                  className="p-1.5 rounded-lg transition-colors"
                  style={{
                    background: idx === images.length - 1 ? 'rgba(255,255,255,0.2)' : 'rgba(255, 255, 255, 0.8)',
                    color: idx === images.length - 1 ? 'rgba(255,255,255,0.5)' : '#1a2e1a',
                    cursor: idx === images.length - 1 ? 'not-allowed' : 'pointer',
                  }}
                  title="به راست"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                  </svg>
                </button>
              </div>
            </div>
          ))}
          {/* Add more slot */}
          {images.length < MAX_IMAGES && (
            <button
              onClick={() => fileInputRef.current?.click()}
              className="rounded-xl flex flex-col items-center justify-center transition-all"
              style={{
                aspectRatio: '4/3',
                border: '2px dashed rgba(13, 124, 74,0.3)',
                background: 'rgba(13, 124, 74,0.04)',
                color: '#54D9C0',
                cursor: 'pointer',
              }}
            >
              <svg className="w-8 h-8 mb-1" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
              </svg>
              <span className="text-xs font-medium">افزودن</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ============================================
// LOCAL VIDEO CLIP EDITOR — authenticated FFmpeg MP4 trim/transcode, max 60 seconds
function VideoClipEditor({ onAdd }: { onAdd: (dataUrl: string) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [duration, setDuration] = useState(0);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [exportedUrl, setExportedUrl] = useState('');
  const [exportedReference, setExportedReference] = useState('');
  const [filmstrip, setFilmstrip] = useState<Array<{ time: number; src: string }>>([]);
  const [filmstripLoading, setFilmstripLoading] = useState(false);
  const [activeFilmstripHandle, setActiveFilmstripHandle] = useState<'start' | 'end' | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const filmstripTrackRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!previewUrl) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const chooseFile = (next: File | null) => {
    setError('');
    setExportedUrl('');
    setExportedReference('');
    setFilmstrip([]);
    setFilmstripLoading(false);
    if (!next) return;
    // Chromium/Electron does not decode every codec merely because the container
    // extension is accepted by an <input>. Restrict the picker to reliable containers
    // and give a useful codec-specific recovery path instead of a generic media error.
    const extension = next.name.split('.').pop()?.toLowerCase() || '';
    const acceptedContainer = ['mp4', 'm4v', 'mov', 'webm'].includes(extension);
    const acceptedMime = ['video/mp4', 'video/x-m4v', 'video/quicktime', 'video/webm'].includes(next.type);
    if (!acceptedContainer && !acceptedMime) {
      setFile(null); setPreviewUrl(''); setDuration(0); setStart(0); setEnd(0);
      setError('این فایل در قالب شناخته‌شده ویدیویی نیست. فایل ویدیویی سالم با فرمت‌های رایج را انتخاب کنید.');
      if (inputRef.current) inputRef.current.value = '';
      return;
    }
    if (next.size <= 0) {
      setFile(null); setPreviewUrl(''); setDuration(0); setStart(0); setEnd(0);
      setError('فایل انتخاب‌شده خالی است یا داده‌ای ندارد.');
      if (inputRef.current) inputRef.current.value = '';
      return;
    }
    if (next.size > 200 * 1024 * 1024) {
      setFile(null); setPreviewUrl(''); setDuration(0); setStart(0); setEnd(0);
      setError('حجم فایل ورودی نباید بیشتر از ۲۰۰ مگابایت باشد. ابتدا فایل را با حفظ کیفیت بهینه کنید.');
      if (inputRef.current) inputRef.current.value = '';
      return;
    }
    const url = URL.createObjectURL(next);
    setPreviewUrl(url);
    setFile(next);
    setDuration(0);
    setStart(0);
    setEnd(0);
  };

  const resetEditor = () => {
    if (videoRef.current) { videoRef.current.pause(); videoRef.current.removeAttribute('src'); videoRef.current.load(); }
    setFile(null);
    setPreviewUrl('');
    setDuration(0);
    setStart(0);
    setEnd(0);
    setError('');
    setExportedUrl('');
    setExportedReference('');
    setFilmstrip([]);
    setFilmstripLoading(false);
    if (inputRef.current) inputRef.current.value = '';
  };

  // Build a visual filmstrip from real decoded frames. A separate muted video keeps
  // thumbnail seeking independent from the user's playback position.
  const buildFilmstrip = async (url: string, videoDuration: number) => {
    setFilmstripLoading(true);
    setFilmstrip([]);
    const thumbVideo = document.createElement('video');
    thumbVideo.src = url;
    thumbVideo.muted = true;
    thumbVideo.preload = 'auto';
    thumbVideo.playsInline = true;
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 68;
    const ctx = canvas.getContext('2d');
    if (!ctx) { setFilmstripLoading(false); return; }
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(() => reject(new Error('timeout')), 15000);
        thumbVideo.onloadedmetadata = () => { window.clearTimeout(timeout); resolve(); };
        thumbVideo.onerror = () => { window.clearTimeout(timeout); reject(new Error('decode')); };
        thumbVideo.load();
      });
      if (thumbVideo.readyState < 2) {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const cleanup = () => {
            window.clearTimeout(timeout);
            thumbVideo.removeEventListener('loadeddata', onLoaded);
            thumbVideo.removeEventListener('error', onError);
          };
          const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (error) reject(error); else resolve();
          };
          const onLoaded = () => finish();
          const onError = () => finish(new Error('داده تصویری ویدیو آماده نشد.'));
          const timeout = window.setTimeout(() => finish(new Error('آماده‌سازی تصویر ویدیو بیش از حد طول کشید.')), 10000);
          thumbVideo.addEventListener('loadeddata', onLoaded, { once: true });
          thumbVideo.addEventListener('error', onError, { once: true });
          if (thumbVideo.readyState >= 2) finish();
        });
      }
      const count = Math.min(48, Math.max(12, Math.ceil(videoDuration / 1.25)));
      const frames: Array<{ time: number; src: string }> = [];
      let skippedFrames = 0;
      for (let index = 0; index < count; index++) {
        const time = count === 1 ? 0 : (videoDuration * index) / (count - 1);
        const seekTime = Math.min(time, Math.max(0, videoDuration - 0.05));
        try {
          await new Promise<void>((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
              window.clearTimeout(timeout);
              thumbVideo.removeEventListener('seeked', onSeeked);
            };
            const finish = (error?: Error) => {
              if (settled) return;
              settled = true;
              cleanup();
              if (error) reject(error); else resolve();
            };
            const onSeeked = () => {
              if (thumbVideo.readyState < 2 || Math.abs(thumbVideo.currentTime - seekTime) > 0.25) {
                finish(new Error('فریم موردنظر decode نشد.'));
              } else {
                finish();
              }
            };
            const timeout = window.setTimeout(() => finish(new Error('مهلت استخراج این فریم تمام شد.')), 5000);
            thumbVideo.addEventListener('seeked', onSeeked);
            try {
              thumbVideo.currentTime = seekTime;
              if (Math.abs(thumbVideo.currentTime - seekTime) < 0.02 && thumbVideo.readyState >= 2) finish();
            } catch {
              finish(new Error('پرش به زمان فریم ممکن نشد.'));
            }
          });
          if (thumbVideo.readyState < 2) throw new Error('داده تصویری فریم آماده نیست.');
          ctx.drawImage(thumbVideo, 0, 0, canvas.width, canvas.height);
          frames.push({ time, src: canvas.toDataURL('image/jpeg', 0.58) });
        } catch {
          skippedFrames++;
        }
      }
      if (!frames.length) throw new Error('هیچ فریم قابل‌نمایشی از ویدیو استخراج نشد.');
      setFilmstrip(frames);
      if (skippedFrames) setError(`${skippedFrames} فریم به‌دلیل محدودیت رمزگشایی رد شد؛ فریم‌های قابل‌خواندن نمایش داده شده‌اند.`);
    } catch {
      setError('ساخت نوار فریم‌ها ممکن نشد؛ ممکن است کدک این ویدیو پشتیبانی نشود.');
    } finally {
      thumbVideo.removeAttribute('src');
      thumbVideo.load();
      setFilmstripLoading(false);
    }
  };

  // Show tenths of a second: the sliders use 0.1s precision, so the UI
  // must not hide that precision by flooring the displayed value.
  const formatTime = (value: number) => {
    const tenths = Math.max(0, Math.round((Number.isFinite(value) ? value : 0) * 10));
    const minutes = Math.floor(tenths / 600);
    const seconds = (tenths % 600) / 10;
    return String(minutes).padStart(2, '0') + ':' + seconds.toFixed(1).padStart(4, '0');
  };


  const updateFilmstripHandle = (clientX: number, handle: 'start' | 'end') => {
    const rect = filmstripTrackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || duration <= 0 || busy) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const targetTime = ratio * duration;
    if (handle === 'start') {
      const next = Math.min(targetTime, Math.max(0, end - 0.1));
      setStart(next);
      if (end - next > 60) setEnd(Math.min(duration, next + 60));
      if (videoRef.current) videoRef.current.currentTime = next;
    } else {
      const next = Math.max(start + 0.1, Math.min(Math.min(duration, start + 60), targetTime));
      setEnd(next);
      if (videoRef.current) videoRef.current.currentTime = next;
    }
  };

  const exportClip = async () => {
    if (!file || !previewUrl || busy) return;
    const clipLength = end - start;
    if (!Number.isFinite(duration) || duration <= 0 || !(clipLength > 0) || clipLength > 60) {
      setError('مدت کلیپ باید بیشتر از صفر و حداکثر ۶۰ ثانیه باشد.');
      return;
    }

    setBusy(true);
    setError('');
    try {
      let reference: string;
      if (usesCentralApi()) {
        const { transcodeAndBrandSocialVideo } = await import('@/lib/video-transcode-client');
        const brandedFile = await transcodeAndBrandSocialVideo(file, start, end);
        const uploaded = await api.uploadCentralMedia(brandedFile, 'social-videos');
        reference = uploaded.mediaUrl;
      } else {
        const form = new FormData();
        form.set('file', file, file.name);
        form.set('start', String(start));
        form.set('end', String(end));
        const response = await fetch(getApiUrl('api/video/transcode'), {
          method: 'POST',
          headers: authHeaders(),
          body: form,
        });
        const result = await response.json().catch(() => ({}));
        reference = typeof result.mediaUrl === 'string' && /^\/api\/media\/[0-9a-f-]{36}$/i.test(result.mediaUrl)
          ? result.mediaUrl
          : result.dataUrl;
        if (!response.ok || typeof reference !== 'string' ||
            (!reference.startsWith('data:video/mp4;base64,') && !/^\/api\/media\/[0-9a-f-]{36}$/i.test(reference))) {
          throw new Error(result.error || 'تبدیل ویدیو به MP4 ناموفق بود.');
        }
      }
      setExportedReference(reference);
      setExportedUrl(reference.startsWith('/api/media/') ? getApiUrl(reference.slice(1)) : reference);
    } catch (error) {
      setError(error instanceof Error ? error.message : 'پردازش ویدیو ناموفق بود.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-3 rounded-xl mb-3" style={{ background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.25)' }}>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <strong className="text-sm" style={{ color: '#d1fae5' }}>✂️ ویرایش ویدیو از سیستم (حداکثر ۶۰ ثانیه)</strong>
        <p className="w-full text-[11px]" style={{ color: 'rgba(209,250,229,.78)' }}>برای پیش‌نمایش، ورودی باید MP4 با H.264/AAC یا WebM با VP8/VP9 باشد؛ خروجی نهایی همیشه MP4 با H.264/AAC، برش مرکزی ۱۶:۹ و صدای حفظ‌شده است. {usesCentralApi() && 'در اولین استفاده، موتور تبدیل فقط هنگام نیاز از CDN دریافت می‌شود و به حجم پایه برنامه اضافه نمی‌شود.'}</p>
        <label className="px-3 py-2 rounded-lg text-xs font-bold cursor-pointer" style={{ background: '#0d7c4a', color: 'white' }}>
          انتخاب فایل ویدیو
          <input ref={inputRef} type="file" accept="video/mp4,video/webm,video/quicktime,.mp4,.m4v,.mov,.webm" onChange={e => chooseFile(e.target.files?.[0] || null)} style={{ display: 'none' }} />
        </label>
      </div>
      {file && previewUrl && (
        <div className="space-y-3">
          <video ref={videoRef} src={previewUrl} controls playsInline preload="metadata" onLoadedMetadata={e => {
            const d = Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0;
            setDuration(d);
            setStart(0);
            setEnd(Math.min(60, d));
            if (!d || !e.currentTarget.videoWidth || !e.currentTarget.videoHeight) {
              setError('اطلاعات ویدیویی این فایل قابل خواندن نیست. ممکن است فایل خراب باشد یا کدک آن پشتیبانی نشود؛ MP4 با H.264/AAC یا WebM با VP8/VP9 انتخاب کنید.');
            } else if (previewUrl) {
              setError('');
              void buildFilmstrip(previewUrl, d);
            }
          }} onError={e => {
            const mediaError = e.currentTarget.error;
            const code = mediaError?.code;
            setDuration(0); setStart(0); setEnd(0); setFilmstrip([]);
            if (code === 2) setError('خواندن فایل ویدیو با خطای ورودی/خروجی مواجه شد. فایل را از دیسک محلی دیگری انتخاب کنید و مطمئن شوید ناقص یا قفل‌شده نیست.');
            else if (code === 3) setError('کدک ویدیو در این نسخه از مرورگر قابل رمزگشایی نیست. لطفاً فایل را به MP4 با H.264 (نه H.265/HEVC) و صدای AAC یا WebM با VP8/VP9 تبدیل کنید.');
            else if (code === 4) setError('مرورگر این ظرف یا کدک را پشتیبانی نمی‌کند. برای سازگاری مطمئن، MP4 (H.264 + AAC) یا WebM (VP8/VP9) انتخاب کنید؛ تغییر پسوند فایل کافی نیست.');
            else setError('خواندن ویدیو ناموفق بود. سالم بودن فایل و پشتیبانی کدک آن را بررسی کنید.');
          }} style={{ width: '100%', aspectRatio: '16/9', maxHeight: 260, borderRadius: 10, background: '#000', objectFit: 'cover', display: 'block' }} />
          <div className="text-xs" style={{ color: '#d1fae5' }}>
            {file.name} · {(file.size / 1024 / 1024).toFixed(1)} MB · مدت اصلی {formatTime(duration)}
          </div>
          <div className="rounded-xl p-3 space-y-3" style={{ background: 'rgba(1,20,16,.58)', border: '1px solid rgba(110,231,183,.22)' }}>
            <div className="flex items-center justify-between gap-2 text-xs" style={{ color: '#d1fae5' }}>
              <strong>نوار فریم‌های ویدیو</strong>
              <span style={{ color: '#9ccfc0' }}>{filmstripLoading ? 'در حال استخراج فریم‌ها…' : filmstrip.length ? `${filmstrip.length} فریم` : 'در انتظار فریم‌ها'}</span>
            </div>
            <div ref={filmstripTrackRef} className="relative overflow-hidden rounded-lg" style={{ height: 76, background: '#071510' }}
              onPointerMove={e => { if (activeFilmstripHandle) updateFilmstripHandle(e.clientX, activeFilmstripHandle); }}
              onPointerUp={() => setActiveFilmstripHandle(null)}
              onPointerCancel={() => setActiveFilmstripHandle(null)}
              onLostPointerCapture={() => setActiveFilmstripHandle(null)}
            >
              <div className="absolute inset-0 flex">
                {filmstrip.map((frame, index) => (
                  <div key={index} aria-hidden="true" className="h-full min-w-0 flex-1">
                    <img src={frame.src} alt="" draggable={false} className="h-full w-full object-cover" />
                  </div>
                ))}
              </div>
              <div className="absolute inset-y-0 pointer-events-none" style={{ zIndex: 6, left: duration ? `${(start / duration) * 100}%` : '0%', right: duration ? `${100 - (end / duration) * 100}%` : '0%', borderLeft: '3px solid #34d399', borderRight: '3px solid #34d399', background: 'rgba(16,185,129,.16)', boxShadow: '0 0 0 999px rgba(0,0,0,.48)' }}>
                <button type="button" aria-label="دستگیره شروع برش" title="کشیدن برای تغییر زمان شروع"
                  className="absolute -left-3 top-0 h-full w-6 cursor-ew-resize touch-none"
                  style={{ pointerEvents: 'auto', background: 'transparent' }}
                  onPointerDown={e => { e.preventDefault(); e.stopPropagation(); setActiveFilmstripHandle('start'); e.currentTarget.setPointerCapture(e.pointerId); updateFilmstripHandle(e.clientX, 'start'); }}
                >
                  <span className="absolute left-2.5 top-1/2 h-10 w-1.5 -translate-y-1/2 rounded-full" style={{ background: '#34d399', boxShadow: '0 1px 8px rgba(0,0,0,.65)' }} />
                </button>
                <button type="button" aria-label="دستگیره پایان برش" title="کشیدن برای تغییر زمان پایان"
                  className="absolute -right-3 top-0 h-full w-6 cursor-ew-resize touch-none"
                  style={{ pointerEvents: 'auto', background: 'transparent' }}
                  onPointerDown={e => { e.preventDefault(); e.stopPropagation(); setActiveFilmstripHandle('end'); e.currentTarget.setPointerCapture(e.pointerId); updateFilmstripHandle(e.clientX, 'end'); }}
                >
                  <span className="absolute right-2.5 top-1/2 h-10 w-1.5 -translate-y-1/2 rounded-full" style={{ background: '#34d399', boxShadow: '0 1px 8px rgba(0,0,0,.65)' }} />
                </button>
              </div>
              <div role="group" aria-label="انتخاب محدوده برش روی فریم‌ها" className="absolute inset-0 cursor-crosshair touch-none" style={{ zIndex: 5 }}
                onPointerDown={e => {
                  if (busy || duration <= 0) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                  const targetTime = ratio * duration;
                  const handle = Math.abs(targetTime - start) <= Math.abs(targetTime - end) ? 'start' : 'end';
                  setActiveFilmstripHandle(handle);
                  e.currentTarget.setPointerCapture(e.pointerId);
                  if (handle === 'start') {
                    const next = Math.min(targetTime, Math.max(0, end - 0.1));
                    setStart(next);
                    if (end - next > 60) setEnd(Math.min(duration, next + 60));
                    if (videoRef.current) videoRef.current.currentTime = next;
                  } else {
                    const next = Math.max(start + 0.1, Math.min(Math.min(duration, start + 60), targetTime));
                    setEnd(next);
                    if (videoRef.current) videoRef.current.currentTime = next;
                  }
                }}
                onPointerUp={() => setActiveFilmstripHandle(null)}
                onPointerCancel={() => setActiveFilmstripHandle(null)}
              />
            </div>
            <div className="flex items-center justify-between gap-2 text-[11px]" style={{ color: '#9ccfc0' }}>
              <span>شروع: <b className="font-mono" style={{ color: '#6ee7b7' }}>{formatTime(start)}</b></span>
              <span>پایان: <b className="font-mono" style={{ color: '#6ee7b7' }}>{formatTime(end)}</b></span>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block min-w-0 text-xs" style={{ color: '#d1fae5' }}>
                <span className="mb-1 flex items-center justify-between"><b>شروع دقیق</b><span className="font-mono">{formatTime(start)}</span></span>
                <input type="number" aria-label="زمان شروع بر حسب ثانیه" min={0} max={Math.max(0, duration)} step={0.1} value={start.toFixed(1)} disabled={busy || duration <= 0} onChange={e => {
                  const raw = Number(e.target.value); if (!Number.isFinite(raw)) return;
                  const next = Math.max(0, Math.min(Math.min(duration, end - 0.1), raw));
                  setStart(next); if (end - next > 60) setEnd(Math.min(duration, next + 60));
                  if (videoRef.current) videoRef.current.currentTime = next;
                }} className="w-full rounded-lg px-2 py-2 text-center font-mono" style={{ color: '#ecfdf5', background: 'rgba(1,20,16,.7)', border: '1px solid rgba(110,231,183,.3)' }} />
              </label>
              <label className="block min-w-0 text-xs" style={{ color: '#d1fae5' }}>
                <span className="mb-1 flex items-center justify-between"><b>پایان دقیق</b><span className="font-mono">{formatTime(end)}</span></span>
                <input type="number" aria-label="زمان پایان بر حسب ثانیه" min={Math.min(duration, start + 0.1)} max={Math.min(duration, start + 60)} step={0.1} value={end.toFixed(1)} disabled={busy || duration <= 0} onChange={e => {
                  const raw = Number(e.target.value); if (!Number.isFinite(raw)) return;
                  const next = Math.max(Math.min(duration, start + 0.1), Math.min(Math.min(duration, start + 60), raw));
                  setEnd(next); if (videoRef.current) videoRef.current.currentTime = next;
                }} className="w-full rounded-lg px-2 py-2 text-center font-mono" style={{ color: '#ecfdf5', background: 'rgba(1,20,16,.7)', border: '1px solid rgba(110,231,183,.3)' }} />
              </label>
            </div>
            <p className="text-[11px]" style={{ color: 'rgba(209,250,229,.7)' }}>روی فریم‌ها بزن تا زمان نزدیک به آن انتخاب شود؛ محدوده سبز بخش انتخاب‌شده است. برای تنظیم دقیق‌تر، زمان شروع و پایان را وارد کن.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs" style={{ color: end > start && end - start <= 60 ? '#6ee7b7' : '#fca5a5' }}>مدت خروجی: {formatTime(end - start)} / ۰۱:۰۰</span>
            <button type="button" onClick={exportClip} disabled={busy || duration <= 0 || end <= start || end - start > 60} className="px-4 py-2 rounded-lg text-xs font-bold disabled:opacity-50" style={{ background: '#059669', color: 'white' }}>
              {busy ? 'در حال پردازش ویدیو…' : 'پردازش و پیش‌نمایش'}
            </button>
            <button type="button" onClick={resetEditor} disabled={busy} className="px-3 py-2 rounded-lg text-xs" style={{ background: 'rgba(255,255,255,.12)', color: '#d1fae5' }}>انصراف</button>
          </div>
          <p className="text-[11px]" style={{ color: 'rgba(209,250,229,.75)' }}>خروجی افقی MP4 با نسبت ۱۶:۹، کدک H.264 و صدای AAC ساخته می‌شود؛ تصویر تا پر شدن کامل قاب بزرگ و از لبه‌ها برش می‌خورد، بنابراین فضای خالی یا حاشیهٔ مشکی اضافه نمی‌شود. در ویدئوی عمودی ممکن است بخشی از بالا و پایین تصویر خارج از قاب بماند. فایل اصلی تغییر نمی‌کند. حجم ورودی حداکثر ۲۰۰ مگابایت و خروجی حداکثر ۸ مگابایت است.</p>
        </div>
      )}
      {exportedUrl && (
        <div className="mt-4 space-y-3 rounded-xl p-3" style={{ background: 'rgba(2, 20, 16, .55)', border: '1px solid rgba(110,231,183,.35)' }}>
          <div className="flex items-center justify-between gap-2">
            <strong className="text-sm" style={{ color: '#d1fae5' }}>پیش‌نمایش خروجی نهایی</strong>
            <span className="text-xs" style={{ color: '#6ee7b7' }}>هنوز به برنامه اضافه نشده</span>
          </div>
          <video src={exportedUrl} controls playsInline preload="metadata" style={{ width: '100%', maxHeight: 260, aspectRatio: '16/9', borderRadius: 10, background: '#000', objectFit: 'cover', display: 'block' }} />
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => { onAdd(exportedReference || exportedUrl); resetEditor(); }} className="px-4 py-2 rounded-lg text-sm font-bold" style={{ background: '#0d7c4a', color: 'white' }}>تأیید و افزودن خروجی به برنامه</button>
            <a href={exportedUrl} download="bankresaneh-edited-clip.mp4" className="px-4 py-2 rounded-lg text-sm" style={{ background: 'rgba(255,255,255,.12)', color: '#d1fae5' }}>دانلود فایل خروجی</a>
            <button type="button" onClick={() => { setExportedUrl(''); setExportedReference(''); }} className="px-4 py-2 rounded-lg text-sm" style={{ color: '#fca5a5' }}>حذف پیش‌نمایش</button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="text-xs mt-2" style={{ color: '#fca5a5' }}>{error}</p>}
    </div>
  );
}

// VIDEO LINKS EDITOR — multiple video URLs per show
// ============================================
function VideoLinksEditor({ videos, youtube, onVideosChange, onYoutubeChange, showToast }: {
  videos: string[];
  youtube: string;
  onVideosChange: (vids: string[]) => void;
  onYoutubeChange: (url: string) => void;
  showToast: (message: string) => void;
}) {
  const [urlInput, setUrlInput] = useState('');

  const addVideo = () => {
    if (!urlInput.trim()) return;
    if (videos.includes(urlInput.trim())) return;
    onVideosChange([...videos, urlInput.trim()]);
    setUrlInput('');
  };

  const removeVideo = (idx: number) => {
    onVideosChange(videos.filter((_, i) => i !== idx));
  };

  return (
    <div className="p-4 rounded-xl" style={{ background: 'rgba(13, 124, 74,0.06)', border: '1px solid rgba(13, 124, 74,0.15)' }}>
      <h4 className="font-bold mb-3" style={{ color: '#f0fdf4' }}>
        🎬 ویدیوهای برنامه
        <span className="text-xs font-normal mr-2" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
          ({videos.length.toLocaleString('fa-IR')} ویدیو)
        </span>
      </h4>

      {/* Main YouTube search link field (auto-generated) */}
      <div className="mb-3">
        <label className="text-xs font-bold mb-1 block" style={{ color: '#99f6e4' }}>لینک جستجوی یوتیوب (خودکار)</label>
        <div className="flex flex-wrap gap-2">
          <input
            type="text"
            value={youtube}
            onChange={(e) => onYoutubeChange(e.target.value)}
            placeholder="https://www.youtube.com/results?search_query=..."
            style={{
              flex: 1,
              minWidth: '220px',
              padding: '8px 12px',
              borderRadius: '10px',
              border: '1px solid rgba(13, 124, 74,0.15)',
              background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
              color: '#f0fdf4',
              fontFamily: 'inherit',
              outline: 'none',
              direction: 'ltr',
              textAlign: 'left',
              fontSize: '12px',
            }}
          />
          <button
            type="button"
            onClick={() => {
              const target = String(youtube || '').trim();
              if (!target) return;
              try {
                const parsed = new URL(target);
                if (parsed.protocol !== 'https:' || !['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(parsed.hostname)) {
                  showToast('لینک جستجوی یوتیوب معتبر نیست.');
                  return;
                }
                window.open(parsed.href, '_blank', 'noopener,noreferrer');
              } catch {
                showToast('لینک جستجوی یوتیوب معتبر نیست.');
              }
            }}
            disabled={!String(youtube || '').trim()}
            className="px-4 py-2 rounded-lg text-xs font-bold"
            style={{ background: 'rgba(16,185,129,0.18)', color: '#a7f3d0', border: '1px solid rgba(16,185,129,0.4)', opacity: String(youtube || '').trim() ? 1 : 0.5 }}
          >
            جست‌وجو در یوتیوب
          </button>
        </div>
      </div>

      <VideoClipEditor onAdd={(dataUrl) => onVideosChange([...videos, dataUrl])} />

      {/* Add video URL */}
      <div className="flex gap-2 mb-3">
        <input
          type="text"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), addVideo())}
          placeholder="لینک ویدیو (یوتیوب، آپارات، Vimeo، تلگرام و...) را بچسبانید"
          style={{
            flex: 1,
            padding: '10px 16px',
            borderRadius: '12px',
            border: '1px solid rgba(13, 124, 74,0.15)',
            background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
            color: '#f0fdf4',
            fontFamily: 'inherit',
            outline: 'none',
            direction: 'ltr',
            textAlign: 'left',
            fontSize: '12px',
          }}
        />
        <button
          onClick={addVideo}
          disabled={!urlInput.trim()}
          className="px-4 py-2 rounded-xl text-sm font-medium transition-all"
          style={{
            background: !urlInput.trim() ? 'rgba(255, 255, 255, 0.6)' : 'linear-gradient(135deg, #0d7c4a 0%, #0a6b40 100%)',
            color: !urlInput.trim() ? '#999' : 'white',
            border: '1px solid rgba(13, 124, 74,0.3)',
            whiteSpace: 'nowrap',
          }}
        >
          + افزودن ویدیو
        </button>
      </div>

      {/* Video list */}
      {videos.length > 0 && (
        <div className="space-y-2">
          {videos.map((url, idx) => {
            const platform = getVideoPlatformInfo(url);
            const thumb = getYoutubeThumbnail(url);
            return (
              <div
                key={idx}
                className="flex items-center gap-3 p-2 rounded-xl"
                style={{ background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)', border: '1px solid rgba(13, 124, 74, 0.1)' }}
              >
                {/* Thumbnail or icon */}
                <div
                  className="w-16 h-12 rounded-lg flex items-center justify-center flex-shrink-0 overflow-hidden"
                  style={{ background: thumb ? '#000' : `${platform.color}20` }}
                >
                  {url.startsWith('data:video/') || /^\/api\/media\/[0-9a-f-]{36}$/i.test(url) ? (
                    <video src={resolveMediaReference(url)} muted playsInline preload="metadata" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  ) : thumb ? (
                    <img src={thumb} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
                  ) : (
                    <span className="text-xl">{platform.icon}</span>
                  )}
                </div>
                {/* Platform badge + URL */}
                <div className="flex-1 min-w-0">
                  <span
                    className="inline-block text-xs px-2 py-0.5 rounded-md font-bold mb-1"
                    style={{ background: `${platform.color}20`, color: platform.color }}
                  >
                    {platform.icon} {platform.name}
                  </span>
                  <div
                    className="text-xs truncate"
                    style={{ color: 'rgba(255, 255, 255, 0.9)', direction: 'ltr', textAlign: 'left' }}
                    title={url}
                  >
                    {url}
                  </div>
                </div>
                {/* Open link */}
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="p-2 rounded-lg flex-shrink-0"
                  style={{ background: 'rgba(13, 124, 74,0.1)', color: '#54D9C0' }}
                  title="باز کردن"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                  </svg>
                </a>
                {/* Remove button */}
                <button
                  onClick={() => removeVideo(idx)}
                  className="p-2 rounded-lg flex-shrink-0"
                  style={{ background: 'rgba(220,38,38,0.1)', color: '#dc2626' }}
                  title="حذف"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ============================================
// PUBLISH MODAL — preview social media post before publishing
// ============================================

// ----- Social bot configuration (Telegram / Bale) -----
// Bot credentials are stored encrypted by the selected API backend; the browser keeps metadata only.
type SocialBotConfig = {
  platform: 'telegram' | 'bale';
  chatId: string;
  isPrimary: boolean;
};

// Purge the legacy browser token key once on module initialization.
if (typeof window !== 'undefined') { try { window.localStorage.removeItem('bankresaneh_bot_config_v1'); } catch { /* browser storage may be disabled */ } }

// ============================================
// TAGS EDITOR — comma-separated input + removable pills + preset quick-adds
// ============================================
function TagsEditor({ tags, onChange, presetTags }: {
  tags: string[];
  onChange: (tags: string[]) => void;
  presetTags?: string[];
}) {
  const [input, setInput] = useState('');

  const commit = (next: string[]) => {
    // De-duplicate + trim. Empty strings are dropped.
    const seen = new Set<string>();
    const clean: string[] = [];
    for (const t of next) {
      const s = (t || '').trim();
      if (!s) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      clean.push(s);
    }
    onChange(clean);
  };

  const addFromInput = () => {
    if (!input.trim()) return;
    // Split on commas (Persian & English) so the user can paste "tag1, tag2, tag3".
    const parts = input.split(/[,،]/).map(p => p.trim()).filter(Boolean);
    commit([...tags, ...parts]);
    setInput('');
  };

  const removeTag = (idx: number) => {
    onChange(tags.filter((_, i) => i !== idx));
  };

  const togglePreset = (t: string) => {
    const exists = tags.some(x => x.toLowerCase() === t.toLowerCase());
    if (exists) {
      onChange(tags.filter(x => x.toLowerCase() !== t.toLowerCase()));
    } else {
      commit([...tags, t]);
    }
  };

  return (
    <div className="p-4 rounded-xl" style={{ background: 'rgba(124, 58, 237, 0.06)', border: '1px solid rgba(124, 58, 237, 0.2)' }}>
      <h4 className="font-bold mb-2" style={{ color: '#f0fdf4' }}>
        🏷 برچسب‌های اختیاری آرشیو
        <span className="text-xs font-normal mr-2" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
          ({tags.length.toLocaleString('fa-IR')} برچسب)
        </span>
      </h4>
      <p className="text-xs mb-3" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
        این برچسب‌ها فقط برای دسته‌بندی دستی آرشیو هستند؛ برای جست‌وجوی خودکار تصویر دکور لازم نیست چیزی وارد کنید. موتور جست‌وجو از نام برنامه و اطلاعات موجود فرم استفاده می‌کند.
      </p>

      {/* Comma-separated input + Add button */}
      <div className="flex gap-2 mb-3">
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addFromInput(); } }}
          placeholder="مدرن، گرم، چوبی..."
          style={{
            flex: 1,
            padding: '10px 16px',
            borderRadius: '12px',
            border: '1px solid rgba(124, 58, 237, 0.2)',
            background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
            color: '#f0fdf4',
            fontFamily: 'inherit',
            outline: 'none',
          }}
        />
        <button
          onClick={addFromInput}
          disabled={!input.trim()}
          className="px-4 py-2 rounded-xl text-sm font-medium transition-all"
          style={{
            background: !input.trim() ? 'rgba(255, 255, 255, 0.6)' : 'linear-gradient(135deg, #7c3aed 0%, #5b21b6 100%)',
            color: !input.trim() ? '#999' : 'white',
            border: '1px solid rgba(124, 58, 237, 0.3)',
            whiteSpace: 'nowrap',
          }}
        >
          + افزودن
        </button>
      </div>

      {/* Removable pill list */}
      {tags.length > 0 && (
        <div className="flex items-center gap-2 flex-wrap mb-3">
          {tags.map((t, i) => (
            <span
              key={i}
              className="text-xs px-2 py-1 rounded-md font-medium flex items-center gap-1"
              style={{ background: 'rgba(124, 58, 237, 0.18)', color: '#6d28d9', border: '1px solid rgba(124, 58, 237, 0.3)' }}
            >
              #{t}
              <button
                onClick={() => removeTag(i)}
                aria-label={`حذف ${t}`}
                className="hover:opacity-70"
                style={{ color: '#7c3aed', background: 'transparent', border: 'none', cursor: 'pointer', padding: 0, lineHeight: 1 }}
                title="حذف"
              >
                ×
              </button>
            </span>
          ))}
          <button
            onClick={() => onChange([])}
            className="text-xs px-2 py-1 rounded-md font-medium"
            style={{ background: 'rgba(220, 38, 38, 0.1)', color: '#dc2626', border: '1px solid rgba(220, 38, 38, 0.25)' }}
            title="پاک کردن همه"
          >
            پاک کردن همه
          </button>
        </div>
      )}

      {/* Preset quick-add buttons (from the genre's presetTags) */}
      {presetTags && presetTags.length > 0 && (
        <div>
          <div className="text-xs font-bold mb-2" style={{ color: '#99f6e4' }}>برچسب‌های پیشنهادی این ژانر:</div>
          <div className="flex items-center gap-2 flex-wrap">
            {presetTags.map(t => {
              const selected = tags.some(x => x.toLowerCase() === t.toLowerCase());
              return (
                <button
                  key={t}
                  onClick={() => togglePreset(t)}
                  className="text-xs px-2 py-1 rounded-md font-medium transition-all"
                  style={selected ? {
                    background: 'rgba(124, 58, 237, 0.4)',
                    color: 'white',
                    border: '1px solid rgba(124, 58, 237, 0.6)',
                  } : {
                    background: 'rgba(124, 58, 237, 0.08)',
                    color: '#6d28d9',
                    border: '1px solid rgba(124, 58, 237, 0.2)',
                  }}
                >
                  {selected ? '✓ ' : '+ '}{t}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================
// ADD GENRE MODAL — admin creates a new Genre (name + description + color)
// ============================================
const GENRE_COLOR_PRESETS = [
  '#10b981', '#10b981', '#7c3aed', '#db2777', '#dc2626', '#ea580c', '#16a34a', '#0d7c4a',
];

function AddGenreModal({ onClose, onSave, editingGenre }: {
  onClose: () => void;
  onSave: (g: Genre) => void;
  editingGenre?: Genre | null;
}) {
  useEscapeKey(onClose);
  const isEditing = !!editingGenre;
  const [name, setName] = useState(editingGenre?.nameFa ?? '');
  const [description, setDescription] = useState(editingGenre?.description ?? '');
  const [color, setColor] = useState(editingGenre?.color ?? GENRE_COLOR_PRESETS[0]);

  const handleSave = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const id = editingGenre?.id ?? ('custom-' + Date.now().toString(36));
    const g: Genre = {
      id,
      key: editingGenre?.key ?? id,
      nameFa: trimmed,
      name: trimmed,
      color,
      description: description.trim() || '',
      filterFn: (s: TalkShow) => s.category.includes(trimmed),
      isCustom: true,
      tags: editingGenre?.tags ?? DEFAULT_GENRE_TAGS,
      presetTags: editingGenre?.presetTags ?? [],
      searchFields: editingGenre?.searchFields ?? (['name', 'summary', 'category', 'descriptionFa'] as (keyof TalkShow)[]),
    };
    onSave(g);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-content animate-modal-enter" style={{ width: 'min(540px, calc(100vw - 20px))', maxWidth: '540px', maxHeight: 'calc(100dvh - 20px)', overflowY: 'auto', WebkitOverflowScrolling: 'touch', boxSizing: 'border-box' }} onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="p-5 flex items-center justify-between" style={{ borderBottom: '1px solid rgba(13, 124, 74,0.1)' }}>
          <h2 className="text-xl font-bold" style={{ color: '#f0fdf4' }}>{isEditing ? '✏️ ویرایش ژانر' : '+ افزودن ژانر جدید'}</h2>
          <button onClick={onClose} className="p-2 rounded-lg" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="p-6 space-y-4">
          <div>
            <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>نام ژانر *</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="مثلاً: مستند، انیمیشن، کودک..."
              style={{
                width: '100%',
                padding: '10px 16px',
                borderRadius: '12px',
                border: '1px solid rgba(13, 124, 74, 0.15)',
                background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
                color: '#f0fdf4',
                fontFamily: 'inherit',
                outline: 'none',
              }}
            />
          </div>

          <div>
            <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>توضیحات</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="توضیح کوتاه دربارهٔ این ژانر..."
              rows={2}
              style={{
                width: '100%',
                padding: '10px 16px',
                borderRadius: '12px',
                border: '1px solid rgba(13, 124, 74, 0.15)',
                background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
                color: '#f0fdf4',
                fontFamily: 'inherit',
                outline: 'none',
                resize: 'vertical',
              }}
            />
          </div>

          <div>
            <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>رنگ ژانر</label>
            <div className="flex items-center gap-2 flex-wrap">
              {GENRE_COLOR_PRESETS.map(c => (
                <button
                  key={c}
                  onClick={() => setColor(c)}
                  className="w-9 h-9 rounded-full transition-all"
                  style={{
                    background: c,
                    border: color === c ? '3px solid #1a2e1a' : '3px solid transparent',
                    boxShadow: color === c ? `0 0 0 3px ${c}40` : 'none',
                    cursor: 'pointer',
                  }}
                  aria-label={`رنگ ${c}`}
                />
              ))}
            </div>
          </div>

          {/* Preview */}
          <div
            className="p-4 rounded-xl"
            style={{
              background: `linear-gradient(135deg, ${color}22 0%, ${color}08 100%)`,
              border: `1px solid ${color}50`,
            }}
          >
            <div className="text-xs font-bold mb-1" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>پیش‌نمایش:</div>
            <div className="flex items-center gap-2">
              <span
                className="w-3 h-3 rounded-full"
                style={{ background: color, boxShadow: `0 0 10px ${color}` }}
              ></span>
              <strong style={{ color: '#f0fdf4' }}>{name || '—'}</strong>
            </div>
            <p className="text-xs mt-1" style={{ color: '#99f6e4' }}>{description || 'توضیحات...'}</p>
          </div>

          <div className="flex gap-3 pt-2">
            <button
              onClick={handleSave}
              disabled={!name.trim()}
              className="btn-enter-premium flex-1"
              style={{ opacity: name.trim() ? 1 : 0.5, cursor: name.trim() ? 'pointer' : 'not-allowed' }}
            >
              ✓ {isEditing ? 'به‌روزرسانی ژانر' : 'ذخیره ژانر'}
            </button>
            <button
              onClick={onClose}
              className="px-6 py-3 rounded-xl text-sm font-medium"
              style={{ background: 'rgba(107, 143, 122,0.15)', color: 'rgba(255, 255, 255, 0.9)', border: '1px solid rgba(107, 143, 122,0.3)' }}
            >
              انصراف
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ============================================
// DELETE GENRE CONFIRM — confirms removal of a custom genre
// ============================================
function DeleteGenreConfirm({ genre, count, onClose, onConfirm }: {
  genre: Genre;
  count: number;
  onClose: () => void;
  onConfirm: () => void;
}) {
  useEscapeKey(onClose);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-content animate-modal-enter" style={{ maxWidth: '440px' }} onClick={(e) => e.stopPropagation()}>
        <div className="p-6 text-center">
          <div
            className="w-14 h-14 rounded-2xl flex items-center justify-center mx-auto mb-4"
            style={{ background: 'rgba(220, 38, 38, 0.15)', border: '1px solid rgba(220, 38, 38, 0.4)' }}
          >
            <svg className="w-7 h-7" style={{ color: '#fca5a5' }} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
            </svg>
          </div>
          <h2 className="text-xl font-bold mb-2" style={{ color: '#f0fdf4' }}>حذف ژانر</h2>
          <p className="text-sm mb-1" style={{ color: 'rgba(244, 255, 255, 0.8)' }}>
            آیا از حذف ژانر «<strong style={{ color: genre.color }}>{genre.nameFa}</strong>» مطمئن هستید؟
          </p>
          <p className="text-xs mb-6" style={{ color: 'rgba(244, 255, 255, 0.6)' }}>
            این ژانر {count > 0 ? `${count.toLocaleString('fa-IR')} برنامه` : 'هیچ برنامه‌ای'} را در بر می‌گیرد. حذف ژانر، خود برنامه‌ها را پاک نمی‌کند.
          </p>
          <div className="flex gap-3">
            <button
              onClick={onConfirm}
              className="flex-1 py-3 rounded-xl text-sm font-bold transition-all"
              style={{
                background: 'linear-gradient(135deg, #b91c1c 0%, #dc2626 100%)',
                color: '#ffffff',
                border: '1px solid rgba(220, 38, 38, 0.5)',
                boxShadow: '0 4px 14px rgba(185, 28, 28, 0.4)',
              }}
            >
              ✓ بله، حذف شود
            </button>
            <button
              onClick={onClose}
              className="px-6 py-3 rounded-xl text-sm font-medium"
              style={{ background: 'rgba(107, 143, 122, 0.15)', color: 'rgba(255, 255, 255, 0.9)', border: '1px solid rgba(107, 143, 122, 0.3)' }}
            >
              انصراف
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

const SOCIAL_PLATFORMS = [
  { id: 'telegram', name: 'تلگرام', color: '#0088cc', icon: '✈' },
  { id: 'bale', name: 'بله', color: '#ffaa00', icon: '💬' },
  { id: 'ita', name: 'ایفا', color: '#3b82f6', icon: '📧' },
  { id: 'soroush', name: 'سروش', color: '#f97316', icon: '📱' },
  { id: 'gap', name: 'گپ', color: '#22c55e', icon: '💬' },
  { id: 'instagram', name: 'اینستاگرام', color: '#e1306c', icon: '📷' },
];

function PublishModal({ shows, currentUser, onClose, onConfirm, onOpenBotConfig }: {
  shows: TalkShow[];
  currentUser: User;
  onClose: () => void;
  onConfirm: (platform: string) => void;
  onOpenBotConfig: () => void;
}) {
  const { t, lang } = useLang();
  useEscapeKey(onClose);
  const canEditPostSettings = currentUser.isSuperAdmin === true || currentUser.role === 'admin' || currentUser.role === 'manager';
  const [selectedPlatform, setSelectedPlatform] = useState<string>('');
  const [selectedCoverImageReference, setSelectedCoverImageReference] = useState('');
  const [coverOrientation, setCoverOrientation] = useState<'landscape' | 'portrait'>('landscape');
  const [publishSignatureSettings, setPublishSignatureSettings] = useState({
    publicUrl: 'https://bankresaneh-visual-preview.ginx11x5frrby9mvb.workers.dev/',
    signatureText: 'بانک رسانه | آرشیو تخصصی برنامه‌های تلویزیونی',
    signatureLinkLabel: 'مشاهدهٔ بانک رسانه',
  });
  useEffect(() => {
    let cancelled = false;
    const loadSignatureSettings = () => {
      fetch(getApiFeatureUrl('api/settings/social-publishing', 'api/central/v1/settings/social-publishing'), {
        headers: authHeaders(), cache: 'no-store',
      })
        .then(response => response.ok ? response.json() : null)
        .then(data => {
          if (cancelled || !data) return;
          setPublishSignatureSettings({
            publicUrl: String(data.publicUrl || window.location.origin),
            signatureText: String(data.signatureText || 'بانک رسانه | آرشیو تخصصی برنامه‌های تلویزیونی'),
            signatureLinkLabel: String(data.signatureLinkLabel || 'مشاهدهٔ بانک رسانه'),
          });
        })
        .catch(() => {});
    };
    loadSignatureSettings();
    window.addEventListener('bankresaneh:social-config-updated', loadSignatureSettings);
    return () => {
      cancelled = true;
      window.removeEventListener('bankresaneh:social-config-updated', loadSignatureSettings);
    };
  }, []);
  // Preview the same linked signature that the central API will publish.
  const initialPost = useMemo(() => {
    const results = [...shows].sort((a, b) => a.num - b.num)
      .map((show) => buildProgramPostText(show, 3900));
    const baseText = results.map((result) => result.text).filter(Boolean).join('\n\n').trim();
    const linked = buildSocialPublishCaption(baseText, publishSignatureSettings);
    return {
      text: linked.text,
      aboutTruncated: results.some((result) => result.aboutTruncated),
      droppedSections: results.flatMap((result) => result.droppedSections),
    };
  }, [shows, publishSignatureSettings]);
  const postText = initialPost.text;
  const postNotes = { droppedSections: initialPost.droppedSections, aboutTruncated: initialPost.aboutTruncated };

  // Server-backed metadata only. Bot tokens never enter browser state.
  const [botConfigs, setBotConfigs] = useState<SocialBotConfig[]>([]);
  const [canPublishPersonal, setCanPublishPersonal] = useState(false);
  const [canPublishOfficial, setCanPublishOfficial] = useState(false);
  const [destination, setDestination] = useState<'personal' | 'official'>('personal');
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [organizationLogoPreviewUrl] = useState(CLIENT_BRANDING.logoWhitePath);
  const selectedPlatformId = selectedPlatform === 'تلگرام' ? 'telegram' : selectedPlatform === 'بله' ? 'bale' : '';
  const hasPersonalBot = botConfigs.some((item) => item.platform === selectedPlatformId && !item.isPrimary);
  // Personal/official are saved destination slots, not restrictions on where a
  // bot token may publish. Prefer the selected slot, then reuse the same
  // platform token already saved by this account.
  const effectiveDestination = destination;
  const preferredBotConfig = botConfigs.find((item) => item.platform === selectedPlatformId && (effectiveDestination === 'official' ? item.isPrimary : !item.isPrimary)) || null;
  const botConfig = preferredBotConfig || botConfigs.find((item) => item.platform === selectedPlatformId) || null;
  const canPublishSelectedDestination = Boolean(botConfig);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const loadSocialConfig = async (attempt = 0) => {
      try {
        // Use the shared session-recovery path: a stale bearer token must not
        // silently leave the direct-send button disabled after the UI restores
        // the cached owner session.
        const response = await fetchWithSessionRecovery(
          getApiFeatureUrl('api/social-bot/config', 'api/central/v1/social-bot/config'),
          { headers: authHeaders(), cache: 'no-store' },
        );
        if (!response.ok) {
          if (!cancelled && attempt < 2 && response.status >= 500) {
            retryTimer = setTimeout(() => { void loadSocialConfig(attempt + 1); }, 1200 * (attempt + 1));
          }
          return;
        }
        const data = await response.json();
        if (!cancelled) {
          const personal = Array.isArray(data.personal) ? data.personal : [];
          const primary = Array.isArray(data.primary) ? data.primary : [];
          setBotConfigs([
            ...personal.filter((item: any) => !item.isPrimary),
            ...primary.map((item: any) => ({ platform: item.platform, chatId: item.chatId, isPrimary: true })),
          ]);
          setCanPublishPersonal(data.canPublishPersonal === true);
          setCanPublishOfficial(data.canPublishOfficial === true);
        }
      } catch {
        if (!cancelled && attempt < 2) {
          retryTimer = setTimeout(() => { void loadSocialConfig(attempt + 1); }, 1200 * (attempt + 1));
        }
      }
    };
    const refresh = () => { void loadSocialConfig(); };
    void loadSocialConfig();
    window.addEventListener('bankresaneh:social-config-updated', refresh);
    window.addEventListener('focus', refresh);
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      window.removeEventListener('bankresaneh:social-config-updated', refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  // Social covers always use the official organization identity, never the report-export logo.

  const directSendSupported = selectedPlatform === 'تلگرام' || selectedPlatform === 'بله';
  const isValidCoverReference = (image: unknown): image is string => typeof image === 'string'
    && (/^data:image\//i.test(image) || /^https:\/\//i.test(image) || /^\/api\/media\/[0-9a-f-]{36}$/i.test(image));
  const directImageReference = shows.length === 1
    ? (isValidCoverReference(shows[0].coverImageReference) ? shows[0].coverImageReference
        : (shows[0].programImages || []).find(isValidCoverReference)
          || (shows[0].images || []).find(isValidCoverReference))
    : undefined;
  const directImageUrl = directImageReference ? resolveMediaReference(directImageReference) : undefined;
  const directVideoReference = shows.length === 1
    ? (shows[0].videos || []).find((value) => {
        // Only transcoded MP4 media IDs, data URLs and direct HTTPS MP4 files can be published.
        if (typeof value === 'string' && (/^data:video\/mp4;base64,/i.test(value) || /^\/api\/media\/[0-9a-f-]{36}$/i.test(value))) return true;
        try {
          const parsed = new URL(value);
          return parsed.protocol === 'https:' && !parsed.username && !parsed.password && /\.mp4$/i.test(parsed.pathname);
        } catch {
          return false;
        }
      })
    : undefined;
  const directVideoUrl = directVideoReference ? resolveMediaReference(directVideoReference) : undefined;
  const programCoverOptions = useMemo(() => {
    if (shows.length !== 1) return [];
    const show = shows[0] as any;
    const parse = (value: unknown): string[] => {
      if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
      if (typeof value !== 'string' || !value.trim()) return [];
      try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [value]; }
      catch { return [value]; }
    };
    const valid = (value: string) => /^data:image\//i.test(value) || /^https:\/\//i.test(value) || /^\/api\/media\/[0-9a-f-]{36}$/i.test(value);
    const options = [
      ...parse(show.images).filter(valid).map((reference, index) => ({ reference, label: 'تصویر دکور ' + (index + 1).toLocaleString('fa-IR') })),
      ...parse(show.programImages ?? show.program_images ?? show.programImage ?? show.program_image).filter(valid).map((reference, index) => ({ reference, label: 'تصویر برنامه ' + (index + 1).toLocaleString('fa-IR') })),
    ];
    return options.filter((item, index) => options.findIndex(candidate => candidate.reference === item.reference) === index);
  }, [shows]);
  const savedPrimaryCoverReference = String((shows[0] as any)?.coverImageReference || '');
  const defaultProgramCoverReference = programCoverOptions.some(item => item.reference === savedPrimaryCoverReference)
    ? savedPrimaryCoverReference
    : programCoverOptions.find(item => item.label.startsWith('تصویر برنامه'))?.reference || programCoverOptions[0]?.reference || '';
  const effectiveCoverImageReference = programCoverOptions.some(item => item.reference === selectedCoverImageReference)
    ? selectedCoverImageReference
    : defaultProgramCoverReference;
  const directProgramImageReference = shows.length === 1
    ? (() => {
        const show = shows[0] as any;
        const rawProgramImages = show.programImages ?? show.program_images ?? show.programImage ?? show.program_image;
        let programImages: unknown[] = Array.isArray(rawProgramImages) ? rawProgramImages : [];
        if (!programImages.length && typeof rawProgramImages === 'string') {
          try { const parsed = JSON.parse(rawProgramImages); programImages = Array.isArray(parsed) ? parsed : [rawProgramImages]; }
          catch { programImages = [rawProgramImages]; }
        }
        const isImageReference = (image: unknown): image is string => typeof image === 'string'
          && (/^data:image\//i.test(image) || /^https:\/\//i.test(image) || /^\/api\/media\/[0-9a-f-]{36}$/i.test(image));
        return (effectiveCoverImageReference && isImageReference(effectiveCoverImageReference) ? effectiveCoverImageReference : undefined)
          || programImages.find(isImageReference)
          || ((show.hasImage === true || show.has_image === 1 || (show.hasImage === undefined && (show.imageSource || show.image_source)))
            ? getShowImageUrl(show.num, show.imageUpdatedAt || show.imageSource || show.image_source || '0') : undefined);
      })()
    : undefined;
  const directProgramImageUrl = directProgramImageReference ? resolveMediaReference(directProgramImageReference) : undefined;

  const directProgramName = shows.length === 1 ? String(shows[0]?.name || 'برنامه منتخب') : 'برنامه‌های منتخب';
  const directProgramLogoUrl = shows.length === 1 && typeof shows[0].programLogo === 'string'
    && (/^data:image\//i.test(shows[0].programLogo) || /^https:\/\//i.test(shows[0].programLogo) || /^\/api\/media\/[0-9a-f-]{36}$/i.test(shows[0].programLogo))
    ? resolveMediaReference(shows[0].programLogo)
    : undefined;

  // Live-composed 16:9 cover preview — original artwork stays title-free;
  // only image-less programmes receive the branded fallback with their name.
  // Both variants retain the gold frame and exactly two official logos.
  const [coverPreviewUrl, setCoverPreviewUrl] = useState('');
  const [coverPreviewError, setCoverPreviewError] = useState('');
  useEffect(() => {
    let cancelled = false;
    let objectUrl = '';
    (async () => {
      try {
        setCoverPreviewUrl('');
        setCoverPreviewError('');
        const loadImage = (src: string) => new Promise<HTMLImageElement>((resolve, reject) => {
          const image = document.createElement('img');
          image.crossOrigin = 'anonymous';
          image.onload = () => resolve(image);
          image.onerror = () => reject(new Error('image load failed'));
          image.src = src;
        });
        // Load saved references directly first. Do not POST an external URL to
        // media/import-image here: that endpoint creates a new B2 object, and
        // its response is a mediaUrl (not dataUrl). Importing on every preview
        // open both duplicated media and still left cross-origin images blank.
        const resolveImageSource = async (src?: string): Promise<HTMLImageElement | null> => {
          if (!src) return null;
          return loadImage(src).catch(() => null);
        };
        const resolveCoverArtwork = async (): Promise<HTMLImageElement | null> => {
          const preferred = await resolveImageSource(directProgramImageUrl);
          if (preferred) return preferred;
          // The central image route reads the saved programme artwork from D1/B2
          // and proxies remote sources server-side, avoiding browser CORS failures.
          // Try it for every selected programme, not only rows with legacy image_data.
          if (shows.length === 1) {
            return resolveImageSource(getShowImageUrl(shows[0].num, shows[0].imageUpdatedAt || shows[0].imageSource || '0'));
          }
          return null;
        };
        const resolveOrganizationLogo = async (): Promise<HTMLImageElement | null> => {
          if (organizationLogoPreviewUrl) {
            const custom = await loadImage(organizationLogoPreviewUrl).catch(() => null);
            if (custom) return custom;
          }
          return await loadImage(CLIENT_BRANDING.logoWhitePath).catch(async () =>
            loadImage(CLIENT_BRANDING.logoColorPath).catch(() => null));
        };
        const [cover, programLogo, organizationLogo] = await Promise.all([
          resolveCoverArtwork(),
          resolveImageSource(directProgramLogoUrl),
          resolveOrganizationLogo(),
        ]);
        if (!organizationLogo) throw new Error('لوگوی سازمان بارگذاری نشد؛ کاور بدون نشان رسمی ساخته نمی‌شود.');
        // Missing programme artwork is valid: the composer creates the
        // approved branded fallback background with the gold frame and logos.
        const canvas = await composeSocialCover16x9({
          cover,
          programName: directProgramName,
          programLogo,
          organizationLogo,
          width: coverOrientation === 'portrait' ? 1080 : 1920,
          height: coverOrientation === 'portrait' ? 1920 : 1080,
        });
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
        if (!blob) throw new Error('cover compose failed');
        objectUrl = URL.createObjectURL(blob);
        if (!cancelled) setCoverPreviewUrl(objectUrl);
      } catch (error) {
        if (!cancelled) {
          setCoverPreviewUrl('');
          setCoverPreviewError(error instanceof Error ? error.message : 'ساخت تصویر قاب‌دار و لوگودار ناموفق بود.');
        }
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [directProgramImageUrl, directProgramLogoUrl, directProgramName, shows[0]?.num, shows[0]?.hasImage, shows[0]?.imageSource, shows[0]?.imageUpdatedAt, organizationLogoPreviewUrl, effectiveCoverImageReference, coverOrientation]);

  // One post = one caption. The counter warns the operator when an edited
  // caption exceeds the platform limit: at send time the route shortens it
  // at the last complete sentence (never mid-word) so the channel always
  // receives exactly ONE clean post.
  const directSendCaptionLimit = shows.length === 1 ? SOCIAL_MEDIA_CAPTION_LIMIT : TELEGRAM_MESSAGE_LIMIT;
  const postTextOverLimit = postText.trim().length > directSendCaptionLimit;
  const hasVideoLinksWithoutDirectMp4 = shows.length === 1 &&
    ((shows[0].videos || []).length > 0 || !!shows[0].youtube) && !directVideoUrl;

  // Send only archive record IDs. The API resolves credentials and rebuilds
  // the read-only caption/media from the database.
  const handleDirectSend = async () => {
    if (!selectedPlatformId) return;
    if (!canPublishSelectedDestination) {
      setSendResult({ ok: false, msg: 'مالک سامانه هنوز مجوز انتشار در این مقصد را برای حساب شما فعال نکرده است.' });
      return;
    }
    if (shows.length === 1 && !directProgramImageUrl && !window.confirm(
      'این برنامه عکس ندارد؛ بهتر است قبل از انتشار عکس برنامه را ویرایش کنید. آیا با کاور جایگزین و درج نام برنامه ادامه می‌دهید؟'
    )) return;
    if (!botConfig) {
      setSendResult({ ok: false, msg: 'برای این مقصد ابتدا ربات را در تنظیمات ذخیره کنید' });
      return;
    }
    setSending(true);
    setSendResult(null);
    try {
      const res = await fetch(usesCentralApi() ? getCentralApiUrl('social-bot/publish') : '/api/publish-social', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ platform: selectedPlatformId, destination: effectiveDestination, ...(usesCentralApi() ? { coverOrientation } : {}), showNums: [...shows].sort((a, b) => a.num - b.num).map((show) => show.num), ...(effectiveCoverImageReference ? { coverImageReference: effectiveCoverImageReference } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.ok) {
        const mediaLabel = data.method === 'sendMediaGroup' ? 'ویدئو و تصویر' : data.method === 'sendVideo' ? 'ویدئو' : data.method === 'sendPhoto' ? 'تصویر' : 'پیام';
        setSendResult({ ok: true, msg: '✅ ' + mediaLabel + ' با محتوای ثبت‌شده در آرشیو به ' + selectedPlatform + ' ارسال شد' });
      } else {
        setSendResult({ ok: false, msg: '❌ ' + (data.error || 'ارسال ناموفق') });
      }
    } catch {
      setSendResult({ ok: false, msg: '❌ خطای شبکه هنگام ارسال' });
    } finally {
      setSending(false);
    }
  };

  const handlePublish = async () => {
    if (!canPublishOfficial) {
      setSendResult({ ok: false, msg: 'انتشار دستی برای این نقش مجاز نیست؛ از ربات شخصی یا مسیر رسمی مجاز استفاده کنید.' });
      return;
    }
    // Re-check the current server-side role/designation at click time so a
    // stale open modal cannot retain manual official-sharing access.
    try {
      const permissionResponse = await fetch(getApiFeatureUrl('api/social-bot/config', 'api/central/v1/social-bot/config'), { headers: authHeaders() });
      const permissionData = await permissionResponse.json().catch(() => ({}));
      if (!permissionResponse.ok || permissionData.canPublishOfficial !== true) {
        setCanPublishOfficial(false);
        setSendResult({ ok: false, msg: 'مجوز انتشار رسمی دیگر فعال نیست؛ پنجره را ببندید و دوباره وارد شوید.' });
        return;
      }
    } catch {
      setSendResult({ ok: false, msg: 'بررسی مجوز انتشار ناموفق بود؛ ارسال دستی متوقف شد.' });
      return;
    }
    if (!selectedPlatform) return;
    if (shows.length === 1 && !directProgramImageUrl && !window.confirm(
      'این برنامه عکس ندارد؛ بهتر است قبل از انتشار عکس برنامه را ویرایش کنید. آیا با کاور جایگزین و درج نام برنامه ادامه می‌دهید؟'
    )) return;

    const loadImage = (src: string) => new Promise<HTMLImageElement>((resolve, reject) => {
      const image = document.createElement('img');
      image.crossOrigin = 'anonymous';
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('image load failed'));
      image.src = src;
    });

    // ── Gather the cover artwork: program image, else first video frame. ──
    let cover: CanvasImageSource | null = null;
    const firstShow = shows[0] as any;
    const rawProgramImages = firstShow?.programImages ?? firstShow?.program_images ?? firstShow?.programImage ?? firstShow?.program_image;
    let imageList: unknown[] = Array.isArray(rawProgramImages) ? rawProgramImages : [];
    if (!imageList.length && typeof rawProgramImages === 'string') {
      try { const parsed = JSON.parse(rawProgramImages); imageList = Array.isArray(parsed) ? parsed : [rawProgramImages]; }
      catch { imageList = [rawProgramImages]; }
    }
    const legacyImageList = Array.isArray(firstShow?.images) ? firstShow.images : [];
    const isCoverImageReference = (value: unknown): value is string => typeof value === 'string'
      && (/^data:image\//i.test(value) || /^https:\/\//i.test(value) || /^\/api\/media\/[0-9a-f-]{36}$/i.test(value));
    const coverSource = (effectiveCoverImageReference && isCoverImageReference(effectiveCoverImageReference) ? effectiveCoverImageReference : undefined)
      || imageList.find(isCoverImageReference)
      || legacyImageList.find(isCoverImageReference) || undefined;
    if (typeof coverSource === 'string') {
      try {
        cover = await loadImage(resolveMediaReference(coverSource));
      } catch {
        cover = null;
      }
    }
    // Do not substitute a video frame for missing programme artwork:
    // an image-less programme must receive the branded fallback with its name.
    
    // ── Gather the two logos. ──
    let programLogoImage: HTMLImageElement | null = null;
    if (directProgramLogoUrl) {
      try {
        programLogoImage = await loadImage(directProgramLogoUrl);
      } catch {
        programLogoImage = null;
      }
    }
    let organizationLogoImage: HTMLImageElement | null = null;
    const organizationLogoCandidates: string[] = [
      organizationLogoPreviewUrl,
      CLIENT_BRANDING.logoWhitePath,
      CLIENT_BRANDING.logoColorPath,
    ].filter((value, index, values) => Boolean(value) && values.indexOf(value) === index);
    for (const logoSource of organizationLogoCandidates) {
      try {
        organizationLogoImage = await loadImage(logoSource);
        break;
      } catch {
        // Try the next official logo source; never publish an unbranded cover.
      }
    }
    if (!organizationLogoImage) {
      throw new Error('لوگوی رسمی سازمان بارگذاری نشد؛ انتشار تصویر بدون لوگوی سازمان متوقف شد.');
    }

    // ── Compose the cinematic 16:9 cover (1920×1080). ──
    let canvas: HTMLCanvasElement;
    try {
      // A missing programme image/video uses the branded fallback background.
      if (!organizationLogoImage) throw new Error('لوگوی سازمان بارگذاری نشد.');
      canvas = await composeSocialCover16x9({
        cover,
        programName: shows.length === 1 ? String(shows[0]?.name || 'برنامه منتخب') : 'برنامه‌های منتخب',
        programLogo: programLogoImage,
        organizationLogo: organizationLogoImage,
      });
    } catch (error) {
      setSendResult({
        ok: false,
        msg: 'ساخت کاور رسمی با قاب و دو لوگو ناموفق بود: ' + (error instanceof Error ? error.message : 'خطای نامشخص'),
      });
      return;
    }

    canvas.toBlob(async (blob) => {
      if (!blob) {
        setSendResult({ ok: false, msg: 'ساخت تصویر ۱۶:۹ ناموفق بود؛ دوباره تلاش کنید.' });
        return;
      }
      const file = new File([blob], 'banke-rasane-post-16x9.png', { type: 'image/png' });

      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ title: 'بانک رسانه', text: postText, files: [file] });
          onConfirm(selectedPlatform);
          return;
        } catch {
          // User cancelled or the platform share sheet is unavailable.
        }
      }

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'banke-rasane-post-16x9.png';
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);

      try { await navigator.clipboard.writeText(postText); } catch {}
      const platformUrls: Record<string, string> = {
        'تلگرام': `https://t.me/share/url?url=${encodeURIComponent(shows[0]?.youtube || 'https://github.com/salbeheshti-lang/banke-rasane')}&text=${encodeURIComponent(postText)}`,
        'بله': 'https://ble.ir/',
        'ایفا': 'https://eitaa.com/',
        'سروش': 'https://splus.ir/',
        'گپ': 'https://gap.im/',
        'اینستاگرام': 'https://www.instagram.com/',
      };
      const shareUrl = platformUrls[selectedPlatform];
      if (shareUrl) window.open(shareUrl, '_blank');
      onConfirm(selectedPlatform + ' — تصویر ۱۶:۹ دانلود شد، متن کپی شد، پلتفرم باز شد');
    }, 'image/png');
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-content animate-modal-enter" style={{ maxWidth: '700px' }} onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="p-5 flex items-center justify-between" style={{ borderBottom: '1px solid rgba(13, 124, 74,0.1)' }}>
          <h2 className="text-xl font-bold" style={{ color: '#f0fdf4' }}>📱 انتشار در شبکه‌های اجتماعی</h2>
          <button onClick={onClose} className="p-2 rounded-lg" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="p-4 sm:p-6 space-y-4 sm:space-y-5">
          {/* Platform selection */}
          <div>
            <h4 className="font-bold mb-3" style={{ color: '#f0fdf4' }}>انتخاب پلتفرم</h4>
            <div className="grid grid-cols-3 gap-2">
              {SOCIAL_PLATFORMS.map(p => (
                <button
                  key={p.id}
                  onClick={() => setSelectedPlatform(p.name)}
                  className="p-3 rounded-xl text-center transition-all"
                  style={selectedPlatform === p.name ? {
                    background: p.color,
                    color: 'white',
                    border: `2px solid ${p.color}`,
                  } : {
                    background: `${p.color}15`,
                    color: p.color,
                    border: `1px solid ${p.color}30`,
                  }}
                >
                  <div className="text-2xl mb-1">{p.icon}</div>
                  <div className="text-sm font-bold">{p.name}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Complete post preview: the program video first, the designed 16:9
              cover second (always), and then the caption text below — exactly
              what will be published. */}
          <div>
            <h4 className="font-bold mb-3" style={{ color: '#f0fdf4' }}>پیش‌نمایش کامل پست</h4>
            <div className="rounded-xl overflow-hidden p-3 space-y-3" style={{ border: '1px solid rgba(0,0,0,0.1)', background: 'rgba(255,255,255,0.04)' }}>
              {/* Slide 1 — the program video */}
              {directVideoUrl && (
                <div className="rounded-xl overflow-hidden" style={{ background: '#071b14' }}>
                  <div className="px-3 py-2 text-xs font-bold" style={{ color: '#99f6e4' }}>اسلاید ۱ — ویدئوی برنامه</div>
                  <video data-testid="social-post-preview-video" src={directVideoUrl} controls playsInline muted preload="metadata"
                    style={{ width: '100%', maxHeight: '420px', aspectRatio: '16/9', objectFit: 'cover', display: 'block', background: '#000' }} />
                </div>
              )}
              {canEditPostSettings && shows.length === 1 && programCoverOptions.length > 1 && (
                <div className="rounded-xl p-3" style={{ background: 'rgba(255,255,255,0.045)', border: '1px solid rgba(153,246,228,0.18)' }}>
                  <div className="text-xs font-bold mb-2" style={{ color: '#99f6e4' }}>انتخاب کاور اصلی از گالری دکور یا تصاویر معرفی برنامه</div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {programCoverOptions.map((item) => (
                      <button key={item.reference} type="button" onClick={() => setSelectedCoverImageReference(item.reference)}
                        aria-pressed={effectiveCoverImageReference === item.reference}
                        className="rounded-lg overflow-hidden text-right"
                        style={{ border: effectiveCoverImageReference === item.reference ? '2px solid #D6AE52' : '1px solid rgba(255,255,255,0.18)', background: 'rgba(0,0,0,0.22)', padding: 3 }}>
                        <img src={resolveMediaReference(item.reference)} alt={item.label}
                          style={{ width: '100%', aspectRatio: '16/9', objectFit: 'cover', display: 'block' }} />
                        <span className="block text-[10px] p-1" style={{ color: '#f0fdf4' }}>{effectiveCoverImageReference === item.reference ? '✓ کاور اصلی' : item.label}</span>
                      </button>
                    ))}
                  </div>
                  <div className="text-[11px] mt-2" style={{ color: 'rgba(244,255,255,0.62)' }}>تصویر انتخابی با همان قاب طلایی و دو نشان رسمی روی پوستر قرار می‌گیرد.</div>
                </div>
              )}
              {usesCentralApi() && canEditPostSettings && (
              <div className="rounded-xl p-3" style={{ background: 'rgba(255,255,255,0.045)', border: '1px solid rgba(153,246,228,0.18)' }}>
                <div className="text-xs font-bold mb-2" style={{ color: '#99f6e4' }}>قالب تصویر انتشار</div>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setCoverOrientation('landscape')} aria-pressed={coverOrientation === 'landscape'}
                    className="flex-1 rounded-lg px-3 py-2 text-sm font-bold"
                    style={{ border: coverOrientation === 'landscape' ? '2px solid #D6AE52' : '1px solid rgba(255,255,255,0.18)', background: coverOrientation === 'landscape' ? 'rgba(214,174,82,0.14)' : 'rgba(0,0,0,0.18)', color: '#f0fdf4' }}>
                    افقی ۱۶:۹
                  </button>
                  <button type="button" onClick={() => setCoverOrientation('portrait')} aria-pressed={coverOrientation === 'portrait'}
                    className="flex-1 rounded-lg px-3 py-2 text-sm font-bold"
                    style={{ border: coverOrientation === 'portrait' ? '2px solid #D6AE52' : '1px solid rgba(255,255,255,0.18)', background: coverOrientation === 'portrait' ? 'rgba(214,174,82,0.14)' : 'rgba(0,0,0,0.18)', color: '#f0fdf4' }}>
                    عمودی ۹:۱۶
                  </button>
                </div>
                <div className="text-[11px] mt-2" style={{ color: 'rgba(244,255,255,0.62)' }}>در هر دو قالب، عکس کامل برنامه، کادر طلایی ظریف و دقیقاً دو لوگوی رسمی حفظ می‌شوند؛ نام برنامه فقط روی کاورِ برنامهٔ بدون عکس می‌آید.</div>
              </div>
              )}
              {/* Cover preview uses the same selected aspect ratio as the server publisher. */}
              <div className="rounded-xl overflow-hidden flex justify-center" style={{ background: '#071b14' }}>
                <div className="w-full">
                  <div className="px-3 py-2 text-xs font-bold" style={{ color: '#99f6e4' }}>
                    پیش‌نمایش کاور {coverOrientation === 'portrait' ? 'عمودی ۹:۱۶' : 'افقی ۱۶:۹'}
                  </div>
                  {coverPreviewUrl ? (
                    <img
                      data-testid="social-post-preview-cover"
                      src={coverPreviewUrl}
                      alt={shows.length === 1 ? (shows[0].name || 'پوستر برنامه با قاب و نشان رسمی') : 'پوستر برنامه‌های منتخب'}
                      style={coverOrientation === 'portrait'
                        ? { width: 'auto', height: '420px', maxWidth: '100%', aspectRatio: '9/16', objectFit: 'cover', display: 'block', margin: '0 auto', background: '#000' }
                        : { width: '100%', display: 'block', aspectRatio: '16/9', objectFit: 'cover', background: '#000' }}
                    />
                  ) : (
                    <div
                      data-testid="social-post-preview-cover-pending"
                      className="flex items-center justify-center"
                      style={{ width: coverOrientation === 'portrait' ? 'min(100%, 236px)' : '100%', aspectRatio: coverOrientation === 'portrait' ? '9/16' : '16/9', maxHeight: coverOrientation === 'portrait' ? '420px' : 'none', margin: '0 auto', color: 'rgba(244,255,255,0.65)', fontSize: 13, background: 'linear-gradient(135deg, #0b3d2e 0%, #14532d 55%, #061a17 100%)' }}
                    >
                      {coverPreviewError || (directProgramImageUrl ? 'در حال آماده‌سازی تصویر با قاب و لوگوهای رسمی…' : 'تصویر برنامه در آرشیو ثبت نشده است')}
                    </div>
                  )}
                </div>
              </div>
              <div className="px-2">
                <div className="text-xs font-bold mb-2" style={{ color: '#99f6e4' }}>متن همراه پست</div>
              <textarea
                value={postText}
                readOnly
                rows={12}
                style={{
                  width: '100%',
                  padding: '12px 16px',
                  border: 'none',
                  background: 'rgba(255, 255, 255, 0.10)',
                  color: '#f0fdf4',
                  fontFamily: 'inherit',
                  outline: 'none',
                  resize: 'vertical',
                }}
              />
              </div>
              <div className="mt-1 text-xs text-right" style={{ color: postTextOverLimit ? '#fbbf24' : 'rgba(244,255,255,0.65)' }}>
                {postText.trim().length.toLocaleString('fa-IR')} از {directSendCaptionLimit.toLocaleString('fa-IR')} نویسه — همهٔ توضیحات در همین یک پست منتشر می‌شود
                {postTextOverLimit ? ' — برای حفظ کامل متن، ارسال تا زمانی که در سقف یک پست جا شود انجام نمی‌شود' : ''}
              </div>
              {(postNotes.droppedSections.length > 0 || postNotes.aboutTruncated) && (
                <div className="mt-2 text-xs px-3 py-2 rounded-lg" style={{ color: 'rgba(244,255,255,0.75)', background: 'rgba(255,255,255,0.05)' }}>
                  {postNotes.droppedSections.length > 0 && (
                    <div>برای جا شدن متن کامل در یک پست، این بخش‌ها حذف شدند: {postNotes.droppedSections.join('، ')}.</div>
                  )}
                  {postNotes.aboutTruncated && (
                    <div>برای رعایت سقف یک پست، بخشی از توضیحات بلند با حفظ مرز جمله کوتاه شده است؛ متن کامل در آرشیو بانک رسانه موجود است.</div>
                  )}
                </div>
              )}
              {hasVideoLinksWithoutDirectMp4 && (
                <div className="mt-2 text-xs" style={{ color: '#fbbf24' }}>
                  لینک ویدئوی ثبت‌شده صفحهٔ پخش است، نه فایل MP4 مستقیم؛ برای ارسال ویدئو به کانال، یک لینک مستقیم HTTPS به فایل MP4 لازم است.
                </div>
              )}
            </div>
          </div>

          {/* Action buttons */}
          <div className="space-y-3">
            {/* Direct send (Telegram / Bale only) */}
            {directSendSupported && (
              <div
                className="p-3 rounded-xl"
                style={{ background: 'rgba(13, 124, 74,0.06)', border: '1px solid rgba(13, 124, 74,0.18)' }}
              >
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-bold" style={{ color: '#f0fdf4' }}>📡 ارسال مستقیم به {selectedPlatform}</div>
                    <div className="text-xs" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
                      {effectiveDestination === 'official'
                        ? (botConfig ? 'ربات اصلی سازمان — مقصد: ' + botConfig.chatId : 'توکن اصلی سازمان تنظیم نشده است')
                        : (botConfig ? 'ربات شخصی شما — مقصد: ' + botConfig.chatId : 'برای ارسال شخصی، ربات و کانال خود را تنظیم کنید')}
                    </div>
                  </div>
                  <button
                    onClick={onOpenBotConfig}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium flex-shrink-0"
                    style={{ background: 'rgba(13, 124, 74,0.12)', color: '#54D9C0', border: '1px solid rgba(13, 124, 74,0.3)' }}
                  >
                    {botConfig ? '⚙ تنظیمات ربات' : '＋ پیکربندی ربات'}
                  </button>
                </div>
                {(canPublishPersonal || canPublishOfficial) && (
                  <div className="flex gap-2 mt-3">
                    {canPublishPersonal && <button onClick={() => setDestination('personal')} disabled={!hasPersonalBot} className="flex-1 rounded-lg px-3 py-2 text-xs font-bold" style={{ background: effectiveDestination === 'personal' ? 'rgba(13,124,74,0.22)' : 'rgba(255,255,255,0.05)', color: '#f0fdf4', border: '1px solid rgba(13,124,74,0.3)' }}>کانال شخصی</button>}
                    {canPublishOfficial && <button onClick={() => setDestination('official')} className="flex-1 rounded-lg px-3 py-2 text-xs font-bold" style={{ background: effectiveDestination === 'official' ? 'rgba(13,124,74,0.22)' : 'rgba(255,255,255,0.05)', color: '#f0fdf4', border: '1px solid rgba(13,124,74,0.3)' }}>کانال رسمی سازمان</button>}
                  </div>
                )}
                {effectiveDestination === 'official' && canPublishOfficial && !botConfig && (
                  <div className="mt-2 rounded-lg px-3 py-2 text-xs leading-6" style={{ background: 'rgba(245,158,11,0.1)', border: '1px solid rgba(245,158,11,0.28)', color: '#fcd34d' }}>
                    مجوز انتشار کانال رسمی برای این حساب فعال است؛ اما مدیر هنوز مقصد رسمی بله/تلگرام را به‌صورت دستی ثبت نکرده است. برای ثبت مقصد، «پیکربندی ربات» را بزنید. اگر ربات شخصی همین حساب ذخیره شده، می‌توانید فیلد توکن را خالی بگذارید و فقط شناسه کانال رسمی را وارد کنید.
                  </div>
                )}
                <button
                  onClick={handleDirectSend}
                  disabled={!botConfig || !canPublishSelectedDestination || sending}
                  className="btn-enter-premium w-full mt-3"
                  style={{ opacity: botConfig && canPublishSelectedDestination && !sending ? 1 : 0.5, cursor: botConfig && canPublishSelectedDestination && !sending ? 'pointer' : 'not-allowed' }}
                >
                  {sending ? '⏳ در حال ارسال...' : `📡 ارسال مستقیم به ${selectedPlatform}`}
                </button>
                {postTextOverLimit && (
                  <div className="mt-2 text-xs" style={{ color: '#fbbf24' }}>
                    متن از سقف کپشن رسانه‌ای بلندتر است؛ هنگام ارسال در انتهای جمله کوتاه می‌شود و به‌صورت یک پیام واحد باقی می‌ماند.
                  </div>
                )}
                {!canPublishPersonal && !canPublishOfficial && (
                  <div className="mt-2 text-xs" style={{ color: '#fca5a5' }}>
                    هنوز مجوز انتشار شخصی یا رسمی برای حساب شما ثبت نشده است.
                  </div>
                )}
                {sendResult && (
                  <div
                    className="mt-2 text-xs font-medium px-3 py-2 rounded-lg"
                    style={{
                      background: sendResult.ok ? 'rgba(13, 124, 74,0.12)' : 'rgba(220,38,38,0.1)',
                      color: sendResult.ok ? '#0d7c4a' : '#dc2626',
                    }}
                  >
                    {sendResult.msg}
                  </div>
                )}
              </div>
            )}

            {canPublishOfficial ? (
              <div className="flex gap-3">
                <button
                  onClick={handlePublish}
                  disabled={!selectedPlatform}
                  className="btn-enter-premium flex-1"
                  style={{ opacity: selectedPlatform ? 1 : 0.5, cursor: selectedPlatform ? 'pointer' : 'not-allowed' }}
                >
                  {selectedPlatform ? `📤 انتشار دستی در ${selectedPlatform}` : 'ابتدا پلتفرم را انتخاب کنید'}
                </button>
                <button
                  onClick={onClose}
                  className="px-6 py-3 rounded-xl text-sm font-medium"
                  style={{ background: 'rgba(107, 143, 122,0.15)', color: 'rgba(255, 255, 255, 0.9)', border: '1px solid rgba(107, 143, 122,0.3)' }}
                >
                  انصراف
                </button>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-3">
                <div className="text-xs" style={{ color: 'rgba(244,255,255,0.7)' }}>
                  انتشار دستی برای این نقش بسته است؛ فقط مقصد شخصیِ تأییدشده از طریق ربات خودتان در دسترس است.
                </div>
                <button onClick={onClose} className="px-6 py-3 rounded-xl text-sm font-medium" style={{ background: 'rgba(107, 143, 122,0.15)', color: 'rgba(255, 255, 255, 0.9)', border: '1px solid rgba(107, 143, 122,0.3)' }}>
                  انصراف
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ============================================
// BOT CONFIG MODAL — configure Telegram/Bale bot token + chat ID
// ============================================
function BotConfigModal({ currentUser, onClose, onSaved }: { currentUser: User; onClose: () => void; onSaved: () => void }) {
  useEscapeKey(onClose);
  const [platform, setPlatform] = useState<'telegram' | 'bale'>('telegram');
  const [token, setToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [officialToken, setOfficialToken] = useState('');
  const [officialChatId, setOfficialChatId] = useState('');
  const [hasOfficialConfig, setHasOfficialConfig] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [isPrimary, setIsPrimary] = useState(false);
  const [hasSavedConfig, setHasSavedConfig] = useState(false);
  const [eligibleUsers, setEligibleUsers] = useState<any[]>([]);
  const [publisherIds, setPublisherIds] = useState<number[]>([]);
  const [personalPublisherIds, setPersonalPublisherIds] = useState<number[]>([]);
  const [permissionsReady, setPermissionsReady] = useState(false);
  const [canDesignatePrimary, setCanDesignatePrimary] = useState(false);
  const [settingsLocked, setSettingsLocked] = useState(false);
  const [foundChats, setFoundChats] = useState<Array<{id:string;title:string;type:string}>>([]);
  const [publishPublicUrl, setPublishPublicUrl] = useState('');
  const [publishSignatureText, setPublishSignatureText] = useState('بانک رسانه | آرشیو تخصصی برنامه‌های تلویزیونی');
  const [publishSignatureLinkLabel, setPublishSignatureLinkLabel] = useState('مشاهدهٔ بانک رسانه');
  const [signatureSettingsReady, setSignatureSettingsReady] = useState(false);
  const [savingSignatureSettings, setSavingSignatureSettings] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(getApiFeatureUrl('api/social-bot/config', 'api/central/v1/social-bot/config'), { headers: authHeaders(), cache: 'no-store' })
      .then((response) => response.ok ? response.json() : null)
      .then((data) => {
        if (cancelled || !data) return;
        const saved = (data.personal || []).find((item: any) => item.platform === platform);
        setChatId(saved?.chatId || '');
        setIsPrimary(!!saved?.isPrimary);
        setHasSavedConfig(!!saved);
        setCanDesignatePrimary(data.canDesignatePrimary === true);
        setSettingsLocked(data.settingsLocked === true);
        const official = Array.isArray(data.primary) ? data.primary.find((item: any) => item.platform === platform) : null;
        setOfficialChatId(official?.chatId || '');
        setHasOfficialConfig(!!official);
        setEligibleUsers(Array.isArray(data.eligibleUsers) ? data.eligibleUsers : []);
        const grants = Array.isArray(data.publisherPermissions) ? data.publisherPermissions : [];
        setPublisherIds(grants.filter((item: any) => Array.isArray(item.destinations) && item.destinations.includes('official')).map((item: any) => Number(item.userId)));
        setPersonalPublisherIds(grants.filter((item: any) => Array.isArray(item.destinations) && item.destinations.includes('personal')).map((item: any) => Number(item.userId)));
        setPermissionsReady(data.canManagePublishPermissions === true);
      }).catch(() => {});
    return () => { cancelled = true; };
  }, [platform]);

  useEffect(() => {
    if (currentUser.role !== 'manager') return;
    let cancelled = false;
    fetch(getApiFeatureUrl('api/settings/social-publishing', 'api/central/v1/settings/social-publishing'), {
      headers: authHeaders(), cache: 'no-store',
    })
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        if (cancelled || !data) return;
        setPublishPublicUrl(String(data.publicUrl || window.location.origin));
        setPublishSignatureText(String(data.signatureText || 'بانک رسانه | آرشیو تخصصی برنامه‌های تلویزیونی'));
        setPublishSignatureLinkLabel(String(data.signatureLinkLabel || 'مشاهدهٔ بانک رسانه'));
        setSignatureSettingsReady(true);
      })
      .catch(() => {
        if (!cancelled) {
          setPublishPublicUrl(window.location.origin);
          setSignatureSettingsReady(true);
        }
      });
    return () => { cancelled = true; };
  }, [currentUser.role]);

  const handleToggleSocialBotSettingsLock = async () => {
    if (!canDesignatePrimary || testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const response = await fetch(getApiFeatureUrl('api/social-bot/config', 'api/central/v1/social-bot/config'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ lockSettings: !settingsLocked }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'تغییر قفل تنظیمات ربات ناموفق بود');
      setSettingsLocked(data.settingsLocked === true);
      setTestResult({ ok: true, msg: data.settingsLocked ? 'تغییر تنظیمات ربات‌ها برای سایر حساب‌ها قفل شد؛ انتشار با تنظیمات موجود ادامه دارد.' : 'قفل تغییر تنظیمات ربات‌ها برداشته شد.' });
    } catch (error: any) {
      setTestResult({ ok: false, msg: error?.message || 'خطای شبکه در تغییر قفل تنظیمات' });
    } finally {
      setTesting(false);
    }
  };

  const handleSaveSignatureSettings = async () => {
    if (savingSignatureSettings) return;
    setSavingSignatureSettings(true);
    setTestResult(null);
    try {
      const response = await fetch(getApiFeatureUrl('api/settings/social-publishing', 'api/central/v1/settings/social-publishing'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          publicUrl: publishPublicUrl,
          signatureText: publishSignatureText,
          signatureLinkLabel: publishSignatureLinkLabel,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'ذخیره امضای انتشار ناموفق بود');
      setPublishPublicUrl(String(data.settings?.publicUrl || publishPublicUrl));
      setSignatureSettingsReady(true);
      setTestResult({ ok: true, msg: 'لینک سایت و امضای انتشار برای بله و تلگرام ذخیره شد.' });
      window.dispatchEvent(new Event('bankresaneh:social-config-updated'));
    } catch (error: any) {
      setTestResult({ ok: false, msg: error?.message || 'خطای شبکه در ذخیره امضای انتشار' });
    } finally {
      setSavingSignatureSettings(false);
    }
  };

  const handleDiscoverChats = async () => {
    if (!token || testing) return;
    setTesting(true);
    setTestResult(null);
    setFoundChats([]);
    try {
      const response = await fetch(getApiFeatureUrl('api/social-bot/discover', 'api/central/v1/social-bot/discover'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ platform, token }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'شناسایی کانال‌ها ناموفق بود');
      const channels = Array.isArray(data.chats) ? data.chats : [];
      setFoundChats(channels);
      setTestResult({ ok: channels.length > 0, msg: channels.length ? 'کانال‌های شناسایی‌شده را انتخاب کن.' : 'هنوز کانالی در پیام‌های دریافتی ربات پیدا نشد. یک پیام تازه در کانال بفرست و دوباره تلاش کن.' });
    } catch (error: any) {
      setTestResult({ ok: false, msg: error?.message || 'خطای شبکه در شناسایی کانال' });
    } finally {
      setTesting(false);
    }
  };

  const handleSavePublishers = async () => {
    if (!permissionsReady || !canDesignatePrimary) return;
    setTesting(true);
    try {
      const permissions = eligibleUsers.map((person) => ({
        userId: Number(person.id),
        destinations: [
          ...(personalPublisherIds.includes(Number(person.id)) ? ['personal'] : []),
          ...(publisherIds.includes(Number(person.id)) ? ['official'] : []),
        ],
      }));
      const response = await fetch(getApiFeatureUrl('api/social-bot/permissions', 'api/central/v1/social-bot/permissions'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ permissions }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'ذخیره مجوزهای انتشار ناموفق بود');
      setTestResult({ ok: true, msg: 'مجوزهای انتشار شخصی و رسمی کاربران ذخیره شد.' });
      window.dispatchEvent(new Event('bankresaneh:social-config-updated'));
    } catch (error: any) {
      setTestResult({ ok: false, msg: error?.message || 'خطای شبکه' });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if ((!token && !hasSavedConfig) || !chatId || testing || (settingsLocked && !canDesignatePrimary)) return;
    setTesting(true);
    setTestResult(null);
    try {
      const response = await fetch(getApiFeatureUrl('api/social-bot/config', 'api/central/v1/social-bot/config'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ platform, token, chatId, isPrimary: false, destination: 'personal' }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'ذخیره تنظیمات ناموفق بود');
      setToken('');
      setHasSavedConfig(true);
      setTestResult({ ok: true, msg: 'ربات بررسی و به‌صورت رمزگذاری‌شده روی سرور ذخیره شد.' });
      window.dispatchEvent(new Event('bankresaneh:social-config-updated'));
      onSaved();
    } catch (error: any) {
      setTestResult({ ok: false, msg: error?.message || 'خطای شبکه' });
    } finally {
      setTesting(false);
    }
  };

  const handleSaveOfficial = async () => {
    if (!canDesignatePrimary || (!officialToken.trim() && !hasSavedConfig) || !officialChatId.trim() || testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const response = await fetch(getApiFeatureUrl('api/social-bot/config', 'api/central/v1/social-bot/config'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ platform, token: officialToken.trim(), chatId: officialChatId.trim(), destination: 'official' }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'ذخیره ربات رسمی سازمان ناموفق بود');
      setOfficialToken('');
      setOfficialChatId(String(data.chatId || officialChatId));
      setHasOfficialConfig(true);
      setTestResult({ ok: true, msg: officialToken.trim() ? 'توکن ربات رسمی سازمان بررسی و ذخیره شد.' : 'توکن ذخیره‌شدهٔ شخصی همین حساب با رمزگذاری مستقل برای مقصد رسمی نیز فعال شد.' });
      window.dispatchEvent(new Event('bankresaneh:social-config-updated'));
      onSaved();
    } catch (error: any) {
      setTestResult({ ok: false, msg: error?.message || 'خطای شبکه در ذخیره ربات رسمی سازمان' });
    } finally {
      setTesting(false);
    }
  };

  const handleClear = async () => {
    if (settingsLocked && !canDesignatePrimary) return;
    setTesting(true);
    try {
      const response = await fetch(getApiFeatureUrl('api/social-bot/config?platform=' + platform, 'api/central/v1/social-bot/config?platform=' + platform), { method: 'DELETE', headers: authHeaders() });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'حذف تنظیمات ناموفق بود');
      setToken('');
      setChatId('');
      setIsPrimary(false);
      setHasSavedConfig(false);
      window.dispatchEvent(new Event('bankresaneh:social-config-updated'));
      setTestResult({ ok: true, msg: 'تنظیمات ربات حذف شد.' });
    } catch (error: any) {
      setTestResult({ ok: false, msg: error?.message || 'خطای شبکه' });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-content animate-modal-enter" style={{ maxWidth: '540px' }} onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="p-5 flex items-center justify-between" style={{ borderBottom: '1px solid rgba(13, 124, 74,0.1)' }}>
          <h2 className="text-xl font-bold" style={{ color: '#f0fdf4' }}>⚙ تنظیمات ربات انتشار</h2>
          <button onClick={onClose} className="p-2 rounded-lg" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="p-6 space-y-5">
          {/* Intro help */}
          <div className="p-3 rounded-xl text-sm" style={{ background: 'rgba(13, 124, 74,0.06)', border: '1px solid rgba(13, 124, 74,0.15)', color: '#99f6e4' }}>
            برای انتشار در کانال، یک ربات بسازید و آن را با مجوز ارسال پیام به کانال اضافه کنید:
            <ul className="mt-2 space-y-1 text-xs" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
              <li>• تلگرام: ربات <code style={{ direction: 'ltr' }}>@BotFather</code> → /newbot</li>
              <li>• بله: از سازندهٔ ربات بله، ربات جدید بسازید و توکن را دریافت کنید</li>
              <li>• سپس ربات را در کانال ادمین کنید و مجوز ارسال پیام بدهید</li>
            </ul>
          </div>

          {/* Platform picker */}
          <div>
            <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>پلتفرم</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={() => setPlatform('telegram')}
                className="p-3 rounded-xl text-center transition-all"
                style={platform === 'telegram' ? { background: '#0088cc', color: 'white', border: '2px solid #0088cc' } : { background: '#0088cc15', color: '#0088cc', border: '1px solid #0088cc30' }}
              >
                <div className="text-2xl mb-1">✈</div>
                <div className="text-sm font-bold">تلگرام</div>
              </button>
              <button
                onClick={() => setPlatform('bale')}
                className="p-3 rounded-xl text-center transition-all"
                style={platform === 'bale' ? { background: '#ffaa00', color: 'white', border: '2px solid #ffaa00' } : { background: '#ffaa0015', color: '#ffaa00', border: '1px solid #ffaa0030' }}
              >
                <div className="text-2xl mb-1">💬</div>
                <div className="text-sm font-bold">بله</div>
              </button>
            </div>
          </div>

          {/* Bot token */}
          {currentUser.isSuperAdmin !== true && (
            <div className="rounded-lg px-3 py-2 text-xs" style={{ background: 'rgba(13,124,74,0.12)', color: '#a7f3d0' }}>
              این بخش فقط برای ربات و کانال شخصی خود شماست. توکن مالک یا ربات رسمی سازمان از شما درخواست نمی‌شود و برایتان نمایش داده نخواهد شد. اگر مجوز انتشار شخصی دارید، توکن ربات خودتان را وارد کنید.
            </div>
          )}
          <div>
            <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>توکن ربات شخصی شما</label>
            <div className="flex gap-2">
              <input
                type={showToken ? 'text' : 'password'}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                disabled={settingsLocked && !canDesignatePrimary}
                placeholder={hasSavedConfig ? "برای استفاده از توکن ذخیره‌شده خالی بگذارید" : "123456789:ABCdefGhIjKlMnOpQrStUvWxYz"}
                dir="ltr"
                style={{
                  flex: 1,
                  padding: '10px 14px',
                  borderRadius: '12px',
                  border: '1px solid rgba(13, 124, 74,0.15)',
                  background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
                  color: '#f0fdf4',
                  fontFamily: 'monospace',
                  outline: 'none',
                  textAlign: 'left',
                }}
              />
              <button
                onClick={() => setShowToken(!showToken)}
                className="px-3 rounded-xl text-sm font-medium"
                style={{ background: 'rgba(107, 143, 122,0.15)', color: 'rgba(255, 255, 255, 0.9)', border: '1px solid rgba(107, 143, 122,0.3)' }}
              >
                {showToken ? '🙈 پنهان' : '👁 نمایش'}
              </button>
            </div>
          </div>

          {/* Chat ID */}
          <div>
            <label className="text-sm font-bold mb-2 block" style={{ color: '#f0fdf4' }}>شناسهٔ مقصد (Chat ID)</label>
            <input
              type="text"
              value={chatId}
              onChange={(e) => setChatId(e.target.value)}
              disabled={settingsLocked && !canDesignatePrimary}
              placeholder="@channelusername یا -1001234567890"
              dir="ltr"
              style={{
                width: '100%',
                padding: '10px 14px',
                borderRadius: '12px',
                border: '1px solid rgba(13, 124, 74,0.15)',
                background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
                color: '#f0fdf4',
                fontFamily: 'monospace',
                outline: 'none',
                textAlign: 'left',
              }}
            />
            <p className="text-xs mt-1" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
              برای کانال خصوصی هم نیازی به یوزرنیم نیست؛ با دکمهٔ شناسایی، Chat ID کانال‌هایی که ربات از آن‌ها به‌روزرسانی دریافت کرده پیدا می‌شود.
            </p>
            <button type="button" onClick={handleDiscoverChats} disabled={!token || testing || (settingsLocked && !canDesignatePrimary)} className="w-full mt-3 rounded-xl px-4 py-3 text-sm font-bold" style={{ background: 'rgba(13,124,74,0.2)', color: '#a7f3d0', border: '1px solid rgba(13,124,74,0.35)', opacity: !token || testing ? 0.55 : 1 }}>
              {testing ? 'در حال بررسی…' : '⌕ شناسایی کانال‌های متصل به ربات'}
            </button>
            {foundChats.length > 0 && (
              <div className="mt-3 space-y-2">
                <div className="text-xs font-bold" style={{ color: '#f0fdf4' }}>کانال‌های شناسایی‌شده</div>
                {foundChats.map((chat) => (
                  <button key={chat.id} type="button" onClick={() => setChatId(chat.id)} className="w-full flex items-center justify-between gap-3 rounded-xl px-3 py-3 text-right" style={{ background: chatId === chat.id ? 'rgba(13,124,74,0.28)' : 'rgba(255,255,255,0.06)', border: chatId === chat.id ? '1px solid #34d399' : '1px solid rgba(255,255,255,0.12)', color: '#f0fdf4' }}>
                    <span className="min-w-0"><span className="block text-sm font-bold truncate">{chat.title}</span><span className="block text-xs opacity-70" dir="ltr">{chat.id}</span></span>
                    <span className="text-xs flex-shrink-0">{chatId === chat.id ? '✓ انتخاب شد' : 'انتخاب'}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {settingsLocked && !canDesignatePrimary && (
            <div className="rounded-xl px-3 py-3 text-xs" style={{ background: 'rgba(245,158,11,0.12)', border: '1px solid rgba(245,158,11,0.35)', color: '#fde68a' }}>
              مدیر تغییر تنظیمات ربات‌ها را قفل کرده است. انتشار با ربات و مقصد ذخیره‌شده همچنان فعال می‌ماند.
            </div>
          )}
          {canDesignatePrimary && (
            <section className="rounded-xl p-3 space-y-3" style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(13,124,74,0.25)' }}>
              <div>
                <div className="text-sm font-bold" style={{ color: '#f0fdf4' }}>قفل تغییر تنظیمات ربات‌ها</div>
                <p className="text-xs mt-1" style={{ color: 'rgba(244,255,255,0.65)' }}>با فعال‌کردن این کلید، حساب‌های دیگر نمی‌توانند توکن یا شناسهٔ مقصد ربات‌های خود را تغییر یا حذف کنند؛ انتشار با تنظیمات ذخیره‌شده متوقف نمی‌شود.</p>
              </div>
              <button type="button" onClick={handleToggleSocialBotSettingsLock} disabled={testing} className="w-full rounded-lg px-3 py-2 text-xs font-bold" style={{ background: settingsLocked ? 'rgba(239,68,68,0.16)' : 'rgba(16,185,129,0.16)', color: settingsLocked ? '#fecaca' : '#a7f3d0', border: settingsLocked ? '1px solid rgba(239,68,68,0.4)' : '1px solid rgba(16,185,129,0.4)' }}>
                {settingsLocked ? '🔒 قفل فعال است — برای بازکردن کلیک کن' : '🔓 قفل تغییر تنظیمات خاموش است — فعال‌سازی'}
              </button>
            </section>
          )}
          {canDesignatePrimary && (
            <section className="rounded-xl p-3 space-y-3" style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(13,124,74,0.25)' }}>
              <div>
                <div className="text-sm font-bold" style={{ color: '#f0fdf4' }}>ربات مستقل کانال رسمی سازمان</div>
                <p className="text-xs mt-1" style={{ color: 'rgba(244,255,255,0.65)' }}>کانال رسمی فقط با اقدام دستی مدیر ثبت می‌شود. می‌توانی توکن جدا وارد کنی یا اگر ربات شخصی همین حساب ذخیره شده، فیلد توکن را خالی بگذاری تا همان توکن به‌صورت رمزگذاری‌شده برای مقصد رسمی هم استفاده شود.</p>
                {hasOfficialConfig && <div className="text-xs mt-2" style={{ color: '#6ee7b7' }}>ربات رسمی برای این پلتفرم ثبت شده است: <span dir="ltr">{officialChatId}</span></div>}
              </div>
              <label className="block text-xs font-bold" style={{ color: '#f0fdf4' }}>
                توکن ربات رسمی سازمان
                <input type="password" value={officialToken} onChange={(e) => setOfficialToken(e.target.value)} placeholder={hasSavedConfig ? "خالی بگذار تا از توکن ربات شخصی همین حساب استفاده شود" : "توکن ربات رسمی را وارد کنید"} dir="ltr" className="mt-1 w-full rounded-lg px-3 py-2 font-normal" style={{ background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.16)', color: '#f0fdf4', outline: 'none' }} />
              </label>
              <label className="block text-xs font-bold" style={{ color: '#f0fdf4' }}>
                شناسه کانال رسمی سازمان
                <input type="text" value={officialChatId} onChange={(e) => setOfficialChatId(e.target.value)} placeholder="@official_channel یا -100..." dir="ltr" className="mt-1 w-full rounded-lg px-3 py-2 font-normal" style={{ background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.16)', color: '#f0fdf4', outline: 'none' }} />
              </label>
              <button type="button" onClick={handleSaveOfficial} disabled={testing || (!officialToken.trim() && !hasSavedConfig) || !officialChatId.trim()} className="w-full rounded-lg px-3 py-2 text-xs font-bold" style={{ background: 'rgba(13,124,74,0.24)', color: '#6ee7b7', border: '1px solid rgba(13,124,74,0.4)', opacity: testing || (!officialToken.trim() && !hasSavedConfig) || !officialChatId.trim() ? 0.55 : 1 }}>
                {testing ? 'در حال بررسی و ذخیره…' : officialToken.trim() ? 'ذخیره توکن کانال رسمی سازمان' : 'فعال‌سازی کانال رسمی با توکن شخصی ذخیره‌شده'}
              </button>
            </section>
          )}
          {canDesignatePrimary && (
            <>
              <div className="text-xs" style={{ color: 'rgba(244,255,255,0.65)' }}>ربات رسمی در بخش مستقل بالا ذخیره می‌شود و دیگر به توکن شخصی مالک وابسته نیست.</div>
              <div className="rounded-xl p-3 space-y-3" style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(13,124,74,0.2)' }}>
                <div>
                  <div className="text-sm font-bold" style={{ color: '#f0fdf4' }}>مدیریت مجوز انتشار کاربران</div>
                  <p className="text-xs mt-1" style={{ color: 'rgba(244,255,255,0.65)' }}>برای هر حساب، اجازهٔ انتشار در کانال شخصی و کانال رسمی سازمان مستقل است. برداشتن تیک، مجوز را لغو می‌کند.</p>
                </div>
                {eligibleUsers.length === 0 ? (
                  <div className="text-xs" style={{ color: 'rgba(244,255,255,0.65)' }}>کاربر فعال دیگری برای تعیین دسترسی وجود ندارد.</div>
                ) : eligibleUsers.map((person) => (
                  <div key={person.id} className="rounded-lg p-2 space-y-2" style={{ background: 'rgba(255,255,255,0.035)' }}>
                    <div className="text-xs font-bold" style={{ color: '#f0fdf4' }}>
                      {person.name || person.username} (@{person.username}) · {person.role === 'viewer' ? 'بیننده' : person.role === 'admin' ? 'ادمین' : person.role === 'manager' ? 'مدیر' : 'کاربر'}
                    </div>
                    <div className="flex flex-wrap gap-x-4 gap-y-2">
                      <label className="flex items-center gap-2 text-xs" style={{ color: '#f0fdf4' }}>
                        <input type="checkbox" checked={personalPublisherIds.includes(Number(person.id))} onChange={(e) => setPersonalPublisherIds((current) => e.target.checked ? [...current, Number(person.id)] : current.filter((id) => id !== Number(person.id)))} />
                        انتشار در کانال شخصی
                      </label>
                      <label className="flex items-center gap-2 text-xs" style={{ color: '#f0fdf4' }}>
                        <input type="checkbox" checked={publisherIds.includes(Number(person.id))} onChange={(e) => setPublisherIds((current) => e.target.checked ? [...current, Number(person.id)] : current.filter((id) => id !== Number(person.id)))} />
                        انتشار در کانال رسمی سازمان
                      </label>
                    </div>
                  </div>
                ))}
                <button type="button" onClick={handleSavePublishers} disabled={testing || !permissionsReady} className="w-full rounded-lg px-3 py-2 text-xs font-bold" style={{ background: 'rgba(13,124,74,0.18)', color: '#54D9C0', border: '1px solid rgba(13,124,74,0.3)' }}>
                  ذخیره مجوزهای انتشار
                </button>
              </div>
              <div className="rounded-xl p-3 space-y-3" style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(13,124,74,0.2)' }}>
                <div>
                  <div className="text-sm font-bold" style={{ color: '#f0fdf4' }}>لینک و امضای انتهای پست</div>
                  <p className="text-xs mt-1" style={{ color: 'rgba(244,255,255,0.65)' }}>
                    این امضا در انتهای متن انتشار عکس، ویدئو و پیام متنی بله و تلگرام قرار می‌گیرد. بعد از خرید دامنه، فقط همین نشانی را تغییر بده.
                  </p>
                </div>
                <label className="block text-xs font-bold" style={{ color: '#f0fdf4' }}>
                  نشانی اصلی سایت (HTTPS)
                  <input
                    type="url"
                    value={publishPublicUrl}
                    onChange={(e) => setPublishPublicUrl(e.target.value)}
                    placeholder="https://example.com"
                    dir="ltr"
                    disabled={savingSignatureSettings}
                    className="mt-1 w-full rounded-lg px-3 py-2 font-normal"
                    style={{ background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.16)', color: '#f0fdf4', outline: 'none' }}
                  />
                </label>
                <label className="block text-xs font-bold" style={{ color: '#f0fdf4' }}>
                  متن امضا
                  <input
                    type="text"
                    value={publishSignatureText}
                    onChange={(e) => setPublishSignatureText(e.target.value)}
                    maxLength={160}
                    disabled={savingSignatureSettings}
                    className="mt-1 w-full rounded-lg px-3 py-2 font-normal"
                    style={{ background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.16)', color: '#f0fdf4', outline: 'none' }}
                  />
                </label>
                <label className="block text-xs font-bold" style={{ color: '#f0fdf4' }}>
                  عنوان لینک قابل کلیک
                  <input
                    type="text"
                    value={publishSignatureLinkLabel}
                    onChange={(e) => setPublishSignatureLinkLabel(e.target.value)}
                    maxLength={80}
                    disabled={savingSignatureSettings}
                    className="mt-1 w-full rounded-lg px-3 py-2 font-normal"
                    style={{ background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.16)', color: '#f0fdf4', outline: 'none' }}
                  />
                </label>
                <div className="rounded-lg px-3 py-3 text-xs" style={{ background: 'rgba(13,124,74,0.12)', color: '#a7f3d0' }}>
                  <a href={publishPublicUrl || '#'} target="_blank" rel="noreferrer" className="inline-block underline" style={{ color: '#6ee7b7' }}>
                    {publishSignatureText} — {publishSignatureLinkLabel}
                  </a>
                </div>
                <button type="button" onClick={handleSaveSignatureSettings} disabled={savingSignatureSettings || !signatureSettingsReady} className="w-full rounded-lg px-3 py-2 text-xs font-bold" style={{ background: 'rgba(13,124,74,0.24)', color: '#6ee7b7', border: '1px solid rgba(13,124,74,0.4)', opacity: savingSignatureSettings || !signatureSettingsReady ? 0.55 : 1 }}>
                  {savingSignatureSettings ? 'در حال ذخیره…' : 'ذخیره لینک و امضای انتشار'}
                </button>
              </div>
            </>
          )}
          <div className="text-xs" style={{ color: 'rgba(244,255,255,0.65)' }}>
            توکن فقط روی سرور ذخیره می‌شود و در مرورگر نگهداری نمی‌شود. مقصد باید کانالی باشد که ربات در آن مجوز انتشار دارد.
          </div>
          {testResult && (
            <div
              className="text-sm font-medium px-3 py-2 rounded-lg"
              style={{
                background: testResult.ok ? 'rgba(13, 124, 74,0.12)' : 'rgba(220,38,38,0.1)',
                color: testResult.ok ? '#0d7c4a' : '#dc2626',
              }}
            >
              {testResult.msg}
            </div>
          )}

          {/* Save / clear */}
          <div className="flex gap-3 pt-2">
            <button
              onClick={handleSave}
              disabled={(!token && !hasSavedConfig) || !chatId || testing || (settingsLocked && !canDesignatePrimary)}
              className="btn-enter-premium flex-1"
              style={{ opacity: (token || hasSavedConfig) && chatId ? 1 : 0.5, cursor: (token || hasSavedConfig) && chatId ? 'pointer' : 'not-allowed' }}
            >
              ✓ ذخیره تنظیمات
            </button>
            {hasSavedConfig && (
              <button
                onClick={handleClear}
                disabled={testing || (settingsLocked && !canDesignatePrimary)}
                className="px-4 py-2 rounded-xl text-sm font-medium"
                style={{ background: 'rgba(220,38,38,0.12)', color: '#dc2626', border: '1px solid rgba(220,38,38,0.3)' }}
              >
                🗑 پاک کردن
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ============================================
// EXPORT PREVIEW MODAL — preview PDF/Excel before download
// ============================================
function ExportPreviewModal({ shows, format, onClose, onDownload, title, subtitle, organization, canEditReport }: {
  shows: TalkShow[];
  format: 'pdf' | 'excel';
  onClose: () => void;
  onDownload: () => void;
  title?: string;
  subtitle?: string;
  organization?: string;
  canEditReport?: boolean;
}) {
  const { t, lang } = useLang();
  useEscapeKey(onClose);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const [pdfPreviewBlob, setPdfPreviewBlob] = useState<Blob | null>(null);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState('');
  const [pdfPreviewError, setPdfPreviewError] = useState('');
  const [pdfPreviewKey, setPdfPreviewKey] = useState('');
  const pdfObjectUrlRef = useRef<string | null>(null);
  const [savedReportSettings, setSavedReportSettings] = useState<{ title?: string; subtitle?: string; organization?: string; reportText?: string } | null>(null);
  const [excelPage, setExcelPage] = useState(0);
  const [excelSheet, setExcelSheet] = useState<'archive' | 'details'>('archive');
  // Editable report fields — the admin/manager can tweak title, subtitle,
  // organization and the default report text right in the export modal, then
  // refresh the preview or save them as the new defaults.
  const [editTitle, setEditTitle] = useState('');
  const [editSubtitle, setEditSubtitle] = useState('');
  const [editOrg, setEditOrg] = useState('');
  const [editReportText, setEditReportText] = useState('');
  const [fieldsReady, setFieldsReady] = useState(format !== 'pdf');
  const [generateNonce, setGenerateNonce] = useState(0);
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [defaultsStatus, setDefaultsStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  // Report date (Jalali) — defaults to today in Tehran; the operator can pick
  // any other date for the report. Pure-JS conversion (jalali-date.ts) so the
  // value is correct on every runtime, including bundled Electron/Bun builds
  // whose fa-IR calendar data cannot be trusted.
  const [reportDate, setReportDate] = useState<JalaliDate>(() => todayJalali());
  const reportYears = useMemo(() => {
    const now = todayJalali();
    const years: number[] = [];
    for (let y = now.jy - 15; y <= now.jy + 3; y += 1) years.push(y);
    return years;
  }, []);
  const setReportDatePart = (patch: Partial<JalaliDate>) => {
    setReportDate((prev) => {
      const jy = patch.jy ?? prev.jy;
      const jm = patch.jm ?? prev.jm;
      const jd = patch.jd ?? prev.jd;
      return { jy, jm, jd: Math.min(jd, jalaliMonthLength(jy, jm)) };
    });
  };

  const fallbackTitle = t('reports.report1Title');
  const fallbackSubtitle = t('app.tagline');
  const reportTitle = editTitle || title || savedReportSettings?.title || fallbackTitle;
  const reportSubtitle = editSubtitle || subtitle || savedReportSettings?.subtitle || fallbackSubtitle;
  const reportOrganization = editOrg || organization || savedReportSettings?.organization || 'مانیتورینگ مرکز طرح و برنامه سیما';
  const previewKey = useMemo(
    () => JSON.stringify({ shows, generateNonce, fieldsReady, reportDate }),
    [shows, generateNonce, fieldsReady, reportDate],
  );
  const pdfReady = format === 'pdf' && !!pdfPreviewBlob && !!pdfPreviewUrl && pdfPreviewKey === previewKey;
  const pdfPreviewLoading = format === 'pdf' && !pdfReady && !pdfPreviewError;

  const makePdfLogoDataUrl = async (blob: Blob): Promise<string | null> => {
    if (!blob.type.startsWith('image/')) return null;
    const objectUrl = URL.createObjectURL(blob);
    try {
      const image = new window.Image();
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error('لوگوی برنامه قابل خواندن نیست'));
        image.src = objectUrl;
      });
      if (!image.naturalWidth || !image.naturalHeight) return null;
      const scale = Math.min(1, 256 / image.naturalWidth, 256 / image.naturalHeight);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext('2d');
      if (!context) return null;
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png');
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  };

  const preparePdfShows = async (sourceShows: TalkShow[], signal: AbortSignal): Promise<TalkShow[]> => {
    // PDF reports use only the programme logo and the organization logo.
    // Posters, gallery photos and archive thumbnails are deliberately excluded.
    const prepared: TalkShow[] = sourceShows.map((show) => ({
      ...show,
      programLogo: undefined,
      images: [],
      programImages: [],
      imageSource: undefined,
    }));
    const candidates = sourceShows.slice(0, 24);
    for (let offset = 0; offset < candidates.length; offset += 6) {
      const batch = candidates.slice(offset, offset + 6);
      await Promise.all(batch.map(async (show, batchIndex) => {
        const targetIndex = offset + batchIndex;
        try {
          if (typeof show.programLogo !== 'string' || !show.programLogo) return;
          const logoResponse = await fetch(show.programLogo, { signal, cache: 'no-store' });
          if (!logoResponse.ok) return;
          const logoDataUrl = await makePdfLogoDataUrl(await logoResponse.blob());
          if (logoDataUrl) prepared[targetIndex] = { ...prepared[targetIndex], programLogo: logoDataUrl };
        } catch {
          // A missing optional programme logo must not prevent the text report.
        }
      }));
      if (signal.aborted) break;
    }
    return prepared;
  };

  // Load saved report settings once on mount and initialize the editable
  // fields so the first preview matches what the user sees in the inputs.
  useEffect(() => {
    if (format !== 'pdf') return;
    let cancelled = false;
    (async () => {
      try {
        const settingsResponse = await fetch(usesCentralApi() ? getCentralApiUrl('settings/report') : '/api/settings/report', {
          headers: authHeaders(),
          cache: 'no-store',
          // Report preferences are optional. A stalled settings endpoint must
          // never block the actual PDF preview from being generated.
          signal: AbortSignal.timeout(10_000),
        });
        let saved: { title?: string; subtitle?: string; organization?: string; reportText?: string } = {};
        if (settingsResponse.ok) saved = await settingsResponse.json();
        if (cancelled) return;
        setSavedReportSettings(saved);
        setEditTitle(title || saved.title || fallbackTitle);
        setEditSubtitle(subtitle || saved.subtitle || fallbackSubtitle);
        setEditOrg(organization || saved.organization || 'مانیتورینگ مرکز طرح و برنامه سیما');
        setEditReportText(saved.reportText || '');
        setFieldsReady(true);
      } catch {
        if (cancelled) return;
        setEditTitle(title || fallbackTitle);
        setEditSubtitle(subtitle || fallbackSubtitle);
        setEditOrg(organization || 'مانیتورینگ مرکز طرح و برنامه سیما');
        setFieldsReady(true);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Keep the latest editable values in a ref so the generation effect (which
  // depends only on generateNonce) always reads the current input values.
  const editFieldsRef = useRef({ editTitle, editSubtitle, editOrg, editReportText });
  useEffect(() => { editFieldsRef.current = { editTitle, editSubtitle, editOrg, editReportText }; });

  useEffect(() => {
    if (format !== 'pdf') return;
    if (!fieldsReady) return;

    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 90_000);
    (async () => {
      try {
        const saved = savedReportSettings || {};
        const effectiveTitle = editFieldsRef.current.editTitle || saved.title || title || fallbackTitle;
        const effectiveSubtitle = editFieldsRef.current.editSubtitle || saved.subtitle || subtitle || fallbackSubtitle;
        const effectiveOrganization = editFieldsRef.current.editOrg || saved.organization || organization || 'مانیتورینگ مرکز طرح و برنامه سیما';
        const effectiveReportText = editFieldsRef.current.editReportText || saved.reportText || '';
        if (!controller.signal.aborted) {
          setPdfPreviewBlob(null);
          setPdfPreviewUrl('');
          setPdfPreviewError('');
        }
        const preparedShows = await preparePdfShows(shows, controller.signal);
        // An isolated 401 (proxy/backend hiccup) must not look like an expired
        // session; fetchWithSessionRecovery retries once after confirming the
        // login against /api/auth/me.
        const response = await fetchWithSessionRecovery('/api/export-pdf-file', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({
            shows: preparedShows,
            title: effectiveTitle,
            subtitle: effectiveSubtitle,
            organization: effectiveOrganization,
            reportText: effectiveReportText,
            reportDate,
          }),
          signal: controller.signal,
        });
        if (await confirmSessionExpiry(response)) return;
        const applyPreviewBlob = (blob: Blob) => {
          const objectUrl = URL.createObjectURL(blob);
          if (!controller.signal.aborted) {
            if (pdfObjectUrlRef.current) URL.revokeObjectURL(pdfObjectUrlRef.current);
            pdfObjectUrlRef.current = objectUrl;
            setPdfPreviewBlob(blob);
            setPdfPreviewUrl(objectUrl);
            setPdfPreviewKey(previewKey);
          } else {
            URL.revokeObjectURL(objectUrl);
          }
        };
        const fetchStaticAssetDataUrl = async (assetPath: string): Promise<string> => {
          try {
            const assetResponse = await fetch(assetPath, { signal: controller.signal, cache: 'force-cache' });
            if (!assetResponse.ok) return '';
            const assetBlob = await assetResponse.blob();
            // SPA fallbacks can return index.html with HTTP 200 for a missing
            // logo path. Never hand HTML/JSON to pdfmake as an image.
            if (!assetBlob.type.toLowerCase().startsWith('image/') || assetBlob.size < 100) return '';
            return await new Promise<string>((resolve) => {
              const reader = new FileReader();
              reader.onloadend = () => {
                const value = typeof reader.result === 'string' ? reader.result : '';
                resolve(/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(value) ? value : '');
              };
              reader.onerror = () => resolve('');
              reader.readAsDataURL(assetBlob);
            });
          } catch {
            return '';
          }
        };
        const fetchSettingsLogoDataUrl = async (): Promise<string> => {
          try {
            const logoResponse = await fetchWithSessionRecovery(usesCentralApi() ? getCentralApiUrl('settings/logo') : '/api/settings/logo', {
              headers: authHeaders(),
              cache: 'no-store',
              signal: controller.signal,
            });
            if (logoResponse.ok) {
              const logoBlob = await logoResponse.blob();
              if (logoBlob.type.toLowerCase().startsWith('image/') && logoBlob.size >= 100) {
                return await new Promise<string>((resolve) => {
                  const reader = new FileReader();
                  reader.onloadend = () => {
                    const value = typeof reader.result === 'string' ? reader.result : '';
                    resolve(/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(value) ? value : '');
                  };
                  reader.onerror = () => resolve('');
                  reader.readAsDataURL(logoBlob);
                });
              }
            }
          } catch {
            // Use the official bundled organization logo if no custom logo is saved.
          }
          const colorLogo = await fetchStaticAssetDataUrl('/client-logo.png');
          if (colorLogo) return colorLogo;
          return fetchStaticAssetDataUrl('/client-logo-white.png');
        };
        if (!response.ok) {
          if (await confirmSessionExpiry(response)) return;
          const errorInfo = await response.json().catch(() => ({}));
          if (response.status === 401) {
            throw new Error('نشست شما همچنان معتبر است، اما سرویس گزارش درخواست را نپذیرفت؛ اطلاعات ورود پاک نمی‌شود.');
          }
          // Cloudflare Workers FREE plan cannot run pdfmake server-side (the
          // Worker aborts with "exceeded resource limits"). The server answers
          // with pdfMode:'client' — generate the SAME report in the browser
          // (unlimited client CPU). Node runtimes never return this marker.
          if (errorInfo?.pdfMode === 'client' || response.headers.get('x-bankresaneh-pdf-mode') === 'client') {
            const { generateReportPdfBlob } = await import('@/lib/pdf-client');
            const [appLogoDataUrl, organizationLogoDataUrl] = await Promise.all([
              fetchStaticAssetDataUrl('/banke-rasane-logo.png'),
              fetchSettingsLogoDataUrl(),
            ]);
            if (!appLogoDataUrl || !organizationLogoDataUrl) {
              throw new Error('لوگوی بانک رسانه یا لوگوی سازمان از فایل‌های رسمی پریویو دریافت نشد؛ برای جلوگیری از PDF ناقص، ساخت گزارش متوقف شد.');
            }
            const clientBlob = await generateReportPdfBlob({
              shows: preparedShows,
              title: effectiveTitle,
              subtitle: effectiveSubtitle,
              organization: effectiveOrganization,
              reportText: effectiveReportText,
              appLogoDataUrl,
              organizationLogoDataUrl,
              reportDate,
            });
            applyPreviewBlob(clientBlob);
            return;
          }
          throw new Error(errorInfo.error || 'ساخت پیش‌نمایش PDF ناموفق بود');
        }
        const blob = await response.blob();
        if (blob.type !== 'application/pdf' || blob.size < 8) {
          throw new Error('فایل PDF معتبر برای پیش‌نمایش دریافت نشد');
        }
        applyPreviewBlob(blob);
      } catch (error) {
        if (!controller.signal.aborted || timedOut) {
          setPdfPreviewError(timedOut
            ? 'ساخت پیش‌نمایش PDF بیش از ۹۰ ثانیه طول کشید. اتصال API یا حجم تصاویر را بررسی کنید و دوباره تلاش کنید.'
            : error instanceof Error ? error.message : 'ساخت پیش‌نمایش PDF ناموفق بود');
        }
      } finally {
        window.clearTimeout(timeoutId);
      }
    })();

    return () => {
      window.clearTimeout(timeoutId);
      controller.abort();
    };
  }, [format, shows, generateNonce, fieldsReady, previewKey]);

  // Save the current editable values as the new report defaults.
  const handleSaveDefaults = async () => {
    setSavingDefaults(true);
    setDefaultsStatus(null);
    try {
      const res = await fetch(usesCentralApi() ? getCentralApiUrl('settings/report') : '/api/settings/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          title: editTitle,
          subtitle: editSubtitle,
          organization: editOrg,
          reportText: editReportText,
        }),
      });
      if (!res.ok) throw new Error('ذخیره ناموفق بود');
      setDefaultsStatus({ ok: true, msg: 'تنظیمات پیش‌فرض گزارش ذخیره شد' });
    } catch {
      setDefaultsStatus({ ok: false, msg: 'ذخیرهٔ تنظیمات پیش‌فرض ناموفق بود' });
    } finally {
      setSavingDefaults(false);
      window.setTimeout(() => setDefaultsStatus(null), 3000);
    }
  };

  useEffect(() => () => {
    if (pdfObjectUrlRef.current) URL.revokeObjectURL(pdfObjectUrlRef.current);
  }, []);

  // The overview sheet is intentionally limited to essential fields so it stays readable
  // on screen and when printed. All remaining fields are preserved in the detail sheet.
  const excelHeaders = [
    'اسم برنامه', 'دسته‌بندی', 'دربارهٔ برنامه', 'ظرفیت بهره‌برداری', 'خلاصهٔ دکور',
  ];
  const excelRows = shows.map((s) => [
    s.name || '',
    cleanReportCategory(s.category || ''),
    normalizePersianDisplay(s.descriptionFa || ''),
    normalizePersianDisplay(s.operationalCapacity || ''),
    normalizePersianDisplay(s.summary || ''),
  ]);
  const excelPageSize = 20;
  const excelPageCount = Math.max(1, Math.ceil(excelRows.length / excelPageSize));
  const visibleExcelRows = excelRows.slice(excelPage * excelPageSize, (excelPage + 1) * excelPageSize);
  const excelColumnName = (number: number) => {
    let value = number;
    let name = '';
    while (value > 0) {
      const remainder = (value - 1) % 26;
      name = String.fromCharCode(65 + remainder) + name;
      value = Math.floor((value - 1) / 26);
    }
    return name;
  };
  const excelPreviewWidths = [180, 130, 360, 190, 300];
  const excelPreviewColumnLetters = excelHeaders.map((_, index) => excelColumnName(index + 1));
  const renderExcelLinks = (rawValue: string) => {
    const parts = rawValue.split(/\s*\|\s*/).filter(Boolean);
    if (!parts.length) return '—';
    if (parts.every((part) => /^https?:\/\//i.test(part))) {
      return <div className="flex flex-col gap-1">{parts.map((url, linkIndex) => (
        <a key={linkIndex} href={url} target="_blank" rel="noreferrer" style={{ color: '#0563C1', textDecoration: 'underline', wordBreak: 'break-all' }}>{url}</a>
      ))}</div>;
    }
    return rawValue;
  };

  const handleDownload = async () => {
    setDownloading(true);
    setDownloadError('');
    try {
      if (format === 'pdf') {
        if (!pdfReady || !pdfPreviewBlob) throw new Error('پیش‌نمایش واقعی PDF هنوز برای همین انتخاب آماده نشده است');
        const url = URL.createObjectURL(pdfPreviewBlob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'bankresaneh-report-' + Date.now() + '.pdf';
        anchor.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else {
        const ExcelJS = await import('exceljs');
        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'بانک رسانه';
        workbook.subject = 'آرشیو تخصصی برنامه‌های تلویزیونی';
        workbook.title = 'گزارش کامل آرشیو بانک رسانه';
        workbook.created = new Date();
        const sheet = workbook.addWorksheet('آرشیو برنامه‌ها', {
          views: [{ state: 'frozen', ySplit: 5, rightToLeft: true }],
        });
        sheet.columns = excelHeaders.map((header, index) => ({
          key: 'column' + index,
          width: [30, 24, 64, 32, 54][index] || 18,
        }));
        // The workbook contains exactly five requested data columns.
        // Keep the masthead entirely inside A:E so no logo is anchored off-sheet.
        sheet.getColumn(1).width = 18;
        sheet.getColumn(5).width = 30;
        // Load official logos as optional assets. Missing or invalid logos
        // must never prevent the report itself from being exported.
        let appLogoId: number | null = null;
        let orgLogoId: number | null = null;
        try {
          const [appLogoResponse, orgLogoResponse] = await Promise.all([
            fetch('/banke-rasane-logo.png', { cache: 'no-store' }),
            fetch(CLIENT_BRANDING.logoColorPath, { cache: 'no-store' }),
          ]);
          if (!appLogoResponse.ok || !orgLogoResponse.ok) throw new Error('Official logo request failed');
          const readLogoDataUrl = async (response: Response): Promise<string> => {
            const blob = await response.blob();
            if (!blob.type.toLowerCase().startsWith('image/') || blob.size < 100) throw new Error('Invalid official logo asset');
            return await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Logo read failed'));
              reader.onerror = () => reject(new Error('Logo read failed'));
              reader.readAsDataURL(blob);
            });
          };
          const [appLogoBase64, orgLogoBase64] = await Promise.all([
            readLogoDataUrl(appLogoResponse), readLogoDataUrl(orgLogoResponse),
          ]);
          appLogoId = workbook.addImage({ base64: appLogoBase64, extension: 'png' });
          orgLogoId = workbook.addImage({ base64: orgLogoBase64, extension: 'png' });
        } catch (logoLoadError) {
          console.warn('[excel-export] official logos unavailable; continue without logos:', logoLoadError);
        }
        // A is reserved for the app logo; B:D hold the title; E holds the organization logo.
        sheet.mergeCells('A1:A3');
        sheet.mergeCells('B1:D1');
        sheet.mergeCells('B2:D2');
        sheet.mergeCells('B3:D3');
        sheet.mergeCells('E1:E3');
        sheet.getCell('C1').value = 'بانک رسانه';
        sheet.getCell('C1').font = { name: 'Vazirmatn', bold: true, size: 20, color: { argb: 'FF075B3B' } };
        sheet.getCell('C1').alignment = { horizontal: 'center', vertical: 'middle' };
        sheet.getCell('C2').value = 'آرشیو تخصصی برنامه‌های تلویزیونی';
        sheet.getCell('C2').font = { name: 'Vazirmatn', size: 12, color: { argb: 'FF476456' } };
        sheet.getCell('C2').alignment = { horizontal: 'center', vertical: 'middle' };
        sheet.getCell('C3').value = 'گزارش تهیه‌شده در ' + new Date().toLocaleDateString('fa-IR') + '  |  تعداد برنامه‌ها: ' + shows.length.toLocaleString('fa-IR');
        sheet.getCell('C3').font = { name: 'Vazirmatn', size: 10, color: { argb: 'FF64748B' } };
        sheet.getCell('C3').alignment = { horizontal: 'center', vertical: 'middle' };
        // Reserve a stable masthead before adding any images. Drawings are
        // attached only after all rows/cells are finalized below.
        sheet.getRow(1).height = 30;
        sheet.getRow(2).height = 25;
        sheet.getRow(3).height = 25;
        sheet.getRow(4).height = 10;
        sheet.addRow(excelHeaders);
        sheet.addRows(excelRows);
        // The overview intentionally contains no raw long URLs; clickable links are kept in the detail sheet.
        [].forEach((columnIndex) => {
          excelRows.forEach((row, rowIndex) => {
            const value = String(row[columnIndex] || '');
            if (/^https?:\/\//i.test(value)) {
              const cell = sheet.getRow(rowIndex + 6).getCell(columnIndex + 1);
              cell.value = { text: value, hyperlink: value, tooltip: value } as any;
              cell.font = { ...(cell.font || {}), color: { argb: 'FF0563C1' }, underline: true };
            }
          });
        });
        sheet.autoFilter = { from: 'A5', to: excelColumnName(excelHeaders.length) + Math.max(5, excelRows.length + 5) };
        sheet.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9, margins: { left: 0.25, right: 0.25, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 } };
        const headerRow = sheet.getRow(5);
        headerRow.height = 38;
        headerRow.eachCell((cell) => {
          cell.font = { name: 'Vazirmatn', bold: true, color: { argb: 'FFFFFFFF' }, size: 12 };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF075B3B' } };
          cell.alignment = { horizontal: 'right', vertical: 'middle', wrapText: true };
          cell.border = { bottom: { style: 'medium', color: { argb: 'FF10B981' } } };
        });
        sheet.eachRow((row, rowNumber) => {
          if (rowNumber <= 5) return;
          const longestCellLength = Math.max(...excelHeaders.map((_, index) => String(row.getCell(index + 1).value ?? '').length));
          row.height = Math.min(240, Math.max(42, Math.ceil(longestCellLength / 58) * 18 + 16));
          row.eachCell((cell) => {
            cell.font = { name: 'Vazirmatn', size: 12, color: { argb: 'FF172B22' } };
            cell.alignment = { horizontal: 'right', vertical: 'top', wrapText: true };
            cell.border = { bottom: { style: 'hair', color: { argb: 'FFE2E8F0' } } };
          });
        });
        // Add a second, readable sheet with every field shown vertically.
        // This keeps long Persian descriptions intact without forcing the overview
        // sheet to use extremely tall rows or unreadably narrow columns.
        const detailSheet = workbook.addWorksheet('جزئیات کامل برنامه‌ها', {
          views: [{ state: 'frozen', ySplit: 5, rightToLeft: true }],
        });
        detailSheet.columns = [
          { width: 18 }, { width: 18 }, { width: 27 }, { width: 27 },
        ];
        detailSheet.mergeCells('A1:B3');
        detailSheet.mergeCells('C1:D1');
        detailSheet.mergeCells('C2:D2');
        detailSheet.mergeCells('C3:D3');
        detailSheet.getCell('C1').value = 'بانک رسانه';
        detailSheet.getCell('C1').font = { name: 'Vazirmatn', bold: true, size: 20, color: { argb: 'FF075B3B' } };
        detailSheet.getCell('C1').alignment = { horizontal: 'center', vertical: 'middle' };
        detailSheet.getCell('C2').value = 'جزئیات کامل آرشیو برنامه‌های تلویزیونی';
        detailSheet.getCell('C2').font = { name: 'Vazirmatn', size: 12, color: { argb: 'FF476456' } };
        detailSheet.getCell('C2').alignment = { horizontal: 'center', vertical: 'middle' };
        detailSheet.getCell('C3').value = 'تعداد برنامه‌ها: ' + shows.length.toLocaleString('fa-IR');
        detailSheet.getCell('C3').font = { name: 'Vazirmatn', size: 10, color: { argb: 'FF64748B' } };
        detailSheet.getCell('C3').alignment = { horizontal: 'center', vertical: 'middle' };
        detailSheet.getRow(1).height = 30;
        detailSheet.getRow(2).height = 25;
        detailSheet.getRow(3).height = 25;
        detailSheet.getRow(4).height = 10;
        detailSheet.addRow(['عنوان بخش', '', 'اطلاعات کامل', '']);
        detailSheet.mergeCells('A5:B5');
        detailSheet.mergeCells('C5:D5');
        [['A5', 'عنوان بخش'], ['C5', 'اطلاعات کامل']].forEach(([cell, value]) => {
          detailSheet.getCell(cell).value = value;
        });
        // One field per row, with the value spanning the full readable width.
        // Excel's row-height limit is respected while preserving all source text.
        shows.forEach((show, showIndex) => {
          const sectionRow = detailSheet.addRow([show.name || '', 'شماره ' + String(show.num ?? ''), '', '']);
          const sectionNumber = sectionRow.number;
          detailSheet.mergeCells(sectionNumber, 1, sectionNumber, 4);
          detailSheet.getCell(sectionNumber, 1).value = (showIndex + 1).toLocaleString('fa-IR') + ' ـ ' + (show.name || 'بدون نام');
          detailSheet.getRow(sectionNumber).height = 28;
          detailSheet.getCell(sectionNumber, 1).font = { name: 'Vazirmatn', bold: true, size: 12, color: { argb: 'FFFFFFFF' } };
          detailSheet.getCell(sectionNumber, 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF075B3B' } };
          detailSheet.getCell(sectionNumber, 1).alignment = { horizontal: 'right', vertical: 'middle' };
          const detailFields: Array<[string, string]> = [
            ['اسم برنامه', show.name || ''],
            ['دسته‌بندی', cleanReportCategory(show.category || '')],
            ['کشور', show.country || ''],
            ['فرمت برنامه', normalizePersianDisplay(show.format || '')],
            ['منبع', show.source || ''],
            ['اندازه', show.size || ''],
            ['تماشاگر', show.viewers || ''],
            ['سبک', show.style || ''],
            ['جلوه‌ها', show.effects || ''],
            ['چیدمان', show.layout || ''],
            ['عناصر', show.elements || ''],
            ['رنگ‌ها', show.colors || ''],
            ['نورپردازی', show.lighting || ''],
            ['ظرفیت بهره‌برداری', normalizePersianDisplay(show.operationalCapacity || '')],
            ['خلاصه محتوایی برنامه', normalizePersianDisplay(show.summary || '')],
            ['خلاصه دکور', normalizePersianDisplay(show.decorSummary || '')],
            ['دربارهٔ برنامه', normalizePersianDisplay(show.descriptionFa || '')],
            ['برچسب‌ها', (show.tags || []).join('، ')],
            ['لینک یوتیوب', show.youtube || ''],
            ['IMDb', show.imdb || ''],
            ['ویکی‌پدیا', show.wikipedia || ''],
            ['متن انتشار', show.socialPost || ''],
            ['ویدئوها', (show.videos || []).join(' | ')],
            ['فیلم', show.isFilm ? 'بله' : 'خیر'],
            ['در ژانر دکور', show.decorIncluded === undefined ? 'نامشخص' : show.decorIncluded ? 'بله' : 'خیر'],
          ];
          detailFields.forEach(([label, rawValue]) => {
            const value = String(rawValue || '');
            const splitValues = value.split(/\s*\|\s*/).filter(Boolean);
            const valuesToWrite = splitValues.length > 1 && splitValues.every((part) => /^https?:\/\//i.test(part)) ? splitValues : [value];
            valuesToWrite.forEach((displayValue) => {
              const row = detailSheet.addRow([label, displayValue]);
              const rowNumber = row.number;
              detailSheet.mergeCells(rowNumber, 1, rowNumber, 2);
              detailSheet.mergeCells(rowNumber, 3, rowNumber, 4);
              detailSheet.getCell(rowNumber, 1).value = label;
              detailSheet.getCell(rowNumber, 3).value = displayValue;
              const estimatedLines = Math.max(1, Math.ceil(displayValue.length / 72));
              detailSheet.getRow(rowNumber).height = Math.min(300, Math.max(28, estimatedLines * 20 + 10));
              detailSheet.getCell(rowNumber, 1).font = { name: 'Vazirmatn', bold: true, size: 12, color: { argb: 'FF075B3B' } };
              detailSheet.getCell(rowNumber, 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F5F2' } };
              detailSheet.getCell(rowNumber, 3).font = { name: 'Vazirmatn', size: 12, color: { argb: 'FF172B22' } };
              detailSheet.getCell(rowNumber, 1).alignment = { horizontal: 'right', vertical: 'top', wrapText: true };
              detailSheet.getCell(rowNumber, 3).alignment = { horizontal: 'right', vertical: 'top', wrapText: true };
              detailSheet.getCell(rowNumber, 1).border = { bottom: { style: 'hair', color: { argb: 'FFE2E8F0' } } };
              detailSheet.getCell(rowNumber, 3).border = { bottom: { style: 'hair', color: { argb: 'FFE2E8F0' } } };
              if (/^https?:\/\//i.test(displayValue)) {
                detailSheet.getCell(rowNumber, 3).value = { text: displayValue, hyperlink: displayValue, tooltip: displayValue } as any;
                detailSheet.getCell(rowNumber, 3).font = { name: 'Vazirmatn', size: 12, color: { argb: 'FF0563C1' }, underline: true };
              }
            });
          });
          detailSheet.addRow([]);
        });
        detailSheet.pageSetup = { orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9, margins: { left: 0.35, right: 0.35, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 } };
        detailSheet.pageSetup.printArea = 'A1:D' + detailSheet.rowCount;
        if (appLogoId !== null && orgLogoId !== null) {
          detailSheet.addImage(appLogoId, { tl: { col: 0, row: 0 }, ext: { width: 112, height: 80 } });
          detailSheet.addImage(orgLogoId, { tl: { col: 2, row: 0 }, ext: { width: 112, height: 80 } });
        }
        // Logos are best-effort only. The archive report must remain downloadable
        // even if an official logo asset or ExcelJS drawing relationship fails.
        let buffer: any;
        try {
          if (appLogoId !== null && orgLogoId !== null) {
            sheet.addImage(appLogoId, { tl: { col: 0, row: 0 }, ext: { width: 96, height: 72 } });
            sheet.addImage(orgLogoId, { tl: { col: 4, row: 0 }, ext: { width: 96, height: 72 } });
            buffer = await workbook.xlsx.writeBuffer();
            const verificationWorkbook = new ExcelJS.Workbook();
            await verificationWorkbook.xlsx.load(buffer);
            const verificationSheet = verificationWorkbook.getWorksheet('آرشیو برنامه‌ها');
            const logosEmbedded = !!verificationSheet && verificationSheet.getImages().length === 2;
            if (!logosEmbedded) throw new Error('Logo verification failed');
          }
        } catch (logoError) {
          console.warn('[excel-export] exporting without logos:', logoError);
          try {
            sheet.getImages().forEach((drawing: any) => (sheet as any).removeImage(drawing.imageId));
          } catch { /* no drawing objects remain to remove */ }
          buffer = undefined;
        }
        if (!buffer) {
          buffer = await workbook.xlsx.writeBuffer();
          setDownloadError('گزارش اکسل بدون لوگو ساخته شد؛ دانلود گزارش متوقف نشد.');
        }
        const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'bankresaneh-' + Date.now() + '.xlsx';
        anchor.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      onDownload();
    } catch (error) {
      setDownloadError(error instanceof Error ? error.message : 'ساخت فایل گزارش ناموفق بود');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-content animate-modal-enter" style={{ maxWidth: '1100px' }} onClick={(e) => e.stopPropagation()}>
        <div className="p-5 flex items-center justify-between" style={{ borderBottom: '1px solid rgba(13, 124, 74,0.1)' }}>
          <h2 className="text-xl font-bold" style={{ color: '#f0fdf4' }}>
            {format === 'pdf' ? '📄 ' + t('export.previewPDF') : '📊 ' + t('export.previewExcel')}
          </h2>
          <button onClick={onClose} className="p-2 rounded-lg" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="p-5">
          <div className="mb-4 p-4 rounded-xl" style={{ background: 'rgba(13, 124, 74,0.08)', border: '1px solid rgba(13, 124, 74,0.2)' }}>
            <div className="flex items-center justify-between gap-4 flex-wrap mb-3">
              <div>
                <div className="text-sm" style={{ color: '#99f6e4' }}>{t('export.programCount')}</div>
                <div className="text-2xl font-bold" style={{ color: '#54D9C0' }}>{shows.length.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US')}</div>
              </div>
              <div>
                <div className="text-sm" style={{ color: '#99f6e4' }}>{t('export.format')}</div>
                <div className="text-2xl font-bold" style={{ color: format === 'pdf' ? '#dc2626' : '#0d7c4a' }}>{format.toUpperCase()}</div>
              </div>
            </div>
            {format === 'pdf' && (
              <div className="mt-3 pt-3" style={{ borderTop: '1px solid rgba(13, 124, 74, 0.18)' }}>
                <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
                  <span className="text-xs font-bold" style={{ color: '#99f6e4' }}>📅 تاریخ گزارش (شمسی)</span>
                  <button
                    type="button"
                    onClick={() => setReportDate(todayJalali())}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-bold"
                    style={{ background: 'rgba(13,124,74,0.15)', color: '#a7f3d0', border: '1px solid rgba(13,124,74,0.4)' }}
                  >
                    امروز
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <label className="block">
                    <span className="text-[10px] block mb-1" style={{ color: 'rgba(244,255,255,0.55)' }}>روز</span>
                    <select
                      value={reportDate.jd}
                      onChange={(e) => setReportDatePart({ jd: Number(e.target.value) })}
                      className="w-full px-2 py-2 rounded-lg text-sm"
                      style={{ background: 'rgba(255,255,255,0.08)', color: '#f0fdf4', border: '1px solid rgba(13,124,74,0.35)', outline: 'none', direction: 'rtl' }}
                    >
                      {Array.from({ length: jalaliMonthLength(reportDate.jy, reportDate.jm) }, (_, i) => i + 1).map((d) => (
                        <option key={d} value={d} style={{ color: '#172B22' }}>{faDigits(d)}</option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[10px] block mb-1" style={{ color: 'rgba(244,255,255,0.55)' }}>ماه</span>
                    <select
                      value={reportDate.jm}
                      onChange={(e) => setReportDatePart({ jm: Number(e.target.value) })}
                      className="w-full px-2 py-2 rounded-lg text-sm"
                      style={{ background: 'rgba(255,255,255,0.08)', color: '#f0fdf4', border: '1px solid rgba(13,124,74,0.35)', outline: 'none', direction: 'rtl' }}
                    >
                      {JALALI_MONTHS.map((month, index) => (
                        <option key={month} value={index + 1} style={{ color: '#172B22' }}>{month}</option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[10px] block mb-1" style={{ color: 'rgba(244,255,255,0.55)' }}>سال</span>
                    <select
                      value={reportDate.jy}
                      onChange={(e) => setReportDatePart({ jy: Number(e.target.value) })}
                      className="w-full px-2 py-2 rounded-lg text-sm"
                      style={{ background: 'rgba(255,255,255,0.08)', color: '#f0fdf4', border: '1px solid rgba(13,124,74,0.35)', outline: 'none', direction: 'rtl' }}
                    >
                      {reportYears.map((y) => (
                        <option key={y} value={y} style={{ color: '#172B22' }}>{faDigits(y)}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <p className="text-[11px] mt-2" style={{ color: 'rgba(244,255,255,0.55)' }}>
                  تاریخ درج‌شده در گزارش: {formatJalaliFull(reportDate)}
                </p>
              </div>
            )}
            {format === 'pdf' && canEditReport && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-2">
                <label className="block">
                  <span className="text-xs block mb-1" style={{ color: '#99f6e4' }}>عنوان گزارش</span>
                  <input
                    type="text"
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg text-sm"
                    style={{ background: 'rgba(255,255,255,0.08)', color: '#f0fdf4', border: '1px solid rgba(13,124,74,0.35)', outline: 'none' }}
                  />
                </label>
                <label className="block">
                  <span className="text-xs block mb-1" style={{ color: '#99f6e4' }}>زیرعنوان</span>
                  <input
                    type="text"
                    value={editSubtitle}
                    onChange={(e) => setEditSubtitle(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg text-sm"
                    style={{ background: 'rgba(255,255,255,0.08)', color: '#f0fdf4', border: '1px solid rgba(13,124,74,0.35)', outline: 'none' }}
                  />
                </label>
                <label className="block">
                  <span className="text-xs block mb-1" style={{ color: '#99f6e4' }}>تهیه‌کننده / سازمان</span>
                  <input
                    type="text"
                    value={editOrg}
                    onChange={(e) => setEditOrg(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg text-sm"
                    style={{ background: 'rgba(255,255,255,0.08)', color: '#f0fdf4', border: '1px solid rgba(13,124,74,0.35)', outline: 'none' }}
                  />
                </label>
                <label className="block sm:col-span-2">
                  <span className="text-xs block mb-1" style={{ color: '#99f6e4' }}>متن پیش‌فرض گزارش (یادداشت پایانی)</span>
                  <textarea
                    value={editReportText}
                    onChange={(e) => setEditReportText(e.target.value)}
                    rows={2}
                    className="w-full px-3 py-2 rounded-lg text-sm resize-y"
                    style={{ background: 'rgba(255,255,255,0.08)', color: '#f0fdf4', border: '1px solid rgba(13,124,74,0.35)', outline: 'none' }}
                  />
                </label>
                <div className="sm:col-span-2 flex gap-2 flex-wrap">
                  <button
                    onClick={() => setGenerateNonce((n) => n + 1)}
                    disabled={pdfPreviewLoading}
                    className="px-4 py-2 rounded-lg text-xs font-bold"
                    style={{ background: pdfPreviewLoading ? 'rgba(13,124,74,0.2)' : '#075B3B', color: '#fff', opacity: pdfPreviewLoading ? 0.6 : 1 }}
                  >
                    {pdfPreviewLoading ? 'در حال ساخت…' : '🔄 به‌روزرسانی پیش‌نمایش'}
                  </button>
                  <button
                    onClick={handleSaveDefaults}
                    disabled={savingDefaults}
                    className="px-4 py-2 rounded-lg text-xs font-bold"
                    style={{ background: 'rgba(13,124,74,0.15)', color: '#a7f3d0', border: '1px solid rgba(13,124,74,0.4)', opacity: savingDefaults ? 0.6 : 1 }}
                  >
                    {savingDefaults ? 'در حال ذخیره…' : '💾 ذخیره به‌عنوان پیش‌فرض'}
                  </button>
                  {defaultsStatus && (
                    <span className="text-xs self-center" style={{ color: defaultsStatus.ok ? '#34d399' : '#fca5a5' }}>{defaultsStatus.msg}</span>
                  )}
                </div>
              </div>
            )}
          </div>

          {format === 'pdf' && (
            <div className="rounded-xl overflow-hidden" style={{ border: '1px solid rgba(13,124,74,0.25)', background: '#fff' }}>
              {pdfPreviewLoading && (
                <div className="p-12 text-center text-sm" style={{ color: '#166534' }}>
                  در حال ساخت پیش‌نمایش از فایل PDF واقعی؛ این همان فایلی است که دانلود می‌شود…
                </div>
              )}
              {pdfPreviewError && (
                <div role="alert" className="p-5 text-sm" style={{ color: '#b91c1c', background: '#fef2f2' }}>
                  {pdfPreviewError}
                </div>
              )}
              {pdfReady && !pdfPreviewLoading && (
                <>
                  <div className="flex items-center justify-between gap-3 flex-wrap p-3" style={{ background: '#F0FDF4', borderBottom: '1px solid #D1FAE5' }}>
                    <span className="text-sm" style={{ color: '#166534' }}>برای نمایش بهتر در موبایل، PDF را در نمایشگر خود دستگاه باز کنید.</span>
                    <a
                      href={pdfPreviewUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center justify-center rounded-lg px-4 py-2 text-sm font-bold"
                      style={{ background: '#087443', color: '#fff', textDecoration: 'none' }}
                    >
                      بازکردن PDF
                    </a>
                  </div>
                  <iframe
                    title="پیش‌نمایش واقعی PDF گزارش"
                    src={pdfPreviewUrl}
                    style={{ display: 'block', width: '100%', height: '68vh', border: 0, background: '#fff' }}
                  />
                </>
              )}
            </div>
          )}


          {format === 'excel' && (
            <div className="rounded-xl overflow-hidden" style={{ border: '1px solid #AAB7B0', background: '#F3F5F4', color: '#202124' }}>
              <div className="flex items-center justify-between px-4 py-2" style={{ background: '#217346', color: '#fff' }}>
                <strong>▦ Excel · آرشیو برنامه‌ها</strong>
                <span className="text-xs">{excelRows.length.toLocaleString('fa-IR')} ردیف · {excelHeaders.length.toLocaleString('fa-IR')} ستون</span>
              </div>
              <div className="flex gap-4 px-4 py-2 text-xs" style={{ background: '#F8F9FA', borderBottom: '1px solid #D7DCE0' }}>
                <b style={{ color: '#217346' }}>صفحه اصلی</b><span>درج</span><span>طرح صفحه</span><span>داده‌ها</span><span>بازبینی</span>
              </div>
              <div className="flex items-center gap-3 px-3 py-2 text-xs" style={{ background: '#fff', borderBottom: '1px solid #D7DCE0' }}>
                <span className="px-2 py-1" style={{ border: '1px solid #C9D2CC' }}>A1</span><span style={{ color: '#64748B' }}>fx</span>
                <span className="px-2 py-1 flex-1" style={{ border: '1px solid #DCE2DE' }}>بانک رسانه — آرشیو تخصصی برنامه‌های تلویزیونی</span>
              </div>
              <div className="flex items-center gap-1 px-3 pt-2" style={{ background: '#F8F9FA', borderBottom: '1px solid #D7DCE0' }}>
                <button type="button" onClick={() => setExcelSheet('archive')} className="px-3 py-2 text-xs font-bold" style={{ background: excelSheet === 'archive' ? '#fff' : 'transparent', color: '#217346', borderBottom: excelSheet === 'archive' ? '2px solid #217346' : '2px solid transparent' }}>آرشیو برنامه‌ها</button>
                <button type="button" onClick={() => setExcelSheet('details')} className="px-3 py-2 text-xs font-bold" style={{ background: excelSheet === 'details' ? '#fff' : 'transparent', color: '#217346', borderBottom: excelSheet === 'details' ? '2px solid #217346' : '2px solid transparent' }}>جزئیات کامل برنامه‌ها</button>
              </div>
              <div style={{ maxHeight: '58vh', overflow: 'auto', background: '#fff' }}>
                <div style={{ minWidth: 'max-content' }}>
                  <div className="grid items-center" style={{ gridTemplateColumns: '42px 1fr', background: '#fff', borderBottom: '1px solid #DCE5DF' }}>
                    <div style={{ height: 92, background: '#E8ECE9', borderRight: '1px solid #CBD5CE' }} />
                    <div className="grid items-center px-4" style={{ gridTemplateColumns: '110px minmax(400px, 1fr) 110px', minWidth: 1000, height: 92 }}>
                      <div className="flex items-center justify-center"><img src="/banke-rasane-logo.png" alt="لوگوی بانک رسانه" style={{ maxWidth: 96, maxHeight: 72, objectFit: 'contain' }} onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} /></div>
                      <div className="text-center"><div className="font-bold text-xl" style={{ color: '#075B3B' }}>بانک رسانه</div><div className="text-sm mt-1" style={{ color: '#476456' }}>آرشیو تخصصی برنامه‌های تلویزیونی</div><div className="text-xs mt-2" style={{ color: '#64748B' }}>گزارش تهیه‌شده در {new Date().toLocaleDateString('fa-IR')} · تعداد برنامه‌ها: {shows.length.toLocaleString('fa-IR')}</div></div>
                      <div className="flex items-center justify-center"><img src={CLIENT_BRANDING.logoColorPath} alt="لوگوی سازمان" style={{ maxWidth: 96, maxHeight: 72, objectFit: 'contain' }} onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} /></div>
                    </div>
                  </div>
                  <div style={{ height: 12, background: '#fff', borderBottom: '1px solid #E5E7EB' }} />
                  {excelSheet === 'archive' ? (
                  <table style={{ width: excelPreviewWidths.reduce((sum, width) => sum + width, 42), tableLayout: 'fixed', borderCollapse: 'collapse', fontSize: 11, color: '#172B22', direction: 'rtl' }}>
                    <colgroup><col style={{ width: 42 }} />{excelPreviewWidths.map((width, index) => <col key={index} style={{ width }} />)}</colgroup>
                    <thead>
                      <tr style={{ position: 'sticky', top: 0, zIndex: 3 }}>
                        <th style={{ background: '#E8ECE9', border: '1px solid #D4DAD6', height: 24 }} />
                        {excelPreviewColumnLetters.map((letter) => <th key={letter} style={{ background: '#E8ECE9', color: '#59645D', border: '1px solid #D4DAD6', height: 24, fontWeight: 500, textAlign: 'center' }}>{letter}</th>)}
                      </tr>
                      <tr><th style={{ background: '#E8ECE9', border: '1px solid #D4DAD6', height: 38 }}>۵</th>
                        {excelHeaders.map((header, index) => <th key={index} className="p-2 text-right font-bold" style={{ background: '#075B3B', color: '#fff', border: '1px solid #DCE5DF', whiteSpace: 'normal', minWidth: excelPreviewWidths[index], height: 38 }}>{header}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {visibleExcelRows.map((row, rowIndex) => {
                        const show = shows[excelPage * excelPageSize + rowIndex];
                        return <tr key={excelPage * excelPageSize + rowIndex} style={{ background: rowIndex % 2 ? '#F8FAFC' : '#fff' }}>
                          <th style={{ background: '#EEF1EF', color: '#59645D', border: '1px solid #DCE2DE', fontWeight: 400 }}>{(excelPage * excelPageSize + rowIndex + 6).toLocaleString('fa-IR')}</th>
                          {row.map((value, columnIndex) => {
                            const raw = String(value ?? '');
                            const parts = raw.split(/\s*\|\s*/).filter(Boolean);
                            return <td key={columnIndex} className="p-2 align-top" style={{ border: '1px solid #E2E8F0', maxWidth: excelPreviewWidths[columnIndex], whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', verticalAlign: 'top', lineHeight: 1.6, height: 58 }}>
                              {raw ? renderExcelLinks(raw) : '—'}
                            </td>;
                          })}
                        </tr>;
                      })}
                    </tbody>
                  </table>
                  ) : (
                    <table style={{ width: 900, tableLayout: 'fixed', borderCollapse: 'collapse', fontSize: 13, color: '#172B22', direction: 'rtl' }}>
                      <colgroup><col style={{ width: 270 }} /><col style={{ width: 630 }} /></colgroup>
                      <thead><tr><th style={{ background: '#075B3B', color: '#fff', padding: 10, textAlign: 'right' }}>عنوان بخش</th><th style={{ background: '#075B3B', color: '#fff', padding: 10, textAlign: 'right' }}>اطلاعات کامل برنامه‌ها</th></tr></thead>
                      <tbody>{shows.flatMap((show, showIndex) => {
                        const fields: Array<[string, string]> = [
                          ['نام برنامه', show.name || ''], ['شماره برنامه', String(show.num ?? '')], ['ژانر', cleanReportCategory(show.category || '')],
                          ['کشور', show.country || ''], ['ساختار برنامه', show.format || ''], ['منبع', show.source || ''], ['اندازه', show.size || ''],
                          ['تماشاگر', show.viewers || ''], ['سبک', show.style || ''], ['جلوه‌ها', show.effects || ''], ['چیدمان', show.layout || ''],
                          ['عناصر', show.elements || ''], ['مصالح', show.materials || ''], ['رنگ‌ها', show.colors || ''], ['نورپردازی', show.lighting || ''],
                          ['ظرفیت بهره‌برداری', show.operationalCapacity || ''], ['خلاصه / توضیحات دکور', show.summary || ''], ['توضیحات فارسی', show.descriptionFa || ''],
                          ['برچسب‌ها', (show.tags || []).join('، ')], ['لینک یوتیوب', show.youtube || ''], ['IMDb', show.imdb || ''], ['ویکی‌پدیا', show.wikipedia || ''],
                          ['متن انتشار', show.socialPost || ''],
                          ['ویدئوها', (show.videos || []).join(' | ')], ['فیلم', show.isFilm ? 'بله' : 'خیر'], ['در ژانر دکور', show.decorIncluded === undefined ? 'نامشخص' : show.decorIncluded ? 'بله' : 'خیر'],
                        ];
                        return [<tr key={'title-' + showIndex}><td colSpan={2} style={{ background: '#E8F1EC', fontWeight: 800, padding: 10, border: '1px solid #DCE5DF' }}>{(showIndex + 1).toLocaleString('fa-IR')} ـ {show.name || 'بدون نام'}</td></tr>, ...fields.map(([label, value], fieldIndex) => <tr key={showIndex + '-' + fieldIndex}><td style={{ background: '#F0F5F2', fontWeight: 700, padding: 9, border: '1px solid #E2E8F0', verticalAlign: 'top' }}>{label}</td><td style={{ padding: 9, border: '1px solid #E2E8F0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.8, verticalAlign: 'top' }}>{value ? renderExcelLinks(value) : '—'}</td></tr>)];
                      })}</tbody>
                    </table>
                  )}
                </div>
              </div>
              <div className="p-2 flex items-center justify-between gap-3 text-xs" style={{ background: '#F8F9FA', color: '#334155', borderTop: '1px solid #D7DCE0' }}>
                <span className="px-3 py-1" style={{ background: '#fff', borderBottom: '2px solid #217346' }}>{excelSheet === 'archive' ? 'آرشیو برنامه‌ها' : 'جزئیات کامل برنامه‌ها'}</span>
                <div className="flex items-center gap-2">
                  <button onClick={() => setExcelPage((page) => Math.max(0, page - 1))} disabled={excelPage === 0} className="px-3 py-2 rounded-lg text-xs font-bold" style={{ background: excelPage === 0 ? '#E2E8F0' : '#D1FAE5', color: '#075B3B', opacity: excelPage === 0 ? 0.5 : 1 }}>صفحه قبل</button>
                  <span>{'صفحه ' + (excelPage + 1).toLocaleString('fa-IR') + ' از ' + excelPageCount.toLocaleString('fa-IR') + ' — همهٔ ردیف‌ها در فایل نهایی هستند'}</span>
                  <button onClick={() => setExcelPage((page) => Math.min(excelPageCount - 1, page + 1))} disabled={excelPage >= excelPageCount - 1} className="px-3 py-2 rounded-lg text-xs font-bold" style={{ background: excelPage >= excelPageCount - 1 ? '#E2E8F0' : '#D1FAE5', color: '#075B3B', opacity: excelPage >= excelPageCount - 1 ? 0.5 : 1 }}>صفحه بعد</button>
                </div>
              </div>
            </div>
          )}
          {downloadError && (
            <p role="alert" className="mt-3 text-sm" style={{ color: '#fca5a5' }}>{downloadError}</p>
          )}

          <div className="mt-6 flex gap-3">
            <button
              onClick={handleDownload}
              disabled={downloading || (format === 'pdf' && (pdfPreviewLoading || !pdfReady))}
              className="btn-enter-premium flex-1"
              style={{ opacity: downloading || (format === 'pdf' && (pdfPreviewLoading || !pdfReady)) ? 0.5 : 1 }}
            >
              {downloading ? t('common.loading') : '⬇ ' + (format === 'pdf' ? t('export.downloadPDF') : t('export.downloadExcel'))}
            </button>
            <button
              onClick={onClose}
              className="px-6 py-3 rounded-xl text-sm font-medium"
              style={{ background: 'rgba(107, 143, 122,0.15)', color: 'rgba(255, 255, 255, 0.9)', border: '1px solid rgba(107, 143, 122,0.3)' }}
            >
              {t('common.cancel')}
            </button>
          </div>
          {format === 'pdf' && (
            <p className="mt-3 text-xs text-center" style={{ color: 'rgba(244, 255, 255, 0.7)', lineHeight: 1.7 }}>
              پیش‌نمایش بالا فایل PDF نهایی است؛ چیدمان، صفحات، متن‌ها و لوگوها دقیقاً از همان خروجی دانلودی نمایش داده می‌شوند.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

// ============================================
// USER SUGGESTIONS — submit for all users, inbox for administrators
// ============================================
function SuggestionsView({ currentUser, showToast }: { currentUser: User; showToast: (msg: string) => void }) {
  const isSuperAdmin = currentUser.isSuperAdmin === true;
  const isManager = isSuperAdmin || currentUser.role === 'manager';
  const [settings, setSettings] = useState<{ enabled: boolean; adminViewAllowed: boolean } | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [canViewInbox, setCanViewInbox] = useState(false);
  const [message, setMessage] = useState('');
  const [submitFeedback, setSubmitFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [category, setCategory] = useState('پیشنهاد');
  const [categoryOpen, setCategoryOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<Array<{ id: number; username: string; message: string; category: string; status: string; adminNote: string; createdAt: number }>>([]);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [savingId, setSavingId] = useState<number | null>(null);
  const statusLabels: Record<string, string> = { new: 'جدید', reviewing: 'در حال بررسی', resolved: 'رسیدگی شد', rejected: 'رد شد' };
  const suggestionsEnabled = settings?.enabled !== false;

  // Load suggestion-box settings, then determine inbox access.
  const loadSettings = useCallback(async () => {
    try {
      const result = await api.getSuggestionsSettings();
      const next = { enabled: result.enabled, adminViewAllowed: isManager && result.adminViewAllowed !== false };
      setSettings(next);
      setCanViewInbox(isManager || result.canViewInbox === true);
    } catch (error) {
      // Defaults if the endpoint is unreachable (e.g. older API service).
      setSettings({ enabled: true, adminViewAllowed: true });
      setCanViewInbox(isManager);
    }
  }, [isManager, currentUser.permissions]);
  useEffect(() => { Promise.resolve().then(() => { void loadSettings(); }); }, [loadSettings]);

  const load = useCallback(async () => {
    if (!canViewInbox) return;
    setLoading(true);
    try {
      const result = await api.getSuggestions(150);
      setItems(result.suggestions || []);
      setNotes(Object.fromEntries((result.suggestions || []).map(item => [item.id, item.adminNote || ''])));
    } catch (error) { if (!isAuthError(error)) showToast(error instanceof Error ? error.message : 'دریافت پیام‌ها ناموفق بود'); }
    finally { setLoading(false); }
  }, [canViewInbox, showToast]);
  useEffect(() => { if (canViewInbox) Promise.resolve().then(() => { void load(); }); }, [load]);

  const saveSetting = async (key: 'enabled' | 'adminViewAllowed', value: boolean) => {
    setSavingSettings(true);
    try {
      const result = await api.updateSuggestionsSettings({ [key]: value });
      setSettings(result.settings);
      if (key === 'adminViewAllowed') setCanViewInbox(isManager || (result.settings.adminViewAllowed && (currentUser.permissions || []).includes('manage_users')));
      showToast('تنظیمات ذخیره شد');
    } catch (error) { if (!isAuthError(error)) showToast(error instanceof Error ? error.message : 'ذخیره تنظیمات ناموفق بود'); }
    finally { setSavingSettings(false); }
  };

  const submit = async () => {
    if (message.trim().length < 8) { showToast('متن پیام را کامل‌تر بنویسید (حداقل ۸ نویسه)'); return; }
    setSending(true);
    setSubmitFeedback(null);
    try {
      const result = await api.submitSuggestion({ message: message.trim(), category });
      if (!(result as any)?.success) throw new Error((result as any)?.error || 'سرور ثبت پیام را تأیید نکرد؛ دوباره تلاش کنید.');
      setMessage('');
      setSubmitFeedback({ type: 'success', text: 'پیام با موفقیت در صندوق مدیر ثبت شد. پاسخ یا پیگیری از همین سامانه انجام می‌شود.' });
      showToast((result as any).message || 'پیام برای مدیر ثبت شد');
      if (canViewInbox) await load();
    } catch (error) {
      const feedback = isAuthError(error) ? 'نشست ورود معتبر نیست یا منقضی شده است؛ خارج شوید و دوباره وارد شوید.' : (error instanceof Error ? error.message : 'ثبت پیام ناموفق بود');
      setSubmitFeedback({ type: 'error', text: feedback });
      showToast(feedback);
    } finally { setSending(false); }
  };
  const update = async (item: typeof items[number], status: string) => {
    setSavingId(item.id);
    try {
      await api.updateSuggestion(item.id, { status, adminNote: notes[item.id] || '' });
      setItems(prev => prev.map(row => row.id === item.id ? { ...row, status, adminNote: notes[item.id] || '' } : row));
      showToast('وضعیت پیام ذخیره شد');
    } catch (error) { if (!isAuthError(error)) showToast(error instanceof Error ? error.message : 'ذخیره تغییرات ناموفق بود'); }
    finally { setSavingId(null); }
  };
  return (
    <div className="max-w-5xl mx-auto space-y-5">
      <style>{'@keyframes manager-message-glow { 0%,100% { box-shadow: 0 0 0 rgba(16,185,129,0); } 50% { box-shadow: 0 0 18px rgba(16,185,129,.12); } } .manager-message-composer { animation: manager-message-glow 4s ease-in-out infinite; } @media (prefers-reduced-motion: reduce) { .manager-message-composer { animation: none !important; } }'}</style>
      {/* Manager settings panel — enable/disable + admin view permission */}
      {isManager && settings && (
        <section className="premium-glass rounded-2xl p-5 sm:p-7">
          <div className="flex items-center gap-3 mb-4"><span className="text-2xl">⚙️</span><h3 className="text-lg font-extrabold" style={{ color: '#f0fdf4' }}>تنظیمات صندوق پیشنهادات</h3></div>
          <div className="space-y-3">
            <label className="flex items-center gap-3 cursor-pointer" style={{ minHeight: 44 }}>
              <input type="checkbox" checked={settings.enabled} disabled={savingSettings} onChange={e => void saveSetting('enabled', e.target.checked)} style={{ width: 20, height: 20, accentColor: '#10b981' }} />
              <span className="text-sm" style={{ color: '#f0fdf4' }}>فعال بودن ثبت پیشنهاد برای کاربران</span>
            </label>
            <label className="flex items-center gap-3 cursor-pointer" style={{ minHeight: 44 }}>
              <input type="checkbox" checked={settings.adminViewAllowed} disabled={savingSettings} onChange={e => void saveSetting('adminViewAllowed', e.target.checked)} style={{ width: 20, height: 20, accentColor: '#10b981' }} />
              <span className="text-sm" style={{ color: '#f0fdf4' }}>اجازه مشاهده صندوق پیام‌ها برای ادمین‌ها (غیر از مدیر سیستم)</span>
            </label>
            <p className="text-xs" style={{ color: '#b6e8d7', lineHeight: 1.7 }}>مدیر سیستم همیشه می‌تواند صندوق را ببیند. با فعال کردن گزینهٔ دوم، ادمین‌هایی که مجوز مدیریت کاربران دارند هم می‌توانند پیام‌ها را ببینند و وضعیتشان را تغییر دهند.</p>
          </div>
        </section>
      )}

      {/* Submission form — only if suggestions are enabled */}
      {suggestionsEnabled && (
        <section className="premium-glass manager-message-composer rounded-2xl p-5 sm:p-7" style={{ border: '1px solid rgba(110,231,183,.25)' }}>
          <div className="flex items-center gap-3 mb-2"><span className="relative flex h-11 w-11 items-center justify-center rounded-2xl" style={{ background: 'linear-gradient(145deg,rgba(16,185,129,.24),rgba(20,184,166,.08))', border: '1px solid rgba(110,231,183,.32)', boxShadow: '0 6px 20px rgba(16,185,129,.12)' }}><svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" style={{ color: '#a7f3d0' }}><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" d="M4 6.5A2.5 2.5 0 016.5 4h11A2.5 2.5 0 0120 6.5v11a2.5 2.5 0 01-2.5 2.5h-11A2.5 2.5 0 014 17.5v-11Z"/><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" d="m5 7 7 5 7-5M17.5 2.5v5m-2.5-2.5h5"/></svg><span className="absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full" style={{ background: '#6ee7b7', boxShadow: '0 0 10px rgba(110,231,183,.75)' }} /></span><div><p className="text-[10px] font-bold tracking-wider mb-0.5" style={{ color: '#6ee7b7' }}>ارتباط مستقیم</p><h2 className="text-xl font-extrabold" style={{ color: '#f0fdf4' }}>پیام جدید</h2></div></div>
          <p className="text-sm mb-5" style={{ color: '#c8f7e8', lineHeight: 1.9 }}>پیام خود را بنویسید تا مستقیماً در صندوق مدیر سیستم ثبت شود. متن پیام فقط برای مدیران مجاز قابل مشاهده است.</p>
          <div className="grid grid-cols-1 sm:grid-cols-[180px_1fr] gap-3 mb-3" style={{ overflow: 'visible', alignItems: 'start' }}>
            <div style={{ position: 'relative', zIndex: categoryOpen ? 100 : 1, overflow: 'visible', alignSelf: 'start' }}>
              <button type="button" aria-label="موضوع درخواست" aria-haspopup="listbox" aria-expanded={categoryOpen} onClick={() => setCategoryOpen(open => !open)} className="w-full rounded-xl px-3 py-3 font-semibold flex items-center justify-between gap-3 text-right" style={{ color: '#ffffff', background: '#073f3b', border: '1px solid rgba(110,231,183,.75)', minHeight: 48, boxShadow: '0 4px 14px rgba(0,0,0,.16)', position: 'relative', zIndex: 2 }}>
                <span className="truncate">{category === 'پیشنهاد' ? 'پیشنهاد قابلیت' : category}</span>
                <span aria-hidden="true" style={{ color: '#a7f3d0', fontSize: 13 }}>{categoryOpen ? '▲' : '▼'}</span>
              </button>
              {categoryOpen && <div role="listbox" aria-label="انتخاب موضوع درخواست" className="overflow-hidden rounded-xl" style={{ position: 'absolute', top: 'calc(100% + 6px)', right: 0, left: 0, zIndex: 110, background: '#052e2b', border: '1px solid rgba(110,231,183,.8)', boxShadow: '0 14px 32px rgba(0,0,0,.42)' }}>
                {([{ value: 'پیشنهاد', label: 'پیشنهاد قابلیت' }, { value: 'گزارش مشکل', label: 'گزارش مشکل' }, { value: 'درخواست', label: 'درخواست' }, { value: 'سایر', label: 'سایر' }] as const).map(option => <button key={option.value} type="button" role="option" aria-selected={category === option.value} onClick={() => { setCategory(option.value); setCategoryOpen(false); }} className="w-full px-4 py-3 text-right font-semibold transition-colors" style={{ display: 'block', minHeight: 48, color: '#f0fdf4', background: category === option.value ? 'rgba(16,185,129,.28)' : '#052e2b', borderBottom: '1px solid rgba(255,255,255,.1)' }}>{option.label}{category === option.value ? '  ✓' : ''}</button>)}
              </div>}
            </div>
            <textarea value={message} onChange={e => setMessage(e.target.value)} rows={4} maxLength={5000} placeholder="پیام خود را اینجا بنویسید…" className="w-full rounded-xl p-3" style={{ color: '#f0fdf4', background: 'rgba(0,45,37,.55)', border: '1px solid rgba(255,255,255,.25)', minHeight: 112 }} />
          </div>
          {submitFeedback && <div role="status" className="mb-3 rounded-xl px-4 py-3 text-sm font-semibold" style={{ background: submitFeedback.type === 'success' ? 'rgba(16,185,129,.18)' : 'rgba(239,68,68,.16)', color: submitFeedback.type === 'success' ? '#a7f3d0' : '#fecaca', border: `1px solid ${submitFeedback.type === 'success' ? 'rgba(110,231,183,.45)' : 'rgba(252,165,165,.45)'}` }}>{submitFeedback.text}</div>}
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <span className="text-xs" style={{ color: '#b6e8d7' }}>{message.length.toLocaleString('fa-IR')} / ۵۰۰۰</span>
            <div className="flex items-center gap-2 flex-wrap" style={{ position: 'relative', zIndex: 20, pointerEvents: 'auto' }}>
              <button type="button" disabled={sending} onClick={() => void submit()} className="rounded-xl px-5 py-3 font-bold disabled:opacity-60" style={{ color: '#052e24', background: sending ? '#9ca3af' : '#6ee7b7', minHeight: 48, cursor: sending ? 'wait' : 'pointer', position: 'relative', zIndex: 21, pointerEvents: 'auto' }}>{sending ? 'در حال ثبت…' : 'ثبت در صندوق مدیر'}</button>
            </div>
          </div>
        </section>
      )}
      {!suggestionsEnabled && !canViewInbox && (
        <section className="premium-glass rounded-2xl p-5 sm:p-7 text-center">
          <p className="text-sm" style={{ color: '#c8f7e8' }}>ثبت پیشنهاد فعلاً توسط مدیر غیرفعال شده است.</p>
        </section>
      )}

      {/* Inbox — only for users with view permission */}
      {canViewInbox && <section className="premium-glass rounded-2xl p-5 sm:p-7">
        <div className="flex items-center justify-between gap-3 mb-4"><h3 className="font-extrabold text-lg" style={{ color: '#f0fdf4' }}>صندوق پیام کاربران ({items.length.toLocaleString('fa-IR')})</h3><button type="button" onClick={() => void load()} disabled={loading} className="rounded-lg px-4 py-2 font-bold" style={{ background: 'rgba(255,255,255,.16)', color: '#fff', minHeight: 42 }}>{loading ? 'در حال دریافت…' : 'به‌روزرسانی'}</button></div>
        {loading && <p style={{ color: '#d1fae5' }}>در حال دریافت پیام‌ها…</p>}
        {!loading && items.length === 0 && <p className="text-sm" style={{ color: '#c8f7e8' }}>هنوز پیامی ثبت نشده است.</p>}
        <div className="space-y-4">{items.map(item => <article key={item.id} className="rounded-xl p-4" style={{ background: 'rgba(0,35,30,.42)', border: '1px solid rgba(255,255,255,.16)' }}>
          <div className="flex items-center justify-between gap-2 flex-wrap mb-2"><strong style={{ color: '#fff' }}>{item.category} — {item.username}</strong><span className="text-xs" style={{ color: '#a7f3d0' }}>#{item.id} · {statusLabels[item.status] || item.status}</span></div>
          <p className="whitespace-pre-wrap text-sm" style={{ color: '#f0fdf4', lineHeight: 1.9 }}>{item.message}</p>
          <textarea value={notes[item.id] || ''} onChange={e => setNotes(prev => ({ ...prev, [item.id]: e.target.value }))} rows={2} placeholder="یادداشت مدیر (اختیاری)" className="w-full rounded-lg p-2 mt-3" style={{ color: '#fff', background: 'rgba(255,255,255,.08)', border: '1px solid rgba(255,255,255,.2)' }} />
          <div className="flex flex-wrap gap-2 mt-3">{(['new','reviewing','resolved','rejected'] as const).map(status => <button key={status} type="button" disabled={savingId === item.id || item.status === status} onClick={() => void update(item, status)} className="rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-40" style={{ background: status === 'resolved' ? 'rgba(16,185,129,.35)' : 'rgba(255,255,255,.12)', color: '#fff', minHeight: 40 }}>{savingId === item.id ? '…' : statusLabels[status]}</button>)}<button type="button" disabled={savingId === item.id} onClick={() => void update(item, item.status)} className="rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-40" style={{ background: 'rgba(59,130,246,.35)', color: '#fff', minHeight: 40 }}>{savingId === item.id ? '…' : 'ذخیره یادداشت'}</button></div>
        </article>)}</div>
      </section>}
    </div>
  );
}

// ============================================
// REPORTS VIEW
// ============================================
function ReportsView({ talkShows, uploadedShows, showToast, onExport, canManageSettings }: {
  talkShows: TalkShow[];
  uploadedShows: number[];
  showToast: (msg: string) => void;
  canManageSettings: boolean;
  onExport: (shows: TalkShow[], format: 'pdf' | 'excel', meta?: { title?: string; subtitle?: string; organization?: string }) => void;
}) {
  const { t, lang } = useLang();
  const stats = {
    total: talkShows.length,
    text: talkShows.filter(s => s.source === 'متن').length,
    uploaded: uploadedShows.length,
    genres: new Set(talkShows.map(s => s.category)).size,
    withImages: talkShows.filter(s => (s.programImages && s.programImages.length > 0) || (s.images && s.images.length > 0)).length,
  };

  // ---------- Report defaults (title/subtitle/organization) ----------
  // Loaded once from /api/settings/report so the admin can edit them once
  // and every subsequent PDF export picks them up automatically.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [rTitle, setRTitle] = useState('');
  const [rSubtitle, setRSubtitle] = useState('');
  const [rOrg, setROrg] = useState('');
  const [rText, setRText] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);
  const [logoVersion, setLogoVersion] = useState(0);          // refreshes the authenticated logo preview after upload
  const [logoSrc, setLogoSrc] = useState('');
  const [uploadingLogo, setUploadingLogo] = useState(false);

  // Load persisted report defaults once on mount.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(usesCentralApi() ? getCentralApiUrl('settings/report') : '/api/settings/report', { headers: { ...authHeaders() } });
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        setRTitle(data.title || '');
        setRSubtitle(data.subtitle || '');
        setROrg(data.organization || '');
        setRText(data.reportText || '');
      } catch { /* ignore — fields stay empty and the API falls back to its own defaults */ }
    })();
    return () => { cancelled = true; };
  }, []);

  // The uploaded logo lives in the writable app-data directory, not /public.
  // Fetch it with the user's Bearer token and render it through a temporary blob URL.
  useEffect(() => {
    let cancelled = false;
    let objectUrl = '';
    (async () => {
      try {
        const res = await fetch(usesCentralApi() ? getCentralApiUrl('settings/logo') : '/api/settings/logo', { headers: { ...authHeaders() } });
        if (!res.ok) throw new Error('Custom logo is unavailable');
        const blob = await res.blob();
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setLogoSrc(objectUrl);
      } catch {
        if (!cancelled) setLogoSrc('');
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [logoVersion]);

  const handleSaveSettings = async () => {
    setSavingSettings(true);
    try {
      const res = await fetch(usesCentralApi() ? getCentralApiUrl('settings/report') : '/api/settings/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ title: rTitle, subtitle: rSubtitle, organization: rOrg, reportText: rText }),
      });
      if (res.ok) {
        showToast(t('reports.settingsSaved'));
      } else {
        showToast(t('reports.settingsError'));
      }
    } catch {
      showToast('خطا در ارتباط با سرور');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleUploadLogo = async (file: File) => {
    setUploadingLogo(true);
    try {
      const fd = new FormData();
      const storedFile = usesCentralApi() ? await api.prepareCentralMediaFile(file) : file;
      fd.append('file', storedFile, storedFile.name);
      // NOTE: no Content-Type here — the browser must set the multipart
      // boundary; we only attach the Bearer token.
      const res = await fetch(usesCentralApi() ? getCentralApiUrl('settings/logo') : '/api/settings/logo', { method: 'POST', headers: { ...authHeaders() }, body: fd });
      if (res.ok) {
        setLogoVersion(v => v + 1);    // force <img> to reload from new file
        showToast(t('reports.logoUpdated'));
      } else {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || t('reports.logoUploadError'));
      }
    } catch {
      showToast('خطا در ارتباط با سرور');
    } finally {
      setUploadingLogo(false);
    }
  };

  const reports = [
    { id: 1, title: t('reports.report1Title'), type: 'pdf', count: stats.total, date: '۱۴۰۴/۰۸/۲۵' },
    { id: 2, title: t('reports.report2Title'), type: 'excel', count: stats.uploaded, date: '۱۴۰۴/۰۸/۲۵' },
    { id: 3, title: t('reports.report3Title'), type: 'excel', count: stats.total, date: '۱۴۰۴/۰۸/۲۵' },
  ];

  return (
    <>
      <header className="mb-8">
        <h1 className="text-2xl sm:text-3xl font-bold mb-2" style={{ color: '#f0fdf4' }}>{t('reports.title')}</h1>
        <p style={{ color: 'rgba(244, 255, 255, 0.7)' }}>{t('reports.subtitle')}</p>
      </header>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
        <div className="premium-glass p-5">
          <div className="text-3xl font-black mb-1" style={{ color: '#10b981' }}>{stats.total.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US')}</div>
          <div style={{ color: '#99f6e4' }} className="text-sm">{t('reports.total')}</div>
        </div>
        <div className="premium-glass p-5">
          <div className="text-3xl font-black mb-1" style={{ color: '#7c3aed' }}>{stats.uploaded.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US')}</div>
          <div style={{ color: '#99f6e4' }} className="text-sm">{t('reports.uploaded')}</div>
        </div>
        <div className="premium-glass p-5">
          <div className="text-3xl font-black mb-1" style={{ color: '#dc2626' }}>{stats.genres.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US')}</div>
          <div style={{ color: '#99f6e4' }} className="text-sm">{t('reports.genres')}</div>
        </div>
        <div className="premium-glass p-5">
          <div className="text-3xl font-black mb-1" style={{ color: '#2563eb' }}>{stats.withImages.toLocaleString(lang === 'fa' ? 'fa-IR' : 'en-US')}</div>
          <div style={{ color: '#99f6e4' }} className="text-sm">{t('reports.withImages')}</div>
        </div>
      </div>

      <div className="premium-glass overflow-hidden">
        <div className="p-5 flex items-center justify-between" style={{ borderBottom: '1px solid rgba(13, 124, 74, 0.1)' }}>
          <h3 className="font-bold" style={{ color: '#f0fdf4' }}>{t('reports.available')}</h3>
          {canManageSettings && <button
            onClick={() => setSettingsOpen(o => !o)}
            className="text-xs px-3 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors"
            style={{
              background: settingsOpen ? 'rgba(16, 185, 129, 0.18)' : 'rgba(13, 124, 74, 0.1)',
              color: settingsOpen ? '#10b981' : '#54D9C0',
              border: '1px solid rgba(16, 185, 129, 0.35)',
            }}
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
            تنظیمات قالب PDF
          </button>}
        </div>

        {/* ---------- Report settings panel (collapsible) ---------- */}
        {settingsOpen && (
          <div className="p-5" style={{ borderBottom: '1px solid rgba(13, 124, 74, 0.1)', background: 'rgba(13, 124, 74, 0.04)' }}>
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              {/* Logo upload — left column */}
              <div className="flex flex-col items-center justify-start gap-3 p-4 rounded-xl" style={{ background: 'rgba(0,0,0,0.15)', border: '1px solid rgba(13, 124, 74, 0.2)' }}>
                <div className="text-xs font-bold w-full text-right" style={{ color: '#54D9C0' }}>لوگوی سربرگ گزارش PDF</div>
                <div
                  className="w-24 h-24 rounded-xl flex items-center justify-center overflow-hidden"
                  style={{ background: 'rgba(255,255,255,0.05)', border: '2px dashed rgba(16, 185, 129, 0.35)' }}
                >
                  <img
                    src={logoSrc || '/banke-rasane-logo.png'}
                    alt={t('reports.reportLogo')}
                    style={{ width: '72px', height: 'auto', objectFit: 'contain' }}
                  />
                </div>
                <label
                  className="text-xs px-3 py-2 rounded-lg cursor-pointer flex items-center gap-1.5 transition-colors"
                  style={{
                    background: uploadingLogo ? 'rgba(115, 115, 115, 0.2)' : 'rgba(16, 185, 129, 0.18)',
                    color: uploadingLogo ? 'rgba(244,255,255,0.5)' : '#10b981',
                    border: '1px solid rgba(16, 185, 129, 0.35)',
                  }}
                >
                  {uploadingLogo ? 'در حال بارگذاری لوگو…' : 'بارگذاری لوگوی PDF'}
                  <input
                    type="file"
                    accept="image/png,image/jpeg"
                    style={{ display: 'none' }}
                    disabled={uploadingLogo}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) handleUploadLogo(f);
                      e.target.value = '';   // allow re-selecting same file
                    }}
                  />
                </label>
                <p className="text-[10px] leading-relaxed text-center" style={{ color: 'rgba(244, 255, 255, 0.5)' }}>
                  فقط برای جایگزینی لوگوی سربرگ PDF — PNG/JPG، حداکثر ۵ مگابایت.
                </p>
              </div>

              {/* Text defaults — right two columns */}
              <div className="lg:col-span-2 space-y-3">
                <div>
                  <label className="text-xs font-bold mb-1.5 block" style={{ color: '#54D9C0' }}>{t('reports.reportTitle')}</label>
                  <input
                    type="text"
                    value={rTitle}
                    onChange={(e) => setRTitle(e.target.value)}
                    placeholder="گزارش جامع آرشیو برنامه‌های تلویزیونی"
                    className="w-full px-3 py-2 rounded-lg text-sm"
                    style={{
                      background: 'rgba(0,0,0,0.25)',
                      color: '#f0fdf4',
                      border: '1px solid rgba(13, 124, 74, 0.3)',
                    }}
                  />
                </div>
                <div>
                  <label className="text-xs font-bold mb-1.5 block" style={{ color: '#54D9C0' }}>{t('reports.reportSubtitle')}</label>
                  <input
                    type="text"
                    value={rSubtitle}
                    onChange={(e) => setRSubtitle(e.target.value)}
                    placeholder="بانک رسانه — آرشیو تخصصی برنامه‌های تلویزیونی"
                    className="w-full px-3 py-2 rounded-lg text-sm"
                    style={{
                      background: 'rgba(0,0,0,0.25)',
                      color: '#f0fdf4',
                      border: '1px solid rgba(13, 124, 74, 0.3)',
                    }}
                  />
                </div>
                <div>
                  <label className="text-xs font-bold mb-1.5 block" style={{ color: '#54D9C0' }}>{t('reports.organization')}</label>
                  <input
                    type="text"
                    value={rOrg}
                    onChange={(e) => setROrg(e.target.value)}
                    placeholder="بانک رسانه"
                    className="w-full px-3 py-2 rounded-lg text-sm"
                    style={{
                      background: 'rgba(0,0,0,0.25)',
                      color: '#f0fdf4',
                      border: '1px solid rgba(13, 124, 74, 0.3)',
                    }}
                  />
                </div>
                <div>
                  <label className="text-xs font-bold mb-1.5 block" style={{ color: '#54D9C0' }}>متن پیش‌فرض گزارش هر برنامه</label>
                  <textarea
                    value={rText}
                    onChange={(e) => setRText(e.target.value)}
                    rows={5}
                    maxLength={4000}
                    placeholder="متن توضیحی انتهای گزارش PDF..."
                    className="w-full px-3 py-2 rounded-lg text-sm"
                    style={{ background: 'rgba(0,0,0,0.25)', color: '#f0fdf4', border: '1px solid rgba(13, 124, 74, 0.3)', resize: 'vertical' }}
                  />
                  <p className="text-[10px] mt-1" style={{ color: 'rgba(244,255,255,0.5)' }}>این متن در انتهای گزارش PDF برنامه‌ها درج می‌شود.</p>
                </div>
                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    onClick={handleSaveSettings}
                    disabled={savingSettings}
                    className="text-sm px-4 py-2 rounded-lg transition-colors"
                    style={{
                      background: savingSettings ? 'rgba(115, 115, 115, 0.2)' : '#10b981',
                      color: savingSettings ? 'rgba(244,255,255,0.5)' : '#ffffff',
                      fontWeight: 700,
                    }}
                  >
                    {savingSettings ? t('reports.saving') : '✓ ' + t('reports.saveSettings')}
                  </button>
                </div>
                <p className="text-[10px] leading-relaxed" style={{ color: 'rgba(244, 255, 255, 0.5)' }}>
                  این مقادیر به‌عنوان متن پیش‌فرض روی کاور گزارش PDF نمایش داده می‌شوند و برای همهٔ خروجی‌های بعدی اعمال می‌شوند.
                </p>
              </div>
            </div>
          </div>
        )}

        <table className="w-full">
          <thead>
            <tr style={{ background: 'rgba(13, 124, 74, 0.08)', borderBottom: '1px solid rgba(13, 124, 74, 0.2)' }}>
              <th className="text-right p-4 text-xs font-bold" style={{ color: '#99f6e4' }}>#</th>
              <th className="text-right p-4 text-xs font-bold" style={{ color: '#99f6e4' }}>{t('reports.reportTitle')}</th>
              <th className="text-right p-4 text-xs font-bold hidden sm:table-cell" style={{ color: '#99f6e4' }}>{t('reports.type')}</th>
              <th className="text-right p-4 text-xs font-bold" style={{ color: '#99f6e4' }}>{t('reports.count')}</th>
              <th className="text-right p-4 text-xs font-bold hidden sm:table-cell" style={{ color: '#99f6e4' }}>{t('reports.date')}</th>
              <th className="text-right p-4 text-xs font-bold" style={{ color: '#99f6e4' }}>{t('reports.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {reports.map((r, idx) => (
              <tr
                key={r.id}
                style={{ borderBottom: '1px solid rgba(13, 124, 74, 0.08)' }}
                onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(13, 124, 74, 0.04)'; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
              >
                <td className="p-4 text-sm" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>{(idx + 1).toLocaleString('fa-IR')}</td>
                <td className="p-4 text-sm font-medium" style={{ color: '#f0fdf4' }}>{r.title}</td>
                <td className="p-4 hidden sm:table-cell">
                  <span
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium"
                    style={r.type === 'pdf'
                      ? { background: 'rgba(220, 38, 38, 0.15)', color: '#dc2626' }
                      : { background: 'rgba(13, 124, 74, 0.15)', color: '#54D9C0' }
                    }
                  >
                    {r.type === 'pdf' ? 'PDF' : 'Excel'}
                  </span>
                </td>
                <td className="p-4 text-sm" style={{ color: '#99f6e4' }}>{r.count.toLocaleString('fa-IR')}</td>
                <td className="p-4 text-sm hidden sm:table-cell" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>{r.date}</td>
                <td className="p-4">
                  <button
                    className="text-sm hover:underline"
                    style={{ color: '#10b981' }}
                    onClick={() => {
                      let shows: TalkShow[] = [];
                      if (r.id === 1) shows = talkShows;
                      else if (r.id === 2) shows = talkShows.filter(s => uploadedShows.includes(s.num));
                      else if (r.id === 3) shows = talkShows;
                      if (shows.length === 0) { showToast(t('reports.noPrograms')); return; }
                      // Pass through the currently-edited defaults so the PDF
                      // preview + export reflect them even before saving.
                      onExport(shows, r.type === 'pdf' ? 'pdf' : 'excel', {
                        title: rTitle || undefined,
                        subtitle: rSubtitle || undefined,
                        organization: rOrg || undefined,
                      });
                    }}
                  >
                    {t('reports.download')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ============================================
// SETTINGS MODAL (admin only) — 3 tabs:
//   1. سرور — server URL field, test connection, save (setApiBase)
//   2. کاربران — list users, add user, delete user, change role
//   3. رمز عبور — change own password (old + new + confirm)
// ============================================
function SettingsModal({
  currentUser,
  onClose,
  showToast,
  onLogout,
  onPasswordChanged,
}: {
  currentUser: User;
  onClose: () => void;
  showToast: (msg: string) => void;
  onLogout: () => void;
  onPasswordChanged?: (user: User) => void;
}) {
  const { t } = useLang();
  const [tab, setTab] = useState<'profile' | 'users' | 'server' | 'report' | 'password' | 'activity' | 'ai' | 'quota' | 'media'>('profile');

  const tabs = [
    { key: 'profile' as const,  label: t('settings.profile.edit'), icon: '👤' },
    { key: 'users' as const,    label: currentUser.role === 'manager' ? 'کاربران و دسترسی‌ها' : t('settings.users.title'),  icon: '👥' },
    ...(usesCentralApi() && (currentUser.role === 'manager' || currentUser.permissions?.includes('manage_settings')) ? [{ key: 'media' as const, label: 'فشرده‌سازی رسانه', icon: '🗜' }] : []),
    ...(currentUser.role === 'manager' || currentUser.role === 'admin' ? [{ key: 'quota' as const, label: 'سهمیه هوش مصنوعی', icon: '📊' }] : []),
    ...(currentUser.role === 'manager' || currentUser.permissions?.includes('manage_ai_models') ? [{ key: 'ai' as const, label: 'تنظیم مدل هوش مصنوعی', icon: '🧠' }] : []),
    { key: 'report' as const,   label: t('view.reports'),           icon: '📄' },
    { key: 'activity' as const, label: t('settings.activity.title'),icon: '📋' },
    { key: 'server' as const,   label: t('settings.server.title'),  icon: '🖥' },
    { key: 'password' as const, label: t('settings.password.title'),icon: '🔑' },
  ];

  return (
    <div
      className="fixed inset-0 z-[80] flex items-stretch justify-center"
      style={{ background: 'rgba(0, 0, 0, 0.8)', backdropFilter: 'blur(8px)', animation: 'fade-in 0.2s ease-out' }}
      onClick={onClose}
    >
      <div
        className="relative flex flex-col w-full h-full"
        style={{
          width: '100%',
          maxWidth: '1000px',
          height: '100vh',
          maxHeight: '100vh',
          /* Liquid glass — same as header */
          background: 'linear-gradient(180deg, rgba(5, 80, 65, 0.95) 0%, rgba(0, 95, 75, 0.92) 50%, rgba(8, 110, 90, 0.9) 100%)',
          backdropFilter: 'blur(28px) saturate(135%)',
          WebkitBackdropFilter: 'blur(28px) saturate(135%)',
          boxShadow: '0 24px 80px rgba(0, 0, 0, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
          overflow: 'hidden',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header — compact */}
        <div
          className="flex items-center justify-between px-4 py-3 flex-shrink-0"
          style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.15)' }}
        >
          <h2 className="text-base font-bold" style={{ color: '#f0fdf4' }}>{t('settings.title')}</h2>
          <button
            onClick={onClose}
            aria-label={t('misc.close')}
            className="p-2 rounded-lg transition-colors hover:bg-white/10"
            style={{ color: 'rgba(255, 255, 255, 0.7)' }}
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Tabs — compact, wrap to multiple rows if needed */}
        <div
          className="flex flex-wrap items-center gap-1 px-3 py-2 flex-shrink-0"
          style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.1)', background: 'rgba(0, 0, 0, 0.2)' }}
        >
          {tabs.map((t) => {
            const active = tab === t.key;
            return (
              <button
                key={t.key}
                onClick={() => setTab(t.key)}
                className="flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold transition-all whitespace-nowrap"
                style={active ? {
                  background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
                  border: '1px solid rgba(255, 255, 255, 0.3)',
                  color: 'white',
                  boxShadow: '0 4px 12px rgba(0, 107, 80, 0.4)',
                } : {
                  color: 'rgba(255, 255, 255, 0.75)',
                  border: '1px solid rgba(255, 255, 255, 0.1)',
                  background: 'rgba(255, 255, 255, 0.06)',
                }}
              >
                <span style={{ fontSize: '13px' }}>{t.icon}</span>
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        {/* Body — scrollable, fills ALL remaining height */}
        <div
          className="flex-1 overflow-y-auto p-4 sm:p-5"
          style={{
            minHeight: 0,
            scrollbarWidth: 'thin',
            scrollbarColor: 'rgba(255,255,255,0.4) transparent',
            WebkitOverflowScrolling: 'touch',
          }}
        >
          {tab === 'profile' && <ProfileTab currentUser={currentUser} showToast={showToast} />}
          {tab === 'users' && <SettingsUsersTab currentUser={currentUser} showToast={showToast} />}
          {tab === 'media' && <SettingsMediaOptimizationTab showToast={showToast} />}
          {tab === 'server' && <SettingsServerTab showToast={showToast} />}
          {tab === 'report' && <SettingsReportTab showToast={showToast} />}
          {tab === 'quota' && <SettingsAiQuotaTab showToast={showToast} />}
          {tab === 'ai' && <SettingsAiTab showToast={showToast} />}
          {tab === 'activity' && <SettingsActivityTab showToast={showToast} />}
          {tab === 'password' && <SettingsPasswordTab currentUser={currentUser} showToast={showToast} onPasswordChanged={onPasswordChanged} onLogout={onLogout} />}
        </div>
      </div>
    </div>
  );
}


// --- Tab: Manager-controlled lossless image optimization ---
function SettingsMediaOptimizationTab({ showToast }: { showToast: (msg: string) => void }) {
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    api.getMediaOptimizationSettingsCentral().then((settings: any) => {
      if (active) setEnabled(settings?.enabled === true);
    }).catch((cause: any) => {
      if (active) setError(cause?.message || 'دریافت وضعیت فشرده‌سازی ناموفق بود');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  const save = async (next: boolean) => {
    setSaving(true); setError('');
    try {
      const result = await api.updateMediaOptimizationSettingsCentral(next);
      setEnabled(result?.settings?.enabled === true);
      showToast(next ? 'فشرده‌سازی برای بارگذاری‌های جدید فعال شد.' : 'فشرده‌سازی برای بارگذاری‌های جدید غیرفعال شد.');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'ذخیره تنظیمات فشرده‌سازی ناموفق بود';
      setError(message); showToast(message);
    } finally { setSaving(false); }
  };
  return (
    <div className="space-y-4">
      <div className="rounded-2xl p-4" style={{ background: 'rgba(0,0,0,.18)', border: '1px solid rgba(110,231,183,.22)' }}>
        <div className="flex items-center justify-between gap-4">
          <div>
            <h3 className="font-bold" style={{ color: '#f0fdf4' }}>کاهش حجم بدون افت کیفیت و تغییر ابعاد</h3>
            <p className="mt-1 text-xs leading-6" style={{ color: 'rgba(240,253,244,.72)' }}>در حالت روشن، فقط PNG ثابت با فشرده‌سازی بدون افت کیفیت و در صورت کاهش واقعی حجم بازفشرده می‌شود؛ سایر تصاویر یا فایل‌هایی که کوچک‌تر نمی‌شوند، بدون تغییر ذخیره می‌شوند.</p>
          </div>
          <label className="flex items-center gap-2 shrink-0 text-sm" style={{ color: '#d1fae5' }}>
            <input type="checkbox" checked={enabled} disabled={loading || saving} onChange={event => void save(event.target.checked)} style={{ width: 20, height: 20, accentColor: '#10b981' }} />
            {enabled ? 'روشن' : 'خاموش'}
          </label>
        </div>
        <p className="mt-3 text-xs leading-6" style={{ color: '#fcdba5' }}>این گزینه فقط بر بارگذاری‌های بعدی اثر دارد؛ فایل‌های فعلی تغییر نمی‌کنند و خاموش‌کردن آن نسخهٔ اصلی فایل‌های قبلاً فشرده‌شده را بازنمی‌گرداند.</p>
      </div>
      <div className="rounded-xl p-3 text-xs leading-6" style={{ background: 'rgba(0,0,0,.12)', color: 'rgba(240,253,244,.75)' }}>
        در این نسخه فقط PNG ثابت با DEFLATE بدون افت کیفیت فشرده می‌شود؛ JPEG، WebP و تصاویر متحرک فعلاً بدون تغییر باقی می‌مانند. اگر PNG کوچک‌تر نشود یا اعتبارسنجی شکست بخورد، نسخه اصلی بارگذاری می‌شود. ویدئوها با H.264 و کنترل ابعاد، مدت، فریم‌ها، صدا و SSIM پردازش می‌شوند؛ سقف فعلی ورودی ویدئو ۲۰۰ مگابایت است. کلیپ اجتماعی برندشده دوباره فشرده نمی‌شود. این قابلیت فعلاً آزمایشی است و همه مسیرهای ورود رسانه را پوشش نمی‌دهد.
      </div>
      {loading && <p className="text-xs" style={{ color: '#a7f3d0' }}>در حال دریافت وضعیت…</p>}
      {!!error && <p role="alert" className="text-xs" style={{ color: '#fecaca' }}>{error}</p>}
    </div>
  );
}

// --- Tab: Shared daily Workers AI quota (manager + admin) ---
function SettingsAiQuotaTab({ showToast }: { showToast: (msg: string) => void }) {
  const [quota, setQuota] = useState<any>(null);
  const [deepSeekBalance, setDeepSeekBalance] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const refresh = useCallback(async (notify = false) => {
    setLoading(true);
    setError('');
    try {
      const response = await fetch(getCentralApiUrl('ai-usage'), { headers: authHeaders(), cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'دریافت سهمیه هوش مصنوعی ناموفق بود');
      setQuota(data);
      const balanceResponse = await fetch(getCentralApiUrl('settings/ai/balance'), { headers: authHeaders(), cache: 'no-store' }).catch(() => null);
      if (balanceResponse) setDeepSeekBalance(await balanceResponse.json().catch(() => ({ error: 'دریافت موجودی DeepSeek ناموفق بود' })));
      if (notify) showToast('آمار مصرف سرویس‌ها و موجودی DeepSeek به‌روزرسانی شد.');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'دریافت سهمیه هوش مصنوعی ناموفق بود';
      setError(message);
      if (notify) showToast(message);
    } finally {
      setLoading(false);
    }
  }, [showToast]);
  useEffect(() => {
    let active = true;
    const loadQuota = async () => {
      try {
        const response = await fetch(getCentralApiUrl('ai-usage'), { headers: authHeaders(), cache: 'no-store' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'دریافت سهمیه هوش مصنوعی ناموفق بود');
        if (active) setQuota(data);
        const balanceResponse = await fetch(getCentralApiUrl('settings/ai/balance'), { headers: authHeaders(), cache: 'no-store' }).catch(() => null);
        if (active && balanceResponse) setDeepSeekBalance(await balanceResponse.json().catch(() => ({ error: 'دریافت موجودی DeepSeek ناموفق بود' })));
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : 'دریافت سهمیه هوش مصنوعی ناموفق بود');
      } finally {
        if (active) setLoading(false);
      }
    };
    void loadQuota();
    return () => { active = false; };
  }, []);

  const app = quota?.app;
  const budget = Number(quota?.dailyBudgetNeurons || 10000);
  const used = Number(app?.estimatedUsedNeurons || 0);
  const remaining = Number(app?.estimatedRemainingNeurons ?? budget);
  const percent = budget > 0 ? Math.min(100, Math.max(0, used / budget * 100)) : 0;
  const fmt = (value: number) => Number(value || 0).toLocaleString('fa-IR', { maximumFractionDigits: 2 });
  const models = Array.isArray(app?.models) ? app.models : [];
  const services = Array.isArray(quota?.services) ? quota.services : [];
  const analysisEstimate = app?.analysisEstimate;
  const analysisAssumptionLabel = analysisEstimate?.imageReviewSamples > 0 && analysisEstimate?.synthesisSamples > 0
    ? 'فرض محاسبه: ۳ بررسی تصویر + ۱ جمع‌بندی Workers AI'
    : analysisEstimate?.imageReviewSamples > 0
      ? 'فرض محاسبه: ۳ بررسی تصویر؛ جمع‌بندی متنی با Workers AI ثبت نشده'
      : analysisEstimate?.synthesisSamples > 0
        ? 'فرض محاسبه: ۱ جمع‌بندی متنی؛ نمونه بررسی تصویر ثبت نشده'
        : 'پس از ثبت نخستین تحلیل قابل محاسبه می‌شود';

  return (
    <div className="space-y-4">
      <div className="rounded-2xl p-4 sm:p-5" style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.14)' }}>
        <div className="flex items-center justify-between gap-3 mb-3">
          <div>
            <div className="text-lg font-bold" style={{ color: '#f0fdf4' }}>سهمیه روزانه مشترک هوش مصنوعی</div>
            <p className="text-xs mt-1" style={{ color: 'rgba(240,253,244,0.68)' }}>یک سهمیه برای کل بانک رسانه؛ مصرف مدیر و همه ادمین‌ها با هم محاسبه می‌شود. بیننده سهمیه مصرف نمی‌کند.</p>
          </div>
          <button type="button" onClick={() => void refresh(true)} disabled={loading} className="rounded-lg px-3 py-2 text-xs font-bold" style={{ color: '#f0fdf4', background: 'rgba(56,169,177,0.2)', opacity: loading ? 0.55 : 1 }}>به‌روزرسانی</button>
        </div>
        {error ? <div className="rounded-xl p-3 text-sm" style={{ background: 'rgba(248,113,113,0.12)', color: '#fecaca' }}>{error}</div> : null}
        {loading && !quota ? <div className="text-sm" style={{ color: '#d1fae5' }}>در حال دریافت آمار…</div> : null}
        {app ? <>
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-xl p-3" style={{ background: 'rgba(0,0,0,0.18)' }}>
              <div className="text-[11px]" style={{ color: 'rgba(240,253,244,0.65)' }}>سقف مرجع روزانه</div>
              <div className="text-xl font-bold mt-1" style={{ color: '#f0fdf4' }}>{fmt(budget)}</div>
              <div className="text-[10px]" style={{ color: 'rgba(240,253,244,0.55)' }}>نورون</div>
            </div>
            <div className="rounded-xl p-3" style={{ background: 'rgba(0,0,0,0.18)' }}>
              <div className="text-[11px]" style={{ color: 'rgba(240,253,244,0.65)' }}>مصرف ثبت‌شده</div>
              <div className="text-xl font-bold mt-1" style={{ color: '#fcd34d' }}>{fmt(used)}</div>
              <div className="text-[10px]" style={{ color: 'rgba(240,253,244,0.55)' }}>نورون برآوردی</div>
            </div>
            <div className="rounded-xl p-3" style={{ background: 'rgba(0,0,0,0.18)' }}>
              <div className="text-[11px]" style={{ color: 'rgba(240,253,244,0.65)' }}>{app.remainingIsUpperBound ? 'حداکثر مانده قابل محاسبه' : 'مانده محاسبه‌شده'}</div>
              <div className="text-xl font-bold mt-1" style={{ color: '#6ee7b7' }}>{fmt(remaining)}</div>
              <div className="text-[10px]" style={{ color: 'rgba(240,253,244,0.55)' }}>نورون</div>
            </div>
          </div>
          <div className="h-2 rounded-full overflow-hidden mt-4" style={{ background: 'rgba(255,255,255,0.12)' }}>
            <div className="h-full rounded-full" style={{ width: percent + '%', background: 'linear-gradient(90deg, #38A9B1, #D38EAF)' }} />
          </div>
          <div className="flex flex-wrap justify-between gap-2 mt-2 text-xs" style={{ color: 'rgba(240,253,244,0.72)' }}>
            <span>{fmt(percent)}٪ مصرف بودجه داخلی</span>
            <span>{fmt(app.inferenceCount)} فراخوانی موفق ثبت‌شده</span>
            <span>بازنشانی: {quota.resetAt ? new Date(quota.resetAt).toLocaleString('fa-IR', { timeZone: 'UTC' }) + ' UTC' : '۰۰:۰۰ UTC'}</span>
            <span>شروع ثبت: {quota.trackingStartedAt ? new Date(quota.trackingStartedAt).toLocaleString('fa-IR', { timeZone: 'UTC' }) + ' UTC' : 'پس از اجرای مهاجرت'}</span>
          </div>
          <div className="rounded-xl p-3 mt-3 flex flex-wrap items-center justify-between gap-2" style={{ background: 'rgba(56,169,177,0.10)', border: '1px solid rgba(56,169,177,0.20)' }}>
            <div>
              <div className="text-sm font-bold" style={{ color: '#f0fdf4' }}>تعداد تحلیل کامل باقی‌مانده (تخمینی)</div>
              <div className="text-[11px] mt-1" style={{ color: 'rgba(240,253,244,0.65)' }}>{analysisAssumptionLabel}</div>
            </div>
            <div className="text-2xl font-bold" style={{ color: '#6ee7b7' }}>
              {analysisEstimate?.estimatedRemainingFullAnalyses == null ? (Number(app.unmeteredCalls || 0) > 0 ? 'نامشخص؛ توکن ثبت نشده' : 'پس از اولین تحلیل کامل') : fmt(analysisEstimate.estimatedRemainingFullAnalyses)}
            </div>
          </div>
          {Number(app.unmeteredCalls || 0) > 0 ? <div className="rounded-xl p-3 mt-3 text-xs" style={{ background: 'rgba(251,191,36,0.12)', color: '#fde68a' }}>{fmt(app.unmeteredCalls)} فراخوانی موفق، توکن مصرفی قابل خواندن نداشتند؛ بنابراین مصرف محاسبه‌شده کمتر از مقدار واقعی است و مانده فقط سقف بالای قابل محاسبه است.</div> : null}
          {models.length ? <div className="mt-4 space-y-2">
            <div className="text-sm font-bold" style={{ color: '#f0fdf4' }}>تفکیک مصرف بر اساس مدل</div>
            {models.map((item: any) => <div key={item.model} className="flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-xs" style={{ background: 'rgba(0,0,0,0.14)', color: '#d1fae5' }}>
              <span className="break-all">{item.model}</span>
              <span className="whitespace-nowrap">{fmt(item.estimatedNeurons)} نورون · {fmt(item.inferenceCount)} درخواست</span>
            </div>)}
          </div> : null}
        </> : null}
      </div>
      <div className="rounded-2xl p-4" style={{ background: 'rgba(255,255,255,0.045)', border: '1px solid rgba(56,169,177,0.24)' }}>
        <div className="flex items-center justify-between gap-3 mb-3">
          <div>
            <div className="text-base font-bold" style={{ color: '#f0fdf4' }}>پوشش مصرف و سهمیهٔ همهٔ سرویس‌ها</div>
            <p className="text-xs mt-1" style={{ color: 'rgba(240,253,244,0.65)' }}>مصرف ثبت‌شدهٔ بانک‌رسانه از گزارش سهمیهٔ واقعی حساب جداست. فقط جایی مانده یا سقف نشان داده می‌شود که خود سرویس آن را گزارش کند.</p>
          </div>
          <span className="text-[10px]" style={{ color: '#a7f3d0' }}>{services.length} سرویس</span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {services.map((item: any) => (
            <div key={item.id} className="rounded-xl p-3" style={{ background: 'rgba(0,0,0,0.17)', border: '1px solid rgba(255,255,255,0.1)' }}>
              <div className="flex items-center justify-between gap-2">
                <div className="font-bold text-sm" style={{ color: '#f0fdf4' }}>{item.name}</div>
                <span className="text-[10px] rounded-full px-2 py-1" style={{ background: item.configured ? 'rgba(16,185,129,0.14)' : 'rgba(251,191,36,0.12)', color: item.configured ? '#6ee7b7' : '#fcd34d' }}>{item.configured ? 'کلید/اتصال موجود' : 'تنظیم نشده'}</span>
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-xs" style={{ color: 'rgba(240,253,244,0.8)' }}>
                <span>درخواست امروز: {item.todayRequests == null ? 'ناموجود' : fmt(item.todayRequests)}</span>
                {item.todayTokens != null ? <span>توکن امروز: {fmt(item.todayTokens)}</span> : null}
                {item.lifetimeRequests != null ? <span>درخواست کل ثبت‌شده: {fmt(item.lifetimeRequests)}</span> : null}
                {item.failedAttempts != null ? <span>خطاهای ثبت‌شده: {fmt(item.failedAttempts)}</span> : null}
              </div>
              {item.accountAnalytics?.available ? <div className="mt-2 text-xs" style={{ color: '#6ee7b7' }}>مصرف واقعی کل حساب Cloudflare: {fmt(item.accountAnalytics.totalNeurons)} نورون · ماندهٔ رایگان: {fmt(item.accountAnalytics.remainingFreeNeurons)} نورون</div> : null}
              {item.id === 'tavily' && item.accountUsage ? <div className="mt-2 space-y-1">
                {Object.entries(item.accountUsage).map(([scope, value]: [string, any]) => (
                  <div key={scope} className="text-[11px]" style={{ color: 'rgba(240,253,244,0.78)' }}>
                    Tavily {scope === 'general' ? 'کلید جست‌وجوی عمومی' : scope === 'decor' ? 'کلید متن دکور' : 'کلید تصویر دکور'}: {value?.ok ? `مصرف کلید ${value.key?.usage == null ? 'نامشخص' : fmt(value.key.usage)}${value.key?.limit == null ? ' · سقف اختصاصی ندارد/گزارش نشده' : ` از ${fmt(value.key.limit)}`}${value.key?.remaining == null ? '' : ` · مانده کلید ${fmt(value.key.remaining)}`}` : value?.configured ? 'استعلام موجودی این کلید ناموفق بود' : 'کلید این مسیر تنظیم نشده'}
                  </div>
                ))}
                {(() => {
                  const accountScope = item.accountUsage.general?.ok ? item.accountUsage.general
                    : item.accountUsage.decor?.ok ? item.accountUsage.decor : item.accountUsage.decorImages;
                  return accountScope?.ok && accountScope?.account?.usage != null ? (
                    <div className="text-[11px] font-semibold" style={{ color: '#6ee7b7' }}>
                      سهمیه حساب Tavily: {accountScope.account.plan} · مصرف {fmt(accountScope.account.usage)} از {accountScope.account.limit == null ? 'سقف نامشخص' : fmt(accountScope.account.limit)}{accountScope.account.remaining == null ? '' : ` · مانده حساب ${fmt(accountScope.account.remaining)}`}
                    </div>
                  ) : null;
                })()}
              </div> : null}
              {item.keySources ? <div className="mt-2 text-[10px] leading-5" style={{ color: 'rgba(240,253,244,0.58)' }}>منبع کلیدها — متن عمومی: {item.keySources.general} · متن دکور: {item.keySources.decor} · تصویر دکور: {item.keySources.decorImages}</div> : null}
              {item.id === 'firecrawl' && item.accountUsage?.available ? <div className="mt-2 space-y-1 text-[11px]" style={{ color: '#6ee7b7' }}>
                <div>اعتبار باقیماندهٔ تیم: {fmt(item.accountUsage.remainingCredits)} · اعتبار پایهٔ طرح: {fmt(item.accountUsage.planCredits)}</div>
                {item.accountUsage.currentPeriodCreditsUsed != null ? <div>مصرف دورهٔ جاری طبق تاریخچهٔ Firecrawl: {fmt(item.accountUsage.currentPeriodCreditsUsed)} اعتبار</div> : null}
                <div>دوره: {item.accountUsage.billingPeriodStart || 'نامشخص'} تا {item.accountUsage.billingPeriodEnd || 'نامشخص'}</div>
                <div className="text-[10px]" style={{ color: 'rgba(240,253,244,0.55)' }}>اعتبار باقیمانده می‌تواند شامل شارژ یا اعتبارهای اضافه باشد؛ از تفاضل اعتبار طرح و مانده، مصرف را محاسبه نمی‌کنیم.</div>
              </div> : null}
              {item.id === 'firecrawl' && item.accountUsage?.error ? <div className="mt-2 text-[11px]" style={{ color: '#fcd34d' }}>گزارش حساب Firecrawl: {item.accountUsage.error}</div> : null}
              {item.id === 'deepseek' && Array.isArray(deepSeekBalance?.balances) && deepSeekBalance.balances.length ? <div className="mt-2 space-y-1 text-[11px]" style={{ color: '#6ee7b7' }}>{deepSeekBalance.balances.map((balance: any) => <div key={balance.currency}>موجودی فعلی حساب: {balance.totalBalance} {balance.currency} · هدیه {balance.grantedBalance} · شارژشده {balance.toppedUpBalance}</div>)}</div> : null}
              {item.id === 'deepseek' && deepSeekBalance?.error ? <div className="text-[11px] mt-2" style={{ color: '#fcd34d' }}>{deepSeekBalance.error}</div> : null}
              <div className="text-[10px] mt-2 leading-5" style={{ color: 'rgba(240,253,244,0.55)' }}>{item.quotaSource}</div>
            </div>
          ))}
        </div>
        <div className="text-[10px] mt-3 leading-5" style={{ color: 'rgba(240,253,244,0.52)' }}>Gemini، OpenAI و Qwen خارجی: تعداد توکن/درخواست فقط از پاسخ‌های ثبت‌شدهٔ برنامه محاسبه می‌شود؛ سهمیهٔ کل حساب از API Key قابل استعلام نیست. Serper و Firecrawl: شمارش محلی درخواست‌های برنامه است، نه موجودی حساب. Tavily: اعداد چرخهٔ حساب از API رسمی و شمار روزانهٔ برنامه جداگانه‌اند.</div>
      </div>
      <div className="rounded-xl p-3 text-xs leading-6" style={{ background: 'rgba(56,169,177,0.09)', border: '1px solid rgba(56,169,177,0.18)', color: 'rgba(240,253,244,0.78)' }}>
        این عدد، مصرف Workers AI ثبت‌شده توسط خود بانک رسانه است؛ نه گزارش کل حساب Cloudflare. فعالیت سایر Workerها یا برنامه‌های همان حساب در این جمع نیست و می‌تواند سهمیه واقعی حساب را زودتر مصرف کند. نورون از تعداد توکن‌های گزارش‌شده برای هر مدل و نرخ رسمی همان مدل محاسبه می‌شود؛ اگر Cloudflare برای فراخوانی‌ای آمار توکن ندهد، آن مورد جداگانه مشخص می‌شود. تعداد تحلیل باقی‌مانده تخمینی است؛ نوع اجزای محاسبه‌شده در دادهٔ سهمیه مشخص شده است. سهمیه رایگان Cloudflare برابر ۱۰٬۰۰۰ نورون در روز است و در ۰۰:۰۰ UTC بازنشانی می‌شود. مصرف مدل‌های بیرونی مانند DeepSeek، Gemini یا OpenAI در این پنل و سهمیه نورونی Cloudflare محاسبه نمی‌شود و حساب جداگانه دارد. این پنل فقط پایش می‌کند و به‌تنهایی درخواست‌ها را در سقف ۱۰٬۰۰۰ متوقف نمی‌کند؛ در پلن پولی، مصرف بالاتر از سهمیه رایگان هزینه دارد.
      </div>
      <SettingsResearchProviderUsage />
    </div>
  );
}

function SettingsResearchProviderUsage() {
  const [snapshot, setSnapshot] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const refresh = async () => {
    setLoading(true);
    setError('');
    try {
      const response = await fetch(getCentralApiUrl('research-usage'), {
        headers: authHeaders(),
        cache: 'no-store',
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'دریافت سهمیهٔ پژوهش وب ناموفق بود.');
      setSnapshot(data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'دریافت سهمیهٔ پژوهش وب ناموفق بود.');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    let active = true;
    const loadInitialSnapshot = async () => {
      try {
        const response = await fetch(getCentralApiUrl('research-usage'), {
          headers: authHeaders(),
          cache: 'no-store',
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'دریافت سهمیهٔ پژوهش وب ناموفق بود.');
        if (active) setSnapshot(data);
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : 'دریافت سهمیهٔ پژوهش وب ناموفق بود.');
      } finally {
        if (active) setLoading(false);
      }
    };
    void loadInitialSnapshot();
    return () => { active = false; };
  }, []);
  const number = (value: unknown) => value == null || !Number.isFinite(Number(value)) ? 'نامشخص' : Number(value).toLocaleString('fa-IR');
  const scopes = snapshot ? [
    { id: 'general', label: 'Tavily · پژوهش متنی عمومی', source: snapshot.keySources?.general, scope: snapshot.general },
    { id: 'decor', label: 'Tavily · پژوهش متنی دکور', source: snapshot.keySources?.decor, scope: snapshot.decor },
    { id: 'decorImages', label: 'Tavily · جست‌وجوی تصویر', source: snapshot.keySources?.decorImages, scope: snapshot.decorImages },
  ] : [];
  return (
    <div className="rounded-xl p-3 space-y-3" style={{ background: 'rgba(0,0,0,0.18)', border: '1px solid rgba(211,142,175,0.32)' }}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-bold" style={{ color: '#f5d0e5' }}>سهمیهٔ مستقل پژوهش وب و تصاویر</div>
          <p className="text-[10px] mt-1" style={{ color: 'rgba(240,253,244,0.62)' }}>کلیدهای Tavily جداگانه سنجیده می‌شوند؛ این مصرف با سهمیهٔ Workers AI یکی نیست.</p>
        </div>
        <button type="button" onClick={() => void refresh()} disabled={loading} className="rounded-lg px-3 py-1.5 text-[11px] disabled:opacity-50" style={{ background: 'rgba(211,142,175,0.16)', color: '#fbcfe8', border: '1px solid rgba(211,142,175,0.35)' }}>{loading ? 'در حال دریافت…' : 'به‌روزرسانی'}</button>
      </div>
      {error ? <div className="text-xs" style={{ color: '#fca5a5' }}>{error}</div> : null}
      {snapshot ? (
        <>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            {scopes.map(item => (
              <div key={item.id} className="rounded-lg p-3 space-y-1" style={{ background: 'rgba(255,255,255,0.045)', border: '1px solid rgba(211,142,175,0.16)' }}>
                <div className="text-xs font-bold" style={{ color: '#fbcfe8' }}>{item.label}</div>
                <div className="text-[10px]" style={{ color: 'rgba(240,253,244,0.58)' }}>منبع کلید: {item.source || 'تنظیم نشده'}</div>
                <div className="text-[11px]" style={{ color: item.scope?.ok ? '#86efac' : item.scope?.configured ? '#fcd34d' : '#cbd5e1' }}>{!item.scope?.configured ? 'کلید پیکربندی نشده' : item.scope?.ok ? 'اتصال موفق' : item.scope?.error || 'وضعیت نامشخص'}</div>
                <div className="text-[11px]" style={{ color: '#eafff6' }}>مصرف کلید: {number(item.scope?.key?.usage)} / {number(item.scope?.key?.limit)}</div>
                <div className="text-[11px]" style={{ color: '#a7f3d0' }}>باقی‌ماندهٔ کلید: {number(item.scope?.key?.remaining)}</div>
                {item.scope?.account ? <div className="text-[10px]" style={{ color: 'rgba(240,253,244,0.62)' }}>حساب {item.scope.account.plan || ''}: {number(item.scope.account.usage)} / {number(item.scope.account.limit)}</div> : null}
              </div>
            ))}
          </div>
          <div className="rounded-lg p-3" style={{ background: 'rgba(255,255,255,0.04)' }}>
            <div className="text-xs font-bold mb-2" style={{ color: '#fbcfe8' }}>Serper · شمارش محلی درخواست‌ها</div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-[11px]" style={{ color: '#eafff6' }}>
              <div>امروز: {number(snapshot.serper?.today?.total)}</div>
              <div>متن عمومی: {number(snapshot.serper?.today?.general)}</div>
              <div>دکور: {number(snapshot.serper?.today?.decor)}</div>
              <div>تصاویر: {number(snapshot.serper?.today?.images)}</div>
            </div>
            <div className="text-[10px] mt-2" style={{ color: 'rgba(240,253,244,0.55)' }}>شمارش محلی مادام‌العمر: {number(snapshot.serper?.lifetime?.total)} درخواست · این عدد موجودی حساب Serper نیست.</div>
          </div>
          <div className="text-[10px]" style={{ color: 'rgba(240,253,244,0.5)' }}>آخرین بررسی: {snapshot.checkedAt || 'نامشخص'} · استعلام Tavily فقط‌خواندنی است و اعتبار جست‌وجو مصرف نمی‌کند.</div>
        </>
      ) : null}
    </div>
  );
}

// --- Tab: Shared AI configuration ---
function SettingsAiTab({ showToast }: { showToast: (msg: string) => void }) {
  const [model, setModel] = useState('deepseek-v4-pro');
  const [textProvider, setTextProvider] = useState<'gemini' | 'openai' | 'qwen-workers-ai'>('qwen-workers-ai');
  const [optimizationProvider, setOptimizationProvider] = useState<'auto' | 'gemini' | 'openai' | 'workers-ai'>('auto');
  const [geminiModel, setGeminiModel] = useState('gemini-2.5-flash');
  const [openaiModel, setOpenaiModel] = useState('gpt-4.1-mini');
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [openaiApiKey, setOpenaiApiKey] = useState('');
  const [fallbackMode, setFallbackMode] = useState<'manual' | 'workers-ai'>('manual');
  const [visionProvider, setVisionProvider] = useState<'gemini' | 'openai' | 'qwen-workers-ai'>('qwen-workers-ai');
  const [qwenApiKey, setQwenApiKey] = useState('');
  const [qwenEndpoint, setQwenEndpoint] = useState('');
  const [providers, setProviders] = useState<{ deepseekText: boolean; deepseekVision: boolean; workersAi: boolean; gemini: boolean; openai: boolean; qwen: boolean }>({ deepseekText: false, deepseekVision: false, workersAi: false, gemini: false, openai: false, qwen: false });
  const [loading, setLoading] = useState(true), [saving, setSaving] = useState(false);
  const [balance, setBalance] = useState<{ configured?: boolean; isAvailable?: boolean; balances?: Array<{ currency: string; totalBalance: string; grantedBalance: string; toppedUpBalance: string }>; checkedAt?: string; error?: string } | null>(null);
  const [balanceLoading, setBalanceLoading] = useState(false);
  const refreshBalance = useCallback(async (notify = false) => {
    setBalanceLoading(true);
    try {
      const response = await fetch(getCentralApiUrl('settings/ai/balance'), { headers: authHeaders(), cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'دریافت موجودی DeepSeek ناموفق بود');
      setBalance(data);
      if (notify) showToast(data.error || 'موجودی DeepSeek به‌روزرسانی شد.');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'دریافت موجودی DeepSeek ناموفق بود';
      setBalance({ configured: true, error: message });
      if (notify) showToast(message);
    } finally { setBalanceLoading(false); }
  }, [showToast]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(getCentralApiUrl('settings/ai'), { headers: authHeaders(), cache: 'no-store' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'دریافت تنظیمات هوش مصنوعی ناموفق بود');
        if (cancelled) return;
        if (data.deepSeekModel === 'deepseek-flash' || data.deepSeekModel === 'deepseek-v4-pro') setModel(data.deepSeekModel);
        const configuredDecorProvider = ['gemini', 'openai', 'qwen-workers-ai'].includes(data.decorProvider) ? data.decorProvider
          : ['gemini', 'openai', 'qwen-workers-ai'].includes(data.visionProvider) ? data.visionProvider : 'qwen-workers-ai';
        setTextProvider(configuredDecorProvider);
        setVisionProvider(configuredDecorProvider);
        setOptimizationProvider(['auto', 'gemini', 'openai', 'workers-ai'].includes(data.optimizationProvider) ? data.optimizationProvider : 'auto');
        if (data.geminiModel === 'gemini-2.5-pro' || data.geminiModel === 'gemini-2.5-flash') setGeminiModel(data.geminiModel);
        if (data.openaiModel === 'gpt-4.1' || data.openaiModel === 'gpt-4.1-mini') setOpenaiModel(data.openaiModel);
        setFallbackMode(data.fallbackMode === 'workers-ai' ? 'workers-ai' : 'manual');
        
        setQwenEndpoint(typeof data.qwenEndpoint === 'string' ? data.qwenEndpoint : '');
        setProviders(data.providers || { deepseekText: false, deepseekVision: false, workersAi: false, gemini: false, openai: false, qwen: false });
        void refreshBalance(false);
      } catch (error) { if (!cancelled) showToast(error instanceof Error ? error.message : 'دریافت تنظیمات هوش مصنوعی ناموفق بود'); }
      finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [showToast, refreshBalance]);
  const save = async () => {
    setSaving(true);
    try {
      const payload = {
        deepSeekModel: model, optimizationProvider, textProvider: visionProvider, decorProvider: visionProvider, geminiModel, openaiModel, fallbackMode, visionProvider, qwenEndpoint,
        ...(geminiApiKey.trim() ? { geminiApiKey: geminiApiKey.trim() } : {}),
        ...(openaiApiKey.trim() ? { openaiApiKey: openaiApiKey.trim() } : {}),
        ...(qwenApiKey.trim() ? { qwenApiKey: qwenApiKey.trim() } : {}),
      };
      const response = await fetch(getCentralApiUrl('settings/ai'), { method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() }, body: JSON.stringify(payload) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'ذخیره تنظیمات مدل ناموفق بود');
      setGeminiApiKey('');
      setOpenaiApiKey('');
      setQwenApiKey('');
      setProviders(data.providers || providers);
      showToast('اتصال‌ها و تنظیمات موتورهای هوش مصنوعی برای همه کاربران ذخیره شد.');
    } catch (error) { showToast(error instanceof Error ? error.message : 'ذخیره تنظیمات ناموفق بود'); }
    finally { setSaving(false); }
  };
  const testProvider = async (provider: 'gemini' | 'openai' | 'qwen' | 'qwen-workers-ai' | 'moondream-workers-ai' | 'mistral-workers-ai') => {
    setSaving(true);
    try {
      const response = await fetch(getCentralApiUrl('settings/ai/test'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ provider }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.error || 'آزمون اتصال ناموفق بود');
      showToast('آزمون تصویری ' + (provider === 'gemini' ? 'Gemini' : provider === 'openai' ? 'OpenAI' : provider === 'moondream-workers-ai' ? 'Moondream' : provider === 'mistral-workers-ai' ? 'Mistral' : provider === 'qwen-workers-ai' ? 'Qwen روی Cloudflare' : 'Qwen') + ' موفق بود؛ مدل ' + data.model + ' تصویر را دریافت و پاسخ داد.');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'آزمون اتصال ناموفق بود');
    } finally { setSaving(false); }
  };
  return (
    <div className="space-y-5">
      <div className="rounded-2xl p-4" style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(56,169,177,0.3)' }}>
        <div className="text-lg font-bold mb-1" style={{ color: '#f0fdf4' }}>موتور مستقل بهینه‌سازی متن برنامه</div>
        <p className="text-sm mb-3" style={{ color: 'rgba(240,253,244,0.72)' }}>این انتخاب از مدل تحلیل دکور جداست. در حالت خودکار، ابتدا Gemini، سپس OpenAI و در پایان Workers AI امتحان می‌شود؛ اگر Workers AI به سقف نورون برسد، مسیر به سرویس بیرونیِ دارای کلید معتبر برمی‌گردد. متن اصلی فقط پس از تأیید شما جایگزین می‌شود.</p>
        <label className="block text-xs font-bold mb-2" style={{ color: '#99f6e4' }}>ارائه‌دهندهٔ اصلی بهینه‌سازی متن</label>
        <select value={optimizationProvider} onChange={(event) => setOptimizationProvider(event.target.value as 'auto' | 'gemini' | 'openai' | 'workers-ai')} disabled={loading || saving} className="w-full rounded-xl p-3" style={{ color: '#f0fdf4', background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(255,255,255,0.2)' }}>
          <option value="auto">خودکار؛ Gemini ← OpenAI ← Workers AI</option>
          <option value="gemini">Gemini در اولویت</option>
          <option value="openai">OpenAI در اولویت</option>
          <option value="workers-ai">Workers AI در اولویت؛ سپس سرویس‌های بیرونی</option>
        </select>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-4">
          <div className="space-y-2">
            <label className="block text-xs font-bold" style={{ color: '#99f6e4' }}>کلید API گوگل Gemini برای بهینه‌سازی و پشتیبان</label>
            <input type="password" autoComplete="new-password" value={geminiApiKey} onChange={(event) => setGeminiApiKey(event.target.value)} placeholder={providers.gemini ? 'کلید قبلی ذخیره است؛ برای جایگزینی وارد کنید' : 'کلید Gemini را وارد کنید'} disabled={loading || saving} className="w-full rounded-xl p-3" dir="ltr" style={{ color: '#f0fdf4', background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(255,255,255,0.2)' }} />
            <div className="text-xs" style={{ color: providers.gemini ? '#6ee7b7' : '#fcd34d' }}>{providers.gemini ? 'کلید Gemini ذخیره شده است' : 'کلید Gemini ثبت نشده است'}</div>
            <button type="button" onClick={() => void testProvider('gemini')} disabled={loading || saving || !providers.gemini} className="rounded-lg px-3 py-2 text-xs" style={{ color: '#f0fdf4', background: 'rgba(56,169,177,0.2)', opacity: !providers.gemini ? 0.5 : 1 }}>تست اتصال Gemini</button>
          </div>
          <div className="space-y-2">
            <label className="block text-xs font-bold" style={{ color: '#99f6e4' }}>کلید API اوپن‌ای‌آی برای بهینه‌سازی و پشتیبان</label>
            <input type="password" autoComplete="new-password" value={openaiApiKey} onChange={(event) => setOpenaiApiKey(event.target.value)} placeholder={providers.openai ? 'کلید قبلی ذخیره است؛ برای جایگزینی وارد کنید' : 'کلید OpenAI را وارد کنید'} disabled={loading || saving} className="w-full rounded-xl p-3" dir="ltr" style={{ color: '#f0fdf4', background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(255,255,255,0.2)' }} />
            <div className="text-xs" style={{ color: providers.openai ? '#6ee7b7' : '#fcd34d' }}>{providers.openai ? 'کلید OpenAI ذخیره شده است' : 'کلید OpenAI ثبت نشده است'}</div>
            <button type="button" onClick={() => void testProvider('openai')} disabled={loading || saving || !providers.openai} className="rounded-lg px-3 py-2 text-xs" style={{ color: '#f0fdf4', background: 'rgba(56,169,177,0.2)', opacity: !providers.openai ? 0.5 : 1 }}>تست اتصال OpenAI</button>
          </div>
        </div>
        <p className="text-[11px] mt-3" style={{ color: 'rgba(240,253,244,0.58)' }}>کلیدها با AES-GCM در D1 رمزنگاری می‌شوند؛ در پاسخ API، گزارش‌ها یا کد مرورگر نمایش داده نمی‌شوند. اگر کلید هیچ سرویس بیرونی ثبت نشده باشد و سهمیهٔ Workers AI تمام شده باشد، بهینه‌سازی با پیام روشن متوقف می‌شود.</p>
      </div>
      <div className="rounded-2xl p-4" style={{ background: 'rgba(255,255,255,0.045)', border: '1px solid rgba(56,169,177,0.22)' }}>
        <div className="text-base font-bold mb-1" style={{ color: '#f0fdf4' }}>Qwen خارجی برای تحلیل تصویر دکور</div>
        <p className="text-xs mb-3" style={{ color: 'rgba(240,253,244,0.66)' }}>این کلید برای اتصال آزمایشی به Qwen خارجی است. مسیر فعال تحلیل دکور اکنون از Qwen Workers AI روی Cloudflare استفاده می‌کند و این کلید/Endpoint خارجی در تحلیل جاری مصرف نمی‌شود؛ برای Qwen فعال، کلید جداگانه لازم نیست.</p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="space-y-2">
            <label className="block text-xs font-bold" style={{ color: '#99f6e4' }}>کلید API Qwen خارجی</label>
            <input type="password" autoComplete="new-password" value={qwenApiKey} onChange={(event) => setQwenApiKey(event.target.value)} placeholder={providers.qwen ? 'کلید قبلی ذخیره است؛ برای جایگزینی وارد کنید' : 'کلید Qwen را وارد کنید'} disabled={loading || saving} className="w-full rounded-xl p-3" dir="ltr" style={{ color: '#f0fdf4', background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(255,255,255,0.2)' }} />
            <div className="text-xs" style={{ color: providers.qwen ? '#6ee7b7' : '#fcd34d' }}>{providers.qwen ? 'کلید Qwen خارجی ذخیره شده است' : 'کلید Qwen خارجی ثبت نشده است'}</div>
            <button type="button" onClick={() => void testProvider('qwen')} disabled={loading || saving || !providers.qwen} className="rounded-lg px-3 py-2 text-xs" style={{ color: '#f0fdf4', background: 'rgba(56,169,177,0.2)', opacity: !providers.qwen ? 0.5 : 1 }}>تست اتصال Qwen خارجی</button>
          </div>
          <div className="space-y-2">
            <label className="block text-xs font-bold" style={{ color: '#99f6e4' }}>Endpoint سفارشی Qwen خارجی (در مسیر فعلی غیرفعال)</label>
            <input type="text" value={qwenEndpoint} onChange={(event) => setQwenEndpoint(event.target.value)} placeholder="در صورت استفاده از endpoint اختصاصی" disabled={loading || saving} className="w-full rounded-xl p-3" dir="ltr" style={{ color: '#f0fdf4', background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(255,255,255,0.2)' }} />
            <p className="text-[10px]" style={{ color: 'rgba(240,253,244,0.55)' }}>برای ذخیرهٔ کلید و endpoint از دکمهٔ «ذخیره تنظیمات مشترک» پایین همین صفحه استفاده کن.</p>
          </div>
        </div>
      </div>
      <div className="rounded-2xl p-4" style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.14)' }}>
        <div className="text-lg font-bold mb-1" style={{ color: '#f0fdf4' }}>تنظیم مدل اصلی تحلیل دکور</div>
        <p className="text-sm mb-4" style={{ color: 'rgba(240,253,244,0.72)' }}>مدل اصلی فقط برای بررسی تصاویر دکور و پیشنهاد مقادیر مستند برای فیلدهای خالی دکور استفاده می‌شود؛ اطلاعات محتوایی برنامه و ظرفیت بهره‌برداری در این مسیر تحلیل یا پیشنهاد نمی‌شوند. Qwen 3.8 روی Cloudflare کلید جداگانه نمی‌خواهد و سهمیه روزانه Workers AI محدود است. اگر سهمیهٔ مشترک Cloudflare Workers AI تمام شود، تصاویر باقی‌مانده و گزارش متنی به DeepSeek منتقل می‌شوند؛ پس از اتمام سهمیه Cloudflare هیچ مدل Cloudflare دیگری اجرا نمی‌شود. کلیدهای Gemini و OpenAI به‌صورت رمزنگاری‌شده در سرور ذخیره می‌شوند.</p>
        <label className="block text-xs font-bold mb-2" style={{ color: '#99f6e4' }}>مدل اصلی تحلیل دکور</label>
        <select value={visionProvider} onChange={(event) => { const provider = event.target.value as 'gemini' | 'openai' | 'qwen-workers-ai'; setVisionProvider(provider); setTextProvider(provider); }} disabled={loading || saving} className="w-full rounded-xl p-3" style={{ color: '#f0fdf4', background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(255,255,255,0.2)' }}>
          <option value="qwen-workers-ai">Qwen 3.8 27B — Cloudflare (بدون کلید جداگانه)</option>
          <option value="gemini">Google Gemini</option>
          <option value="openai">OpenAI GPT</option>
        </select>
        <p className="text-xs mt-2" style={{ color: 'rgba(240,253,244,0.72)' }}>تشخیص تصویر، بررسی دکور و ساخت پیشنهاد فیلدهای خالی ابتدا با همین مدل انجام می‌شوند؛ جایگزینی‌ها فقط به‌صورت ترتیبی و در شرایط مشخص‌شده اجرا می‌شوند.</p>
        {visionProvider === 'qwen-workers-ai' ? <div className="mt-2"><button type="button" onClick={() => void testProvider('qwen-workers-ai')} disabled={loading || saving || !providers.workersAi} className="rounded-lg px-3 py-2 text-xs" style={{ color: '#f0fdf4', background: 'rgba(56,169,177,0.2)' }}>آزمایش مدل اصلی Qwen</button></div> : null}
        {textProvider === 'gemini' || visionProvider === 'gemini' ? (
          <div className="mt-4 space-y-2">
            <label className="block text-xs font-bold" style={{ color: '#99f6e4' }}>مدل Gemini</label>
            <select value={geminiModel} onChange={(event) => setGeminiModel(event.target.value)} disabled={loading || saving} className="w-full rounded-xl p-3" style={{ color: '#f0fdf4', background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(255,255,255,0.2)' }}>
              <option value="gemini-2.5-flash">Gemini 2.5 Flash — سریع‌تر و اقتصادی‌تر</option>
              <option value="gemini-2.5-pro">Gemini 2.5 Pro — تحلیل عمیق‌تر</option>
            </select>
            <div className="flex items-center justify-between gap-2 flex-wrap text-xs">
              <span style={{ color: providers.gemini ? '#6ee7b7' : '#fcd34d' }}>{providers.gemini ? 'کلید Gemini ذخیره شده است' : 'کلید Gemini هنوز ثبت نشده است'}</span>
              <button type="button" onClick={() => void testProvider('gemini')} disabled={loading || saving || !providers.gemini} className="rounded-lg px-3 py-2" style={{ color: '#f0fdf4', background: 'rgba(56,169,177,0.2)' }}>آزمایش تحلیل تصویر</button>
            </div>
          </div>
        ) : null}
        {textProvider === 'openai' || visionProvider === 'openai' ? (
          <div className="mt-4 space-y-2">
            <label className="block text-xs font-bold" style={{ color: '#99f6e4' }}>مدل OpenAI</label>
            <select value={openaiModel} onChange={(event) => setOpenaiModel(event.target.value)} disabled={loading || saving} className="w-full rounded-xl p-3" style={{ color: '#f0fdf4', background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(255,255,255,0.2)' }}>
              <option value="gpt-4.1-mini">GPT-4.1 mini — سریع‌تر و اقتصادی‌تر</option>
              <option value="gpt-4.1">GPT-4.1 — تحلیل عمیق‌تر</option>
            </select>
            <div className="flex items-center justify-between gap-2 flex-wrap text-xs">
              <span style={{ color: providers.openai ? '#6ee7b7' : '#fcd34d' }}>{providers.openai ? 'کلید OpenAI ذخیره شده است' : 'کلید OpenAI هنوز ثبت نشده است'}</span>
              <button type="button" onClick={() => void testProvider('openai')} disabled={loading || saving || !providers.openai} className="rounded-lg px-3 py-2" style={{ color: '#f0fdf4', background: 'rgba(56,169,177,0.2)' }}>آزمایش تحلیل تصویر</button>
            </div>
          </div>
        ) : null}
        <div className="mt-4 rounded-xl p-3 text-xs space-y-2" style={{ background: 'rgba(56,169,177,0.10)', color: '#d1fae5' }}><p>جایگزین‌های خودکار در خطای فنی: برای Qwen ابتدا Moondream 3.1 و سپس Mistral Small 3.1؛ برای Gemini یا GPT ابتدا Qwen و سپس Moondream و Mistral. اگر سهمیهٔ مشترک Cloudflare Workers AI تمام شود، فقط تصاویر باقی‌مانده به DeepSeek Flash Vision و گزارش متنی به DeepSeek Flash منتقل می‌شوند؛ پس از اتمام سهمیه Cloudflare، Llama و سایر مدل‌های Cloudflare اجرا نمی‌شوند.</p><div className="flex flex-wrap gap-2"><button type="button" onClick={() => void testProvider('moondream-workers-ai')} disabled={loading || saving || !providers.workersAi} className="rounded-lg px-3 py-2" style={{ color: '#f0fdf4', background: 'rgba(56,169,177,0.2)' }}>آزمایش Moondream</button><button type="button" onClick={() => void testProvider('mistral-workers-ai')} disabled={loading || saving || !providers.workersAi} className="rounded-lg px-3 py-2" style={{ color: '#f0fdf4', background: 'rgba(56,169,177,0.2)' }}>آزمایش Mistral</button></div></div>
        <label className="block text-xs font-bold mt-4 mb-2" style={{ color: '#99f6e4' }}>جایگزینی خودکار در صورت خطای فنی مدل اصلی</label>
        <select value={fallbackMode} onChange={(event) => setFallbackMode(event.target.value as 'manual' | 'workers-ai')} disabled={loading || saving} className="w-full rounded-xl p-3" style={{ color: '#f0fdf4', background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(255,255,255,0.2)' }}>
          <option value="manual">در خطای فنی فقط اعلام خطا؛ جایگزینی DeepSeek پس از اتمام سهمیهٔ مشترک Cloudflare Workers AI همچنان فعال است</option><option value="workers-ai">در خطای فنی: Moondream سپس Mistral برای تصویر و Llama برای گزارش؛ پس از اتمام سهمیهٔ مشترک Cloudflare Workers AI: فقط DeepSeek</option>
        </select>
        <button type="button" onClick={save} disabled={loading || saving} className="btn-enter-premium w-full mt-3" style={{ opacity: loading || saving ? 0.55 : 1 }}>{saving ? 'در حال ذخیره…' : 'ذخیره تنظیمات مشترک برای همه کاربران'}</button>
      </div>
      <div className="rounded-2xl p-4 space-y-3" style={{ background: 'rgba(0,0,0,0.16)', border: '1px solid rgba(56,169,177,0.28)' }}>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <div className="font-bold" style={{ color: '#f0fdf4' }}>اعتبار حساب DeepSeek</div>
            <p className="text-xs mt-1" style={{ color: 'rgba(240,253,244,0.68)' }}>موجودی واقعی حساب متصل؛ شامل اعتبار هدیه و مبلغ شارژشده</p>
          </div>
          <button type="button" onClick={() => void refreshBalance(true)} disabled={balanceLoading || loading} className="rounded-lg px-3 py-2 text-xs font-bold" style={{ color: '#f0fdf4', background: 'rgba(56,169,177,0.2)', border: '1px solid rgba(56,169,177,0.35)', opacity: balanceLoading || loading ? 0.55 : 1 }}>
            {balanceLoading ? 'در حال دریافت…' : 'به‌روزرسانی موجودی'}
          </button>
        </div>
        {balanceLoading && !balance ? <p className="text-sm" style={{ color: '#fcdba5' }}>در حال خواندن موجودی حساب…</p> : null}
        {balance?.error ? <p className="text-sm" style={{ color: '#fcdba5' }}>{balance.error}</p> : null}
        {Array.isArray(balance?.balances) && balance.balances.length ? (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {balance.balances.map((item) => <div key={item.currency} className="rounded-xl p-3" style={{ background: 'rgba(255,255,255,0.06)' }}>
              <div className="text-xs" style={{ color: 'rgba(240,253,244,0.68)' }}>موجودی کل · {item.currency}</div>
              <div className="text-xl font-bold mt-1" dir="ltr" style={{ color: '#6ee7b7' }}>{item.totalBalance} {item.currency}</div>
              <div className="text-xs mt-2" style={{ color: 'rgba(240,253,244,0.72)' }}>هدیه: <span dir="ltr">{item.grantedBalance} {item.currency}</span></div>
              <div className="text-xs mt-1" style={{ color: 'rgba(240,253,244,0.72)' }}>شارژشده: <span dir="ltr">{item.toppedUpBalance} {item.currency}</span></div>
            </div>)}
          </div>
        ) : null}
        {typeof balance?.isAvailable === 'boolean' ? <div className="text-xs font-bold" style={{ color: balance.isAvailable ? '#6ee7b7' : '#fca5a5' }}>{balance.isAvailable ? 'حساب برای درخواست‌های API اعتبار دارد' : 'موجودی برای درخواست‌های API کافی نیست'}</div> : null}
        {balance?.checkedAt ? <div className="text-[11px]" style={{ color: 'rgba(240,253,244,0.55)' }}>آخرین بررسی: {new Date(balance.checkedAt).toLocaleString('fa-IR')}</div> : null}
        <p className="text-[11px]" style={{ color: 'rgba(240,253,244,0.55)' }}>این API موجودی فعلی را گزارش می‌کند؛ تاریخچهٔ مصرف و سهمیهٔ روزانه/ماهانه را ارائه نمی‌دهد.</p>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {[
          { id: 'deepseekText', name: 'DeepSeek Flash متن', detail: 'جایگزین گزارش متنی فقط پس از اتمام سهمیه مشترک Qwen؛ بدون Llama یا مدل Cloudflare دیگر' },
          { id: 'deepseekVision', name: 'DeepSeek Flash Vision', detail: 'بررسی تصاویر باقی‌مانده پس از اتمام سهمیهٔ مشترک Cloudflare Workers AI؛ تصاویر تأییدشده قبلی دوباره تحلیل نمی‌شوند' },
          { id: 'workersAi', name: 'Cloudflare Workers AI', detail: 'Qwen 3.8 مدل اصلی؛ Moondream و Mistral فقط در خطای فنی با سهمیه باقی‌مانده؛ پس از اتمام سهمیه، DeepSeek' },
          { id: 'gemini', name: 'Google Gemini', detail: 'قابل انتخاب به‌عنوان مدل اصلی تمام مراحل تحلیل دکور' },
          { id: 'openai', name: 'OpenAI API', detail: 'قابل انتخاب به‌عنوان مدل اصلی تمام مراحل تحلیل دکور' },
        ].map((item) => {
          const ready = providers[item.id as keyof typeof providers];
          return <div key={item.id} className="rounded-xl p-3" style={{ background: 'rgba(0,0,0,0.16)', border: '1px solid rgba(255,255,255,0.12)' }}>
            <div className="font-bold" style={{ color: '#f0fdf4' }}>{item.name}</div><div className="text-xs mt-1" style={{ color: 'rgba(240,253,244,0.68)' }}>{item.detail}</div>
            <div className="text-xs mt-2" style={{ color: ready ? '#6ee7b7' : '#fcd34d' }}>{ready ? (item.id === 'workersAi' ? 'Binding با نام AI متصل است' : 'کلید سرور موجود است') : (item.id === 'workersAi' ? 'Binding با نام AI متصل نیست' : 'کلید سرور تنظیم نشده')}</div>
          </div>;
        })}
      </div>
      <p className="text-xs" style={{ color: 'rgba(240,253,244,0.68)' }}>برای جداسازی واقعی کلیدها، در Secrets مربوط به Worker کلیدهای مستقل برای تحلیل متنی و تصویری DeepSeek تعریف کنید؛ اگر کلید اختصاصی هر مسیر موجود نباشد، سامانه از کلید مشترک قبلی استفاده می‌کند. پس از اتمام سهمیهٔ مشترک Cloudflare Workers AI، DeepSeek Flash Vision تصاویر باقی‌مانده و DeepSeek Flash گزارش متنی را انجام می‌دهد؛ در این وضعیت هیچ مدل Cloudflare دیگری فراخوانی نمی‌شود. Llama فقط برای خطای فنی Qwen در زمانی که سهمیه Cloudflare هنوز باقی است مجاز است. Workers AI کلید جداگانه ندارد و از Binding با نام AI استفاده می‌کند. کلیدهای Gemini و OpenAI از همین صفحه دریافت، با AES-GCM رمزنگاری و در پایگاه مرکزی نگهداری می‌شوند؛ کلید خام هرگز در پاسخ API یا کد مرورگر ذخیره نمی‌شود.</p>
    </div>
  );
}
// --- Tab: Profile (iPhone Contacts style) ---
function ProfileTab({ currentUser, showToast }: { currentUser: User; showToast: (msg: string) => void }) {
  const { t } = useLang();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(currentUser.name || '');
  const [username, setUsername] = useState(currentUser.username || '');
  const [phone, setPhone] = useState(currentUser.phone || '');
  const [jobTitle, setJobTitle] = useState(currentUser.jobTitle || '');
  const [deputy, setDeputy] = useState(currentUser.deputy || '');
  const [avatar, setAvatar] = useState(currentUser.avatar || '');
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);

  const roleLabels: Record<string, string> = { admin: 'مدیر سیستم', manager: 'مدیر', viewer: 'بیننده' };

  const handleSave = async () => {
    setSaving(true);
    try {
      let avatarToSave = avatar;
      if (avatarFile) {
        const preparedFile = usesCentralApi() ? await api.prepareCentralMediaFile(avatarFile) : avatarFile;
        if (usesCentralApi()) {
          const formData = new FormData();
          formData.append('file', preparedFile);
          const uploadResponse = await fetchWithSessionRecovery(getCentralApiUrl('profile/avatar'), {
            method: 'POST', cache: 'no-store', headers: authHeaders(), body: formData,
          });
          if (await confirmSessionExpiry(uploadResponse)) return;
          const uploadResult = await uploadResponse.json().catch(() => ({}));
          if (!uploadResponse.ok || uploadResult.error) throw new Error(uploadResult.error || 'بارگذاری تصویر پروفایل ناموفق بود.');
          avatarToSave = String(uploadResult.avatar || '').trim();
          if (!avatarToSave.startsWith('/api/media/')) throw new Error('نشانی رسانهٔ پروفایل معتبر نیست.');
        } else {
          avatarToSave = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('خواندن تصویر ناموفق بود'));
            reader.onerror = () => reject(new Error('خواندن تصویر ناموفق بود'));
            reader.readAsDataURL(preparedFile);
          });
        }
      }
      const savedProfile = await api.updateProfile({ username: username.trim(), name, phone, jobTitle, deputy, avatar: avatarToSave });
      localStorage.setItem('bankresaneh_user', JSON.stringify(savedProfile));
      showToast(t('settings.profile.saved'));
      setEditing(false);
      window.location.reload();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'ذخیره پروفایل ناموفق بود');
    } finally {
      setSaving(false);
    }
  };

  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const prepared = await prepareProfileAvatar(file);
      setAvatarFile(prepared);
      setAvatar(URL.createObjectURL(prepared));
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'پردازش عکس ناموفق بود');
    } finally {
      e.target.value = '';
    }
  };

  return (
    <div className="space-y-6">
      {/* Avatar — large square like iPhone Contacts */}
      <div className="flex flex-col items-center gap-3">
        <div
          className="relative"
          style={{ width: '120px', height: '120px' }}
        >
          {avatar ? (
            <img
              src={avatar}
              alt={name}
              style={{
                width: '120px', height: '120px', borderRadius: '24px', objectFit: 'cover',
                border: '3px solid rgba(255, 255, 255, 0.3)',
                boxShadow: '0 8px 24px rgba(0, 0, 0, 0.3)',
              }}
            />
          ) : (
            <div
              style={{
                width: '120px', height: '120px', borderRadius: '24px',
                background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: '48px', fontWeight: 900, color: '#fff',
                border: '3px solid rgba(255, 255, 255, 0.3)',
                boxShadow: '0 8px 24px rgba(0, 0, 0, 0.3)',
              }}
            >
              {(name || currentUser.username).charAt(0).toUpperCase()}
            </div>
          )}
          {editing && (
            <label
              style={{
                position: 'absolute', bottom: '-4px', right: '-4px',
                width: '36px', height: '36px', borderRadius: '50%',
                background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
                border: '2px solid rgba(255, 255, 255, 0.4)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                cursor: 'pointer', boxShadow: '0 4px 12px rgba(0, 0, 0, 0.3)',
              }}
            >
              <svg className="w-4 h-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 9a2 2 0 012-2h.93a2 2 0 001.66-.9l.82-1.2A2 2 0 0110.07 4h3.86a2 2 0 011.66.9l.82 1.2a2 2 0 001.66.9H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 13a3 3 0 11-6 0 3 3 0 016 0z" />
              </svg>
              <input type="file" accept="image/jpeg,image/png,image/webp" onChange={handleAvatarUpload} style={{ display: 'none' }} />
            </label>
          )}
        </div>
        <div className="text-center">
          <div style={{ fontSize: '20px', fontWeight: 800, color: '#f0fdf4' }}>{name || currentUser.username}</div>
          <div style={{ fontSize: '13px', color: 'rgba(255, 255, 255, 0.6)', marginTop: '2px' }}>@{username}</div>
        </div>
        <span
          style={{
            fontSize: '11px', fontWeight: 700, padding: '4px 12px', borderRadius: '999px',
            background: currentUser.role === 'admin' ? 'rgba(220, 38, 38, 0.3)' : currentUser.role === 'manager' ? 'rgba(245, 158, 11, 0.3)' : 'rgba(34, 185, 154, 0.3)',
            color: currentUser.role === 'admin' ? '#fca5a5' : currentUser.role === 'manager' ? '#fcd34d' : '#54D9C0',
          }}
        >
          {roleLabels[currentUser.role] || currentUser.role}
        </span>
      </div>

      {/* Info fields — iPhone Contacts style rows */}
      <div className="space-y-3">
        <ProfileField
          icon="🆔"
          label="نام کاربری ورود"
          value={username}
          isEditing={editing && currentUser.isSuperAdmin === true}
          onChange={setUsername}
          placeholder="نام کاربری ورود"
          dir="ltr"
        />
        {currentUser.isSuperAdmin !== true && <p className="text-xs px-2" style={{ color: 'rgba(255,255,255,.62)' }}>نام کاربری ورود فقط توسط مدیر ارشد اصلی قابل تغییر است.</p>}
        <ProfileField
          icon="👤"
          label="نام نمایشی"
          value={name}
          isEditing={editing}
          onChange={setName}
          placeholder="نام و نام خانوادگی"
        />
        <ProfileField
          icon="📱"
          label="شماره همراه"
          value={phone}
          isEditing={editing}
          onChange={setPhone}
          placeholder="0912xxxxxxx"
          dir="ltr"
        />
        <ProfileField
          icon="💼"
          label="عنوان شغلی"
          value={jobTitle}
          isEditing={editing}
          onChange={setJobTitle}
          placeholder="مثلاً: تهیه‌کننده"
        />
        <ProfileField
          icon="🏢"
          label="معاونت"
          value={deputy}
          isEditing={editing}
          onChange={setDeputy}
          placeholder="مثلاً: معاونت برنامه"
        />
      </div>

      {/* Action buttons */}
      <div className="flex gap-3">
        {editing ? (
          <>
            <button
              onClick={handleSave}
              disabled={saving}
              style={{
                flex: 1, padding: '12px', borderRadius: '14px',
                background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
                color: '#fff', fontWeight: 700, fontSize: '14px',
                border: '1px solid rgba(255, 255, 255, 0.3)',
                cursor: saving ? 'wait' : 'pointer',
              }}
            >
              {saving ? 'در حال ذخیره...' : '✓ ذخیره'}
            </button>
            <button
              onClick={() => { setEditing(false); setUsername(currentUser.username || ''); setName(currentUser.name || ''); setPhone(currentUser.phone || ''); setJobTitle(currentUser.jobTitle || ''); setDeputy(currentUser.deputy || ''); setAvatar(currentUser.avatar || ''); setAvatarFile(null); }}
              style={{
                flex: 1, padding: '12px', borderRadius: '14px',
                background: 'rgba(255, 255, 255, 0.1)',
                color: 'rgba(255, 255, 255, 0.8)', fontWeight: 700, fontSize: '14px',
                border: '1px solid rgba(255, 255, 255, 0.15)',
                cursor: 'pointer',
              }}
            >
              انصراف
            </button>
          </>
        ) : (
          <button
            onClick={() => setEditing(true)}
            style={{
              width: '100%', padding: '12px', borderRadius: '14px',
              background: 'rgba(255, 255, 255, 0.12)',
              backdropFilter: 'blur(12px)',
              WebkitBackdropFilter: 'blur(12px)',
              color: '#f0fdf4', fontWeight: 700, fontSize: '14px',
              border: '1px solid rgba(255, 255, 255, 0.25)',
              cursor: 'pointer',
            }}
          >
            ✏️ ویرایش پروفایل
          </button>
        )}
      </div>
    </div>
  );
}

// Reusable profile field — iPhone Contacts style row
function ProfileField({ icon, label, value, isEditing, onChange, placeholder, dir }: {
  icon: string;
  label: string;
  value: string;
  isEditing: boolean;
  onChange: (v: string) => void;
  placeholder?: string;
  dir?: string;
}) {
  return (
    <div
      style={{
        display: 'flex', alignItems: 'center', gap: '12px',
        padding: '12px 14px', borderRadius: '14px',
        background: 'rgba(255, 255, 255, 0.08)',
        backdropFilter: 'blur(8px)',
        WebkitBackdropFilter: 'blur(8px)',
        border: '1px solid rgba(255, 255, 255, 0.12)',
      }}
    >
      <span style={{ fontSize: '18px', flexShrink: 0 }}>{icon}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: '10px', color: 'rgba(255, 255, 255, 0.5)', marginBottom: '2px' }}>{label}</div>
        {isEditing ? (
          <input
            type="text"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            dir={dir}
            style={{
              width: '100%', background: 'transparent', border: 'none', outline: 'none',
              color: '#f0fdf4', fontSize: '14px', fontWeight: 600, fontFamily: 'inherit',
              padding: 0,
            }}
          />
        ) : (
          <div style={{ fontSize: '14px', fontWeight: 600, color: '#f0fdf4', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} dir={dir}>
            {value || '—'}
          </div>
        )}
      </div>
    </div>
  );
}

// --- Tab: Report Settings — analytics dashboard + PDF report defaults ---
function SettingsReportTab({ showToast }: { showToast: (msg: string) => void }) {
  const { t } = useLang();
  const [title, setTitle] = useState('');
  const [subtitle, setSubtitle] = useState('');
  const [analyticsTitle, setAnalyticsTitle] = useState('گزارش فعالیت و تحلیل');
  const [analyticsSubtitle, setAnalyticsSubtitle] = useState('خلاصه مدیریتی فعالیت کاربران و وضعیت آرشیو');
  const [activityTitle, setActivityTitle] = useState('گزارش سوابق فعالیت کاربران');
  const [activitySubtitle, setActivitySubtitle] = useState('ثبت عملیات کاربران سامانه بانک رسانه');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [report, setReport] = useState<any>(null);
  const [reportLoading, setReportLoading] = useState(true);
  const [days, setDays] = useState(30);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(usesCentralApi() ? getCentralApiUrl('settings/report') : '/api/settings/report', { headers: { ...authHeaders() } });
        if (!response.ok) throw new Error('Unable to load report defaults');
        const settings = await response.json();
        if (!cancelled) {
          setTitle(settings.title || 'گزارش جامع آرشیو برنامه‌های تلویزیونی');
          setSubtitle(settings.subtitle || 'بانک رسانه — آرشیو تخصصی برنامه‌های تلویزیونی');
          setAnalyticsTitle(settings.analyticsTitle || 'گزارش فعالیت و تحلیل');
          setAnalyticsSubtitle(settings.analyticsSubtitle || 'خلاصه مدیریتی فعالیت کاربران و وضعیت آرشیو');
          setActivityTitle(settings.activityTitle || 'گزارش سوابق فعالیت کاربران');
          setActivitySubtitle(settings.activitySubtitle || 'ثبت عملیات کاربران سامانه بانک رسانه');
        }
      } catch {
        if (!cancelled) {
          setTitle('گزارش جامع آرشیو برنامه‌های تلویزیونی');
          setSubtitle('بانک رسانه — آرشیو تخصصی برنامه‌های تلویزیونی');
          setAnalyticsTitle('گزارش فعالیت و تحلیل');
          setAnalyticsSubtitle('خلاصه مدیریتی فعالیت کاربران و وضعیت آرشیو');
          setActivityTitle('گزارش سوابق فعالیت کاربران');
          setActivitySubtitle('ثبت عملیات کاربران سامانه بانک رسانه');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReportLoading(true);
    api.getAnalyticsReport(days, { from: fromDate || undefined, to: toDate || undefined })
      .then(data => { if (!cancelled) setReport(data); })
      .catch(() => { if (!cancelled) setReport(null); })
      .finally(() => { if (!cancelled) setReportLoading(false); });
    return () => { cancelled = true; };
  }, [days, fromDate, toDate]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const response = await fetch(usesCentralApi() ? getCentralApiUrl('settings/report') : '/api/settings/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ title, subtitle, analyticsTitle, analyticsSubtitle, activityTitle, activitySubtitle }),
      });
      if (!response.ok) throw new Error('Unable to save report defaults');
      showToast(t('reports.settingsSaved'));
    } catch {
      showToast(t('reports.settingsError'));
    } finally {
      setSaving(false);
    }
  };

  const analyticsActionLabels: Record<string, string> = {
    view_show: 'مشاهده برنامه', open_show_details: 'مشاهده جزئیات برنامه',
    export_pdf: 'دریافت PDF', export_excel: 'دریافت Excel',
    publish_show: 'انتشار برنامه', publish_social_post: 'انتشار موفق پست',
    publish_social_post_failed: 'انتشار ناموفق پست', publish_social_post_cancelled: 'لغو انتشار پست', publish_social_post_attempt: 'تلاش برای انتشار پست',
    upload: 'بارگذاری رسانه', upload_failed: 'بارگذاری ناموفق', upload_cancelled: 'لغو بارگذاری',
    delete_failed: 'حذف ناموفق', create: 'ثبت برنامه', update: 'ویرایش برنامه',
    delete: 'حذف برنامه', login: 'ورود', logout: 'خروج',
    create_user: 'ساخت کاربر', update_user: 'ویرایش کاربر', delete_user: 'حذف کاربر',
  };

  const analyticsFieldLabels: Record<string, string> = {
    name: 'نام برنامه', summary: 'خلاصه برنامه', descriptionFa: 'توضیحات برنامه',
    decor_summary: 'خلاصه دکور', decor_description: 'توضیحات تفصیلی دکور',
    style: 'سبک دکور', size: 'مقیاس فضا', viewers: 'وضعیت تماشاگر',
    space_type: 'نوع فضا', color_mood: 'حال‌وهوای رنگی', effects: 'افکت‌ها', lighting: 'نورپردازی',
  };
  const analyticsDecorStatLabels: Record<string, string> = {
    withSummary: 'دارای خلاصه دکور', withDescription: 'دارای توضیحات دکور',
    withStyle: 'دارای سبک دکور', withDetails: 'دارای جزئیات دکور',
    withImages: 'دارای تصویر', markedAsDecor: 'ثبت‌شده در ژانر دکور',
  };

  const buildAnalyticsRows = () => {
    if (!report) return [];
    const rows: Array<Record<string, unknown>> = [];
    const add = (section: string, metric: string, value: unknown, detail = '') => rows.push({ section, metric, value, detail });
    add('شاخص‌های کلی', 'کل رویدادهای ثبت‌شده', report.totals?.events || 0);
    add('شاخص‌های کلی', 'کاربران فعال در بازه', report.activeUsers || 0);
    add('شاخص‌های کلی', 'کاربران آنلاین اکنون', report.onlineCount || 0);
    add('شاخص‌های کلی', 'مشاهده برنامه', report.totals?.views || 0);
    add('شاخص‌های کلی', 'خروجی PDF', report.totals?.pdfExports || 0);
    add('شاخص‌های کلی', 'خروجی Excel', report.totals?.excelExports || 0);
    add('شاخص‌های کلی', 'انتشار ثبت‌شده', report.totals?.publishes || 0);
    add('شاخص‌های کلی', 'عملیات ناموفق', report.totals?.failedEvents || 0);
    add('شاخص‌های کلی', 'عملیات لغوشده', report.totals?.cancelledEvents || 0);
    add('آرشیو', 'کل برنامه‌ها', report.totalShows || 0);
    add('آرشیو', 'برنامه‌های ناقص', report.incompleteCount || 0);
    Object.entries(report.decorStats || {}).forEach(([key, value]) => add('وضعیت دکور', analyticsDecorStatLabels[key] || key, value));
    (report.actionsByType || []).forEach((item: any) => add('نوع فعالیت', analyticsActionLabels[item.action] || item.action, item.count));
    (report.activityByRole || []).forEach((item: any) => add('فعالیت بر اساس نقش', item.role, item.count));
    (report.categoryDistribution || []).forEach((item: any) => add('توزیع دسته‌بندی', item.category, item.count));
    (report.dailyActive || []).forEach((item: any) => add('فعالیت روزانه', item.day, item.users, 'کاربران فعال'));
    (report.dailyEvents || []).forEach((item: any) => add('رویدادهای روزانه', item.day, item.events));
    (report.topShows || []).forEach((item: any, index: number) => add('برنامه‌های پربازدید', 'رتبه ' + (index + 1) + ' · ' + (item.name || ('شماره ' + item.num)), item.views, 'بازدید'));
    (report.topExports || []).forEach((item: any, index: number) => add('بیشترین خروجی', 'رتبه ' + (index + 1) + ' · ' + (item.name || ('شماره ' + item.num)), item.exports, 'خروجی'));
    (report.incompletePrograms || []).forEach((item: any) => add('برنامه‌های نیازمند تکمیل', item.name || ('برنامه ' + item.num), (item.missing || []).map((field: string) => analyticsFieldLabels[field] || field).join('، '), 'شماره ' + item.num));
    return rows;
  };

  const handleAnalyticsExport = async (format: 'pdf' | 'excel') => {
    if (!report || exporting) return;
    setExporting(true);
    try {
      const { exportRowsToExcel, exportRowsToPdf } = await import('@/lib/activity-report-export');
      const columns = [
        { header: 'بخش', key: 'section', width: 24 },
        { header: 'شاخص / عنوان', key: 'metric', width: 34 },
        { header: 'مقدار', key: 'value', width: 30 },
        { header: 'توضیحات', key: 'detail', width: 28 },
      ];
      const rows = buildAnalyticsRows();
      if (format === 'excel') {
        await exportRowsToExcel('گزارش-فعالیت-و-تحلیل.xlsx', 'تحلیل مدیریتی', columns, rows);
      } else {
        await exportRowsToPdf('گزارش-فعالیت-و-تحلیل.pdf', analyticsTitle, analyticsSubtitle + ' · ' + (fromDate || toDate ? ((fromDate || 'ابتدای بازه') + ' تا ' + (toDate || 'امروز')) : (days.toLocaleString('fa-IR') + ' روز اخیر')), columns, rows);
      }
      showToast(format === 'excel' ? 'فایل Excel گزارش تحلیلی آماده شد' : 'فایل PDF گزارش تحلیلی آماده شد');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'ساخت خروجی گزارش ناموفق بود');
    } finally {
      setExporting(false);
    }
  };

  if (loading) return null;

  const cardStyle: React.CSSProperties = {
    background: 'rgba(255,255,255,0.08)',
    border: '1px solid rgba(255,255,255,0.15)',
    borderRadius: '16px',
    padding: '16px',
  };
  const statStyle: React.CSSProperties = {
    fontSize: '28px', fontWeight: 800, color: '#5eead4', lineHeight: 1.1,
  };
  const labelStyle: React.CSSProperties = {
    fontSize: '12px', color: 'rgba(255,255,255,0.6)', marginTop: '4px',
  };

  return (
    <div className="space-y-5">
      {/* Analytics dashboard */}
      <div>
        <h3 style={{ fontSize: '15px', fontWeight: 800, color: '#f0fdf4', marginBottom: '12px', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span>📊</span> گزارش فعالیت و تحلیل
        </h3>

        {/* Days selector */}
        <div className="flex items-center gap-2 mb-4" style={{ flexWrap: 'wrap' }}>
          <span style={{ fontSize: '12px', color: 'rgba(255,255,255,0.7)' }}>بازه زمانی:</span>
          {[1, 7, 30, 90, 365].map(d => (
            <button
              key={d}
              onClick={() => { setDays(d); setFromDate(''); setToDate(''); }}
              className="px-3 py-1.5 rounded-lg text-xs font-bold transition-all"
              style={days === d && !fromDate && !toDate ? {
                background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
                color: '#fff', border: '1px solid rgba(255,255,255,0.3)',
              } : {
                background: 'rgba(255,255,255,0.08)', color: 'rgba(255,255,255,0.7)',
                border: '1px solid rgba(255,255,255,0.15)',
              }}
            >
              {d === 365 ? 'یک سال' : d === 90 ? 'سه ماه' : d === 30 ? 'یک ماه'  : d === 7 ? 'یک هفته' : '۲۴ ساعت اخیر'}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-4">
          <label className="text-[11px] flex flex-col gap-1" style={{ color: 'rgba(255,255,255,0.65)' }}>از تاریخ دلخواه<input type="date" value={fromDate} max={toDate || undefined} onChange={(e) => setFromDate(e.target.value)} style={{ width: '100%', padding: '9px 10px', borderRadius: '10px', background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.15)', color: '#f0fdf4', colorScheme: 'dark' }} /></label>
          <label className="text-[11px] flex flex-col gap-1" style={{ color: 'rgba(255,255,255,0.65)' }}>تا تاریخ دلخواه<input type="date" value={toDate} min={fromDate || undefined} onChange={(e) => setToDate(e.target.value)} style={{ width: '100%', padding: '9px 10px', borderRadius: '10px', background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.15)', color: '#f0fdf4', colorScheme: 'dark' }} /></label>
        </div>
        <div className="flex flex-wrap gap-2 mb-4">
          <button type="button" onClick={() => void handleAnalyticsExport('pdf')} disabled={!report || reportLoading || exporting} className="rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-50" style={{ background: 'rgba(220,38,38,0.16)', border: '1px solid rgba(248,113,113,0.35)', color: '#fecaca' }}>
            {exporting ? 'در حال آماده‌سازی…' : 'دانلود PDF تحلیل'}
          </button>
          <button type="button" onClick={() => void handleAnalyticsExport('excel')} disabled={!report || reportLoading || exporting} className="rounded-lg px-3 py-2 text-xs font-bold disabled:opacity-50" style={{ background: 'rgba(16,185,129,0.16)', border: '1px solid rgba(52,211,153,0.35)', color: '#a7f3d0' }}>
            {exporting ? 'در حال آماده‌سازی…' : 'دانلود Excel تحلیل'}
          </button>
        </div>

        {reportLoading ? (
          <div style={{ textAlign: 'center', padding: '32px', color: 'rgba(255,255,255,0.5)' }}>
            <div style={{ fontSize: '24px', marginBottom: '8px' }}>⏳</div>
            در حال بارگذاری گزارش…
          </div>
        ) : !report ? (
          <div style={{ ...cardStyle, textAlign: 'center', color: 'rgba(255,255,255,0.5)' }}>
            گزارشی در دسترس نیست.
          </div>
        ) : (
          <>
            {/* Top stats row */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
              {[
                { value: report.totals?.events || 0, label: 'کل رویدادها', icon: '📊' },
                { value: report.activeUsers || 0, label: 'کاربران فعال در بازه', icon: '👥' },
                { value: report.onlineCount || 0, label: 'آنلاین اکنون', icon: '🟢' },
                { value: report.totals?.views || 0, label: 'مشاهده برنامه', icon: '👁' },
                { value: report.totals?.pdfExports || 0, label: 'خروجی PDF', icon: '📄' },
                { value: report.totals?.excelExports || 0, label: 'خروجی Excel', icon: '📊' },
                { value: report.totals?.publishes || 0, label: 'انتشار موفق', icon: '📤' },
                { value: report.totals?.failedEvents || 0, label: 'عملیات ناموفق', icon: '⚠️' },
                { value: report.totals?.cancelledEvents || 0, label: 'عملیات لغوشده', icon: '↩️' },
                { value: report.incompleteCount || 0, label: 'برنامه ناقص', icon: '🧩' },
              ].map((item) => (
                <div key={item.label} style={cardStyle}>
                  <div style={statStyle}>{Number(item.value || 0).toLocaleString('fa-IR')}</div>
                  <div style={labelStyle}>{item.icon} {item.label}</div>
                </div>
              ))}
            </div>

            {/* Online users list */}
            {report.onlineUsers && report.onlineUsers.length > 0 && (
              <div style={{ ...cardStyle, marginBottom: '12px' }}>
                <div style={{ fontSize: '13px', fontWeight: 700, color: '#5eead4', marginBottom: '8px' }}>
                  🟢 کاربران آنلاین ({report.onlineCount.toLocaleString('fa-IR')} نفر)
                </div>
                <div className="space-y-1" style={{ maxHeight: '160px', overflowY: 'auto' }}>
                  {report.onlineUsers.map((u: any) => (
                    <div key={u.id} className="flex items-center justify-between py-1.5" style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
                      <div className="flex items-center gap-2">
                        <span style={{ fontSize: '16px' }}>{u.role === 'admin' ? '👑' : u.role === 'manager' ? '✏️' : '👁'}</span>
                        <span style={{ color: '#f0fdf4', fontWeight: 600, fontSize: '13px' }}>{u.name || u.username}</span>
                        <span style={{ color: 'rgba(255,255,255,0.4)', fontSize: '11px' }}>@{u.username}</span>
                      </div>
                      <span style={{ color: 'rgba(255,255,255,0.4)', fontSize: '11px' }}>
                        {u.lastSeenSecondsAgo < 60 ? 'هم‌اکنون' : `${Math.floor(u.lastSeenSecondsAgo / 60).toLocaleString('fa-IR')} دقیقه پیش`}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Daily active chart (simple bars) */}
            {report.dailyActive && report.dailyActive.length > 0 && (
              <div style={{ ...cardStyle, marginBottom: '12px' }}>
                <div style={{ fontSize: '13px', fontWeight: 700, color: '#5eead4', marginBottom: '12px' }}>
                  📅 کاربران فعال روزانه
                </div>
                <div className="flex items-end gap-1" style={{ height: '80px' }}>
                  {report.dailyActive.slice(-14).map((d: any, i: number) => {
                    const max = Math.max(...report.dailyActive.map((x: any) => x.users), 1);
                    const h = Math.max(4, (d.users / max) * 70);
                    return (
                      <div key={i} className="flex-1 flex flex-col items-center" style={{ minWidth: '20px' }}>
                        <div style={{
                          width: '100%', height: `${h}px`,
                          background: 'linear-gradient(180deg, #22B99A 0%, #006B50 100%)',
                          borderRadius: '4px 4px 0 0', opacity: 0.8,
                        }} title={`${d.day}: ${d.users} نفر`} />
                        <div style={{ fontSize: '9px', color: 'rgba(255,255,255,0.4)', marginTop: '4px', transform: 'rotate(-45deg)', whiteSpace: 'nowrap' }}>
                          {d.day.slice(5)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Incomplete programs */}
            {report.incompletePrograms && report.incompletePrograms.length > 0 && (
              <div style={{ ...cardStyle, marginBottom: '12px' }}>
                <div style={{ fontSize: '13px', fontWeight: 700, color: '#fbbf24', marginBottom: '8px' }}>
                  ⚠️ برنامه‌های ناقص ({report.incompleteCount.toLocaleString('fa-IR')} از {(report.totalShows || 0).toLocaleString('fa-IR')} برنامه)
                </div>
                <div className="space-y-1" style={{ maxHeight: '240px', overflowY: 'auto' }}>
                  {report.incompletePrograms.slice(0, 50).map((s: any) => (
                    <div key={s.num} className="py-2" style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
                      <div style={{ color: '#f0fdf4', fontWeight: 600, fontSize: '13px' }}>
                        #{s.num.toLocaleString('fa-IR')} — {s.name || '(بدون نام)'}
                      </div>
                      <div className="flex flex-wrap gap-1 mt-1">
                        {s.missing.map((m: string) => (
                          <span key={m} style={{
                            fontSize: '10px', padding: '2px 6px', borderRadius: '4px',
                            background: 'rgba(251, 191, 36, 0.15)', color: '#fbbf24',
                            border: '1px solid rgba(251, 191, 36, 0.3)',
                          }}>
                            {m === 'name' ? 'نام' :
                             m === 'summary' ? 'خلاصه' :
                             m === 'descriptionFa' ? 'توضیح فارسی' :
                             m === 'materials' ? 'متریال' :
                             m === 'style' ? 'سبک' :
                             m === 'colors' ? 'رنگ‌ها' :
                             m === 'layout' ? 'چیدمان' : m}
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                  {report.incompleteCount > 50 && (
                    <div style={{ textAlign: 'center', color: 'rgba(255,255,255,0.4)', fontSize: '11px', padding: '8px' }}>
                      و {(report.incompleteCount - 50).toLocaleString('fa-IR')} برنامه دیگر…
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Decor archive health */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
              <div style={cardStyle}>
                <div style={{ fontSize: '13px', fontWeight: 700, color: '#5eead4', marginBottom: '10px' }}>🛋 وضعیت اطلاعات دکور</div>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    ['خلاصه دکور', report.decorStats?.withSummary],
                    ['توضیحات تفصیلی دکور', report.decorStats?.withDescription],
                    ['سبک دکور', report.decorStats?.withStyle],
                    ['جزئیات دکور', report.decorStats?.withDetails],
                    ['دارای تصویر', report.decorStats?.withImages],
                    ['در ژانر دکور', report.decorStats?.markedAsDecor],
                  ].map(([label, value]) => (
                    <div key={String(label)} className="rounded-lg p-2" style={{ background: 'rgba(255,255,255,0.05)' }}>
                      <div className="text-lg font-extrabold" style={{ color: '#a7f3d0' }}>{Number(value || 0).toLocaleString('fa-IR')}</div>
                      <div className="text-[10px]" style={{ color: 'rgba(255,255,255,0.62)' }}>{label}</div>
                    </div>
                  ))}
                </div>
              </div>
              <div style={cardStyle}>
                <div style={{ fontSize: '13px', fontWeight: 700, color: '#5eead4', marginBottom: '10px' }}>🏷 توزیع دسته‌بندی برنامه‌ها</div>
                <div className="space-y-2" style={{ maxHeight: '190px', overflowY: 'auto' }}>
                  {(report.categoryDistribution || []).slice(0, 12).map((item: any) => (
                    <div key={item.category} className="flex items-center justify-between gap-2 text-xs">
                      <span style={{ color: '#f0fdf4' }}>{item.category}</span>
                      <strong style={{ color: '#a7f3d0' }}>{Number(item.count || 0).toLocaleString('fa-IR')}</strong>
                    </div>
                  ))}
                  {(!report.categoryDistribution || report.categoryDistribution.length === 0) && <div className="text-xs" style={{ color: 'rgba(255,255,255,0.5)' }}>داده‌ای موجود نیست.</div>}
                </div>
              </div>
            </div>

            {/* Activity breakdown */}
            <div style={{ ...cardStyle, marginBottom: '12px' }}>
              <div style={{ fontSize: '13px', fontWeight: 700, color: '#5eead4', marginBottom: '8px' }}>🧭 تفکیک نوع فعالیت</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4">
                {(report.actionsByType || []).slice(0, 12).map((item: any) => (
                  <div key={item.action} className="flex items-center justify-between py-1.5 text-xs" style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
                    <span style={{ color: '#f0fdf4' }}>{analyticsActionLabels[item.action] || item.action}</span>
                    <strong style={{ color: '#5eead4' }}>{Number(item.count || 0).toLocaleString('fa-IR')}</strong>
                  </div>
                ))}
              </div>
            </div>
            {report.activityByRole && report.activityByRole.length > 0 && (
              <div style={{ ...cardStyle, marginBottom: '12px' }}>
                <div style={{ fontSize: '13px', fontWeight: 700, color: '#5eead4', marginBottom: '8px' }}>👤 تفکیک فعالیت بر اساس نقش</div>
                <div className="flex flex-wrap gap-2">
                  {report.activityByRole.map((item: any) => (
                    <div key={item.role} className="rounded-lg px-3 py-2" style={{ background: 'rgba(255,255,255,0.05)', minWidth: '100px' }}>
                      <div className="text-sm font-bold" style={{ color: '#a7f3d0' }}>{Number(item.count || 0).toLocaleString('fa-IR')}</div>
                      <div className="text-[10px]" style={{ color: 'rgba(255,255,255,0.62)' }}>{item.role === 'manager' ? 'مدیر' : item.role === 'admin' ? 'ادمین' : item.role === 'viewer' ? 'بیننده' : item.role}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Top viewed shows */}
            {report.topShows && report.topShows.length > 0 && (
              <div style={{ ...cardStyle, marginBottom: '12px' }}>
                <div style={{ fontSize: '13px', fontWeight: 700, color: '#5eead4', marginBottom: '8px' }}>
                  🔥 پربازدیدترین برنامه‌ها
                </div>
                <div className="space-y-1">
                  {report.topShows.map((s: any, i: number) => (
                    <div key={i} className="flex items-center justify-between py-1.5" style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
                      <div className="flex items-center gap-2">
                        <span style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', minWidth: '18px' }}>
                          {(i + 1).toLocaleString('fa-IR')}.
                        </span>
                        <span style={{ color: '#f0fdf4', fontSize: '13px' }}>{s.name || ('برنامه شماره ' + s.num.toLocaleString('fa-IR'))}</span>
                      </div>
                      <span style={{ color: '#5eead4', fontWeight: 700, fontSize: '13px' }}>
                        {s.views.toLocaleString('fa-IR')} بازدید
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Top exported shows */}
            {report.topExports && report.topExports.length > 0 && (
              <div style={{ ...cardStyle, marginBottom: '12px' }}>
                <div style={{ fontSize: '13px', fontWeight: 700, color: '#5eead4', marginBottom: '8px' }}>
                  📄 بیشترین خروجی (PDF/Excel)
                </div>
                <div className="space-y-1">
                  {report.topExports.map((s: any, i: number) => (
                    <div key={i} className="flex items-center justify-between py-1.5" style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
                      <div className="flex items-center gap-2">
                        <span style={{ fontSize: '11px', color: 'rgba(255,255,255,0.4)', minWidth: '18px' }}>
                          {(i + 1).toLocaleString('fa-IR')}.
                        </span>
                        <span style={{ color: '#f0fdf4', fontSize: '13px' }}>{s.name || ('برنامه شماره ' + s.num.toLocaleString('fa-IR'))}</span>
                      </div>
                      <span style={{ color: '#5eead4', fontWeight: 700, fontSize: '13px' }}>
                        {s.exports.toLocaleString('fa-IR')} خروجی
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* PDF report defaults */}
      <div style={{ borderTop: '1px solid rgba(255,255,255,0.1)', paddingTop: '16px' }}>
        <h3 style={{ fontSize: '15px', fontWeight: 800, color: '#f0fdf4', marginBottom: '12px', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span>📄</span> تنظیمات پیش‌فرض گزارش PDF
        </h3>
        <div>
          <label style={{ fontSize: '13px', fontWeight: 700, color: 'rgba(255,255,255,0.9)', display: 'block', marginBottom: '6px' }}>
            عنوان پیش‌فرض گزارش
          </label>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            style={{
              width: '100%', padding: '12px 14px', borderRadius: '12px',
              background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.2)',
              color: '#f0fdf4', fontSize: '14px', fontFamily: 'inherit', outline: 'none',
            }}
          />
        </div>
        <div className="mt-3">
          <label style={{ fontSize: '13px', fontWeight: 700, color: 'rgba(255,255,255,0.9)', display: 'block', marginBottom: '6px' }}>
            زیرعنوان پیش‌فرض گزارش
          </label>
          <textarea
            value={subtitle}
            onChange={(e) => setSubtitle(e.target.value)}
            rows={3}
            style={{
              width: '100%', padding: '12px 14px', borderRadius: '12px',
              background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.2)',
              color: '#f0fdf4', fontSize: '14px', fontFamily: 'inherit', outline: 'none', resize: 'vertical',
            }}
          />
        </div>
        <div className="mt-5 rounded-xl p-3" style={{ background: 'rgba(255,255,255,0.045)', border: '1px solid rgba(255,255,255,0.1)' }}>
          <div className="text-sm font-bold mb-3" style={{ color: '#a7f3d0' }}>تنظیمات اختصاصی گزارش فعالیت و تحلیل</div>
          <label className="block text-xs mb-1" style={{ color: 'rgba(255,255,255,0.8)' }}>عنوان PDF تحلیل</label>
          <input value={analyticsTitle} onChange={(e) => setAnalyticsTitle(e.target.value)} style={{ width: '100%', padding: '10px', borderRadius: '9px', background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.14)', color: '#f0fdf4', marginBottom: '10px' }} />
          <label className="block text-xs mb-1" style={{ color: 'rgba(255,255,255,0.8)' }}>زیرعنوان PDF تحلیل</label>
          <input value={analyticsSubtitle} onChange={(e) => setAnalyticsSubtitle(e.target.value)} style={{ width: '100%', padding: '10px', borderRadius: '9px', background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.14)', color: '#f0fdf4', marginBottom: '10px' }} />
        </div>
        <div className="mt-3 rounded-xl p-3" style={{ background: 'rgba(255,255,255,0.045)', border: '1px solid rgba(255,255,255,0.1)' }}>
          <div className="text-sm font-bold mb-3" style={{ color: '#a7f3d0' }}>تنظیمات اختصاصی گزارش سوابق فعالیت</div>
          <label className="block text-xs mb-1" style={{ color: 'rgba(255,255,255,0.8)' }}>عنوان PDF سوابق فعالیت</label>
          <input value={activityTitle} onChange={(e) => setActivityTitle(e.target.value)} style={{ width: '100%', padding: '10px', borderRadius: '9px', background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.14)', color: '#f0fdf4', marginBottom: '10px' }} />
          <label className="block text-xs mb-1" style={{ color: 'rgba(255,255,255,0.8)' }}>زیرعنوان PDF سوابق فعالیت</label>
          <input value={activitySubtitle} onChange={(e) => setActivitySubtitle(e.target.value)} style={{ width: '100%', padding: '10px', borderRadius: '9px', background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.14)', color: '#f0fdf4' }} />
        </div>
        <p style={{ fontSize: '12px', color: 'rgba(255,255,255,0.5)', marginTop: '8px' }}>
          عنوان و زیرعنوان هر مدل گزارش مستقل ذخیره می‌شود؛ تنظیمات قالب PDF آرشیو برنامه‌ها نیز جداگانه باقی می‌ماند.
        </p>
        <button
          onClick={handleSave}
          disabled={saving}
          className="mt-3"
          style={{
            width: '100%', padding: '12px', borderRadius: '14px',
            background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)',
            color: '#fff', fontWeight: 700, fontSize: '14px',
            border: '1px solid rgba(255,255,255,0.3)', cursor: 'pointer',
          }}
        >
          {saving ? 'در حال ذخیره…' : '✓ ذخیره تنظیمات'}
        </button>
      </div>
    </div>
  );
}

// --- Tab: Server URL ---
function SettingsServerTab({ showToast }: { showToast: (msg: string) => void }) {
  const { t } = useLang();
  const [url, setUrl] = useState(() => getApiBase());
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; msg: string } | null>(null);

   


  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch(`${url.replace(/\/+$/, '')}/api/health`, { method: 'GET' });
      const data = await res.json();
      if (res.ok && data?.status === 'ok') {
        setTestResult({ ok: true, msg: 'اتصال برقرار شد ✓' });
      } else {
        setTestResult({ ok: false, msg: `پاسخ نامعتبر: ${JSON.stringify(data).slice(0, 100)}` });
      }
    } catch (e: any) {
      setTestResult({ ok: false, msg: `خطا در اتصال: ${e?.message || 'نامشخص'}` });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = () => {
    setApiBase(url);
    showToast('آدرس سرور ذخیره شد. برای اعمال کامل، صفحه را بارگذاری مجدد کنید؛ مسیرهای Next.js نیز با همین سرور احراز هویت می‌شوند.');
    setTestResult({ ok: true, msg: 'ذخیره شد ✓ — آدرس جدید اعمال شد.' });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div>
        <h3 className="text-base font-bold mb-1" style={{ color: '#f0fdf4' }}>🖥 آدرس سرور API</h3>
        <p className="text-sm mb-3" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
          آدرس سرویس API که این برنامه به آن متصل می‌شود. برای سرور سفارشی از HTTPS استفاده کنید؛ دامنهٔ سرور باید در BANKRESANEH_ALLOWED_API_ORIGINS سمت سرور وب مجاز شده باشد. پیش‌فرض: <code dir="ltr" style={{ background: 'rgba(13, 124, 74,0.1)', padding: '2px 6px', borderRadius: '6px', color: '#54D9C0' }}>http://localhost:3002</code>
        </p>
        <input
          type="text"
          dir="ltr"
          value={url}
          onChange={(e) => { setUrl(e.target.value); setTestResult(null); }}
          placeholder="http://localhost:3002"
          style={{
            width: '100%',
            background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
            border: '1px solid rgba(13, 124, 74, 0.25)',
            borderRadius: '12px',
            padding: '12px 16px',
            color: '#f0fdf4',
            fontSize: '14px',
            fontFamily: 'inherit',
            outline: 'none',
            textAlign: 'left',
            direction: 'ltr',
          }}
        />
      </div>

      {testResult && (
        <div
          className="p-3 rounded-xl text-sm font-medium"
          style={
            testResult.ok
              ? { background: 'rgba(13, 124, 74, 0.12)', color: '#54D9C0', border: '1px solid rgba(13, 124, 74, 0.3)' }
              : { background: 'rgba(220, 38, 38, 0.12)', color: '#dc2626', border: '1px solid rgba(220, 38, 38, 0.3)' }
          }
        >
          {testResult.ok ? '✓' : '⚠'} {testResult.msg}
        </div>
      )}

      <div className="flex items-center gap-2">
        <button
          onClick={handleTest}
          disabled={testing || !url}
          className="px-4 py-2 rounded-xl text-sm font-bold transition-all"
          style={{
            background: testing ? 'rgba(107, 143, 122, 0.5)' : 'rgba(13, 124, 74, 0.15)',
            color: testing ? '#8a8a7a' : '#0d7c4a',
            border: '1px solid rgba(13, 124, 74, 0.3)',
            opacity: testing || !url ? 0.6 : 1,
            cursor: testing || !url ? 'not-allowed' : 'pointer',
          }}
        >
          {testing ? '⏳ در حال تست...' : '🔍 تست اتصال'}
        </button>
        <button
          onClick={handleSave}
          className="px-4 py-2 rounded-xl text-sm font-bold transition-all flex-1"
          style={{
            background: 'linear-gradient(135deg, #006B50 0%, #22B99A 100%)', border: '1px solid rgba(255, 255, 255, 0.3)',
            color: 'white',
            boxShadow: '0 4px 12px rgba(13, 124, 74, 0.3)',
          }}
        >
          ✓ ذخیره آدرس
        </button>
      </div>

      <div
        className="p-3 rounded-xl text-xs"
        style={{ background: 'rgba(13, 124, 74, 0.05)', border: '1px solid rgba(13, 124, 74, 0.15)', color: 'rgba(255, 255, 255, 0.9)', lineHeight: 1.7 }}
      >
        <strong>راهنما:</strong> آدرس وارد شده باید ریشهٔ سرویس API باشد (بدون مسیرهای <code dir="ltr">/api/...</code>).
        اگر از گیتوی Caddy استفاده می‌کنید، می‌توانید آدرس نسبی وارد کنید. پس از ذخیره، توکن فعلی شما معتبر می‌ماند.
      </div>
    </div>
  );
}

// --- Permissions Panel — checkbox for each permission ---
const PERMISSION_LABELS: Record<string, { fa: string; en: string }> = {
  manage_users:    { fa: 'مدیریت کاربران',      en: 'Manage users' },
  create_admins:   { fa: 'ساخت مدیر جدید',       en: 'Create admins' },
  suspend_users:   { fa: 'تعلیق کاربران',        en: 'Suspend users' },
  add_shows:       { fa: 'افزودن برنامه',        en: 'Add programs' },
  edit_shows:      { fa: 'ویرایش برنامه',        en: 'Edit programs' },
  delete_shows:    { fa: 'حذف برنامه',           en: 'Delete programs' },
  manage_genres:   { fa: 'مدیریت ژانرها',        en: 'Manage genres' },
  manage_settings: { fa: 'مدیریت تنظیمات',       en: 'Manage settings' },
  manage_ai_models: { fa: 'مدیریت مدل‌های هوش مصنوعی', en: 'Manage AI models' },
  view_activity:   { fa: 'مشاهده گزارش فعالیت',  en: 'View activity log' },
  export_reports:  { fa: 'خروجی گزارش',          en: 'Export reports' },
  view_user_phone: { fa: 'مشاهده شماره همراه کاربران', en: 'View users’ phone numbers' },
  view_user_details: { fa: 'مشاهده اطلاعات کامل کاربران', en: 'View full user profiles' },
};

function PermissionsPanel({ user, currentUser, onSaved }: {
  user: User;
  currentUser: User;
  onSaved: (permissions: string[]) => void;
}) {
  const { t, lang } = useLang();
  const [perms, setPerms] = useState<Set<string>>(new Set(user.permissions || []));
  const [saving, setSaving] = useState(false);

  const toggle = (perm: string) => {
    const next = new Set(perms);
    if (next.has(perm)) next.delete(perm);
    else next.add(perm);
    setPerms(next);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await api.updateUser(user.id, { permissions: Array.from(perms) });
      onSaved(Array.from(perms));
    } catch {
      // ignore
    } finally {
      setSaving(false);
    }
  };

  // Managers may explicitly restrict an admin account; manager and super-admin roles stay fixed.
  const isSuper = user.isSuperAdmin;
  const canEditAdminPermissions = currentUser.role === 'manager' && user.role === 'admin' && !isSuper;
  const isRoleFixed = user.role === 'viewer' || !canEditAdminPermissions;

  return (
    <div className="p-3 rounded-xl" style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.12)' }}>
      <div className="text-xs font-bold mb-2" style={{ color: '#54D9C0' }}>
        {lang === 'fa' ? 'اختیارات دسترسی' : 'Permissions'}
        {isSuper && <span className="mr-2 text-[10px]" style={{ color: '#10b981' }}>({lang === 'fa' ? 'مدیر اصلی — همه اختیارات' : 'Super admin — all permissions'})</span>}
      </div>
      {canEditAdminPermissions && (
        <p className="text-[11px] mb-2" style={{ color: 'rgba(244,255,255,0.62)', lineHeight: 1.7 }}>
          مدیرانی که مجوز «مدیریت کاربران» دارند، به‌صورت خودکار عکس و اطلاعات غیرمحرمانهٔ پروفایل همهٔ کاربران را می‌بینند. رمز عبورها هرگز نمایش داده نمی‌شوند.
        </p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {Object.keys(PERMISSION_LABELS).filter(perm => (canEditAdminPermissions && !['view_user_phone', 'view_user_details'].includes(perm)) || (user.role === 'viewer' && perm === 'export_reports')).map(perm => {
          const label = lang === 'fa' ? PERMISSION_LABELS[perm].fa : PERMISSION_LABELS[perm].en;
          const checked = isSuper || (isRoleFixed
            ? (user.role === 'admin' || user.role === 'manager' || (user.role === 'viewer' && perm === 'export_reports'))
            : perms.has(perm));
          return (
            <label
              key={perm}
              className="flex items-center gap-2 p-2 rounded-lg cursor-pointer transition-colors"
              style={{
                background: checked ? 'rgba(16, 185, 129, 0.08)' : 'transparent',
                opacity: isSuper || isRoleFixed ? 0.6 : 1,
                cursor: isSuper || isRoleFixed ? 'not-allowed' : 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={checked}
                disabled={isSuper || isRoleFixed}
                onChange={() => !isSuper && !isRoleFixed && toggle(perm)}
                style={{ accentColor: '#10b981', width: '16px', height: '16px' }}
              />
              <span className="text-xs" style={{ color: checked ? '#10b981' : 'rgba(244, 255, 255, 0.7)' }}>
                {label}
              </span>
            </label>
          );
        })}
      </div>
      {!isSuper && !isRoleFixed && (
        <button
          onClick={handleSave}
          disabled={saving}
          className="mt-3 px-4 py-2 rounded-lg text-xs font-bold transition-all"
          style={{
            background: saving ? 'rgba(107, 143, 122, 0.3)' : '#0d7c4a',
            color: '#ffffff',
            cursor: saving ? 'not-allowed' : 'pointer',
          }}
        >
          {saving ? '⏳ ...' : (lang === 'fa' ? '✓ ذخیره اختیارات' : '✓ Save permissions')}
        </button>
      )}
    </div>
  );
}

// --- Tab 2: Users management ---
function SettingsUsersTab({ currentUser, showToast }: { currentUser: User; showToast: (msg: string) => void }) {
  const { t } = useLang();
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [newUser, setNewUser] = useState({ username: '', password: '', role: 'viewer', name: '', jobTitle: '', deputy: '', phone: '' });
  const [creating, setCreating] = useState(false);
  const [showPw, setShowPw] = useState(false);
  const [resetPasswordResult, setResetPasswordResult] = useState<{ username: string; password: string } | null>(null);
  const [userSearch, setUserSearch] = useState('');
  const [userRoleFilter, setUserRoleFilter] = useState('all');
  const [userPage, setUserPage] = useState(0);
  const userPageSize = 10;

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await api.getUsers();
      setUsers(list);
    } catch (e: any) {
      setError(e?.message || t('toast.loadingError'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    api.getUsers().then((list) => {
      if (!cancelled) {
        setUsers(list);
        setError(null);
      }
    }).catch((e: any) => {
      if (!cancelled) setError(e?.message || t('toast.loadingError'));
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [t]);

  const handleCreate = async () => {
    if (!newUser.username.trim() || !newUser.password) {
      showToast(t('settings.username'));
      return;
    }
    if (!newUser.phone.trim()) {
      showToast('وارد کردن شماره همراه برای ایجاد کاربر الزامی است');
      return;
    }
    if (newUser.password.length < 8) {
      showToast(t('settings.password.tooShort'));
      return;
    }
    setCreating(true);
    try {
      await api.createUser({
        username: newUser.username.trim(),
        password: newUser.password,
        role: newUser.role,
        name: newUser.name,
        jobTitle: newUser.jobTitle,
        deputy: newUser.deputy,
        phone: newUser.phone,
      });
      showToast(`${t('settings.users.created')}: ${newUser.username}`);
      setNewUser({ username: '', password: '', role: 'viewer', name: '', jobTitle: '', deputy: '', phone: '' });
      await load();
    } catch (e: any) {
      showToast(e?.message || 'خطا در ایجاد کاربر');
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (u: User) => {
    if (u.id === currentUser.id) {
      showToast(t('settings.users.cannotDeleteSelf'));
      return;
    }
    if (u.isSuperAdmin) {
      showToast(t('settings.users.cannotDeleteSuper'));
      return;
    }
    if (!confirm(`کاربر «${u.username}» حذف شود؟`)) return;
    try {
      await api.deleteUser(u.id);
      showToast(t('settings.users.deleted'));
      await load();
    } catch (e: any) {
      showToast(e?.message || t('toast.error'));
    }
  };

  const handleChangeRole = async (u: User, newRole: string) => {
    if (newRole === u.role) return;
    if (u.isSuperAdmin) { showToast(t('settings.users.cannotChangeSuper')); return; }
    try {
      await api.updateUser(u.id, { role: newRole });
      showToast(`${t('settings.users.roleChanged')}: ${u.username} → ${newRole}`);
      await load();
    } catch (e: any) {
      showToast(e?.message || t('toast.error'));
    }
  };

  const handleToggleSuspend = async (u: User) => {
    const newActive = u.isActive === false ? true : false;
    try {
      await api.updateUser(u.id, { isActive: newActive });
      showToast(newActive ? `کاربر «${u.username}» فعال شد` : `کاربر «${u.username}» معلق شد`);
      await load();
    } catch (e: any) {
      showToast(e?.message || t('toast.error'));
    }
  };

  const handleResetPassword = async (u: User) => {
    const nextPassword = window.prompt(`رمز جدید برای «${u.username}» را وارد کنید (حداقل ۸ نویسه):`);
    if (nextPassword === null) return;
    if (nextPassword.length < 8) { showToast('رمز عبور باید حداقل ۸ نویسه باشد'); return; }
    if (!window.confirm(`رمز عبور کاربر «${u.username}» بازنشانی شود؟ نشست‌های فعال او باطل خواهند شد.`)) return;
    try {
      await api.updateUser(u.id, { newPassword: nextPassword });
      // Keep the new password in component memory only. Browsers can suppress
      // prompt() calls made after an awaited request, so render an in-app modal.
      setResetPasswordResult({ username: u.username, password: nextPassword });
      showToast(`رمز عبور «${u.username}» با موفقیت بازنشانی شد`);
    } catch (e: any) { showToast(e?.message || 'بازنشانی رمز عبور ناموفق بود'); }
  };

  // The protected owner is always a manager, even if a stale/raw profile still carries role=admin.
  const canManagePrivilegedRoles = currentUser.isSuperAdmin === true;
  const roleLabel: Record<string, string> = { admin: 'ادمین', manager: 'مدیر', viewer: 'کاربر مشاهده‌گر' };
  const filteredUsers = useMemo(() => {
    const query = userSearch.trim().toLocaleLowerCase();
    return users.filter((u) => {
      const matchesRole = userRoleFilter === 'all' || u.role === userRoleFilter;
      const haystack = [u.name, u.username, u.phone, u.jobTitle, u.deputy].filter(Boolean).join(' ').toLocaleLowerCase();
      return matchesRole && (!query || haystack.includes(query));
    });
  }, [users, userSearch, userRoleFilter]);
  const userPageCount = Math.max(1, Math.ceil(filteredUsers.length / userPageSize));
  const visibleUsers = filteredUsers.slice(userPage * userPageSize, (userPage + 1) * userPageSize);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div>
        <h3 className="text-base font-bold mb-1" style={{ color: '#f0fdf4' }}>
          {currentUser.role === 'manager' ? '👑 پنل مدیریت کاربران و اطلاعات حساب‌ها' : '👥 مدیریت کاربران'}
        </h3>
        <p className="text-sm" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
          افزودن کاربران و مشاهده اطلاعات پروفایل‌ها. تغییر نقش، اختیارات، تعلیق، بازنشانی رمز و حذف حساب‌ها فقط در اختیار مالک اصلی سامانه است.
        </p>
      </div>
      {currentUser.isSuperAdmin && (
        <div className="p-4 rounded-xl" style={{ background: 'rgba(16,185,129,0.10)', border: '1px solid rgba(110,231,183,0.25)' }}>
          <div className="font-bold text-sm mb-1" style={{ color: '#a7f3d0' }}>🔐 کنترل محرمانگی اطلاعات کاربران</div>
          <p className="text-xs leading-7" style={{ color: 'rgba(244,255,255,0.82)' }}>
            مدیر اصلی به همه بخش‌ها، تنظیمات و اطلاعات غیرمحرمانه حساب‌ها دسترسی کامل دارد و اختیارش به مجوزهای ذخیره‌شده وابسته نیست. اطلاعات کامل کاربران به‌صورت پیش‌فرض برای مدیر قابل مشاهده است؛ برای هر ادمین می‌توانی از بخش «اختیارات دسترسی» گزینه «مشاهده اطلاعات کامل کاربران» را جداگانه فعال یا غیرفعال کنی.
            رمز عبور اصلی کاربران به‌صورت هش‌شده ذخیره می‌شود و قابل مشاهده نیست؛ در صورت نیاز فقط می‌توانی آن را بازنشانی کنی.
          </p>
        </div>
      )}

      {/* Add new user form */}
      <div
        className="p-4 rounded-xl"
        style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.15)' }}
      >
        <h4 className="font-bold text-sm mb-3" style={{ color: '#f0fdf4' }}>＋ افزودن کاربر جدید</h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
          <input
            type="text"
            dir="ltr"
            placeholder="نام کاربری"
            value={newUser.username}
            onChange={(e) => setNewUser({ ...newUser, username: e.target.value })}
            style={{
              background: 'rgba(255,255,255,0.1)',
              border: '1px solid rgba(255,255,255,0.2)',
              borderRadius: '10px',
              padding: '10px 14px',
              fontSize: '14px',
              color: '#f0fdf4',
              outline: 'none',
              textAlign: 'left',
              direction: 'ltr',
            }}
          />
          <input
            type="text"
            placeholder="نام نمایشی (نام و نام خانوادگی)"
            value={newUser.name}
            onChange={(e) => setNewUser({ ...newUser, name: e.target.value })}
            style={{
              background: 'rgba(255,255,255,0.1)',
              border: '1px solid rgba(255,255,255,0.2)',
              borderRadius: '10px',
              padding: '10px 14px',
              fontSize: '14px',
              color: '#f0fdf4',
              outline: 'none',
            }}
          />
          <div className="relative">
            <input
              type={showPw ? 'text' : 'password'}
              dir="ltr"
              placeholder="رمز عبور (حداقل ۸ کاراکتر)"
              value={newUser.password}
              onChange={(e) => setNewUser({ ...newUser, password: e.target.value })}
              style={{
                background: 'rgba(255,255,255,0.1)',
                border: '1px solid rgba(255,255,255,0.2)',
                borderRadius: '10px',
                padding: '10px 40px 10px 14px',
                fontSize: '14px',
                color: '#f0fdf4',
                outline: 'none',
                textAlign: 'left',
                direction: 'ltr',
                width: '100%',
              }}
            />
            <button
              type="button"
              onClick={() => setShowPw(!showPw)}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-lg transition-colors hover:bg-white/10"
              style={{ color: '#54D9C0', background: 'transparent' }}
              title={showPw ? 'پنهان کردن رمز' : 'نمایش رمز'}
              aria-label={showPw ? 'پنهان کردن رمز' : 'نمایش رمز'}
            >
              {showPw ? (
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.243 4.243L9.88 9.88" />
                </svg>
              ) : (
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178a1.012 1.012 0 010 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" />
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                </svg>
              )}
            </button>
          </div>
          <input
            type="tel"
            dir="ltr"
            required
            placeholder="شماره همراه (0912xxxxxxx)"
            value={newUser.phone}
            onChange={(e) => setNewUser({ ...newUser, phone: e.target.value })}
            style={{
              background: 'rgba(255,255,255,0.1)',
              border: '1px solid rgba(255,255,255,0.2)',
              borderRadius: '10px',
              padding: '10px 14px',
              fontSize: '14px',
              color: '#f0fdf4',
              outline: 'none',
              textAlign: 'left',
              direction: 'ltr',
            }}
          />
          <input
            type="text"
            placeholder="عنوان شغلی (مثلاً: تهیه‌کننده)"
            value={newUser.jobTitle}
            onChange={(e) => setNewUser({ ...newUser, jobTitle: e.target.value })}
            style={{
              background: 'rgba(255,255,255,0.1)',
              border: '1px solid rgba(255,255,255,0.2)',
              borderRadius: '10px',
              padding: '10px 14px',
              fontSize: '14px',
              color: '#f0fdf4',
              outline: 'none',
            }}
          />
          <input
            type="text"
            placeholder="معاونت (مثلاً: معاونت برنامه)"
            value={newUser.deputy}
            onChange={(e) => setNewUser({ ...newUser, deputy: e.target.value })}
            style={{
              background: 'rgba(255,255,255,0.1)',
              border: '1px solid rgba(255,255,255,0.2)',
              borderRadius: '10px',
              padding: '10px 14px',
              fontSize: '14px',
              color: '#f0fdf4',
              outline: 'none',
            }}
          />
          <select
            value={newUser.role}
            onChange={(e) => setNewUser({ ...newUser, role: e.target.value })}
            style={{
              background: 'rgba(255,255,255,0.15)',
              border: '1px solid rgba(255,255,255,0.35)',
              borderRadius: '10px',
              padding: '10px 14px',
              fontSize: '14px',
              color: '#f0fdf4',
              outline: 'none',
              fontFamily: 'inherit',
              cursor: 'pointer',
            }}
          >
            <option value="viewer" style={{ background: '#0a1f14', color: '#f0fdf4' }}>بیننده (فقط مشاهده)</option>
            {currentUser.isSuperAdmin && <option value="manager" style={{ background: '#0a1f14', color: '#f0fdf4' }}>مدیر (دسترسی مدیریتی)</option>}
            {currentUser.isSuperAdmin && <option value="admin" style={{ background: '#0a1f14', color: '#f0fdf4' }}>ادمین (دسترسی کامل)</option>}
          </select>
        </div>
        <button
          onClick={handleCreate}
          disabled={creating}
          className="px-4 py-2 rounded-xl text-sm font-bold transition-all"
          style={{
            background: creating ? 'rgba(107, 143, 122, 0.5)' : 'linear-gradient(135deg, #0d7c4a 0%, #0a6b40 100%)',
            color: 'white',
            boxShadow: '0 4px 12px rgba(13, 124, 74, 0.3)',
            opacity: creating ? 0.6 : 1,
            cursor: creating ? 'not-allowed' : 'pointer',
          }}
        >
          {creating ? '⏳ در حال ایجاد...' : '＋ ایجاد کاربر'}
        </button>
      </div>

      {/* Users list */}
      <div>
        <div className="flex items-center justify-between gap-3 mb-2">
          <h4 className="font-bold text-sm" style={{ color: '#f0fdf4' }}>
            کاربران ({filteredUsers.length.toLocaleString('fa-IR')} از {users.length.toLocaleString('fa-IR')})
          </h4>
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg text-xs font-bold"
            style={{ background: 'rgba(16,185,129,0.14)', color: '#6ee7b7', border: '1px solid rgba(16,185,129,0.3)', opacity: loading ? 0.55 : 1 }}
            aria-label="به‌روزرسانی فهرست کاربران"
          >
            {loading ? 'در حال دریافت…' : '↻ به‌روزرسانی'}
          </button>
        </div>
        {!loading && !error && (
          <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_180px] gap-2 mb-3">
            <input value={userSearch} onChange={(e) => { setUserSearch(e.target.value); setUserPage(0); }} placeholder="جست‌وجو بر اساس نام، نام کاربری، تلفن یا سمت…" aria-label="جست‌وجوی کاربران" className="w-full rounded-lg px-3 py-2 text-sm" style={{ background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.18)', color: '#f0fdf4', outline: 'none' }} />
            <select value={userRoleFilter} onChange={(e) => { setUserRoleFilter(e.target.value); setUserPage(0); }} aria-label="فیلتر نقش کاربران" className="rounded-lg px-3 py-2 text-sm" style={{ background: '#123526', border: '1px solid rgba(255,255,255,0.18)', color: '#f0fdf4' }}>
              <option value="all">همه نقش‌ها</option><option value="manager">مدیر</option><option value="admin">ادمین</option><option value="viewer">کاربر مشاهده‌گر</option>
            </select>
          </div>
        )}
        {loading && (
          <div className="p-4 text-center text-sm" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>در حال بارگذاری...</div>
        )}
        {error && (
          <div className="p-3 rounded-xl text-sm" style={{ background: 'rgba(220, 38, 38, 0.12)', color: '#dc2626', border: '1px solid rgba(220, 38, 38, 0.3)' }}>
            ⚠ {error}
          </div>
        )}
        {!loading && !error && (
          <div className="space-y-2">
            {visibleUsers.map((u) => (
              <div
                key={u.id}
                className="p-4 rounded-xl flex items-start gap-4 flex-wrap"
                style={{ background: u.isActive === false ? 'rgba(107, 143, 122, 0.08)' : 'rgba(255, 255, 255, 0.06)', border: '1px solid rgba(255, 255, 255, 0.15)', opacity: u.isActive === false ? 0.6 : 1 }}
              >
                <div
                  className="w-10 h-10 rounded-full flex items-center justify-center flex-shrink-0 font-bold text-sm overflow-hidden"
                  style={{
                    background: u.role === 'admin' ? 'rgba(220, 38, 38, 0.15)' : u.role === 'manager' ? 'rgba(245, 158, 11, 0.15)' : 'rgba(13, 124, 74, 0.15)',
                    color: u.role === 'admin' ? '#dc2626' : u.role === 'manager' ? '#d97706' : '#0d7c4a',
                    border: `1px solid ${u.role === 'admin' ? 'rgba(220, 38, 38, 0.35)' : u.role === 'manager' ? 'rgba(245, 158, 11, 0.35)' : 'rgba(13, 124, 74, 0.35)'}`,
                  }}
                >
                  {u.avatar ? <img src={u.avatar} alt={u.name || u.username} className="w-full h-full object-cover" /> : (u.name || u.username).charAt(0).toUpperCase()}
                </div>
                <div className="flex-1 min-w-[260px]">
                  <div className="font-bold text-base leading-7 flex flex-wrap items-center gap-2" style={{ color: '#f0fdf4' }} title={u.username}>
                    {u.name || u.username}
                    {u.isSuperAdmin && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full font-bold" style={{ background: 'rgba(16, 185, 129, 0.25)', color: '#10b981', border: '1px solid rgba(16, 185, 129, 0.4)' }}>👑 مدیر اصلی</span>
                    )}
                    {u.isActive === false && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full font-bold" style={{ background: 'rgba(107, 143, 122, 0.2)', color: '#94a8c0', border: '1px solid rgba(107, 143, 122, 0.35)' }}>معلق</span>
                    )}
                    {u.id === currentUser.id && (
                      <span className="text-xs font-normal" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>(شما)</span>
                    )}
                  </div>
                  <div className="text-xs" style={{ color: 'rgba(244, 255, 255, 0.7)' }} dir="ltr">@{u.username}</div>
                  <div className="text-sm mt-2 leading-7 flex flex-wrap gap-x-4 gap-y-2" style={{ color: 'rgba(244, 255, 255, 0.78)' }}>
                    {u.phone ? <span dir="ltr">📱 {u.phone}</span> : <span style={{ color: 'rgba(255,255,255,0.42)' }}>شماره تماس ثبت نشده</span>}
                    {u.jobTitle ? <span>💼 {u.jobTitle}</span> : null}
                    {u.deputy ? <span>🏢 {u.deputy}</span> : null}
                  </div>
                  <div className="text-xs mt-2 leading-6 flex flex-wrap gap-x-4 gap-y-1.5" style={{ color: 'rgba(244, 255, 255, 0.62)' }}>
                    <span>آخرین ورود: {u.lastSeen ? new Date(u.lastSeen * 1000).toLocaleString('fa-IR') : 'ثبت نشده'}</span>
                    <span>ایجاد حساب: {u.createdAt ? new Date(u.createdAt * 1000).toLocaleDateString('fa-IR') : 'نامشخص'}</span>
                    <span style={{ color: 'rgba(244,255,255,0.62)' }}>رمز قبلی قابل بازیابی نیست؛ رمز جدید پس از بازنشانی نمایش داده می‌شود</span>
                    <span style={{ color: u.online ? '#6ee7b7' : 'rgba(244,255,255,0.45)' }}>{u.online ? '● آنلاین' : '○ آفلاین'}</span>
                  </div>
                  {u.permissions && u.permissions.length > 0 && u.role === 'admin' && !u.isSuperAdmin && (
                    <div className="text-[10px] mt-1" style={{ color: 'rgba(244, 255, 255, 0.5)' }}>
                      اختیارات: {u.permissions.length} مورد
                    </div>
                  )}
                </div>
                {/* Role selector — only the original system owner may change another account's role. */}
                <select
                  value={u.role}
                  onChange={(e) => handleChangeRole(u, e.target.value)}
                  disabled={u.id === currentUser.id || u.isSuperAdmin || !canManagePrivilegedRoles}
                  style={{
                    background: 'rgba(255, 255, 255, 0.1)',
                    border: '1px solid rgba(255, 255, 255, 0.25)',
                    borderRadius: '8px',
                    padding: '6px 10px',
                    fontSize: '13px',
                    color: '#f0fdf4',
                    outline: 'none',
                    fontFamily: 'inherit',
                    cursor: (u.id === currentUser.id || u.isSuperAdmin || !canManagePrivilegedRoles) ? 'not-allowed' : 'pointer',
                    opacity: (u.id === currentUser.id || u.isSuperAdmin || !canManagePrivilegedRoles) ? 0.6 : 1,
                  }}
                  title={u.isSuperAdmin ? t('settings.users.cannotChangeSuper') : u.id === currentUser.id ? 'نمی‌توانید نقش خودتان را تغییر دهید' : !canManagePrivilegedRoles ? 'تغییر نقش فقط در اختیار مالک اصلی سامانه است' : 'تغییر نقش'}
                >
                  <option value="viewer" style={{ background: '#0a1f14', color: '#f0fdf4' }}>بیننده</option>
                  {canManagePrivilegedRoles && <option value="manager" style={{ background: '#0a1f14', color: '#f0fdf4' }}>مدیر</option>}
                  <option value="admin" style={{ background: '#0a1f14', color: '#f0fdf4' }}>ادمین</option>
                </select>
                {/* Suspend/Activate controls — only the original owner may change another account's active state. */}
                {currentUser.isSuperAdmin && !u.isSuperAdmin && u.id !== currentUser.id && (
                  <button
                    onClick={() => handleToggleSuspend(u)}
                    className="p-2 rounded-lg transition-colors flex-shrink-0"
                    style={{
                      color: u.isActive === false ? '#10b981' : '#f59e0b',
                      background: u.isActive === false ? 'rgba(16, 185, 129, 0.1)' : 'rgba(245, 158, 11, 0.1)',
                      border: `1px solid ${u.isActive === false ? 'rgba(16, 185, 129, 0.3)' : 'rgba(245, 158, 11, 0.3)'}`,
                      cursor: 'pointer',
                    }}
                    title={u.isActive === false ? 'فعال‌سازی کاربر' : 'تعلیق کاربر'}
                  >
                    {u.isActive === false ? (
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                    ) : (
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636" />
                      </svg>
                    )}
                  </button>
                )}
                {currentUser.isSuperAdmin && u.id !== currentUser.id && !u.isSuperAdmin && (
                  <button onClick={() => handleResetPassword(u)} className="px-2.5 py-2 rounded-lg text-xs font-bold flex-shrink-0" style={{ color: '#fcd34d', background: 'rgba(245,158,11,0.1)', border: '1px solid rgba(245,158,11,0.3)' }}>
                    🔑 تنظیم رمز جدید
                  </button>
                )}
                {/* Delete control — only the original owner may delete another account; owner and self stay protected. */}
                {currentUser.isSuperAdmin && <button
                  onClick={() => handleDelete(u)}
                  disabled={u.id === currentUser.id || u.isSuperAdmin}
                  className="p-2 rounded-lg transition-colors flex-shrink-0"
                  style={{
                    color: (u.id === currentUser.id || u.isSuperAdmin) ? 'rgba(107, 143, 122, 0.4)' : '#dc2626',
                    background: (u.id === currentUser.id || u.isSuperAdmin) ? 'transparent' : 'rgba(220, 38, 38, 0.1)',
                    border: '1px solid rgba(220, 38, 38, 0.25)',
                    cursor: (u.id === currentUser.id || u.isSuperAdmin) ? 'not-allowed' : 'pointer',
                    opacity: (u.id === currentUser.id || u.isSuperAdmin) ? 0.4 : 1,
                  }}
                  title={u.isSuperAdmin ? t('settings.users.cannotDeleteSuper') : u.id === currentUser.id ? 'نمی‌توانید خودتان را حذف کنید' : `حذف ${u.username}`}
                  aria-label={`حذف کاربر ${u.username}`}
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                  </svg>
                </button>}
              {/* User permissions are managed only by the original system owner. */}
              {currentUser.isSuperAdmin && !u.isSuperAdmin && (
                <PermissionsPanel
                  key={`${u.id}-${(u.permissions || []).join(',')}`}
                  user={u}
                  currentUser={currentUser}
                  onSaved={(perms) => {
                    showToast(perms.length > 0 ? `اختیارات ذخیره شد (${perms.length} مورد)` : 'تمام اختیارات لغو شد');
                    load();
                  }}
                />
              )}
              {/* Show the viewer's explicitly granted PDF export permission. */}
              {u.role === 'viewer' && u.permissions && u.permissions.length > 0 && (
                <div className="w-full mt-2 p-2 rounded-lg" style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.1)' }}>
                  <div className="text-[10px] font-bold mb-1" style={{ color: '#54D9C0' }}>اختیارات:</div>
                  <div className="flex flex-wrap gap-1">
                    {u.permissions.map(p => (
                      <span key={p} className="text-[10px] px-1.5 py-0.5 rounded" style={{ background: 'rgba(16, 185, 129, 0.15)', color: '#10b981' }}>
                        {PERMISSION_LABELS[p]?.fa || p}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              </div>
            ))}
            {filteredUsers.length === 0 && <div className="p-4 rounded-xl text-center text-sm" style={{ background: 'rgba(255,255,255,0.05)', color: 'rgba(244,255,255,0.7)' }}>کاربری با این مشخصات پیدا نشد.</div>}
          </div>
        )}
        {!loading && !error && filteredUsers.length > userPageSize && (
          <div className="flex items-center justify-between gap-3 mt-3 text-xs" style={{ color: 'rgba(244,255,255,0.75)' }}>
            <span>{`نمایش ${(userPage * userPageSize + 1).toLocaleString('fa-IR')} تا ${Math.min((userPage + 1) * userPageSize, filteredUsers.length).toLocaleString('fa-IR')} از ${filteredUsers.length.toLocaleString('fa-IR')}`}</span>
            <div className="flex items-center gap-2"><button type="button" disabled={userPage === 0} onClick={() => setUserPage((p) => Math.max(0, p - 1))} className="px-3 py-2 rounded-lg" style={{ background: 'rgba(16,185,129,0.14)', color: '#a7f3d0', opacity: userPage === 0 ? 0.4 : 1 }}>قبلی</button><span>{(userPage + 1).toLocaleString('fa-IR')} / {userPageCount.toLocaleString('fa-IR')}</span><button type="button" disabled={userPage >= userPageCount - 1} onClick={() => setUserPage((p) => Math.min(userPageCount - 1, p + 1))} className="px-3 py-2 rounded-lg" style={{ background: 'rgba(16,185,129,0.14)', color: '#a7f3d0', opacity: userPage >= userPageCount - 1 ? 0.4 : 1 }}>بعدی</button></div>
          </div>
        )}
      </div>
      {resetPasswordResult && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.72)', backdropFilter: 'blur(8px)' }} role="dialog" aria-modal="true" aria-label="رمز جدید کاربر">
          <div className="w-full max-w-md rounded-2xl p-5" style={{ background: 'linear-gradient(145deg, #073f3b, #064e3b)', border: '1px solid rgba(167,243,208,0.35)', boxShadow: '0 24px 80px rgba(0,0,0,0.4)' }}>
            <h3 className="text-lg font-bold mb-2" style={{ color: '#f0fdf4' }}>رمز جدید آماده است</h3>
            <p className="text-sm mb-3" style={{ color: 'rgba(244,255,255,0.78)' }}>رمز حساب «{resetPasswordResult.username}» فقط برای همین نوبت نمایش داده می‌شود. آن را کپی و در اختیار کاربر قرار بده.</p>
            <input type="text" readOnly value={resetPasswordResult.password} onFocus={(event) => event.currentTarget.select()} dir="ltr" className="w-full rounded-xl px-3 py-3 mb-3 font-mono text-base" style={{ background: 'rgba(0,0,0,0.24)', border: '1px solid rgba(167,243,208,0.28)', color: '#fff', textAlign: 'left', userSelect: 'all' }} aria-label="رمز جدید" />
            <div className="flex gap-2">
              <button type="button" onClick={async () => { try { await navigator.clipboard.writeText(resetPasswordResult.password); showToast('رمز جدید کپی شد'); } catch { showToast('رمز را انتخاب کن و با Ctrl+C کپی کن'); } }} className="flex-1 rounded-xl px-4 py-2.5 font-bold" style={{ background: '#a7f3d0', color: '#064e3b' }}>کپی رمز</button>
              <button type="button" onClick={() => setResetPasswordResult(null)} className="rounded-xl px-4 py-2.5 font-bold" style={{ background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.18)', color: '#f0fdf4' }}>بستن</button>
            </div>
            <p className="text-xs mt-3" style={{ color: 'rgba(244,255,255,0.62)' }}>این رمز در پایگاه داده یا سابقهٔ برنامه ذخیره نمی‌شود.</p>
          </div>
        </div>
      )}
    </div>
  );
}

// --- Tab: Activity Log ---
function SettingsActivityTab({ showToast }: { showToast: (msg: string) => void }) {
  const [logs, setLogs] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [activityQuery, setActivityQuery] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [userFilter, setUserFilter] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [hasMore, setHasMore] = useState(false);
  const [users, setUsers] = useState<any[]>([]);
  const [actions, setActions] = useState<string[]>([]);
  const [loadError, setLoadError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [activityTitle, setActivityTitle] = useState('گزارش سوابق فعالیت کاربران');
  const [activitySubtitle, setActivitySubtitle] = useState('ثبت عملیات کاربران سامانه بانک رسانه');

  const actionLabels: Record<string, string> = {
    create_user: 'ساخت کاربر', update_user: 'ویرایش کاربر', delete_user: 'حذف کاربر',
    suspend_user: 'تعلیق کاربر', activate_user: 'فعال‌سازی کاربر',
    login: 'ورود موفق', logout: 'خروج از سامانه', profile_updated: 'به‌روزرسانی پروفایل',
    change_password: 'تغییر رمز عبور', reset_user_password: 'بازنشانی رمز کاربر',
    restore_show_field: 'بازیابی یک فیلد برنامه', view_show: 'مشاهده برنامه',
    open_show_details: 'مشاهده جزئیات برنامه', export_pdf: 'دریافت گزارش PDF',
    export_excel: 'دریافت گزارش Excel', publish_show: 'انتشار برنامه',
    create: 'ثبت برنامه', update: 'ویرایش برنامه', delete: 'حذف برنامه',
    upload: 'بارگذاری رسانه', upload_failed: 'بارگذاری ناموفق', upload_cancelled: 'لغو بارگذاری',
    upload_genre_file: 'بارگذاری فایل دسته‌بندی', profile_avatar_upload: 'بارگذاری تصویر پروفایل',
    delete_failed: 'حذف ناموفق',
    publish_social_post_attempt: 'تلاش برای انتشار پست', publish_social_post: 'انتشار موفق پست',
    publish_social_post_failed: 'انتشار ناموفق پست', publish_social_post_cancelled: 'لغو انتشار پست',
    submit_suggestion: 'ثبت پیشنهاد', program_analysis: 'تحلیل برنامه',
    create_genre: 'ایجاد دسته‌بندی', update_genre: 'ویرایش دسته‌بندی',
    designate_official_publishers: 'تعیین ادمین‌های مجاز انتشار در کانال رسمی',
    set_official_social_bot: 'تنظیم ربات شبکه اجتماعی کانال رسمی',
    save_personal_social_bot: 'ذخیره تنظیمات ربات شخصی شبکه اجتماعی',
    update_ai_model_settings: 'به‌روزرسانی تنظیمات مدل هوش مصنوعی',
    update_report_logo: 'به‌روزرسانی نشان گزارش‌ها',
    update_report_settings: 'به‌روزرسانی تنظیمات گزارش‌ها',
    update_settings: 'به‌روزرسانی تنظیمات سامانه',
    developer_contact_sent: 'ارسال پیام محرمانه به توسعه‌دهنده',
  };
  const actionWordLabels: Record<string, string> = {
    create: 'ایجاد', created: 'ایجاد', update: 'ویرایش', updated: 'ویرایش',
    delete: 'حذف', deleted: 'حذف', upload: 'بارگذاری', uploaded: 'بارگذاری',
    download: 'دریافت', export: 'خروجی', import: 'درون‌ریزی', login: 'ورود',
    logout: 'خروج', user: 'کاربر', users: 'کاربران', profile: 'پروفایل',
    avatar: 'تصویر پروفایل', password: 'رمز عبور', reset: 'بازنشانی',
    change: 'تغییر', restore: 'بازیابی', show: 'برنامه', shows: 'برنامه‌ها',
    field: 'فیلد', view: 'مشاهده', open: 'بازکردن', details: 'جزئیات',
    pdf: 'پی‌دی‌اف', excel: 'اکسل', report: 'گزارش', media: 'رسانه',
    failed: 'ناموفق', failure: 'ناموفق', cancelled: 'لغوشده', cancel: 'لغو',
    attempt: 'تلاش', publish: 'انتشار', published: 'منتشرشده', social: 'شبکه اجتماعی',
    post: 'پست', suggestion: 'پیشنهاد', submit: 'ثبت', analysis: 'تحلیل',
    program: 'برنامه', genre: 'دسته‌بندی', file: 'فایل', official: 'رسمی',
    designate: 'تعیین', designated: 'تعیین‌شده', publishers: 'منتشرکنندگان',
    bot: 'ربات', personal: 'شخصی', save: 'ذخیره', settings: 'تنظیمات',
    ai: 'هوش مصنوعی', model: 'مدل', logo: 'نشان', contact: 'ارتباط',
    developer: 'توسعه‌دهنده', sent: 'ارسال‌شده', send: 'ارسال',
    request: 'درخواست', status: 'وضعیت', activity: 'فعالیت', track: 'ثبت',
    success: 'موفق', successfull: 'موفق',
  };
  const actionLabel = (value: unknown) => {
    const key = String(value || '').trim();
    if (!key) return 'فعالیت ثبت‌شده';
    if (actionLabels[key]) return actionLabels[key];
    // Older and newly-added event codes are rendered with Persian words too;
    // unknown technical fragments are intentionally not exposed in the UI.
    return key.split(/[_-]+/).filter(Boolean).map((part) => actionWordLabels[part] || 'سایر').join(' ');
  };

  useEffect(() => {
    let cancelled = false;
    fetch(usesCentralApi() ? getCentralApiUrl('settings/report') : '/api/settings/report', { headers: { ...authHeaders() } })
      .then((response) => response.ok ? response.json() : null)
      .then((settings) => {
        if (!cancelled && settings) {
          setActivityTitle(settings.activityTitle || 'گزارش سوابق فعالیت کاربران');
          setActivitySubtitle(settings.activitySubtitle || 'ثبت عملیات کاربران سامانه بانک رسانه');
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const currentFilters = () => ({
    q: activityQuery.trim(),
    action: actionFilter,
    userId: userFilter,
    from: fromDate,
    to: toDate,
  });

  const load = async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await api.getActivityPage({ ...currentFilters(), page, pageSize });
      setLogs(data.logs || []);
      setHasMore(Boolean(data.hasMore ?? (Number(data.totalPages || 1) > page)));
      setUsers(data.users || []);
      setActions(data.actions || []);
    } catch (error) {
      setLogs([]);
      setHasMore(false);
      setLoadError(error instanceof Error ? error.message : 'دریافت سوابق فعالیت ناموفق بود');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(() => { void load(); }, 250);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageSize, activityQuery, actionFilter, userFilter, fromDate, toDate]);

  const formatTime = (value: number | string) => {
    const timestamp = Number(value || 0);
    if (!timestamp) return '—';
    const date = new Date(timestamp * 1000);
    return date.toLocaleDateString('fa-IR') + ' ' + date.toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });
  };

  const roleLabel = (role: string) => role === 'manager' ? 'مدیر' : role === 'admin' ? 'ادمین' : role === 'viewer' ? 'بیننده' : 'نامشخص';
  const statusFor = (log: any) => {
    const action = String(log.action || '');
    const details = String(log.details || '');
    if (action.endsWith('_failed') || /status=failed/.test(details)) return 'ناموفق';
    if (action.endsWith('_cancelled') || /status=cancelled/.test(details)) return 'لغوشده';
    if (action.endsWith('_attempt') || /status=attempt/.test(details)) return 'در حال انجام';
    return 'موفق';
  };

  const fetchAllFilteredLogs = async () => {
    const filters = currentFilters();
    const first = await api.getActivityPage({ ...filters, page: 1, pageSize: 200 });
    const all = [...(first.logs || [])];
    let hasMore = Boolean(first.hasMore ?? (Number(first.totalPages || 1) > 1));
    let currentPage = 1;
    while (hasMore && currentPage < 50) {
      currentPage += 1;
      const next = await api.getActivityPage({ ...filters, page: currentPage, pageSize: 200 });
      all.push(...(next.logs || []));
      hasMore = Boolean(next.hasMore ?? (Number(next.totalPages || 1) > currentPage));
    }
    return { rows: all, total: all.length, truncated: hasMore };
  };

  const handleExport = async (format: 'pdf' | 'excel') => {
    if (exporting) return;
    setExporting(true);
    try {
      const result = await fetchAllFilteredLogs();
      if (result.rows.length === 0) {
        showToast('برای فیلترهای انتخاب‌شده سابقه‌ای وجود ندارد');
        return;
      }
      const { exportRowsToExcel, exportRowsToPdf } = await import('@/lib/activity-report-export');
      const rows = result.rows.map((log: any) => ({
        time: formatTime(log.createdAt ?? log.created_at),
        user: log.userName || log.user_name || log.username || '—',
        username: log.username || '—',
        role: roleLabel(log.userRole || log.user_role || ''),
        status: statusFor(log),
        action: actionLabel(log.action),
        target: [log.targetType || log.target_type, log.targetName || log.targetId || log.target_id].filter(Boolean).join(' · ') || '—',
        details: log.details || '—',
      }));
      const pdfRows = rows.slice(0, 2000);
      const columns = [
        { header: 'زمان', key: 'time', width: 22 },
        { header: 'نام کاربر', key: 'user', width: 22 },
        { header: 'نام کاربری', key: 'username', width: 18 },
        { header: 'نقش', key: 'role', width: 14 },
        { header: 'وضعیت', key: 'status', width: 14 },
        { header: 'عملیات', key: 'action', width: 22 },
        { header: 'موضوع / شناسه', key: 'target', width: 24 },
        { header: 'جزئیات', key: 'details', width: 42 },
      ];
      if (format === 'excel') {
        await exportRowsToExcel('گزارش-سوابق-فعالیت.xlsx', 'سوابق فعالیت', columns, rows);
      } else {
        await exportRowsToPdf('گزارش-سوابق-فعالیت.pdf', activityTitle, activitySubtitle + ' · تعداد رکوردهای خروجی: ' + pdfRows.length.toLocaleString('fa-IR'), columns, pdfRows);
      }
      showToast(result.truncated
        ? 'خروجی آماده شد؛ به دلیل محدودیت حجم، فقط ۱۰٬۰۰۰ رویداد اخیرِ منطبق صادر شد.'
        : format === 'pdf' && rows.length > 2000
          ? 'PDF آماده شد؛ برای خوانایی، فقط ۲٬۰۰۰ رویداد اخیر صادر شد. خروجی Excel شامل همه نتایج تا سقف ۱۰٬۰۰۰ رویداد است.'
          : 'خروجی سوابق فعالیت آماده شد');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'ساخت خروجی سوابق فعالیت ناموفق بود');
    } finally {
      setExporting(false);
    }
  };

  const inputStyle: React.CSSProperties = {
    width: '100%', minWidth: 0, padding: '10px 11px', borderRadius: '10px',
    background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.14)',
    color: '#f0fdf4', outline: 'none', fontSize: '12px', fontFamily: 'inherit',
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div>
        <div className="flex items-center justify-between gap-3 mb-1">
          <h3 className="text-base font-bold" style={{ color: '#f0fdf4' }}>📋 گزارش فعالیت</h3>
          <button type="button" onClick={() => void load()} disabled={loading} className="px-3 py-1.5 rounded-lg text-xs font-bold" style={{ background: 'rgba(16,185,129,0.14)', color: '#6ee7b7', border: '1px solid rgba(16,185,129,0.3)', opacity: loading ? 0.55 : 1 }}>
            {loading ? 'در حال دریافت…' : '↻ به‌روزرسانی'}
          </button>
        </div>
        <p className="text-sm" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
          سوابق ثبت‌شدهٔ ورود و خروج، عملیات کاربران، تغییر برنامه‌ها، بارگذاری رسانه، دریافت گزارش و انتشار؛ همراه با فیلتر و خروجی مستقل.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input type="search" value={activityQuery} onChange={(e) => { setActivityQuery(e.target.value); setPage(1); }} placeholder="جست‌وجو در نام کاربر، عملیات، جزئیات یا شناسه…" style={inputStyle} />
        <select value={actionFilter} onChange={(e) => { setActionFilter(e.target.value); setPage(1); }} style={inputStyle}>
          <option value="" style={{ backgroundColor: '#07372f', color: '#f0fdf4' }}>همهٔ عملیات</option>
          {actions.map((action) => <option key={action} value={action} style={{ backgroundColor: '#07372f', color: '#f0fdf4' }}>{actionLabel(action)}</option>)}
        </select>
        <select value={userFilter} onChange={(e) => { setUserFilter(e.target.value); setPage(1); }} style={inputStyle}>
          <option value="" style={{ backgroundColor: '#07372f', color: '#f0fdf4' }}>همهٔ کاربران</option>
          {users.map((item) => <option key={item.userId} value={String(item.userId)} style={{ backgroundColor: '#07372f', color: '#f0fdf4' }}>{item.userName || item.username || ('کاربر ' + item.userId)} (@{item.username})</option>)}
        </select>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-[10px] flex flex-col gap-1" style={{ color: 'rgba(244,255,255,0.65)' }}>از تاریخ<input type="date" value={fromDate} onChange={(e) => { setFromDate(e.target.value); setPage(1); }} style={inputStyle} /></label>
          <label className="text-[10px] flex flex-col gap-1" style={{ color: 'rgba(244,255,255,0.65)' }}>تا تاریخ<input type="date" value={toDate} min={fromDate || undefined} onChange={(e) => { setToDate(e.target.value); setPage(1); }} style={inputStyle} /></label>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs" style={{ color: 'rgba(244,255,255,0.65)' }}>
          نمایش {logs.length.toLocaleString('fa-IR')} رویداد در این صفحه · صفحه {page.toLocaleString('fa-IR')} · {hasMore ? 'صفحهٔ بعد موجود است' : 'پایان نتایج'}
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => void handleExport('pdf')} disabled={exporting || loading || logs.length === 0} className="px-3 py-2 rounded-lg text-xs font-bold disabled:opacity-40" style={{ background: 'rgba(220,38,38,0.16)', border: '1px solid rgba(248,113,113,0.35)', color: '#fecaca' }}>
            {exporting ? 'در حال ساخت…' : 'خروجی PDF'}
          </button>
          <button type="button" onClick={() => void handleExport('excel')} disabled={exporting || loading || logs.length === 0} className="px-3 py-2 rounded-lg text-xs font-bold disabled:opacity-40" style={{ background: 'rgba(16,185,129,0.16)', border: '1px solid rgba(52,211,153,0.35)', color: '#a7f3d0' }}>
            {exporting ? 'در حال ساخت…' : 'خروجی Excel'}
          </button>
          <select aria-label="تعداد ردیف در صفحه" value={pageSize} onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }} style={{ ...inputStyle, width: 'auto', minWidth: '92px', colorScheme: 'dark' }}>
            {[25, 50, 100, 200].map((size) => <option key={size} value={size} style={{ backgroundColor: '#07372f', color: '#f0fdf4' }}>{size} ردیف</option>)}
          </select>
        </div>
      </div>

      {loading && <div className="p-4 text-center text-sm" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>در حال بارگذاری سوابق…</div>}
      {!loading && loadError && <div className="p-4 rounded-xl text-sm" style={{ color: '#fecaca', background: 'rgba(220,38,38,0.1)', border: '1px solid rgba(248,113,113,0.25)' }}>{loadError}</div>}
      {!loading && !loadError && logs.length === 0 && <div className="p-4 text-center text-sm" style={{ color: 'rgba(244, 255, 255, 0.5)' }}>برای فیلترهای انتخاب‌شده سابقه‌ای ثبت نشده است.</div>}

      {!loading && logs.length > 0 && (
        <div className="space-y-2 max-h-[520px] overflow-y-auto" style={{ scrollbarWidth: 'thin' }}>
          {logs.map((log) => {
            const action = String(log.action || '');
            const role = log.userRole || log.user_role || '';
            return (
              <div key={log.id} className="p-3 rounded-xl flex items-start gap-3" style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)' }}>
                <div className="w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 text-sm" style={{
                  background: action.includes('delete') ? 'rgba(220,38,38,0.15)' : action.includes('create') ? 'rgba(16,185,129,0.15)' : action.includes('suspend') ? 'rgba(245,158,11,0.15)' : 'rgba(13,124,74,0.15)',
                  color: action.includes('delete') ? '#dc2626' : action.includes('create') ? '#10b981' : action.includes('suspend') ? '#f59e0b' : '#54D9C0',
                }}>
                  {action.includes('delete') ? '🗑' : action.includes('create') ? '➕' : action.includes('upload') ? '⬆' : action.includes('publish') ? '📤' : action.includes('login') ? '🔐' : '✏'}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="text-sm font-bold" style={{ color: '#f0fdf4' }}>{actionLabel(action)}</div>
                    <span className="text-[10px] rounded-full px-2 py-0.5" style={{
                      color: statusFor(log) === 'ناموفق' ? '#fecaca' : statusFor(log) === 'لغوشده' ? '#fde68a' : statusFor(log) === 'در حال انجام' ? '#bfdbfe' : '#a7f3d0',
                      background: statusFor(log) === 'ناموفق' ? 'rgba(220,38,38,0.14)' : statusFor(log) === 'لغوشده' ? 'rgba(245,158,11,0.14)' : statusFor(log) === 'در حال انجام' ? 'rgba(59,130,246,0.14)' : 'rgba(16,185,129,0.12)',
                    }}>{statusFor(log)}</span>
                  </div>
                  <div className="text-xs break-words mt-1" style={{ color: 'rgba(244, 255, 255, 0.68)' }}>{log.details || '—'}</div>
                  <div className="text-[10px] mt-2 flex flex-wrap items-center gap-x-2 gap-y-1" style={{ color: 'rgba(244, 255, 255, 0.45)' }}>
                    {log.userAvatar || log.user_avatar ? <img src={log.userAvatar || log.user_avatar} alt="" className="w-5 h-5 rounded-full object-cover" /> : null}
                    <span>{log.userName || log.user_name || log.username || 'کاربر نامشخص'} · {roleLabel(role)}</span>
                    <span>• {formatTime(log.createdAt ?? log.created_at)}</span>
                    {(log.targetType || log.target_type || log.targetId || log.target_id) ? <span>• {[log.targetType || log.target_type, log.targetName || log.targetId || log.target_id].filter(Boolean).join(' / ')}</span> : null}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="flex items-center justify-center gap-3">
        <button type="button" disabled={loading || page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))} className="rounded-lg px-4 py-2 text-xs font-bold disabled:opacity-35" style={{ background: 'rgba(255,255,255,0.08)', color: '#d1fae5', border: '1px solid rgba(255,255,255,0.12)' }}>صفحه قبل</button>
        <span className="text-xs" style={{ color: 'rgba(244,255,255,0.65)' }}>صفحه {page.toLocaleString('fa-IR')}</span>
        <button type="button" disabled={loading || !hasMore} onClick={() => setPage((value) => value + 1)} className="rounded-lg px-4 py-2 text-xs font-bold disabled:opacity-35" style={{ background: 'rgba(255,255,255,0.08)', color: '#d1fae5', border: '1px solid rgba(255,255,255,0.12)' }}>صفحه بعد</button>
      </div>
      <p className="text-[10px]" style={{ color: 'rgba(244,255,255,0.42)' }}>خروجی‌ها حداکثر ۱۰٬۰۰۰ رویداد منطبق با فیلترهای انتخاب‌شده را شامل می‌شوند. سوابق قدیمی‌تر از سقف نمایش نیز در جست‌وجوی سمت سرور قابل فیلتر هستند.</p>
    </div>
  );
}

// --- Tab 3: Change password ---
function SettingsPasswordTab({
  currentUser,
  showToast,
  onPasswordChanged,
  onLogout,
}: {
  currentUser: User;
  showToast: (msg: string) => void;
  onPasswordChanged?: (user: User) => void;
  onLogout: () => void;
}) {
  const { t } = useLang();
  const [oldPw, setOldPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [saving, setSaving] = useState(false);

  const handleChange = async () => {
    if (!oldPw || !newPw || !confirmPw) {
      showToast('هر سه فیلد را پر کنید');
      return;
    }
    if (newPw.length < 8) {
      showToast('رمز جدید باید حداقل ۸ کاراکتر باشد');
      return;
    }
    if (newPw !== confirmPw) {
      showToast('رمز جدید و تأیید آن یکسان نیستند');
      return;
    }
    if (newPw === oldPw) {
      showToast('رمز جدید باید با رمز فعلی متفاوت باشد');
      return;
    }
    setSaving(true);
    try {
      const result = await api.changePassword(oldPw, newPw);
      // The API now returns a fresh token + updated user object. If we got
      // them, we can keep the session alive — no re-login needed. This
      // fixes the 401 "Unauthorized" errors that happened when the old
      // token was invalidated but the frontend hadn't logged out yet.
      if (result?.user && onPasswordChanged) {
        showToast('رمز با موفقیت تغییر کرد.');
        onPasswordChanged(result.user);
      } else {
        // Fallback (older API): session was invalidated, must re-login.
        showToast('رمز با موفقیت تغییر کرد. لطفاً دوباره وارد شوید.');
        setTimeout(() => { onLogout(); }, 1500);
      }
      setOldPw(''); setNewPw(''); setConfirmPw('');
    } catch (e: any) {
      showToast(e?.message || 'خطا در تغییر رمز');
    } finally {
      setSaving(false);
    }
  };

  const inputStyle: React.CSSProperties = {
    width: '100%',
    background: 'rgba(255, 255, 255, 0.12)', backdropFilter: 'blur(12px)', WebkitBackdropFilter: 'blur(12px)',
    border: '1px solid rgba(13, 124, 74, 0.25)',
    borderRadius: '12px',
    padding: '12px 48px 12px 16px',
    color: '#f0fdf4',
    fontSize: '14px',
    fontFamily: 'inherit',
    outline: 'none',
    textAlign: 'left',
    direction: 'ltr',
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div>
        <h3 className="text-base font-bold mb-1" style={{ color: '#f0fdf4' }}>🔑 تغییر رمز عبور</h3>
        <p className="text-sm" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>
          برای حفظ امنیت، نشست‌های قبلی باطل می‌شوند و پس از تغییر رمز، همین نشست با توکن تازه ادامه پیدا می‌کند.
        </p>
      </div>

      <div
        className="p-3 rounded-xl text-sm flex items-center gap-2"
        style={{ background: 'rgba(13, 124, 74, 0.08)', border: '1px solid rgba(13, 124, 74, 0.2)', color: '#54D9C0' }}
      >
        <span>👤 حساب فعلی:</span>
        <strong>{currentUser.name || currentUser.username}</strong>
        <span dir="ltr" style={{ color: 'rgba(244, 255, 255, 0.7)' }}>@{currentUser.username}</span>
      </div>

      {[
        { label: 'رمز فعلی', testId: 'password-change-old', val: oldPw, set: setOldPw },
        { label: 'رمز جدید', testId: 'password-change-new', val: newPw, set: setNewPw },
        { label: 'تکرار رمز جدید', testId: 'password-change-confirm', val: confirmPw, set: setConfirmPw },
      ].map((f, i) => (
        <div key={i}>
          <label className="block text-sm font-bold mb-2" style={{ color: '#f0fdf4' }}>{f.label}</label>
          <div className="relative">
            <input
              data-testid={f.testId}
              type={showPw ? 'text' : 'password'}
              dir="ltr"
              value={f.val}
              onChange={(e) => f.set(e.target.value)}
              placeholder="••••••"
              style={inputStyle}
            />
            <button
              type="button"
              onClick={() => setShowPw(!showPw)}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-lg hover:bg-white/10"
              style={{ color: 'rgba(255, 255, 255, 0.9)', background: 'transparent' }}
              aria-label={showPw ? 'پنهان کردن رمز' : 'نمایش رمز'}
            >
              {showPw ? (
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.243 4.243L9.88 9.88" />
                </svg>
              ) : (
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z" />
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                </svg>
              )}
            </button>
          </div>
        </div>
      ))}

      {newPw && confirmPw && newPw !== confirmPw && (
        <div
          className="p-3 rounded-xl text-sm font-medium"
          style={{ background: 'rgba(220, 38, 38, 0.12)', color: '#dc2626', border: '1px solid rgba(220, 38, 38, 0.3)' }}
        >
          ⚠ رمز جدید و تأیید آن یکسان نیستند
        </div>
      )}

      <button
        data-testid="password-change-submit"
        onClick={handleChange}
        disabled={saving}
        className="px-4 py-2.5 rounded-xl text-sm font-bold transition-all"
        style={{
          background: saving ? 'rgba(107, 143, 122, 0.5)' : 'linear-gradient(135deg, #0d7c4a 0%, #0a6b40 100%)',
          color: 'white',
          boxShadow: '0 4px 12px rgba(13, 124, 74, 0.3)',
          opacity: saving ? 0.6 : 1,
          cursor: saving ? 'not-allowed' : 'pointer',
        }}
      >
        {saving ? '⏳ در حال تغییر...' : '✓ تغییر رمز عبور'}
      </button>
    </div>
  );
}
