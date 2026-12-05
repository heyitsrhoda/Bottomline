// The contract PDF shown beside a sales order. Written by hand (text only, built-in Helvetica) so the app needs no
// PDF library. The document is an order form generated from the sales order and its performance obligations.
import type { Customer, SalesOrder } from './db.ts';
import type { Pob } from '../lib/revenue.ts';

type Run = { text: string; size?: number; bold?: boolean; x?: number; gap?: number; right?: string };
const ascii = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/[^\x20-\x7E]/g, '');
const esc = (s: string) => ascii(s).replace(/([\\()])/g, '\\$1');
const usd = (cents: number) => '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Rough Helvetica width, enough to wrap and right-align text. */
const width = (s: string, size: number) => ascii(s).length * size * 0.5;
function wrap(text: string, size: number, max: number): string[] {
  const out: string[] = []; let line = '';
  for (const w of ascii(text).split(/\s+/)) { if (line && width(line + ' ' + w, size) > max) { out.push(line); line = w; } else line = line ? line + ' ' + w : w; }
  if (line) out.push(line);
  return out;
}

function build(runs: Run[]): Buffer {
  const W = 612, H = 792, L = 56, R = W - 56, pages: string[] = [];
  let y = H - 64, ops = '';
  const flush = () => { pages.push(ops); ops = ''; y = H - 64; };
  for (const r of runs) {
    const size = r.size ?? 10, x = r.x ?? L, lines = r.text ? wrap(r.text, size, (r.right ? R - 110 : R) - x) : [''];
    y -= r.gap ?? 0;
    lines.forEach((line, i) => {
      if (y < 64) flush();
      ops += `BT /${r.bold ? 'F2' : 'F1'} ${size} Tf ${x} ${y.toFixed(1)} Td (${esc(line)}) Tj ET\n`;
      if (r.right && i === 0) ops += `BT /${r.bold ? 'F2' : 'F1'} ${size} Tf ${(R - width(r.right, size)).toFixed(1)} ${y.toFixed(1)} Td (${esc(r.right)}) Tj ET\n`;
      y -= size * 1.45;
    });
  }
  flush();
  const objs: string[] = [];
  const kids = pages.map((_, i) => `${5 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  pages.forEach((p, i) => {
    const body = p + `BT /F1 8 Tf ${L} 36 Td (Page ${i + 1} of ${pages.length}) Tj ET\n`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`, `<< /Length ${Buffer.byteLength(body)} >>\nstream\n${body}endstream`);
  });
  let pdf = '%PDF-1.4\n'; const at: number[] = [];
  objs.forEach((o, i) => { at.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((n) => String(n).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

export function contractPdf(c: { order: SalesOrder; customer: Customer; seller: string; end_on: string; pobs: Pob[]; list_cents: number; type_label: string; billing_label: string; long: (d: string) => string }): Buffer {
  const o = c.order, discount = c.list_cents - o.transaction_price_cents, h = (text: string): Run => ({ text, bold: true, size: 11, gap: 14 });
  const runs: Run[] = [
    { text: 'ORDER FORM', bold: true, size: 18 },
    { text: `${o.id}  -  ${o.title}`, size: 11, gap: 2 },
    { text: 'Demo contract. All parties and amounts are invented.', size: 8, gap: 2 },
    h('1. Parties'),
    { text: `Supplier: ${c.seller} ("Supplier").` },
    { text: `Customer: ${c.customer.name} ("Customer").` },
    { text: `This Order Form is entered into on ${c.long(o.signed_on)} and is governed by the Supplier's Master Services Agreement. If the two conflict, this Order Form prevails.` },
    h('2. Term'),
    { text: `Effective date: ${c.long(o.effective_on)}. Initial term: ${o.term_months} months, ending ${c.long(c.end_on)}. The term does not renew automatically.` },
    h('3. Products and services'),
    { text: 'Item', bold: true, size: 9, right: 'List price' },
    ...c.pobs.flatMap((p, i): Run[] => [
      { text: `3.${i + 1}  ${p.description}`, right: p.distinct ? usd(p.ssp_cents) : 'Included', gap: 3 },
      { text: p.pattern === 'over_time' ? `Service period ${c.long(p.start_on)} to ${c.long(p.end_on)}.` : `Delivered and accepted on or about ${c.long(p.start_on)}.`, size: 8.5, x: 76 },
    ]),
    { text: 'Total at list price', right: usd(c.list_cents), gap: 6 },
    ...(discount > 0 ? [{ text: 'Bundle discount', right: '-' + usd(discount) }] : []),
    { text: 'Total fees', bold: true, right: usd(o.transaction_price_cents) },
    h('4. Fees and invoicing'),
    { text: `Total fees of ${usd(o.transaction_price_cents)} are fixed and non-cancellable. Fees are invoiced ${c.billing_label.toLowerCase()}. Each invoice is payable ${o.payment_terms.replace(/^Net (\d+)$/, 'within $1 days of the invoice date')}.` },
    ...(o.variable_consideration ? [{ text: `Variable fees and credits: ${o.variable_consideration}` }] : []),
    { text: 'Fees exclude taxes. No refund is due for services already performed.' },
    h('5. Acceptance'),
    { text: 'Deliverables are accepted when the Customer confirms go-live in writing, or five business days after delivery if no defect has been reported.' },
    h('6. Changes'),
    { text: 'Any credit, added service or change to payment terms agreed after signature is recorded as an amendment to this Order Form and takes effect only if its stated condition is met.' },
    h('7. Signatures'),
    { text: `For the Customer: ${o.customer_signatory ?? c.customer.name}`, gap: 4 },
    { text: `Signed ${c.long(o.signed_on)}`, size: 8.5, x: 76 },
    { text: `For the Supplier: ${o.seller_signatory ?? c.seller}`, gap: 6 },
    { text: `Signed ${c.long(o.signed_on)}`, size: 8.5, x: 76 },
  ];
  return build(runs);
}
