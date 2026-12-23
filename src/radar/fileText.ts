import { unzipSync } from 'fflate';
import { readMarkup } from './markup.js';

/**
 * Text out of the files subject experts upload: PDF, Word, PowerPoint, Excel, CSV, plain text,
 * Markdown, JSON and HTML. Only the text is kept. Office files are zips of XML: entries are size-checked
 * before they are opened, so a zip bomb is refused. Markup is read in one pass (markup.ts): a pattern over a
 * whole file can be made to take minutes by a file built for it. Old binary formats (.doc, .ppt, .xls) and images are
 * refused with a plain reason.
 */

export const FILE_TYPES = ['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'txt', 'md', 'json', 'html'] as const;
export type FileType = (typeof FILE_TYPES)[number];

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** An Office file's XML, unpacked, may be at most this big in all. */
const MAX_UNZIPPED_BYTES = 15 * 1024 * 1024;
/** Far more words than any agent is given; the rest of a longer page or text file is not read. */
const MAX_CHARS = 2_000_000;
const MAX_SHEET_ROWS = 5_000;

export class FileTextError extends Error {
  override name = 'FileTextError';
}

const EXT: Readonly<Record<string, FileType>> = {
  pdf: 'pdf', docx: 'docx', pptx: 'pptx', xlsx: 'xlsx', csv: 'csv', txt: 'txt', text: 'txt', md: 'md', markdown: 'md', json: 'json', html: 'html', htm: 'html',
};
const OLD_OFFICE: Readonly<Record<string, string>> = { doc: 'Word', ppt: 'PowerPoint', xls: 'Excel' };

const isZip = (b: Uint8Array): boolean => b[0] === 0x50 && b[1] === 0x4b;
const isPdf = (b: Uint8Array): boolean => b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;

/** The file's type from its name, checked against its first bytes. */
export function fileTypeOf(name: string, bytes: Uint8Array): FileType {
  const ext = (name.toLowerCase().match(/\.([a-z0-9]{1,10})$/)?.[1] ?? '').trim();
  if (OLD_OFFICE[ext]) throw new FileTextError(`Old ${OLD_OFFICE[ext]} files (.${ext}) can’t be read: save it as .${ext}x and upload that.`);
  const type = EXT[ext];
  if (!type) throw new FileTextError('Can’t read this kind of file. Use PDF, Word, PowerPoint, Excel, CSV, text, Markdown, JSON or HTML.');
  if (type === 'pdf' && !isPdf(bytes)) throw new FileTextError('This doesn’t look like a PDF inside.');
  if ((type === 'docx' || type === 'pptx' || type === 'xlsx') && !isZip(bytes)) throw new FileTextError(`This doesn’t look like a .${type} file inside.`);
  return type;
}

const utf8 = (b: Uint8Array): string => new TextDecoder('utf-8', { fatal: false }).decode(b).replace(/^\uFEFF/, '');

/** Only the entries we need, each size-checked before it is unpacked. */
function unzip(bytes: Uint8Array, want: (name: string) => boolean): Record<string, string> {
  let total = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (f) => {
        if (!want(f.name)) return false;
        total += f.originalSize;
        if (total > MAX_UNZIPPED_BYTES) throw new FileTextError('This file is too big to read: over 15 MB once unpacked. Save the part that matters as a file of its own.');
        return true;
      },
    });
  } catch (e) {
    if (e instanceof FileTextError) throw e;
    throw new FileTextError('This file could not be opened. It may be damaged or password-protected.');
  }
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, utf8(v)]));
}

const byNumber = (a: string, b: string): number => Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0) - Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0);

/** The text runs of an Office XML part, one line per paragraph. */
function xmlRuns(xml: string, run: string, paragraph: string): string {
  const lines: string[] = [];
  let line: string[] = [];
  let inRun = false;
  const endLine = (): void => {
    if (line.join('').trim()) lines.push(line.join(''));
    line = [];
  };
  readMarkup(xml, 'xml', {
    open: (n) => {
      if (n === run) inRun = true;
    },
    text: (t) => {
      if (inRun) line.push(t);
    },
    close: (n) => {
      if (n === run) inRun = false;
      else if (n === paragraph) endLine();
    },
  });
  endLine();
  return lines.join('\n');
}

function docxText(bytes: Uint8Array): string {
  const parts = unzip(bytes, (n) => n === 'word/document.xml' || /^word\/(header|footer|footnotes)\d*\.xml$/.test(n));
  const main = parts['word/document.xml'];
  if (main === undefined) throw new FileTextError('This Word file has no document inside.');
  return [main, ...Object.entries(parts).filter(([k]) => k !== 'word/document.xml').map(([, v]) => v)].map((x) => xmlRuns(x, 'w:t', 'w:p')).join('\n\n');
}

