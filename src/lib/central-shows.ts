import { cleanReportCategory } from './report-category';

const ARRAY_FIELDS = ['images', 'program_images', 'videos', 'tags', 'topic_tags', 'purpose_tags', 'feature_tags', 'decor_sources'] as const;

function normalizeKeyCredits(value: unknown): string {
  const fallback = { cast: [], directors: [], hosts: [] };
  let parsed: any = value;
  if (typeof value === 'string') { try { parsed = JSON.parse(value); } catch { parsed = fallback; } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = fallback;
  const clean = (items: unknown) => Array.isArray(items) ? [...new Set(items.map(item => String(item || '').trim()).filter(Boolean))].slice(0, 100) : [];
  return JSON.stringify({ cast: clean(parsed.cast), directors: clean(parsed.directors), hosts: clean(parsed.hosts) });
}

export const CENTRAL_SHOW_COLUMNS = [
  'num', 'name', 'category', 'source', 'size', 'viewers', 'style', 'effects',
  'layout', 'elements', 'materials', 'colors', 'lighting', 'summary', 'descriptionFa',
  'operational_capacity', 'program_analysis', 'youtube', 'imdb', 'wikipedia', 'socialPost',
  'images', 'program_images', 'videos', 'program_logo_index', 'image_mime', 'image_source',
  'is_film', 'tags', 'topic_tags', 'purpose_tags', 'feature_tags', 'country', 'decor_included', 'format', 'image_key', 'image_updated_at',
  'release_year', 'runtime', 'broadcast_status', 'key_credits', 'decor_summary', 'decor_description', 'decor_sources', 'space_type', 'color_mood', 'cover_image',
] as const;

const DEFAULTS: Record<string, unknown> = {
  category: '', source: '', size: '', viewers: '', style: '', effects: '', layout: '',
  elements: '', materials: '', colors: '', lighting: '', summary: '', descriptionFa: '',
  operational_capacity: '', program_analysis: '', youtube: '', imdb: '', wikipedia: '',
  socialPost: '', images: [], program_images: [], videos: [], program_logo_index: -1,
  image_mime: 'image/jpeg', image_source: '', is_film: 0, tags: [], topic_tags: [], purpose_tags: [], feature_tags: [], country: '',
  decor_included: null, format: '', image_key: '', image_updated_at: 0,
  release_year: '', runtime: '', broadcast_status: '', key_credits: '{"cast":[],"directors":[],"hosts":[]}', decor_summary: '', decor_description: '', decor_sources: [], space_type: '', color_mood: '', cover_image: '',
};

const INPUT_TO_COLUMN: Record<string, string> = {
  operationalCapacity: 'operational_capacity',
  programAnalysis: 'program_analysis',
  programImages: 'program_images',
  coverImageReference: 'cover_image',
  topicTags: 'topic_tags',
  purposeTags: 'purpose_tags',
  featureTags: 'feature_tags',
  programLogoIndex: 'program_logo_index',
  imageMime: 'image_mime',
  imageSource: 'image_source',
  isFilm: 'is_film',
  decorIncluded: 'decor_included',
  imageKey: 'image_key',
  imageUpdatedAt: 'image_updated_at',
  releaseYear: 'release_year',
  broadcastStatus: 'broadcast_status',
  keyCredits: 'key_credits',
  decorSummary: 'decor_summary',
  decorDescription: 'decor_description',
  decorSources: 'decor_sources',
  spaceType: 'space_type',
  colorMood: 'color_mood',
};

function normalizeValue(column: string, value: unknown): unknown {
  if (column === 'category') return cleanReportCategory(value);
  if (ARRAY_FIELDS.includes(column as typeof ARRAY_FIELDS[number])) {
    if (Array.isArray(value)) return JSON.stringify(value);
    if (typeof value === 'string') {
      try { const parsed = JSON.parse(value); return JSON.stringify(Array.isArray(parsed) ? parsed : []); }
      catch { return '[]'; }
    }
    return '[]';
  }
  if (column === 'key_credits') return normalizeKeyCredits(value);
  if (column === 'is_film') return value === true || value === 1 ? 1 : 0;
  if (column === 'decor_included') return value === null || value === undefined ? null : (value === true || value === 1 ? 1 : 0);
  if (column === 'program_logo_index' || column === 'image_updated_at') {
    const number = Number(value);
    return Number.isFinite(number) ? Math.trunc(number) : (DEFAULTS[column] ?? 0);
  }
  if (typeof value === 'string') return value.trim();
  if (value === null || value === undefined) return DEFAULTS[column] ?? '';
  return String(value);
}

export function serializeCentralShow(input: unknown): { num: number; columns: string[]; values: unknown[]; object: Record<string, unknown> } | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  const num = Number(raw.num);
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!Number.isSafeInteger(num) || num < 1 || num > 2_000_000 || !name || name.length > 500) return null;

  const columns = [...CENTRAL_SHOW_COLUMNS];
  const values = columns.map((column) => {
    const key = Object.keys(INPUT_TO_COLUMN).find((candidate) => INPUT_TO_COLUMN[candidate] === column) || column;
    const value = raw[key] !== undefined ? raw[key] : raw[column] !== undefined ? raw[column] : DEFAULTS[column];
    return column === 'name' ? name : normalizeValue(column, value);
  });
  const object: Record<string, unknown> = {};
  columns.forEach((column, index) => { object[column] = values[index]; });
  return { num, columns, values, object };
}

