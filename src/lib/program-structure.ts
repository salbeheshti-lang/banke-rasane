export interface ProgramStructureEvidence {
  imdbContentType?: string;
  imdbGenres?: string;
  imdbDescription?: string;
  tvmazeType?: string;
  tvmazeGenres?: string;
  wikipediaType?: string;
  wikipediaFormat?: string;
  wikidataDescription?: string;
}

export interface ProgramStructure {
  label: string;
  isFilm: boolean;
}

const normalize = (value: unknown) => String(value || '')
  .normalize('NFKC')
  .toLocaleLowerCase()
  .replace(/[–—_]/g, ' ')
  .replace(/[^\p{L}\p{N}]+/gu, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/** Infer only the broad programme form; archive categories are never used as evidence. */
export function inferProgramStructure(evidence: ProgramStructureEvidence): ProgramStructure | null {
  const schemaType = normalize(evidence.imdbContentType);
  const imdbGenres = normalize(evidence.imdbGenres);
  const imdbDescription = normalize(evidence.imdbDescription);
  const tvmazeType = normalize(evidence.tvmazeType);
  const tvmazeGenres = normalize(evidence.tvmazeGenres);
  const wikipediaType = normalize(evidence.wikipediaType);
  const wikipediaFormat = normalize(evidence.wikipediaFormat);
  const wikidataDescription = normalize(evidence.wikidataDescription);
  const genres = [imdbGenres, tvmazeGenres, wikipediaType, wikipediaFormat, wikidataDescription].join(' ');
  const all = [schemaType, tvmazeType, genres, wikidataDescription, imdbDescription].join(' ');
  const seriesEvidence = /tvminiseries|tvseries|tv series|television series|series|scripted|سریال/.test(schemaType + ' ' + tvmazeType + ' ' + wikipediaType + ' ' + wikipediaFormat);

  if (/tvminiseries|miniseries|mini series|مینی سریال/.test(all)) return { label: 'مینی‌سریال', isFilm: false };
  if (/tvepisode|tv episode|episode|قسمت تلویزیونی/.test(schemaType)) return { label: 'قسمت تلویزیونی', isFilm: false };
  if (/movie|film|فیلم سینمایی/.test(schemaType) || /(^| )movie( |$)|(^| )film( |$)/.test(wikipediaType)) {
    return { label: /documentary|مستند/.test(genres) ? 'فیلم مستند' : 'فیلم سینمایی', isFilm: true };
  }
  if (/video podcast|video podcast programme|ویدئو پادکست|ویدئوپادکست/.test(wikipediaFormat)) return { label: 'ویدئوپادکست', isFilm: false };
  if (/podcast|پادکست/.test(wikipediaFormat)) return { label: 'پادکست', isFilm: false };
  if (/^(?:debate|debate show|political debate|مناظره)$/.test(wikipediaFormat)) return { label: 'مناظره', isFilm: false };
  if (/^(?:report|news report|reportage|field report|گزارش)$/.test(wikipediaFormat)) return { label: 'گزارش', isFilm: false };
  if (/^(?:interview|interview show|interview programme|interview program|گفتگو|مصاحبه)$/.test(wikipediaFormat)) return { label: 'مصاحبه', isFilm: false };
  if (/^(?:cooking show|cookery show|food programme|food program|برنامه آشپزی)$/.test(wikipediaFormat)) return { label: 'برنامه آشپزی', isFilm: false };
  if (/^(?:travel show|travel programme|travel program|برنامه سفر)$/.test(wikipediaFormat)) return { label: 'برنامه سفر', isFilm: false };
  if (/^(?:educational programme|educational program|education show|برنامه آموزشی)$/.test(wikipediaFormat)) return { label: 'برنامه آموزشی', isFilm: false };
  if (/talk show|talkshow|gabfest|chat show|panel show|discussion programme|discussion program|تاک شو|گفتگو محور/.test(all)) return { label: 'تاک‌شو', isFilm: false };
  if (/documentary|documentaries|مستند/.test(all)) return { label: seriesEvidence ? 'مستند سریالی' : 'مستند', isFilm: false };
  if (/reality|game show|quiz show|مسابقه|رئالیتی/.test(all)) return { label: 'مسابقه / رئالیتی‌شو', isFilm: false };
  if (/animation|animated|انیمیشن/.test(all)) return { label: seriesEvidence ? 'سریال انیمیشنی' : 'انیمیشن', isFilm: false };
  if (/news|news magazine|news programme|news program|اخبار|خبری/.test(all)) return { label: 'برنامه خبری', isFilm: false };
  if (/variety show|variety programme|variety program|magazine show|برنامه ترکیبی/.test(wikipediaFormat)) return { label: 'برنامه ترکیبی', isFilm: false };
  if (/morning show|breakfast television|صبحگاهی/.test(wikipediaFormat)) return { label: 'برنامه صبحگاهی', isFilm: false };
  if (/sport|sports|ورزشی/.test(all)) return { label: 'برنامه ورزشی', isFilm: false };
  if (seriesEvidence) return { label: 'سریال تلویزیونی', isFilm: false };
  if (/tv show|television program|television programme|tv program|برنامه تلویزیونی/.test(all)) {
    return { label: 'برنامه تلویزیونی', isFilm: false };
  }
  return null;
}
