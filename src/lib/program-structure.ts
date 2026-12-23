export interface ProgramStructureEvidence {
  imdbContentType?: string;
  imdbGenres?: string;
  imdbDescription?: string;
  tvmazeType?: string;
  tvmazeGenres?: string;
  wikipediaType?: string;
  wikipediaFormat?: string;
  wikidataDescription?: string;
  /** Text from exact-title, inspected reference sources; used only to infer a broad structure. */
  researchEvidence?: string;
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
  const researchEvidence = normalize(evidence.researchEvidence);
  const genres = [imdbGenres, tvmazeGenres, wikipediaType, wikipediaFormat, wikidataDescription].join(' ');
  const all = [schemaType, tvmazeType, genres, wikidataDescription, imdbDescription, researchEvidence].join(' ');
  const seriesEvidence = /tvminiseries|tvseries|tv series|television series|series|scripted|سریال/.test(schemaType + ' ' + tvmazeType + ' ' + wikipediaType + ' ' + wikipediaFormat);

  if (/tvminiseries|miniseries|mini series|مینی سریال/.test(all)) return { label: 'مینی‌سریال', isFilm: false };
  if (/tvepisode|tv episode|episode|قسمت تلویزیونی/.test(schemaType)) return { label: 'قسمت تلویزیونی', isFilm: false };
  if (/movie|film|فیلم سینمایی/.test(schemaType) || /(^| )movie( |$)|(^| )film( |$)/.test(wikipediaType)) {
    return { label: /documentary|مستند/.test(genres) ? 'فیلم مستند' : 'فیلم سینمایی', isFilm: true };
  }
  if (/talk show|talkshow|gabfest|chat show|panel show|discussion programme|discussion program|تاک شو|گفتگو محور/.test(all) || /^(?:interview|interview show|interview programme|interview program|گفتگو|مصاحبه)$/.test(wikipediaFormat)) return { label: 'تاک‌شو', isFilm: false };
  if (/video podcast|vodcast|پادکست تصویری|ویدئو پادکست/.test(all)) return { label: 'ویدئوپادکست', isFilm: false };
  if (/debate show|debate programme|debate program|political debate|panel debate|مناظره/.test(all)) return { label: 'مناظره', isFilm: false };
  if (/interview show|interview programme|interview program|interview series|one on one interview|مصاحبه تلویزیونی/.test(all)) return { label: 'مصاحبه', isFilm: false };
  if (/documentary|documentaries|مستند/.test(all)) return { label: seriesEvidence ? 'مستند سریالی' : 'مستند', isFilm: false };
  if (/reality|game show|quiz show|competition|contest|survival show|cooking competition|food competition|talent competition|elimination round|elimination challenge|unscripted competition|مسابقه|رئالیتی|رقابت/.test(all)) return { label: 'مسابقه / رئالیتی‌شو', isFilm: false };
  if (/animation|animated|انیمیشن/.test(all)) return { label: seriesEvidence ? 'سریال انیمیشنی' : 'انیمیشن', isFilm: false };
  if (/reportage|news report|current affairs report|investigative report|report programme|report program|گزارش خبری|گزارش تلویزیونی/.test(all)) return { label: 'گزارش', isFilm: false };
  if (/news|news magazine|news programme|news program|اخبار|خبری/.test(all)) return { label: 'برنامه خبری', isFilm: false };
  if (/variety show|variety programme|variety program|magazine show|برنامه ترکیبی/.test(all)) return { label: 'برنامه ترکیبی', isFilm: false };
  if (/morning show|breakfast television|صبحگاهی/.test(all)) return { label: 'برنامه صبحگاهی', isFilm: false };
  if (/sport|sports|ورزشی/.test(all)) return { label: 'برنامه ورزشی', isFilm: false };
  if (seriesEvidence) return { label: 'سریال تلویزیونی', isFilm: false };
  if (/tv show|television program|television programme|tv program|برنامه تلویزیونی/.test(all)) {
    return { label: 'برنامه تلویزیونی', isFilm: false };
  }
  return null;
}


export interface ArchiveCategoryCandidate {
  id?: string;
  nameFa: string;
  name?: string;
  aliases?: string[];
  legacyOnly?: boolean;
}

/** Map explicit programme topics/genres to the configured archive taxonomy. */
export function inferArchiveCategory(
  topicValues: unknown[],
  descriptiveEvidence: unknown,
  candidates: ArchiveCategoryCandidate[],
): string | null {
  const normalizeCategoryText = (value: unknown) => normalize(value);
  const topics = topicValues.map(normalizeCategoryText).filter(Boolean);
  const description = normalizeCategoryText(descriptiveEvidence);
  const scored = candidates
    .filter(candidate => candidate && candidate.nameFa && !candidate.legacyOnly && candidate.id !== 'decor')
    .map(candidate => {
      const terms = [...new Set([candidate.nameFa, candidate.name, ...(candidate.aliases || [])]
        .map(normalizeCategoryText).filter(term => term.length >= 3))];
      let score = 0;
      for (const term of terms) {
        if (topics.some(topic => topic === term || topic.includes(term) || term.includes(topic))) {
          // A specific game-show genre is stronger evidence for the archive's
          // "Competition" category than the broader Reality-TV label.
          const gameShowSignal = candidate.id === 'competition' && /^(game show|game show television|competition show|contest)$/.test(term);
          const realitySignal = candidate.id === 'reality-show' && /^(reality tv|reality television|reality show|reality series)$/.test(term);
          score += gameShowSignal ? 9 : realitySignal ? 4 : 5;
        } else if (description.includes(term)) score += 2;
      }
      return { candidate, score };
    })
    .filter(item => item.score >= 2)
    .sort((a, b) => b.score - a.score);
  if (!scored.length || (scored[1] && scored[0].score === scored[1].score)) return null;
  return scored[0].candidate.nameFa;
}