export function centralShowChangedFields(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return CENTRAL_SHOW_COLUMNS.filter((column) => {
    const left = before[column] == null ? '' : String(before[column]);
    const right = after[column] == null ? '' : String(after[column]);
    return left !== right;
  }).map((column) => column === 'operational_capacity' ? 'operationalCapacity'
    : column === 'program_analysis' ? 'programAnalysis'
    : column === 'program_images' ? 'programImages'
    : column === 'topic_tags' ? 'topicTags'
    : column === 'purpose_tags' ? 'purposeTags'
    : column === 'feature_tags' ? 'featureTags'
    : column === 'program_logo_index' ? 'programLogoIndex'
    : column === 'image_mime' ? 'imageMime'
    : column === 'image_source' ? 'imageSource'
    : column === 'is_film' ? 'isFilm'
    : column === 'decor_included' ? 'decorIncluded'
    : column === 'image_key' ? 'imageKey'
    : column === 'image_updated_at' ? 'imageUpdatedAt'
    : column === 'release_year' ? 'releaseYear'
    : column === 'broadcast_status' ? 'broadcastStatus'
    : column === 'key_credits' ? 'keyCredits'
    : column === 'decor_summary' ? 'decorSummary'
    : column === 'decor_description' ? 'decorDescription'
    : column === 'decor_sources' ? 'decorSources'
    : column === 'space_type' ? 'spaceType'
    : column === 'color_mood' ? 'colorMood'
    : column === 'cover_image' ? 'coverImageReference'
    : column);
}

export const CENTRAL_SHOW_REVISION_FIELDS = [
  'name', 'category', 'source', 'size', 'viewers', 'style', 'effects', 'layout',
  'elements', 'materials', 'colors', 'lighting', 'summary', 'descriptionFa',
  'operationalCapacity', 'programAnalysis', 'youtube', 'imdb', 'wikipedia',
  'socialPost', 'images', 'programImages', 'videos', 'tags', 'topicTags', 'purposeTags', 'featureTags', 'isFilm', 'format',
  'country', 'decorIncluded', 'releaseYear', 'runtime', 'broadcastStatus', 'keyCredits', 'decorSummary', 'decorDescription', 'decorSources', 'spaceType', 'colorMood', 'coverImageReference',
] as const;

const REVISION_FIELD_COLUMNS: Record<string, string> = {
  operationalCapacity: 'operational_capacity',
  programAnalysis: 'program_analysis',
  programImages: 'program_images',
  topicTags: 'topic_tags',
  purposeTags: 'purpose_tags',
  featureTags: 'feature_tags',
  isFilm: 'is_film',
  decorIncluded: 'decor_included',
  releaseYear: 'release_year',
  broadcastStatus: 'broadcast_status',
  keyCredits: 'key_credits',
  decorSummary: 'decor_summary',
  decorDescription: 'decor_description',
  decorSources: 'decor_sources',
  spaceType: 'space_type',
  colorMood: 'color_mood',
  coverImageReference: 'cover_image',
};

export function centralShowRevisionColumn(field: string): string | null {
  if (!CENTRAL_SHOW_REVISION_FIELDS.includes(field as typeof CENTRAL_SHOW_REVISION_FIELDS[number])) return null;
  return REVISION_FIELD_COLUMNS[field] || field;
}
