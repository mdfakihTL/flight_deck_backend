import { strToU8, zipSync } from 'fflate';
import { readMarkdown, type Block, type Inline } from './markdown.js';

/** Our markdown documents as a Word file, so a BRD or an architecture can be read, printed and attached in Jira. Pure. */

const esc = (s: string): string =>
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const run = (i: Inline, bold = false): string => {
  const props = [
    i.bold || bold ? '<w:b/>' : '',
    i.italic ? '<w:i/>' : '',
    i.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>' : '',
  ].join('');
  return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}<w:t xml:space="preserve">${esc(i.href ? `${i.text} (${i.href})` : i.text)}</w:t></w:r>`;
};
const runs = (inline: readonly Inline[], bold = false): string => inline.map((i) => run(i, bold)).join('');
const para = (body: string, props = ''): string => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ''}${body}</w:p>`;

function table(b: Extract<Block, { type: 'table' }>): string {
  const width = Math.floor(9360 / Math.max(1, b.head.length));
  const cell = (inline: readonly Inline[], head: boolean): string =>
    `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${head ? '<w:shd w:val="clear" w:color="auto" w:fill="EDEDF4"/>' : ''}</w:tcPr>${para(runs(inline, head), '<w:pStyle w:val="Cell"/>')}</w:tc>`;
  const row = (cells: readonly Inline[][], head: boolean): string => `<w:tr>${head ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${cells.map((c) => cell(c, head)).join('')}</w:tr>`;
  const line = (side: string): string => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="C9C9D6"/>`;
  const borders = `<w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(line).join('')}</w:tblBorders>`;
  const grid = `<w:tblGrid>${b.head.map(() => `<w:gridCol w:w="${width}"/>`).join('')}</w:tblGrid>`;
  // A paragraph after it: Word needs one between a table and what follows.
  return `<w:tbl><w:tblPr><w:tblW w:w="9360" w:type="dxa"/>${borders}<w:tblLayout w:type="fixed"/></w:tblPr>${grid}${row(b.head, true)}${b.rows.map((r) => row(r, false)).join('')}</w:tbl>${para('')}`;
}

function block(b: Block, listId: number): string {
  switch (b.type) {
    case 'heading':
      return para(runs(b.inline), `<w:pStyle w:val="Heading${Math.min(b.level, 4)}"/>`);
    case 'paragraph':
      return para(runs(b.inline));
    case 'quote':
      return para(runs(b.inline), '<w:pStyle w:val="Quote"/>');
    case 'list':
      return b.items.map((i) => para(runs(i), `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${b.ordered ? listId : 1}"/></w:numPr>`)).join('');
    case 'code':
      return b.text.split('\n').map((l) => para(run({ text: l }), '<w:pStyle w:val="Code"/>')).join('');
    case 'table':
      return table(b);
    case 'rule':
      return para('', '<w:pBdr><w:bottom w:val="single" w:sz="4" w:space="1" w:color="C9C9D6"/></w:pBdr>');
  }
}

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const style = (id: string, name: string, p: string, r: string): string =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${id === 'Normal' ? '' : '<w:basedOn w:val="Normal"/>'}<w:pPr>${p}</w:pPr><w:rPr>${r}</w:rPr></w:style>`;
const heading = (n: number, size: number): string =>
  style(`Heading${n}`, `heading ${n}`, `<w:keepNext/><w:spacing w:before="${n === 1 ? 0 : 280}" w:after="100"/><w:outlineLvl w:val="${n - 1}"/>`, `<w:b/><w:color w:val="1F1F3D"/><w:sz w:val="${size}"/>`);

const STYLES = `${XML}<w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:lang w:val="en-IN"/></w:rPr></w:rPrDefault></w:docDefaults>${[
  `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:style>`,
  heading(1, 36), heading(2, 28), heading(3, 24), heading(4, 22),
  style('Quote', 'Quote', '<w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="A9A9C4"/></w:pBdr><w:ind w:left="240"/>', '<w:i/><w:color w:val="4A4A66"/>'),
  style('Code', 'Code', '<w:shd w:val="clear" w:color="auto" w:fill="F5F5F9"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/>', '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="18"/>'),
  style('Cell', 'Cell', '<w:spacing w:before="40" w:after="40" w:line="240" w:lineRule="auto"/>', '<w:sz w:val="19"/>'),
].join('')}</w:styles>`;

/** List 1 is the bullets; every numbered list gets its own number, so each starts again at 1. */
function numbering(orderedLists: number): string {
  const level = (fmt: string, text: string): string => `<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="480" w:hanging="280"/><w:spacing w:after="60"/></w:pPr></w:lvl>`;
  const nums = Array.from({ length: orderedLists }, (_, i) => `<w:num w:numId="${i + 2}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`).join('');
  return `${XML}<w:numbering ${NS}><w:abstractNum w:abstractNumId="0">${level('bullet', '•')}</w:abstractNum><w:abstractNum w:abstractNumId="1">${level('decimal', '%1.')}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${nums}</w:numbering>`;
}

export function toDocx(markdown: string): Uint8Array {
  let ordered = 0;
  const body = readMarkdown(markdown)
    .map((b) => {
      if (b.type === 'list' && b.ordered) ordered += 1;
      return block(b, ordered + 1);
    })
    .join('');
  const page = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr>';
  const part = (name: string, type: string): string => `<Override PartName="${name}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`;
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const files: Record<string, string> = {
    '[Content_Types].xml': `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${part('/word/document.xml', 'document.main')}${part('/word/styles.xml', 'styles')}${part('/word/numbering.xml', 'numbering')}</Types>`,
    '_rels/.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${REL}/numbering" Target="numbering.xml"/></Relationships>`,
    'word/document.xml': `${XML}<w:document ${NS}><w:body>${body}${page}</w:body></w:document>`,
    'word/styles.xml': STYLES,
    'word/numbering.xml': numbering(ordered),
  };
  return zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])), { level: 6 });
}
