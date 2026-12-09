// A small .xlsx writer (one sheet), so reports can be downloaded as a real
// Excel file without a spreadsheet library. An .xlsx is a zip of XML files;
// fflate (already used for document zips) builds the zip. Load this module
// with a dynamic import so fflate stays out of the main bundle.
//
// Cells: a plain value (number → number cell, anything else → text), null /
// undefined / '' for an empty cell, or { v, s } to give a style from STYLE.
// Text that looks like a number (consumer no, mobile) stays text, so Excel
// doesn't turn a 12-digit number into 1.23E+11.

import { zipSync, strToU8 } from 'fflate'

// Style ids — indexes into cellXfs in styles.xml below.
export const STYLE = {
  text: 0,
  title: 1,     // bold, larger
  header: 2,    // white bold on the app's dark green, bordered
  money: 3,     // 1,50,000 (Indian grouping)
  wrap: 4,      // wrapped text, top aligned (multi-line cells)
  moneyBold: 5, // totals row
  bold: 6,
  muted: 7,     // grey, for the report's meta lines
  cell: 8,      // plain text, top aligned
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

function xmlEsc(s) {
  return String(s)
    // Characters XML 1.0 can't hold at all (control characters other than tab/newline).
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
}

// 0 → "A", 25 → "Z", 26 → "AA"
export function colName(i) {
  let s = ''
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s
  }
  return s
}

function cellXml(cell, ref) {
  const { v, s } = cell !== null && typeof cell === 'object' ? cell : { v: cell }
  const style = s ? ` s="${s}"` : ''
  if (v === null || v === undefined || v === '') {
    return s ? `<c r="${ref}"${style}/>` : ''
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    return `<c r="${ref}"${style}><v>${v}</v></c>`
  }
  return `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`
}

/**
 * Build an .xlsx file.
 * @param {Object} sheet
 *   name        sheet tab name (max 31 chars)
 *   rows        array of rows, each an array of cells
 *   widths      column widths in characters
 *   merges      ["A1:K1", ...]
 *   freezeRows  rows to keep on screen when scrolling (e.g. the header row's number)
 *   autoFilter  "A4:K120" — filter arrows on the header row
 * @returns {Uint8Array}
 */
export function buildXlsx({ name = 'Sheet1', rows = [], widths = [], merges = [], freezeRows = 0, autoFilter = '' }) {
  const sheetName = xmlEsc(String(name).replace(/[[\]:*?/\\]/g, ' ').slice(0, 31) || 'Sheet1')

  const cols = widths.length
    ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    : ''

  const sheetData = rows
    .map((row, r) => {
      const cells = (row || []).map((cell, c) => cellXml(cell, `${colName(c)}${r + 1}`)).join('')
      return `<row r="${r + 1}">${cells}</row>`
    })
    .join('')

  const pane = freezeRows
    ? `<pane ySplit="${freezeRows}" topLeftCell="A${freezeRows + 1}" activePane="bottomLeft" state="frozen"/>` +
      `<selection pane="bottomLeft" activeCell="A${freezeRows + 1}" sqref="A${freezeRows + 1}"/>`
    : ''

  const sheetXml =
    XML_HEAD +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews>` +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    cols +
    `<sheetData>${sheetData}</sheetData>` +
    (autoFilter ? `<autoFilter ref="${autoFilter}"/>` : '') +
    (merges.length ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : '') +
    '<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>' +
    '<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>' +
    '</worksheet>'

  const workbookXml =
    XML_HEAD +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets>` +
    (autoFilter
      ? `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'${sheetName.replace(/'/g, "''")}'!${absRange(autoFilter)}</definedName></definedNames>`
      : '') +
    '</workbook>'

  // Indian grouping: 1,23,45,678 (Excel has no built-in format for it).
  const inr = '[&gt;=10000000]##\\,##\\,##\\,##0;[&gt;=100000]##\\,##\\,##0;##,##0'
  const stylesXml =
    XML_HEAD +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<numFmts count="1"><numFmt numFmtId="164" formatCode="${inr}"/></numFmts>` +
    '<fonts count="5">' +
    '<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
    '<font><b/><sz val="14"/><color rgb="FF1A3A2A"/><name val="Calibri"/><family val="2"/></font>' +
    '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>' +
    '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
    '<font><sz val="10"/><color rgb="FF5A6B62"/><name val="Calibri"/><family val="2"/></font>' +
    '</fonts>' +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FF1A3A2A"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="2">' +
    '<border><left/><right/><top/><bottom/><diagonal/></border>' +
    '<border><left style="thin"><color rgb="FFDDE7E1"/></left><right style="thin"><color rgb="FFDDE7E1"/></right>' +
    '<top style="thin"><color rgb="FFDDE7E1"/></top><bottom style="thin"><color rgb="FFDDE7E1"/></bottom><diagonal/></border>' +
    '</borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="9">' +
    /* 0 text      */ '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    /* 1 title     */ '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    /* 2 header    */ '<xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>' +
    /* 3 money     */ '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top"/></xf>' +
    /* 4 wrap      */ '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' +
    /* 5 moneyBold */ '<xf numFmtId="164" fontId="3" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>' +
    /* 6 bold      */ '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    /* 7 muted     */ '<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    /* 8 cell      */ '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top"/></xf>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>'

  const files = {
    '[Content_Types].xml': XML_HEAD +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '</Types>',
    '_rels/.rels': XML_HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>',
    'xl/workbook.xml': workbookXml,
    'xl/_rels/workbook.xml.rels': XML_HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>',
    'xl/styles.xml': stylesXml,
    'xl/worksheets/sheet1.xml': sheetXml,
  }

  const zipped = {}
  for (const [path, xml] of Object.entries(files)) zipped[path] = strToU8(xml)
  return zipSync(zipped, { level: 6 })
}

// "A4:K120" → "$A$4:$K$120"
function absRange(range) {
  return range.replace(/([A-Z]+)(\d+)/g, '$$$1$$$2')
}
