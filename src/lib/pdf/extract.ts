/**
 * PDF -> layout-aware plain text.
 *
 * The structuring step is done by an LLM, but it reads far more accurately when
 * the text it receives preserves the page's visual shape. So rather than
 * dumping pdf.js text items in stream order, we rebuild lines from glyph
 * coordinates, sort them top-to-bottom / left-to-right, and annotate two things
 * the raw stream loses:
 *
 *   - superscripts, rendered as `^{3}` — these are the glossary markers that
 *     tie a word in the prose to its definition at the foot of the block;
 *   - column breaks, rendered as a `\t` gap, so two-column glossaries do not
 *     get interleaved into nonsense.
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type {
  PDFDocumentProxy,
  TextItem,
} from 'pdfjs-dist/types/src/display/api';

export interface PageText {
  /** 0-based index into the PDF. */
  index: number;
  width: number;
  height: number;
  /** Layout-preserving rendering of the page, ready to hand to the LLM. */
  text: string;
  /** Number of glyph runs found; 0 means the page needs OCR. */
  itemCount: number;
}

interface Glyph {
  str: string;
  x: number;
  y: number;
  size: number;
  width: number;
  /** Set during layout: a raised, small, numeric run — i.e. a gloss marker. */
  sup?: boolean;
}

/** Vertical distance under which two glyphs count as the same line. */
const LINE_TOLERANCE = 3.2;
/** A glyph smaller than this fraction of its line's body size is a superscript. */
const SUPERSCRIPT_RATIO = 0.78;
/** Horizontal gap (in multiples of the body size) that reads as a column break. */
const COLUMN_GAP = 2.4;

async function loadPdfjs() {
  // The legacy build is the one that runs outside a browser. The specifier is
  // built at runtime so the bundler leaves the import alone and Node resolves
  // the real module from node_modules; `pdfjs-dist` is also listed in
  // serverExternalPackages so Next does not try to trace into it.
  const specifier = 'pdfjs-dist/legacy/build/pdf.mjs';
  const pdfjs = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ specifier);

  // There is no Web Worker in Node, so point pdf.js at the worker module on
  // disk; it loads it in-process as a "fake worker".
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = resolveWorker();
  }
  return pdfjs;
}

/** Locate pdf.worker.mjs across the several ways this code gets loaded. */
function resolveWorker(): string {
  const specifier = 'pdfjs-dist/legacy/build/pdf.worker.mjs';

  try {
    return import.meta.resolve(specifier);
  } catch {
    // Bundled: import.meta.resolve is not available.
  }

  try {
    const require = createRequire(import.meta.url);
    return pathToFileURL(require.resolve(specifier)).href;
  } catch {
    // Fall through to a path relative to the process root.
  }

  return pathToFileURL(join(process.cwd(), 'node_modules', specifier)).href;
}

export async function openPdf(data: Uint8Array): Promise<PDFDocumentProxy> {
  const pdfjs = await loadPdfjs();
  return pdfjs.getDocument({
    data,
    useSystemFonts: true,
    isEvalSupported: false,
    // We only want text; skipping these keeps memory flat on big books.
    disableFontFace: true,
  }).promise;
}

function isTextItem(item: unknown): item is TextItem {
  return typeof (item as TextItem)?.str === 'string';
}

/** Median of a numeric list; used for a line's dominant font size. */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function renderLine(glyphs: Glyph[], bodySize: number): string {
  const ordered = [...glyphs].sort((a, b) => a.x - b.x);

  let out = '';
  let prevEnd: number | null = null;

  for (const g of ordered) {
    const text = g.str;
    if (!text) continue;

    if (prevEnd !== null) {
      const gap = g.x - prevEnd;
      if (bodySize > 0 && gap > COLUMN_GAP * bodySize) {
        out += '\t';
      } else if (gap > bodySize * 0.22 && !/\s$/.test(out) && !/^\s/.test(text)) {
        out += ' ';
      }
    }

    out += g.sup ? `^{${text.trim()}}` : text;
    prevEnd = g.x + g.width;
  }

  return out.replace(/[ \t]+$/g, '');
}

/** The size most of the page's prose is set in. */
function pageBodySize(glyphs: Glyph[]): number {
  // Weight by how much text each run carries so headings and page furniture
  // do not drag the estimate around.
  const weighted: number[] = [];
  for (const g of glyphs) {
    const weight = Math.min(g.str.trim().length, 40);
    for (let i = 0; i < weight; i++) weighted.push(g.size);
  }
  return median(weighted);
}

/**
 * Rebuild a page's visual lines from glyph positions.
 *
 * Superscripts sit on their own baseline, so naive y-clustering strands each
 * gloss marker on a line of its own and severs it from the word it belongs to.
 * We therefore cluster the body text first, then fold every marker into the
 * nearest body line, where its x position puts it back beside its word.
 */
