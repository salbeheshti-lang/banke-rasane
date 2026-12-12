export interface ProgramStructureEvidence {
  imdbContentType?: string;
  imdbGenres?: string;
  tvmazeType?: string;
  tvmazeGenres?: string;
  wikipediaType?: string;
}

export interface ProgramStructure {
  label: string;
  isFilm: boolean;
}

const normalize = (value: unknown) => String(value || '')
  .normalize('NFKC')
  .toLocaleLowerCase()
  .replace(/[–—_]/g, ' ')
  .replace(/[^\\p{L}\\p{N}]+/gu, ' ')
  .replace(/\\s+/g, ' ')
  .trim();

/** Infer only the programme's broad content form; never use archive categories as evidence. */
export function inferProgramStructure(evidence: ProgramStructureEvidence): ProgramStructure | null {
  const schemaType = normalize(evidence.imdbContentType);
  const imdbGenres = normalize(evidence.imdbGenres);
  const tvmazeType = normalize(evidence.tvmazeType);
  const tvmazeGenres = normalize(evidence.tvmazeGenres);
  const wikipediaType = normalize(evidence.wikipediaType);
  const genres = [imdbGenres, tvmazeGenres, wikipediaType].join(' ');
  const all = [schemaType, tvmazeType, genres].join(' ');

  if (/tvminiseries|mini series|miniseries|مینی سریال/.test(all)) {
    return { label: 'مینی‌سریال', isFilm: false };
  }
  if (/tvepisode|tv episode|episode|قسمت تلویزیونی/.test(schemaType)) {
    return { label: 'قسمت تلویزیونی', isFilm: false };
  }
  if (/movie|film|فیلم سینمایی/.test(schemaType) || /(^| )movie( |$)|(^| )film( |$)/.test(wikipediaType)) {
    const documentary = /documentary|مستند/.test(genres);
    return { label: documentary ? 'فیلم مستند' : 'فیلم سینمایی', isFilm: true };
  }

  if (/talk show|talkshow|تاک شو|گفتگو محور/.test(all)) {
    return { label: 'تاک‌شو', isFilm: false };
  }
  if (/documentary|documentaries|مستند/.test(all)) {
    return { label: /tvseries|tv series|tvseries|tv series|series|سریال/.test(schemaType) || /tvseries|tv series|tvseries|tv series|series|سریالی/.test(wikipediaType)
      ? 'مستند سریالی' : 'مستند', isFilm: false };
  }
  if (/reality|game show|game-show|مسابقه|رئالیتی/.test(all)) {
    return { label: 'مسابقه / رئالیتی‌شو', isFilm: false };
  }
  if (/animation|animated|انیمیشن/.test(all)) {
    return { label: /tvseries|tv series|series|سریال/.test(schemaType + ' ' + wikipediaType) ? 'سریال انیمیشنی' : 'انیمیشن', isFilm: false };
  }
  if (/news|اخبار|خبری/.test(all)) return { label: 'برنامه خبری', isFilm: false };
  if (/sport|sports|ورزشی/.test(all)) return { label: 'برنامه ورزشی', isFilm: false };
  if (/tv series|television series|series|scripted|سریال/.test(schemaType + ' ' + tvmazeType + ' ' + wikipediaType)) {
    return { label: 'سریال تلویزیونی', isFilm: false };
  }
  if (/tv show|television program|television programme|tv program|برنامه تلویزیونی/.test(all)) {
    return { label: 'برنامه تلویزیونی', isFilm: false };
  }
  return null;
}
