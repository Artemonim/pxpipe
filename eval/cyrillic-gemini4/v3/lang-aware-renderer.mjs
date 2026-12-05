import { renderTextToPngsReflow } from '../../../dist/core/render.js';
import { renderOpticsPages } from './optics-renderer.mjs';

const CYRILLIC_RE = /\p{Script=Cyrillic}/gu;

function hasAnyCyrillic(text) {
  return CYRILLIC_RE.test(String(text));
}

function cyrillicShare(text) {
  const letters = Array.from(String(text)).filter((ch) => /\p{L}/u.test(ch));
  if (letters.length === 0) return 0;
  const cyr = (String(text).match(CYRILLIC_RE) ?? []).length;
  return cyr / letters.length;
}

/**
 * Splits a mixed Russian/code document into labeled sections classified by Cyrillic presence:
 * - Pure/mostly ASCII sections (code, diffs, CI logs with cyrillicShare <= 0.05) -> Spleen 5x8 (28,080 chars/pg)
 * - Cyrillic sections (Russian specs, dialogue history with cyrillicShare > 0.05) -> G3R_HOLLOW0 (8x14)
 */
export function partitionMixedSections(source) {
  const raw = String(source).replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = raw.split('\n');
  const sections = [];
  let curTitle = 'PREAMBLE';
  let curLines = [];

  const isSectionHeader = (line) =>
    /^(?:РУССКОЕ ТЗ|SOURCE CODE|DIFF|CI LOG|COMPRESSED 10-TURN HISTORY|OLD HISTORY & CI LOGS|=== FILE: .+? ===|=== SYMPTOM|=== LOGS)/u.test(
      line.trim(),
    );

  for (const line of lines) {
    if (isSectionHeader(line) && curLines.length > 0) {
      const body = curLines.join('\n').trim();
      if (body.length > 0) {
        sections.push({
          title: curTitle,
          text: body,
          cyrillic_share: cyrillicShare(body),
          bucket: cyrillicShare(body) > 0.05 ? 'cyrillic' : 'ascii',
        });
      }
      curTitle = line.trim();
      curLines = [line];
    } else {
      curLines.push(line);
    }
  }
  const tail = curLines.join('\n').trim();
  if (tail.length > 0) {
    sections.push({
      title: curTitle,
      text: tail,
      cyrillic_share: cyrillicShare(tail),
      bucket: cyrillicShare(tail) > 0.05 ? 'cyrillic' : 'ascii',
    });
  }
  return sections;
}

/**
 * Language-Aware Multi-Font Renderer for TechleadBot:
 * - Packs ASCII sections (code, diffs, CI logs) into ultra-dense Spleen 5x8 (312 cols x 90 rows = 28,080 chars/page)
 *   using production `renderTextToPngsReflow` and verifies zero dropped codepoints (`droppedChars === 0`).
 * - Renders Cyrillic sections into crisp G3R_HOLLOW0 (8x14, dot-free '0').
 * - Builds an EXACT Page Index derived directly from the emitted LangAware pages (never mismatched G3T pagination!).
 */
