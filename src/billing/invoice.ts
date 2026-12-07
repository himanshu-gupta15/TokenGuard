/**
 * Invoices for captured payments, as PDF. Amounts are integers in paise throughout; the GST
 * breakup of an inclusive price is computed in paise and the parts always add up to the total.
 */
import { renderPdf, type PdfLine, type PdfRule } from './pdf.js';
import type { Payment } from './subscription.js';

export const GST_RATE_PERCENT = 18;

export interface Seller {
  legalName: string;
  address: string | null;
  gstin: string | null;
}

/** Taxable value and GST inside a GST-inclusive amount (paise; parts sum to the amount). */
export function gstBreakup(amountPaise: number, ratePercent = GST_RATE_PERCENT): { taxablePaise: number; gstPaise: number } {
  const taxablePaise = Math.round((amountPaise * 100) / (100 + ratePercent));
  return { taxablePaise, gstPaise: amountPaise - taxablePaise };
}

/** "1,499.00" (Indian grouping) from paise. */
export function rupees(paise: number): string {
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  return `${sign}${Math.floor(abs / 100).toLocaleString('en-IN')}.${String(abs % 100).padStart(2, '0')}`;
}

/** The note printed on every invoice. */
export function gstNote(seller: Seller): string {
  return seller.gstin
    ? `Price includes GST at ${GST_RATE_PERCENT}% (IGST, or CGST ${GST_RATE_PERCENT / 2}% + SGST ${GST_RATE_PERCENT / 2}% for supplies within the supplier's state). Supplier GSTIN: ${seller.gstin}.`
    : 'The supplier is not registered under GST, so no GST is charged on this invoice.';
}

const day = (d: Date) => d.toISOString().slice(0, 10);

export function invoicePdf(p: Payment, seller: Seller, buyer: { orgName: string; email: string | null }): Buffer {
  if (p.status !== 'captured' || !p.invoiceNumber) throw new Error('only captured payments have invoices');
  const lines: PdfLine[] = [];
  const rules: PdfRule[] = [];
  const L = 50;
  const R = 545;
  let y = 60;
  lines.push({ text: 'TAX INVOICE', x: L, y, size: 18, bold: true });
  lines.push({ text: p.invoiceNumber, x: R, y, size: 12, bold: true, alignRight: true });
  y += 30;
  lines.push({ text: seller.legalName, x: L, y, bold: true });
  lines.push({ text: `Date: ${day(p.paidAt)}`, x: R, y, alignRight: true });
  for (const part of (seller.address ?? '').split(/\n|, /).filter(Boolean).slice(0, 4)) {
    y += 14;
    lines.push({ text: part, x: L, y });
  }
  if (seller.gstin) {
    y += 14;
    lines.push({ text: `GSTIN: ${seller.gstin}`, x: L, y });
  }
  y += 30;
  lines.push({ text: 'Bill to', x: L, y, bold: true });
  y += 14;
  lines.push({ text: buyer.orgName, x: L, y });
  if (buyer.email) {
    y += 14;
    lines.push({ text: buyer.email, x: L, y });
  }
  y += 30;
  rules.push({ y: y - 12, x1: L, x2: R });
  lines.push({ text: 'Description', x: L, y, bold: true });
  lines.push({ text: `Amount (${p.currency})`, x: R, y, bold: true, alignRight: true });
  y += 8;
  rules.push({ y, x1: L, x2: R });
  y += 18;
  const period = p.periodStart && p.periodEnd ? ` (${day(p.periodStart)} to ${day(p.periodEnd)})` : '';
  lines.push({ text: `TokenGuard Team plan, ${p.interval}${period}`, x: L, y });
  lines.push({ text: rupees(p.amountPaise), x: R, y, alignRight: true });
  y += 22;
  if (seller.gstin) {
    const { taxablePaise, gstPaise } = gstBreakup(p.amountPaise);
    lines.push({ text: 'Taxable value', x: 330, y });
    lines.push({ text: rupees(taxablePaise), x: R, y, alignRight: true });
    y += 14;
    lines.push({ text: `GST @ ${GST_RATE_PERCENT}%`, x: 330, y });
    lines.push({ text: rupees(gstPaise), x: R, y, alignRight: true });
    y += 14;
  }
  rules.push({ y: y - 4, x1: 330, x2: R });
  y += 10;
  lines.push({ text: 'Total paid', x: 330, y, bold: true });
  lines.push({ text: `${p.currency} ${rupees(p.amountPaise)}`, x: R, y, bold: true, alignRight: true });
  y += 40;
  // The note can be long: wrap at about 95 characters.
  const words = gstNote(seller).split(' ');
  let line = '';
  for (const w of words) {
    if ((line + w).length > 95) {
      lines.push({ text: line.trim(), x: L, y, size: 9 });
      y += 12;
      line = '';
    }
    line += `${w} `;
  }
  if (line.trim()) lines.push({ text: line.trim(), x: L, y, size: 9 });
  y += 24;
  lines.push({ text: `Payment ${p.razorpayPaymentId}${p.method ? ` (${p.method})` : ''}, collected by Razorpay.`, x: L, y, size: 9 });
  y += 12;
  lines.push({ text: 'Provider (LLM) usage is billed by your providers on your own API keys and is not part of this invoice.', x: L, y, size: 9 });
  return renderPdf(lines, rules);
}
