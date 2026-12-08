/**
 * Persian-digit mirror fix for pdfmake RTL PDFs — بانک رسانه.
 *
 * WHY THIS EXISTS: pdfmake-rtl delegates character-level shaping to
 * fontkit (via pdfkit). fontkit reverses every run whose script is
 * Arabic — correct for letters, WRONG for numbers. Persian digits
 * (U+06F0–U+06F9) carry Script=Arabic, so a pure-digit word such as
 * «۱۴۰۴» is laid out as «۴۰۴۱» and the report date/numbers appear
 * mirrored:
 *
 *   «شنبه ۲۹ آذر ۱۴۰۴»  renders as  «شنبه ۹۲ آذر ۴۰۴۱»
 *
 * fontkit implements no Unicode Bidirectional Algorithm; numbers inside
 * RTL text must stay in logical (left-to-right) order.
 *
 * THE FIX: pre-reverse every maximal Persian-digit run (with internal
 * number separators like / . : ٬ ٫ -) before the text reaches pdfmake.
 * fontkit then reverses the whole word again, restoring the digits to
 * their correct visual order while letters keep their correct RTL
 * shaping. Verified roundtrip for dates, percents, grouped numbers,
 * ranges and decimals. Latin digits/words are untouched (fontkit never
 * reverses them), and words that START with a Latin letter are skipped
 * because fontkit keeps them LTR (e.g. «HD۱۲۰»).
 *
 * Both PDF builders (src/lib/pdf-client.ts and
 * src/app/api/export-pdf-file/route.ts) run the doc definition through
 * applyRtlDigitFixToDoc() right before createPdf().
 */

/** Persian (U+06F0–) and Arabic-Indic (U+0660–) digits. */
const DIGIT_CLASS = '۰-۹٠-٩';

/**
 * A maximal digit run: digits joined by INTERNAL number separators.
 * Separators only count BETWEEN digits, so sentence punctuation
 * («سال ۱۴۰۴.») and the percent sign («۲۵٫۰٪») stay in place.
 */
const DIGIT_RUN_RE = new RegExp(
  `[${DIGIT_CLASS}]+(?:[.,:/٬٫\\-][${DIGIT_CLASS}]+)*`,
  'g',
);

/** A word starting with a Latin letter is laid out LTR by fontkit — skip it. */
const LATIN_LEADING_WORD = /^[A-Za-z]/;

const HAS_FA_DIGIT = new RegExp(`[${DIGIT_CLASS}]`);

function reverseString(value: string): string {
  return [...value].reverse().join('');
}

/**
 * Pre-reverse Persian-digit runs inside one text string so fontkit's RTL
 * run reversal lays the numbers out in readable order. Pure function,
 * idempotent for text without Persian digits, never touches Latin words,
 * URLs or Persian letters (incl. نیم‌فاصله).
 */
export function fixRtlPdfDigits(raw: string): string {
  const text = typeof raw === 'string' ? raw : '';
  if (!text || !HAS_FA_DIGIT.test(text)) return text;
  return text
    .split(/(\s+)/)
    .map((word) => {
      if (!word || LATIN_LEADING_WORD.test(word)) return word;
      return word.replace(DIGIT_RUN_RE, (run) => reverseString(run));
    })
    .join('');
}

type PdfNode = unknown;

/** Keys whose values are node arrays worth walking. */
const ARRAY_KEYS = ['content', 'stack', 'columns', 'ul', 'ol'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Fix one already-built node (used for header()/footer() return values). */
function walkNode(node: PdfNode): PdfNode {
  if (typeof node === 'string') return fixRtlPdfDigits(node);
  if (Array.isArray(node)) return node.map(walkNode);
  if (!isRecord(node)) return node;

  const out: Record<string, unknown> = { ...node };

  // `text` may be a string, an array of sub-nodes, or a nested node.
  if (typeof out.text === 'string') {
    out.text = fixRtlPdfDigits(out.text);
  } else if (Array.isArray(out.text)) {
    out.text = out.text.map(walkNode);
  } else if (isRecord(out.text)) {
    out.text = walkNode(out.text);
  }

  // header/footer are functions receiving (page, pages) and returning a
  // node — wrap them so their runtime output is fixed too.
  for (const fnKey of ['header', 'footer'] as const) {
    const fn = out[fnKey];
    if (typeof fn === 'function') {
      out[fnKey] = (...args: unknown[]) => walkNode((fn as (...a: unknown[]) => unknown)(...args));
    }
  }

  // Table bodies are arrays of rows (arrays of cells).
  if (isRecord(out.table)) {
    const body = (out.table as Record<string, unknown>).body;
    if (Array.isArray(body)) {
      out.table = { ...(out.table as Record<string, unknown>), body: body.map(walkNode) };
    }
  }

  for (const key of ARRAY_KEYS) {
    if (Array.isArray(out[key])) out[key] = (out[key] as PdfNode[]).map(walkNode);
  }

  return out;
}

/**
 * Deep-apply the Persian-digit fix to a whole pdfmake doc definition.
 * Only rendered text (string nodes, `text` values, table cells, and
 * header/footer outputs) is rewritten; images, links, layout functions,
 * style tables and PDF metadata pass through untouched. The input tree
 * is never mutated.
 */
export function applyRtlDigitFixToDoc(doc: PdfNode): PdfNode {
  return walkNode(doc);
}
