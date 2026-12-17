export interface ProgramStructureEvidence {
  imdbContentType?: string;
  imdbGenres?: string;
  imdbDescription?: string;
  tvmazeType?: string;
  tvmazeGenres?: string;
  wikipediaType?: string;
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
  const wikidataDescription = normalize(evidence.wikidataDescription);
  const genres = [imdbGenres, tvmazeGenres, wikipediaType, wikidataDescription].join(' ');
  const all = [schemaType, tvmazeType, genres, wikidataDescription, imdbDescription].join(' ');
  const seriesEvidence = /tvminiseries|tvseries|tv series|television series|series|scripted|سریال/.test(schemaType + ' ' + tvmazeType + ' ' + wikipediaType);

  if (/tvminiseries|miniseries|mini series|مینی سریال/.test(all)) return { label: 'مینی‌سریال', isFilm: false };
  if (/tvepisode|tv episode|episode|قسمت تلویزیونی/.test(schemaType)) return { label: 'قسمت تلویزیونی', isFilm: false };
  if (/movie|film|فیلم سینمایی/.test(schemaType) || /(^| )movie( |$)|(^| )film( |$)/.test(wikipediaType)) {
    return { label: /documentary|مستند/.test(genres) ? 'فیلم مستند' : 'فیلم سینمایی', isFilm: true };
  }
  if (/talk show|talkshow|gabfest|chat show|panel show|discussion programme|discussion program|تاک شو|گفتگو محور/.test(all)) return { label: 'تاک‌شو', isFilm: false };
  if (/documentary|documentaries|مستند/.test(all)) return { label: seriesEvidence ? 'مستند سریالی' : 'مستند', isFilm: false };
  if (/reality|game show|مسابقه|رئالیتی/.test(all)) return { label: 'مسابقه / رئالیتی‌شو', isFilm: false };
  if (/animation|animated|انیمیشن/.test(all)) return { label: seriesEvidence ? 'سریال انیمیشنی' : 'انیمیشن', isFilm: false };
  if (/news|اخبار|خبری/.test(all)) return { label: 'برنامه خبری', isFilm: false };
  if (/sport|sports|ورزشی/.test(all)) return { label: 'برنامه ورزشی', isFilm: false };
  if (seriesEvidence) return { label: 'سریال تلویزیونی', isFilm: false };
  if (/tv show|television program|television programme|tv program|برنامه تلویزیونی/.test(all)) {
    return { label: 'برنامه تلویزیونی', isFilm: false };
  }
  return null;
}
