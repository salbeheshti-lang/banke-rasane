/**
 * Build a Persian publication-text block for archive reports.
 *
 * The stored socialPost is the exact publication payload and may legitimately
 * be English. Reports are Persian-facing, so preserve an already-Persian
 * caption; otherwise compose a report-only Persian summary from authoritative
 * Persian archive fields. Never translate the stored caption or mutate data
 * used by the real Bale publisher.
 */
import { normalizePersianDisplay } from './persian-text';

export interface ReportPublicationSource {
  name?: string;
  socialPost?: string;
  descriptionFa?: string;
  releaseYear?: string;
  source?: string;
  operationalCapacity?: string;
  decorSummary?: string;
  summary?: string;
}

function clean(value: unknown): string {
  return typeof value === 'string' ? normalizePersianDisplay(value).trim() : '';
}

export function buildPersianReportPublicationText(show: ReportPublicationSource): string {
  const savedCaption = clean(show.socialPost);
  if (savedCaption && /[\\u0600-\\u06FF]/u.test(savedCaption)) return savedCaption;

  const description = clean(show.descriptionFa);
  const year = clean(show.releaseYear);
  const network = clean(show.source);
  const capacity = clean(show.operationalCapacity);
  const decor = clean(show.decorSummary || show.summary);
  const parts = [
    description ? 'معرفی برنامه: ' + description : '',
    year || network
      ? 'اطلاعات تولید: ' + [year ? 'سال تولید: ' + year : '', network ? 'شبکه: ' + network : ''].filter(Boolean).join('؛ ')
      : '',
    capacity ? 'ظرفیت بهره‌برداری: ' + capacity : '',
    decor ? 'خلاصه دکور: ' + decor : '',
  ].filter(Boolean);
  return parts.join('\\n\\n');
}