function pptxText(bytes: Uint8Array): string {
  const parts = unzip(bytes, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n) || /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n));
  const slides = Object.keys(parts).filter((k) => k.startsWith('ppt/slides/')).sort(byNumber);
  if (slides.length === 0) throw new FileTextError('This PowerPoint file has no slides inside.');
  return slides
    .map((k, i) => {
      const notes = parts[`ppt/notesSlides/notesSlide${k.match(/(\d+)\.xml$/)?.[1]}.xml`];
      const body = xmlRuns(parts[k] ?? '', 'a:t', 'a:p').trim();
      const said = notes ? xmlRuns(notes, 'a:t', 'a:p').trim() : '';
      return [`Slide ${i + 1}`, body, said ? `Notes: ${said}` : ''].filter(Boolean).join('\n');
    })
    .join('\n\n');
}

/** Every shared string of a workbook, without its reading aids (rPh). */
function sharedStrings(xml: string): string[] {
  const all: string[] = [];
  let now: string[] | null = null;
  let aside = 0;
  let inText = false;
  readMarkup(xml, 'xml', {
    open: (n) => {
      if (n === 'si') now = [];
      else if (n === 'rPh') aside += 1;
      else if (n === 't') inText = true;
    },
    text: (t) => {
      if (now && inText && aside === 0) now.push(t);
    },
    close: (n) => {
      if (n === 'rPh') aside -= 1;
      else if (n === 't') inText = false;
      else if (n === 'si' && now) {
        all.push(now.join(''));
        now = null;
      }
    },
  });
  return all;
}

/** A sheet's rows that hold something, cells split by a bar. */
function sheetRows(xml: string, shared: readonly string[], limit: number): string[] {
  const rows: string[] = [];
  let seen = 0;
  let cells: string[] = [];
  let kind = '';
  let value: string[] = [];
  let reading = false;
  readMarkup(xml, 'xml', {
    open: (n, attr) => {
      if (n === 'row') cells = [];
      else if (n === 'c') {
        kind = attr('t');
        value = [];
      } else if (n === 'v' || (n === 't' && kind === 'inlineStr')) reading = true;
    },
    text: (t) => {
      if (reading) value.push(t);
    },
    close: (n) => {
      if (n === 'v' || n === 't') reading = false;
      else if (n === 'c') cells.push((kind === 's' ? (shared[Number(value.join(''))] ?? '') : value.join('')).trim());
      else if (n === 'row') {
        seen += 1;
        if (seen <= limit && cells.some(Boolean)) rows.push(cells.join(' | '));
      }
    },
  });
  return rows;
}

function xlsxText(bytes: Uint8Array): string {
  const parts = unzip(bytes, (n) => n === 'xl/sharedStrings.xml' || n === 'xl/workbook.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const shared = sharedStrings(parts['xl/sharedStrings.xml'] ?? '');
  const names: string[] = [];
  readMarkup(parts['xl/workbook.xml'] ?? '', 'xml', { open: (n, attr) => void (n === 'sheet' && names.push(attr('name'))) });
  const sheets = Object.keys(parts).filter((k) => k.startsWith('xl/worksheets/')).sort(byNumber);
  if (sheets.length === 0) throw new FileTextError('This Excel file has no sheets inside.');
  let left = MAX_SHEET_ROWS;
  return sheets
    .map((k, i) => {
      const rows = sheetRows(parts[k] ?? '', shared, left);
      left = Math.max(0, left - rows.length);
      return [`Sheet: ${names[i] ?? `Sheet ${i + 1}`}`, ...rows].join('\n');
    })
    .join('\n\n');
}

const BREAKS = new Set(['br', 'p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr']);

function htmlText(s: string): string {
  const out: string[] = [];
  readMarkup(s, 'html', {
    open: (n) => void out.push(n === 'br' ? '\n' : ' '),
    text: (t) => void out.push(t),
    close: (n) => void out.push(BREAKS.has(n) ? '\n' : ' '),
  });
  return out.join('');
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  try {
    const { extractText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const { text } = await extractText(pdf, { mergePages: false });
    return (Array.isArray(text) ? text : [text]).map((t, i) => `Page ${i + 1}\n${t}`).join('\n\n');
  } catch {
    throw new FileTextError('This PDF could not be read. It may be damaged or password-protected.');
  }
}

/** All the text in a file. An empty result means there was no text to find (eg a scanned PDF). */
export async function fileText(type: FileType, bytes: Uint8Array): Promise<string> {
  switch (type) {
    case 'pdf':
      return pdfText(bytes);
    case 'docx':
      return docxText(bytes);
    case 'pptx':
      return pptxText(bytes);
    case 'xlsx':
      return xlsxText(bytes);
    case 'html':
      return htmlText(utf8(bytes).slice(0, MAX_CHARS));
    default:
      return utf8(bytes).slice(0, MAX_CHARS);
  }
}
