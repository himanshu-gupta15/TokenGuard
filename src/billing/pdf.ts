/**
 * A minimal one-page PDF writer: text lines in Helvetica / Helvetica-Bold, and horizontal
 * rules. Enough for an invoice, with no dependency. The standard fonts cover Latin-1 only, so
 * other characters print as "?" (see README, Known limitations).
 */

export interface PdfLine {
  text: string;
  x: number;
  /** From the top of the page, in points. */
  y: number;
  size?: number;
  bold?: boolean;
  /** Right-align at x instead of starting at x. */
  alignRight?: boolean;
}

export interface PdfRule {
  y: number;
  x1: number;
  x2: number;
}

const PAGE_W = 595; // A4
const PAGE_H = 842;

/** Latin-1 printable only (WinAnsi for these code points); everything else becomes "?". */
function encodeText(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 63;
    const safe = (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) ? ch : '?';
    out += safe === '\\' || safe === '(' || safe === ')' ? `\\${safe}` : safe;
  }
  return out;
}

/** Helvetica widths would be exact; an average is enough to right-align short amounts. */
const approxWidth = (text: string, size: number, bold: boolean) => text.length * size * (bold ? 0.58 : 0.53);

export function renderPdf(lines: PdfLine[], rules: PdfRule[] = []): Buffer {
  const ops: string[] = [];
  for (const r of rules) ops.push(`0.8 G 0.6 w ${r.x1} ${PAGE_H - r.y} m ${r.x2} ${PAGE_H - r.y} l S`);
  for (const l of lines) {
    const size = l.size ?? 10;
    const bold = l.bold ?? false;
    const x = l.alignRight ? l.x - approxWidth(l.text, size, bold) : l.x;
    ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x.toFixed(1)} ${(PAGE_H - l.y).toFixed(1)} Td (${encodeText(l.text)}) Tj ET`);
  }
  const content = ops.join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
  ];
  let body = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}
