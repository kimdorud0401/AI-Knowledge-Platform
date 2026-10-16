import JSZip from 'jszip';
import {expect, it} from 'vitest';
import {parseDocument} from './ingest.js';

async function parse(rows: string, shared = '') {
  const zip = new JSZip();
  zip.file('xl/workbook.xml', '<workbook><sheets><sheet r:id="r1" name="Inventory &amp; stock"/></sheets></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Target="worksheets/sheet1.xml" Id="r1"/></Relationships>');
  zip.file('xl/sharedStrings.xml', `<sst>${shared}</sst>`);
  zip.file('xl/worksheets/sheet1.xml', `<worksheet><sheetData>${rows}</sheetData></worksheet>`);
  return parseDocument('inventory.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', await zip.generateAsync({type: 'nodebuffer'}));
}

it('preserves sparse column positions, empty cells, rich strings and CSV quotes', async () => {
  const result = await parse(`<row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Quantity</t></is></c><c r="C1" t="inlineStr"><is><t>Price</t></is></c></row>
    <row r="2"><c r="A2" t="s"><v>0</v></c><c r="C2"><v>100</v></c></row>
    <row r="3"><c r="A3"/><c r="C3" t="inlineStr"><is><r><t>&quot;line</t></r><r><t>&#10;two&quot;</t></r></is></c></row>
    <row r="4"><c r="AA4"><v>26</v></c></row>`, '<si><r><t>Wid</t></r><r><t>get</t></r></si>');
  expect(result.text).toContain('Item,Quantity,Price\nWidget,,100\n,,"""line\ntwo"""');
  expect(result.text.split('\n').at(-1)).toBe(','.repeat(26) + '26');
  expect(result.text).toContain('Inventory & stock');
  expect(result.parserId).toBe('paikp-ooxml-xlsx@1.1.0');
});

it.each(['XFE1', 'AAAA1', 'A0'])('rejects invalid cell address %s instead of publishing shifted values', async address => {
  await expect(parse(`<row><c r="${address}"><v>100</v></c></row>`)).rejects.toMatchObject({code: 'XLSX_CELL_INVALID'});
});
it('rejects missing formula caches and invalid string references', async () => {
  await expect(parse('<row><c r="A1"><f>SUM(B1:C1)</f></c></row>')).rejects.toMatchObject({code: 'XLSX_FORMULA_UNCALCULATED'});
  await expect(parse('<row><c r="A1" t="s"><v>12</v></c></row>')).rejects.toMatchObject({code: 'XLSX_CELL_INVALID'});
});
it.each(['missing', 'external'])('rejects an unreadable %s sheet instead of silently publishing a partial workbook', async kind => {
  const zip = new JSZip();
  zip.file('xl/workbook.xml', '<workbook><sheets><sheet r:id="r1" name="Inventory"/></sheets></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships><Relationship Id="r1" Target="worksheets/missing.xml" ${kind === 'external' ? 'TargetMode="External"' : ''}/></Relationships>`);
  await expect(parseDocument('inventory.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', await zip.generateAsync({type: 'nodebuffer'})))
    .rejects.toMatchObject({code: 'XLSX_SHEET_INVALID'});
});