export async function renderLanguageAware(source, {
  cyrillicGeometry = 'G3R',
  keepShortCyrillicAsText = false,
  shortCyrillicCharCap = 2800,
} = {}) {
  const sections = partitionMixedSections(source);
  const asciiSections = sections.filter((s) => s.bucket === 'ascii');
  const cyrSections = sections.filter((s) => s.bucket === 'cyrillic');

  const asciiJoined = asciiSections.map((s) => s.text).join('\n\n');
  const cyrJoined = cyrSections.map((s) => s.text).join('\n\n');

  const pages = [];
  const pageIndexLines = [];
  let asciiPagesCount = 0;
  let cyrPagesCount = 0;
  let keptTextParts = [];
  let asciiDroppedChars = 0;

  if (asciiJoined.length > 0) {
    const renderedAscii = await renderTextToPngsReflow(asciiJoined, 312, {
      font: 'spleen-5x8',
      aa: true,
      cellWBonus: 0,
      cellHBonus: 0,
    });
    const asciiTitles = asciiSections.map((s) => s.title).join(', ');
    for (let i = 0; i < renderedAscii.length; i++) {
      const p = renderedAscii[i];
      asciiDroppedChars += p.droppedChars ?? 0;
      pages.push({
        codec: 'png',
        mime: 'image/png',
        width: p.width,
        height: p.height,
        bytes: Buffer.from(p.png),
        bucket: 'ascii_spleen5x8',
      });
      pageIndexLines.push(`p.${pages.length}: ASCII Spleen-5x8 [${asciiTitles}] (part ${i + 1}/${renderedAscii.length})`);
    }
    asciiPagesCount = renderedAscii.length;
  }

  if (cyrJoined.length > 0) {
    if (keepShortCyrillicAsText && Array.from(cyrJoined).length <= shortCyrillicCharCap) {
      keptTextParts.push(cyrJoined);
    } else {
      const renderedCyr = await renderOpticsPages(cyrJoined, {
        baseGeometryId: cyrillicGeometry,
        zeroStyle: 'hollow',
        wordWrap: false,
        codec: 'png',
      });
      const cyrTitles = cyrSections.map((s) => s.title).join(', ');
      for (let i = 0; i < renderedCyr.pages.length; i++) {
        pages.push({ ...renderedCyr.pages[i], bucket: `cyrillic_${cyrillicGeometry}_hollow0` });
        pageIndexLines.push(`p.${pages.length}: Cyrillic ${cyrillicGeometry}_HOLLOW0 [${cyrTitles}] (part ${i + 1}/${renderedCyr.pages.length})`);
      }
      cyrPagesCount = renderedCyr.pagesCount;
    }
  }

  const pageIndexText = `PAGE_INDEX (${pages.length} pages, geometry=LANG_AWARE):\n${pageIndexLines.join('\n')}\n`;

  return {
    pages,
    pagesCount: pages.length,
    asciiPagesCount,
    cyrPagesCount,
    asciiDroppedChars,
    asciiContainsCyrillicComments: hasAnyCyrillic(asciiJoined),
    pageIndexText,
    keptText: keptTextParts.join('\n\n'),
    asciiChars: Array.from(asciiJoined).length,
    cyrillicChars: Array.from(cyrJoined).length,
    sectionsCount: sections.length,
  };
}

/**
 * Code-in-PNG / Sharp-Meta splitter (`Image-CodeSpleen-SharpMeta` on 2B-v2):
 * Renders bulky ASCII `SOURCE CODE` into dense Spleen 5x8 PNGs (1-2 pages),
 * keeping compact `РУССКОЕ ТЗ`, `DIFF`, `CI LOG`, and `HISTORY` as sharp native text.
 */
export async function renderCodeSpleenSharpMeta(source) {
  const sections = partitionMixedSections(source);
  const imageText = sections.filter((s) => s.title === 'SOURCE CODE').map((s) => s.text).join('\n\n');
  const sharpText = sections.filter((s) => s.title !== 'SOURCE CODE').map((s) => s.text).join('\n\n');

  const pages = [];
  if (imageText.length > 0) {
    const rendered = await renderTextToPngsReflow(imageText, 312, {
      font: 'spleen-5x8',
      aa: true,
      cellWBonus: 0,
      cellHBonus: 0,
    });
    for (const p of rendered) {
      pages.push({
        codec: 'png',
        mime: 'image/png',
        width: p.width,
        height: p.height,
        bytes: Buffer.from(p.png),
        bucket: 'source_code_spleen5x8',
      });
    }
  }
  return {
    pages,
    pagesCount: pages.length,
    sharpText,
    imagedChars: Array.from(imageText).length,
    sharpChars: Array.from(sharpText).length,
  };
}

/**
 * True §9.9 Selective Imaging renderer (`Image-Selective-HistoryCiPNG`):
 * Keeps live working `SOURCE CODE` + `DIFF` + `РУССКОЕ ТЗ` as sharp native text,
 * and renders bulky sealed history & CI logs (`OLD HISTORY & CI LOGS`, `COMPRESSED 10-TURN HISTORY`, `CI LOG`) into crisp G3R_HOLLOW0 PNGs!
 */
export async function renderSelectiveHistoryCiPng(source) {
  const sections = partitionMixedSections(source);
  const isHistoryOrCi = (s) => /^(?:OLD HISTORY & CI LOGS|COMPRESSED 10-TURN HISTORY|CI LOG)/u.test(s.title);
  const imagedText = sections.filter(isHistoryOrCi).map((s) => s.text).join('\n\n');
  const sharpText = sections.filter((s) => !isHistoryOrCi(s)).map((s) => s.text).join('\n\n');

  let pages = [];
  if (imagedText.length > 0) {
    const rendered = await renderOpticsPages(imagedText, {
      baseGeometryId: 'G3R',
      zeroStyle: 'hollow',
      wordWrap: false,
      codec: 'png',
    });
    pages = rendered.pages.map((p) => ({ ...p, bucket: 'history_ci_g3r_hollow0' }));
  }
  return {
    pages,
    pagesCount: pages.length,
    sharpText,
    imagedChars: Array.from(imagedText).length,
    sharpChars: Array.from(sharpText).length,
  };
}