function layoutPage(glyphs: Glyph[]): string {
  if (glyphs.length === 0) return '';

  const bodySize = pageBodySize(glyphs);
  const markers: Glyph[] = [];
  const body: Glyph[] = [];

  for (const g of glyphs) {
    const trimmed = g.str.trim();
    const isMarker =
      bodySize > 0 &&
      g.size > 0 &&
      g.size < bodySize * SUPERSCRIPT_RATIO &&
      trimmed !== '' &&
      // \p{Nd} rather than \d: a book set in Arabic-Indic (٣) or Devanagari
      // (३) numerals marks its glosses with those, and \d would miss them all.
      /^[\p{Nd},]+$/u.test(trimmed);
    if (isMarker) {
      markers.push({ ...g, sup: true });
    } else {
      body.push(g);
    }
  }

  const byY = [...body].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: { y: number; glyphs: Glyph[] }[] = [];

  if (byY.length > 0) {
    let current: Glyph[] = [byY[0]];
    let currentY = byY[0].y;
    for (const g of byY.slice(1)) {
      if (Math.abs(g.y - currentY) <= LINE_TOLERANCE) {
        current.push(g);
      } else {
        lines.push({ y: currentY, glyphs: current });
        current = [g];
        currentY = g.y;
      }
    }
    lines.push({ y: currentY, glyphs: current });
  }

  // A marker is raised above its own baseline, so it should bind to the line
  // just below it — but never across a paragraph gap.
  const reach = Math.max(bodySize * 1.1, LINE_TOLERANCE);
  for (const m of markers) {
    let best: { y: number; glyphs: Glyph[] } | null = null;
    let bestDist = Infinity;
    for (const line of lines) {
      const dist = m.y - line.y;
      if (dist < -LINE_TOLERANCE || dist > reach) continue;
      if (dist < bestDist) {
        bestDist = dist;
        best = line;
      }
    }
    if (best) best.glyphs.push(m);
    else lines.push({ y: m.y, glyphs: [m] });
  }

  return lines
    .sort((a, b) => b.y - a.y)
    .map((l) => renderLine(l.glyphs, bodySize))
    .filter((l) => l.trim() !== '')
    .join('\n');
}

/**
 * Extract a range of pages. `from` is inclusive, `to` exclusive; both are
 * 0-based so they line up with array indices everywhere else in the pipeline.
 */
export async function extractPages(
  doc: PDFDocumentProxy,
  from = 0,
  to = doc.numPages,
): Promise<PageText[]> {
  const pages: PageText[] = [];
  const last = Math.min(to, doc.numPages);

  for (let i = from; i < last; i++) {
    const page = await doc.getPage(i + 1);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();

    const glyphs: Glyph[] = [];
    for (const item of content.items) {
      if (!isTextItem(item)) continue;
      if (item.str === '') continue;
      const [, , , scaleY, x, y] = item.transform as number[];
      glyphs.push({
        str: item.str,
        x,
        y,
        size: Math.abs(scaleY) || item.height,
        width: item.width,
      });
    }

    pages.push({
      index: i,
      width: viewport.width,
      height: viewport.height,
      text: layoutPage(glyphs),
      itemCount: glyphs.length,
    });

    page.cleanup();
  }

  return pages;
}

export interface OutlineEntry {
  title: string;
  /** 0-based page index, or null when the destination could not be resolved. */
  page: number | null;
  depth: number;
}

/** Flattened PDF bookmarks — the cheapest signal for where parts begin. */
export async function extractOutline(doc: PDFDocumentProxy): Promise<OutlineEntry[]> {
  const raw = await doc.getOutline().catch(() => null);
  if (!raw) return [];

  const out: OutlineEntry[] = [];

  const walk = async (nodes: typeof raw, depth: number) => {
    for (const node of nodes) {
      let page: number | null = null;
      try {
        const dest =
          typeof node.dest === 'string'
            ? await doc.getDestination(node.dest)
            : node.dest;
        if (Array.isArray(dest) && dest[0]) {
          page = await doc.getPageIndex(dest[0]);
        }
      } catch {
        page = null;
      }
      out.push({ title: node.title.trim(), page, depth });
      if (node.items?.length) await walk(node.items, depth + 1);
    }
  };

  await walk(raw, 0);
  return out;
}

/** Normalise curly quotes and the mojibake common in older PDF encodings. */
export function tidy(text: string): string {
  return text
    .replace(/�/g, "'")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/–/g, '-')
    .replace(/—/g, '--')
    .replace(/ /g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}
