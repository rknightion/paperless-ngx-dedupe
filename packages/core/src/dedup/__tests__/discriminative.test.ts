import { describe, it, expect } from 'vitest';
import { normalizeText } from '../../sync/normalize.js';
import {
  extractDiscriminativeTokens,
  computeDiscriminativeScore,
  computeDiscriminativeScoreFromTokens,
  emptyDiscriminativeTokens,
} from '../discriminative.js';
import { MinHash } from '../minhash.js';
import { computeSimilarityScore } from '../scoring.js';
import { textToShingles } from '../shingles.js';
import { DEFAULT_DEDUP_CONFIG } from '../types.js';

describe('extractDiscriminativeTokens', () => {
  it.each([
    ['rechnung nr. ab123', '15. märz 2025', '15. april 2025', 'gesamtbetrag', 'entwurf'],
    ['facture n° ab123', '15 mars 2025', '15 avril 2025', 'montant dû', 'brouillon'],
    ['factura nº ab123', '15 de marzo de 2025', '15 de abril de 2025', 'importe total', 'borrador'],
  ])(
    'separates recurring bills and recognises revisions: %s',
    (label, date, next, total, draft) => {
      const bill = `${label} ${date} ${total}: 500,00 €`;
      const tokens = extractDiscriminativeTokens(`${draft} ${bill}`);
      expect(tokens.dates).toEqual(new Set(['2025-03-15']));
      expect(tokens.identifiers).toContain('ab123');
      expect(tokens.totals).toContain('500.00 EUR');
      expect(tokens.revisions).toContain(`status:${draft}`);
      expect(computeDiscriminativeScore(bill, bill.replace(date, next))).toBeLessThan(0.6);
    },
  );

  // ── Dates ───────────────────────────────────────────────────────────

  it('extracts dates in numeric formats', () => {
    const tokens = extractDiscriminativeTokens('statement date 01/15/2024 due date 02/15/2024');
    expect(tokens.dates.size).toBe(2);
    expect(tokens.dates.has('2024-01-15')).toBe(true);
    expect(tokens.dates.has('2024-02-15')).toBe(true);
  });

  it('extracts dates with dash separators', () => {
    const tokens = extractDiscriminativeTokens('date: 15-01-2024');
    expect(tokens.dates.size).toBe(1);
    expect(tokens.dates.has('2024-01-15')).toBe(true);
  });

  it('extracts ISO format dates', () => {
    const tokens = extractDiscriminativeTokens('created 2024-01-15');
    expect(tokens.dates.size).toBe(1);
    expect(tokens.dates.has('2024-01-15')).toBe(true);
  });

  it('extracts month-name dates', () => {
    const tokens = extractDiscriminativeTokens('january 15, 2024 and december 3, 2023');
    expect(tokens.dates.size).toBe(2);
    expect(tokens.dates.has('2024-01-15')).toBe(true);
    expect(tokens.dates.has('2023-12-03')).toBe(true);
  });

  // ── Times ───────────────────────────────────────────────────────────

  it('extracts 12-hour times with am/pm', () => {
    const tokens = extractDiscriminativeTokens('departure 2:30 pm arrival 11:45am');
    expect(tokens.times.size).toBe(2);
    expect(tokens.times.has('14:30')).toBe(true);
    expect(tokens.times.has('11:45')).toBe(true);
  });

  it('extracts 24-hour times', () => {
    const tokens = extractDiscriminativeTokens('scheduled 14:30 and 08:15');
    expect(tokens.times.size).toBe(2);
    expect(tokens.times.has('14:30')).toBe(true);
    expect(tokens.times.has('08:15')).toBe(true);
  });

  it('extracts 24-hour times with seconds', () => {
    const tokens = extractDiscriminativeTokens('timestamp 23:59:59');
    expect(tokens.times.size).toBe(1);
    expect(tokens.times.has('23:59:59')).toBe(true);
  });

  it('extracts military/aviation times', () => {
    const tokens = extractDiscriminativeTokens('etd 0830h eta 1430 hrs');
    expect(tokens.times.size).toBe(2);
    expect(tokens.times.has('08:30')).toBe(true);
    expect(tokens.times.has('14:30')).toBe(true);
  });

  // ── Amounts ─────────────────────────────────────────────────────────

  it('keeps signs and accounting parentheses in both amount and total tokens', () => {
    for (const [amount, token] of [
      ['-$500.00', '-500.00 $'],
      ['$-500.00', '-500.00 $'],
      ['(£500.00)', '-500.00 GBP'],
      ['-USD 500', '-500.00 USD'],
      ['EUR -500,00', '-500.00 EUR'],
      ['−500,00 €', '-500.00 EUR'],
      ['-500.00', '-500.00'],
      ['(500.00)', '-500.00'],
      ['(£500.00 estimate)', '500.00 GBP'],
    ]) {
      const tokens = extractDiscriminativeTokens(`total: ${amount}`);
      expect(tokens.amounts, amount).toEqual(new Set([token]));
      if (!amount.includes('estimate')) expect(tokens.totals, amount).toEqual(tokens.amounts);
    }
  });

  it('separates credits from invoices and credits of different values', () => {
    const text =
      'ab123 dated 15 january 2025 reference 12345678 for equipment and materials supplied to the main office in accordance with the terms of the agreement total';
    expect(
      scorePairUnderDefaultConfig(`invoice ${text} $500.00`, `credit note ${text} -$500.00`)
        .overall,
    ).toBeLessThan(0.75);
    expect(
      scorePairUnderDefaultConfig(
        `credit note ${text} -1.234,56 €`,
        `credit note ${text} -1.484,56 €`,
      ).overall,
    ).toBeLessThan(0.75);
  });

  it('extracts monetary amounts with currency symbols', () => {
    const tokens = extractDiscriminativeTokens('total: $1,234.56 balance: $500.00');
    expect(tokens.amounts.size).toBe(2);
    expect(tokens.amounts.has('1234.56 $')).toBe(true);
    expect(tokens.amounts.has('500.00 $')).toBe(true);
  });

  it('extracts monetary amounts with currency codes', () => {
    const tokens = extractDiscriminativeTokens('amount 1234.56 usd');
    expect(tokens.amounts.size).toBe(1);
    expect(tokens.amounts.has('1234.56 USD')).toBe(true);
  });

  it('extracts standalone comma-formatted decimals', () => {
    const tokens = extractDiscriminativeTokens('balance 2,500.00 remaining');
    expect(tokens.amounts.size).toBeGreaterThanOrEqual(1);
  });

  it('extracts amounts with expanded currency symbols', () => {
    const tokens = extractDiscriminativeTokens('price ₹1,234.56 or ₩50000 or ₺789.00');
    expect(tokens.amounts.size).toBe(3);
  });

  it('extracts amounts with expanded currency codes', () => {
    const tokens = extractDiscriminativeTokens('total 1234.56 nzd subtotal 789.00 brl');
    expect(tokens.amounts.size).toBe(2);
    expect(tokens.amounts.has('1234.56 NZD')).toBe(true);
    expect(tokens.amounts.has('789.00 BRL')).toBe(true);
  });

  it('extracts amounts with asian currency codes', () => {
    const tokens = extractDiscriminativeTokens('price 5000.00 krw fee 1234.56 sgd');
    expect(tokens.amounts.size).toBe(2);
  });

  // ── Identifiers ─────────────────────────────────────────────────────

  it('extracts invoice numbers', () => {
    const tokens = extractDiscriminativeTokens('invoice inv-2024-001 due in 30 days');
    expect(tokens.identifiers.size).toBe(1);
    expect(tokens.identifiers.has('inv2024001')).toBe(true);
  });

  it('extracts order and PO numbers', () => {
    const tokens = extractDiscriminativeTokens('order #ab-123 po po-5001');
    expect(tokens.identifiers.size).toBe(2);
    expect(tokens.identifiers.has('ab123')).toBe(true);
    expect(tokens.identifiers.has('po5001')).toBe(true);
  });

  it('extracts flight numbers', () => {
    const tokens = extractDiscriminativeTokens('flight ba1234 connecting flt ua567');
    expect(tokens.identifiers.size).toBe(2);
    expect(tokens.identifiers.has('ba1234')).toBe(true);
    expect(tokens.identifiers.has('ua567')).toBe(true);
  });

  it('does not count shared boilerplate as matching identifiers', () => {
    const template =
      'invoice date invoice notice order details policy terms booking details tracking information';
    expect(extractDiscriminativeTokens(template).identifiers).toEqual(new Set());
    expect(
      computeDiscriminativeScore(`${template} invoice no. ab123`, `${template} invoice no. cd456`),
    ).toBe(0);
    expect(extractDiscriminativeTokens('invoice notice42').identifiers).toContain('notice42');
  });

  it('distinguishes all-letter identifiers after explicit number and ID labels', () => {
    const policy = (id: string) =>
      normalizeText(`Policy No. ${id}\n15 January 2025 Total $500.00`).normalizedText;
    expect(computeDiscriminativeScore(policy('ABCDEF'), policy('GHIJKL'))).toBeLessThan(0.6);
    const text = normalizeText(
      'Invoice number: ABCDEF\nCustomer ID: GHIJKL\nInvoice date\nPolicy terms',
    ).normalizedText;
    expect(extractDiscriminativeTokens(text).identifiers).toEqual(new Set(['abcdef', 'ghijkl']));
  });

  it('accepts all-letter codes after explicit travel labels', () => {
    expect(
      extractDiscriminativeTokens('booking ref xkcdab confirmation code: abcdef pnr: ghijkl')
        .identifiers,
    ).toEqual(new Set(['xkcdab', 'abcdef', 'ghijkl']));
  });

  it('extracts booking and confirmation codes', () => {
    const tokens = extractDiscriminativeTokens('booking ref xkcd42 confirmation abc123');
    expect(tokens.identifiers.size).toBe(2);
    expect(tokens.identifiers.has('xkcd42')).toBe(true);
    expect(tokens.identifiers.has('abc123')).toBe(true);
  });

  it('extracts policy and claim numbers', () => {
    const tokens = extractDiscriminativeTokens('policy no. abc-123456 claim #789012');
    expect(tokens.identifiers.size).toBe(2);
    expect(tokens.identifiers.has('abc123456')).toBe(true);
    expect(tokens.identifiers.has('789012')).toBe(true);
  });

  it('extracts gate, seat, and zone', () => {
    const tokens = extractDiscriminativeTokens('gate b32 seat 14a zone 2');
    expect(tokens.identifiers.size).toBe(3);
    expect(tokens.identifiers.has('b32')).toBe(true);
    expect(tokens.identifiers.has('14a')).toBe(true);
    expect(tokens.identifiers.has('2')).toBe(true);
  });

  it('extracts card last-4 digits', () => {
    const tokens = extractDiscriminativeTokens('paid with visa ****4532');
    expect(tokens.identifiers.size).toBe(1);
    expect(tokens.identifiers.has('4532')).toBe(true);
  });

  it('extracts tracking numbers', () => {
    const tokens = extractDiscriminativeTokens('tracking 1z999aa10123456784');
    expect(tokens.identifiers.size).toBe(1);
    expect(tokens.identifiers.has('1z999aa10123456784')).toBe(true);
  });

  it('extracts account identifiers', () => {
    const tokens = extractDiscriminativeTokens('account no. 12345678');
    expect(tokens.identifiers.size).toBe(1);
    expect(tokens.identifiers.has('12345678')).toBe(true);
  });

  // ── DD-Mon-YYYY dates ──────────────────────────────────────────────

  it('extracts DD-Mon-YYYY dates', () => {
    const tokens = extractDiscriminativeTokens('issue date: 30-apr-2016 due: 22-nov-2024');
    expect(tokens.dates.size).toBeGreaterThanOrEqual(2);
  });

  it('extracts DD Mon YYYY dates with spaces', () => {
    const tokens = extractDiscriminativeTokens('purchased on 15 aug 2019');
    expect(tokens.dates.size).toBeGreaterThanOrEqual(1);
  });

  it('extracts DD-Month-YYYY with full month names', () => {
    const tokens = extractDiscriminativeTokens('valid until 15 august 2019');
    expect(tokens.dates.size).toBeGreaterThanOrEqual(1);
  });

  // ── Multi-word label identifiers ──────────────────────────────────

  it('extracts identifiers with "number" label: invoice number xyz', () => {
    const tokens = extractDiscriminativeTokens('invoice number: 6148352054267949-21');
    expect(tokens.identifiers.size).toBe(1);
    expect(tokens.identifiers.has('614835205426794921')).toBe(true);
  });

  it('extracts identifiers with "number" label without colon', () => {
    const tokens = extractDiscriminativeTokens('invoice number iee2024013465150');
    expect(tokens.identifiers.size).toBe(1);
    expect(tokens.identifiers.has('iee2024013465150')).toBe(true);
  });

  it('extracts customer number identifiers', () => {
    const tokens = extractDiscriminativeTokens('customer number 1207310464');
    expect(tokens.identifiers.size).toBe(1);
    expect(tokens.identifiers.has('1207310464')).toBe(true);
  });

  it('extracts ticket number identifiers', () => {
    const tokens = extractDiscriminativeTokens('ticket number ttfl9bnpf74');
    expect(tokens.identifiers.size).toBe(1);
    expect(tokens.identifiers.has('ttfl9bnpf74')).toBe(true);
  });

  // ── Contextual amounts ────────────────────────────────────────────

  it('extracts amounts near financial keywords without currency symbol', () => {
    const tokens = extractDiscriminativeTokens('net amount 25.28 grand total 25.28');
    expect(tokens.amounts.size).toBeGreaterThanOrEqual(1);
    expect(tokens.amounts.has('25.28')).toBe(true);
  });

  it('extracts amounts after "total (gbp)"', () => {
    const tokens = extractDiscriminativeTokens('grand total (gbp) 25.28');
    expect(tokens.amounts.size).toBeGreaterThanOrEqual(1);
    expect(tokens.amounts.has('25.28')).toBe(true);
  });

  // ── Segmented references ──────────────────────────────────────────

  it('extracts dash-separated digit groups as references', () => {
    const tokens = extractDiscriminativeTokens('billing id: 7846-3149-2683');
    expect(tokens.references.has('784631492683')).toBe(true);
  });

  it('extracts longer segmented references', () => {
    const tokens = extractDiscriminativeTokens('account number: 6148-3520-5426-7949');
    expect(tokens.references.has('6148352054267949')).toBe(true);
  });

  // ── References ──────────────────────────────────────────────────────

  it('extracts reference numbers (6+ digits)', () => {
    const tokens = extractDiscriminativeTokens('account 123456789 ref 987654');
    expect(tokens.references.size).toBeGreaterThanOrEqual(2);
    expect(tokens.references.has('123456789')).toBe(true);
    expect(tokens.references.has('987654')).toBe(true);
  });

  it('does not extract short numbers as references', () => {
    const tokens = extractDiscriminativeTokens('page 42 of 100');
    expect(tokens.references.size).toBe(0);
  });

  // ── Routes ────────────────────────────────────────────────────────

  it('extracts direction-prefixed routes preserving order', () => {
    const tokens = extractDiscriminativeTokens('out: bsk - lon');
    expect(tokens.routes.size).toBe(1);
    expect(tokens.routes.has('bsk>lon')).toBe(true);
  });

  it('extracts return routes with reversed order', () => {
    const tokens = extractDiscriminativeTokens('ret: lon - bsk');
    expect(tokens.routes.size).toBe(1);
    expect(tokens.routes.has('lon>bsk')).toBe(true);
  });

  it('extracts from-to routes', () => {
    const tokens = extractDiscriminativeTokens('from lhr to jfk');
    expect(tokens.routes.size).toBe(1);
    expect(tokens.routes.has('lhr>jfk')).toBe(true);
  });

  it('extracts departure routes', () => {
    const tokens = extractDiscriminativeTokens('depart: syd - mel');
    expect(tokens.routes.size).toBe(1);
    expect(tokens.routes.has('syd>mel')).toBe(true);
  });

  // ── Edge cases ──────────────────────────────────────────────────────

  it('returns empty sets for text with no structured data', () => {
    const tokens = extractDiscriminativeTokens('the quick brown fox jumps over the lazy dog');
    expect(tokens.total).toBe(0);
    expect(tokens.dates.size).toBe(0);
    expect(tokens.times.size).toBe(0);
    expect(tokens.amounts.size).toBe(0);
    expect(tokens.identifiers.size).toBe(0);
    expect(tokens.references.size).toBe(0);
    expect(tokens.routes.size).toBe(0);
  });

  it('extracts multiple token types from mixed content', () => {
    const tokens = extractDiscriminativeTokens(
      'statement 01/15/2024 account 123456789 balance $1,234.56',
    );
    expect(tokens.dates.size).toBeGreaterThanOrEqual(1);
    expect(tokens.amounts.size).toBeGreaterThanOrEqual(1);
    expect(tokens.references.size).toBeGreaterThanOrEqual(1);
    expect(tokens.total).toBeGreaterThanOrEqual(3);
  });
});

describe('computeDiscriminativeScore', () => {
  it('returns 1.0 when both texts have no discriminative tokens', () => {
    const score = computeDiscriminativeScore(
      'the quick brown fox jumps over the lazy dog',
      'a different sentence with no numbers or dates',
    );
    expect(score).toBe(1.0);
  });

  it('returns 0.5 when only one text has tokens', () => {
    const score = computeDiscriminativeScore(
      'statement date 01/15/2024 total $500.00',
      'the quick brown fox jumps over the lazy dog',
    );
    expect(score).toBe(0.5);
  });

  it('returns 1.0 for identical structured content', () => {
    const text = 'statement 01/15/2024 account 123456789 balance $1,234.56';
    const score = computeDiscriminativeScore(text, text);
    expect(score).toBe(1.0);
  });

  it('returns 0.0 for completely different structured content', () => {
    const text1 = 'statement 01/15/2024 balance $1,234.56 account 111111';
    const text2 = 'statement 06/30/2025 balance $9,876.54 account 222222';
    const score = computeDiscriminativeScore(text1, text2);
    expect(score).toBe(0.0);
  });

  it('returns partial score for overlapping structured content', () => {
    const text1 = 'statement 01/15/2024 account 123456789 balance $1,234.56';
    const text2 = 'statement 01/15/2024 account 123456789 balance $2,345.67';
    const score = computeDiscriminativeScore(text1, text2);
    expect(score).toBeGreaterThan(0);
    expect(score).toBeLessThan(1);
  });

  // ── Real-world scenarios ────────────────────────────────────────────

  describe('real-world scenarios', () => {
    // Bank statements
    const bankStatementTemplate = (month: string, date: string, amounts: string[]) =>
      `acme bank monthly statement ${month} account number 1234567890 ` +
      `statement date ${date} ` +
      `opening balance ${amounts[0]} ` +
      `transaction grocery store ${amounts[1]} ` +
      `transaction gas station ${amounts[2]} ` +
      `closing balance ${amounts[3]} ` +
      `minimum payment due ${amounts[4]}`;

    it('scores low for same-template different-month bank statements', () => {
      const jan = bankStatementTemplate('january 2024', '01/31/2024', [
        '$5,000.00',
        '$150.00',
        '$45.00',
        '$4,805.00',
        '$25.00',
      ]);
      const feb = bankStatementTemplate('february 2024', '02/28/2024', [
        '$4,805.00',
        '$200.00',
        '$60.00',
        '$4,545.00',
        '$30.00',
      ]);
      const score = computeDiscriminativeScore(jan, feb);
      expect(score).toBeLessThan(0.5);
    });

    it('scores high for true duplicate (identical content)', () => {
      const statement = bankStatementTemplate('january 2024', '01/31/2024', [
        '$5,000.00',
        '$150.00',
        '$45.00',
        '$4,805.00',
        '$25.00',
      ]);
      const score = computeDiscriminativeScore(statement, statement);
      expect(score).toBe(1.0);
    });

    // Invoices
    const invoiceTemplate = (
      invNo: string,
      date: string,
      due: string,
      amounts: { subtotal: string; tax: string; total: string },
      poNo: string,
    ) =>
      `acme corp invoice ${invNo} date ${date} due ${due} ` +
      `bill to: widgets inc 123 main street ` +
      `description: professional services for march 2024 ` +
      `subtotal ${amounts.subtotal} tax ${amounts.tax} total ${amounts.total} ` +
      `po ${poNo} payment terms net 30`;

    it('scores low for same-vendor different invoices', () => {
      const inv1 = invoiceTemplate(
        'inv-2024-001',
        '01/15/2024',
        '02/15/2024',
        {
          subtotal: '$1,234.56',
          tax: '$98.76',
          total: '$1,333.32',
        },
        'po-5001',
      );
      const inv2 = invoiceTemplate(
        'inv-2024-002',
        '02/15/2024',
        '03/15/2024',
        {
          subtotal: '$2,100.00',
          tax: '$168.00',
          total: '$2,268.00',
        },
        'po-5002',
      );
      const score = computeDiscriminativeScore(inv1, inv2);
      expect(score).toBeLessThan(0.3);
    });

    it('scores high for duplicate invoices', () => {
      const inv = invoiceTemplate(
        'inv-2024-001',
        '01/15/2024',
        '02/15/2024',
        {
          subtotal: '$1,234.56',
          tax: '$98.76',
          total: '$1,333.32',
        },
        'po-5001',
      );
      const score = computeDiscriminativeScore(inv, inv);
      expect(score).toBe(1.0);
    });

    // Receipts
    const receiptTemplate = (
      date: string,
      time: string,
      txnId: string,
      items: string[],
      total: string,
      card: string,
    ) =>
      `megamart store #4521 ${date} ${time} ` +
      `transaction ${txnId} ` +
      items.map((item, i) => `item ${i + 1} ${item}`).join(' ') +
      ` subtotal ${total} tax $1.48 total ${total} ` +
      `card ****${card}`;

    it('scores low for same-store different receipts', () => {
      const r1 = receiptTemplate(
        '01/15/2024',
        '14:30',
        '845123',
        ['$5.99', '$12.49'],
        '$19.96',
        '4532',
      );
      const r2 = receiptTemplate(
        '02/20/2024',
        '09:15',
        '891456',
        ['$8.99', '$3.49'],
        '$13.48',
        '4532',
      );
      const score = computeDiscriminativeScore(r1, r2);
      expect(score).toBeLessThan(0.4);
    });

    it('scores high for duplicate receipts', () => {
      const r = receiptTemplate(
        '01/15/2024',
        '14:30',
        '845123',
        ['$5.99', '$12.49'],
        '$19.96',
        '4532',
      );
      const score = computeDiscriminativeScore(r, r);
      expect(score).toBe(1.0);
    });

    // Boarding passes
    const boardingPassTemplate = (
      date: string,
      time: string,
      gate: string,
      seat: string,
      bookingRef: string,
      zone: string,
    ) =>
      `boarding pass flight ba1234 date ${date} departure ${time} ` +
      `from lhr to jfk gate ${gate} seat ${seat} ` +
      `booking ref ${bookingRef} zone ${zone} ` +
      `passenger j smith`;

    it('scores low for same-route different boarding passes', () => {
      const bp1 = boardingPassTemplate('01/15/2024', '14:30', 'b32', '14a', 'xkcd42', '2');
      const bp2 = boardingPassTemplate('03/22/2024', '14:30', 'a15', '22c', 'pqrs99', '1');
      const score = computeDiscriminativeScore(bp1, bp2);
      // Route is identical (lhr>jfk) so it contributes 1.0×3 to the weighted score,
      // but different dates/gates/seats/bookings still pull the overall well below 1.0
      expect(score).toBeLessThan(0.6);
    });

    it('scores high for duplicate boarding passes', () => {
      const bp = boardingPassTemplate('01/15/2024', '14:30', 'b32', '14a', 'xkcd42', '2');
      const score = computeDiscriminativeScore(bp, bp);
      expect(score).toBe(1.0);
    });

    // Google invoices (DD-Mon-YYYY dates, multi-word labels, segmented refs)
    it('scores low for different-month Google invoices', () => {
      const inv1 =
        'invoice number: 6148352054267949-21 issue date: 30-apr-2016 ' +
        'billing id: 7846-3149-2683 billing account number: 6148-3520-5426-7949 ' +
        '01-apr-2016 - 30-apr-2016 subtotal in gbp: 6.58 amount due in gbp: £6.58';
      const inv2 =
        'invoice number: 6148352054267949-18 issue date: 31-jan-2016 ' +
        'billing id: 7846-3149-2683 billing account number: 6148-3520-5426-7949 ' +
        '01-jan-2016 - 31-jan-2016 subtotal in gbp: 6.58 amount due in gbp: £6.58';
      const score = computeDiscriminativeScore(inv1, inv2);
      // Dates and invoice numbers differ; amounts and billing ID are shared
      expect(score).toBeLessThan(0.6);
    });

    // Adobe invoices (DD-MON-YYYY dates, amounts without currency symbol)
    it('scores low for different-month Adobe invoices', () => {
      const inv1 =
        'invoice number iee2024013465150 invoice date 22-nov-2024 ' +
        'order number 7183658461 customer number 1207310464 ' +
        'service term: 22-nov-2024 to 21-dec-2024 net amount 25.28 total 25.28';
      const inv2 =
        'invoice number iee2025015991687 invoice date 22-oct-2025 ' +
        'order number 7183658461 customer number 1207310464 ' +
        'service term: 22-oct-2025 to 21-nov-2025 net amount 25.28 total 25.28';
      const score = computeDiscriminativeScore(inv1, inv2);
      // Dates and invoice numbers differ; amounts, order/customer numbers are shared
      expect(score).toBeLessThan(0.6);
    });

    // Train tickets — outbound vs return (route direction detection)
    it('scores below 1.0 for outbound vs return train tickets', () => {
      const outbound =
        'ttfl9bnpf74 15 aug 2019 out: bsk - lon basingstoke bsk london terminals lon ' +
        'ticket type off-peak day return adult route via woking valid until 15 aug 2019 ' +
        'ticket number ttfl9bnpf74 price £25.60 purchased on 15 august 2019';
      const returnTicket =
        'ttfl9bnpf74 15 aug 2019 ret: lon - bsk london terminals lon basingstoke bsk ' +
        'ticket type off-peak day return adult route via woking valid until 15 aug 2019 ' +
        'ticket number ttfl9bnpf74 price £25.60 purchased on 15 august 2019';
      const score = computeDiscriminativeScore(outbound, returnTicket);
      // Routes differ (bsk>lon vs lon>bsk) but all other tokens are identical
      expect(score).toBeLessThan(0.85);
      expect(score).toBeGreaterThan(0.5);
    });
  });
});

it('reads amounts without quadratic scanning of a long digit-and-comma run', () => {
  const started = performance.now();
  extractDiscriminativeTokens('111,'.repeat(40_000));
  expect(performance.now() - started).toBeLessThan(5_000);
  const { amounts } = extractDiscriminativeTokens(
    'paid 1,234.56 usd then 2345.67 eur then 12,345,678.90',
  );
  expect([...amounts]).toEqual(
    expect.arrayContaining(['1234.56 USD', '2345.67 EUR', '12345678.90']),
  );
}, 120_000);

describe('computeDiscriminativeScoreFromTokens', () => {
  it('matches computeDiscriminativeScore across empty, identical, partial, and disjoint inputs', () => {
    const cases: [string, string][] = [
      ['plain text without tokens', 'another plain sentence'],
      ['statement date 01/15/2024 total $500.00', 'plain text without tokens'],
      [
        'statement 01/15/2024 14:30 account 123456789 balance $1,234.56 out: lhr - jfk',
        'statement 01/15/2024 14:30 account 123456789 balance $1,234.56 out: lhr - jfk',
      ],
      [
        'invoice inv-2024-001 01/15/2024 09:00 $100.00 account 111111 from lhr to jfk',
        'invoice inv-2024-002 02/15/2024 17:30 $200.00 account 222222 from cdg to ams',
      ],
      [
        'statement 01/15/2024 account 123456789 balance $1,234.56',
        'statement 01/15/2024 account 123456789 balance $2,345.67',
      ],
    ];

    for (const [text1, text2] of cases) {
      const fromText = computeDiscriminativeScore(text1, text2);
      const fromTokens = computeDiscriminativeScoreFromTokens(
        extractDiscriminativeTokens(text1),
        extractDiscriminativeTokens(text2),
      );
      expect(Object.is(fromTokens, fromText)).toBe(true);
    }

    const empty = emptyDiscriminativeTokens();
    expect(empty.total).toBe(0);
    expect(computeDiscriminativeScoreFromTokens(empty, empty)).toBe(1.0);
  });
});

describe('canonical date and time normalization', () => {
  it('distinguishes distinct month names on the same day of month', () => {
    expect(computeDiscriminativeScore('january 15, 2025', 'february 15, 2025')).toBe(0.0);
    expect(computeDiscriminativeScore('statement march 2025', 'statement april 2025')).toBe(0.0);
  });

  it('distinguishes am and pm meridiem markers', () => {
    expect(computeDiscriminativeScore('departure 9:30 am', 'departure 9:30 pm')).toBe(0.0);
    expect(computeDiscriminativeScore('midnight 12:30 am', 'noon 12:30 pm')).toBe(0.0);

    const evening = extractDiscriminativeTokens('departure 08:15 pm');
    expect([...evening.times]).toEqual(['20:15']);
  });

  it('matches equivalent dates across ISO, month-name, and unambiguous numeric formats', () => {
    expect(computeDiscriminativeScore('date 2025-03-15', 'date march 15, 2025')).toBe(1.0);
    expect(computeDiscriminativeScore('date 15/01/2024', 'date 2024-01-15')).toBe(1.0);
    expect(computeDiscriminativeScore('date 01/15/2024', 'date 2024-01-15')).toBe(1.0);
    expect(computeDiscriminativeScore('date 05/05/2024', 'date 2024-05-05')).toBe(1.0);
    expect(computeDiscriminativeScore('date 15 aug 2019', 'date 2019-08-15')).toBe(1.0);
  });

  it('matches equivalent times across 12-hour, 24-hour, and military formats', () => {
    expect(computeDiscriminativeScore('departure 2:30 pm', 'departure 14:30')).toBe(1.0);
    expect(computeDiscriminativeScore('etd 0830h', 'etd 8:30 am')).toBe(1.0);
    expect(computeDiscriminativeScore('time 12:30 am', 'time 00:30')).toBe(1.0);
    expect(computeDiscriminativeScore('time 12:30 pm', 'time 12:30')).toBe(1.0);
    expect(computeDiscriminativeScore('timestamp 08:15:00 am', 'timestamp 08:15:00')).toBe(1.0);
  });

  it('does not backtrack 24-hour times into truncated prefixes of 12-hour or longer times', () => {
    expect([...extractDiscriminativeTokens('08:15:00 am').times]).toEqual(['08:15:00']);
    expect([...extractDiscriminativeTokens('08:15:00 pm').times]).toEqual(['20:15:00']);
    expect([...extractDiscriminativeTokens('08:15:00am 08:15:00pm').times]).toEqual([
      '08:15:00',
      '20:15:00',
    ]);
    expect([...extractDiscriminativeTokens('08:15 am').times]).toEqual(['08:15']);
    expect([...extractDiscriminativeTokens('08:15:00').times]).toEqual(['08:15:00']);
    expect([...extractDiscriminativeTokens('14:30:45').times]).toEqual(['14:30:45']);
    expect([...extractDiscriminativeTokens('08:15:00:99 08:15:123 08:150').times]).toEqual([]);
  });

  it('keeps locale-ambiguous numeric dates deterministic without false merges', () => {
    expect(computeDiscriminativeScore('date 03/04/2025', 'date 04/03/2025')).toBe(0.0);
    expect(computeDiscriminativeScore('date 03/04/2025', 'date 2025-03-04')).toBe(0.0);
    expect(computeDiscriminativeScore('date 03/04/2025', 'date 3/4/2025')).toBe(1.0);
  });

  it('expands two-digit years and falls back cleanly on invalid parsed times', () => {
    expect(computeDiscriminativeScore('date 15 aug 24', 'date 2024-08-15')).toBe(1.0);
    expect(computeDiscriminativeScore('date 01/15/24', 'date 2024-01-15')).toBe(1.0);
    expect(extractDiscriminativeTokens('15 aug 2019').dates).toEqual(new Set(['2019-08-15']));
    expect(extractDiscriminativeTokens('window 25:00 pm 2500h').times).toEqual(
      new Set(['25:00 pm', '2500h']),
    );
  });
});

describe('currency symbols and European comma decimals (#1428)', () => {
  it('matches a missing currency symbol without equating USD and EUR', () => {
    const tagged = 'invoice 1234 total $650.00';
    const bare = 'invoice 1234 total 650.00';
    expect(computeDiscriminativeScore(tagged, bare)).toBe(1);
    expect(computeDiscriminativeScore(bare, tagged)).toBe(1);
    expect(computeDiscriminativeScore('total USD 650.00', 'total EUR 650.00')).toBe(0);
  });

  it('separates quotes even when punctuation does not distinguish their currencies', () => {
    const quote =
      'quote q1234 dated 15 january 2025 reference 12345678 for supply and delivery of equipment to the main office under our standard conditions of sale equipment $500.00 delivery $150.00 total quoted price $650.00';
    const score = scorePairUnderDefaultConfig(quote, quote.replaceAll('$', '€'));
    expect(score.discriminative).toBeLessThan(0.5);
    expect(score.overall).toBeLessThan(0.75);
  });

  it('parses European comma-decimal amounts alongside US/UK dot-decimal amounts', () => {
    expect(extractDiscriminativeTokens('1.234,56').amounts.size).toBe(1);
    expect(extractDiscriminativeTokens('49,95').amounts.size).toBe(1);
    expect(extractDiscriminativeTokens('€ 12,50').amounts.size).toBe(1);
    expect(extractDiscriminativeTokens('12,50 EUR').amounts.size).toBe(1);

    expect(computeDiscriminativeScore('total 1.234,56', 'total 1,234.56')).toBe(1.0);
    expect(computeDiscriminativeScore('total 49,95', 'total 49.95')).toBe(1.0);
    expect(computeDiscriminativeScore('€ 12,50', '12,50 EUR')).toBe(1.0);
    expect(computeDiscriminativeScore('€ 12,50', '€ 12,99')).toBe(0.0);
  });

  it('rejects differing currencies as non-equal', () => {
    expect(computeDiscriminativeScore('100.00 USD', '100.00 EUR')).toBe(0.0);
    expect(computeDiscriminativeScore('€100', '£100')).toBe(0.0);
    expect(computeDiscriminativeScore('USD 100', 'CAD 100')).toBe(0.0);
    expect(computeDiscriminativeScore('total $100.00', 'total €100.00')).toBe(0.0);
    expect(computeDiscriminativeScore('total €100,00', 'total £100,00')).toBe(0.0);
  });

  it('matches the same currency written as symbol vs ISO code', () => {
    expect(computeDiscriminativeScore('€100,00', 'EUR 100.00')).toBe(1.0);
    expect(computeDiscriminativeScore('£50', 'GBP 50.00')).toBe(1.0);
    expect(computeDiscriminativeScore('12,50 EUR', '€ 12.50')).toBe(1.0);
    expect(computeDiscriminativeScore('1.234,56 €', 'EUR 1,234.56')).toBe(1.0);
    expect(computeDiscriminativeScore('100 €', '€100,00')).toBe(1.0);
  });

  it('avoids leaking amounts into references or misreading prefix codes after years', () => {
    const usdTokens = extractDiscriminativeTokens('total 100.00 USD');
    expect(usdTokens.amounts).toEqual(new Set(['100.00 USD']));
    expect(usdTokens.references.size).toBe(0);

    const yearPrefixTokens = extractDiscriminativeTokens('invoice 2024 usd 100');
    expect(yearPrefixTokens.amounts).toEqual(new Set(['100.00 USD']));

    expect(computeDiscriminativeScore('¥1000', 'JPY 1000')).toBe(1.0);
    expect(computeDiscriminativeScore('¥1000', 'CNY 1000')).toBe(1.0);
    expect(computeDiscriminativeScore('JPY 1000', 'CNY 1000')).toBe(0.0);
  });

  it('keeps $ ambiguous without falsely conflicting with USD, CAD, or AUD', () => {
    expect(computeDiscriminativeScore('$100', 'USD 100')).toBe(1.0);
    expect(computeDiscriminativeScore('$100', 'CAD 100')).toBe(1.0);
    expect(computeDiscriminativeScore('$100', 'AUD 100')).toBe(1.0);
    expect(computeDiscriminativeScore('$100.00', '100.00 EUR')).toBe(0.0);
    expect(computeDiscriminativeScore('$100', 'EUR 100')).toBe(0.0);
    expect(computeDiscriminativeScore('$100', '£100')).toBe(0.0);

    const dollarTokens = extractDiscriminativeTokens('$100');
    const cadTokens = extractDiscriminativeTokens('CAD 100');
    const eurTokens = extractDiscriminativeTokens('EUR 100');
    expect(computeDiscriminativeScoreFromTokens(dollarTokens, cadTokens)).toBe(1.0);
    expect(computeDiscriminativeScoreFromTokens(dollarTokens, eurTokens)).toBe(0.0);
  });

  it('scans adversarial currency and decimal inputs in linear time', () => {
    const cases = [
      '111,'.repeat(40_000),
      '111.'.repeat(40_000),
      'total ' + '111,'.repeat(40_000),
      'eur '.repeat(40_000),
      '€' + '111,'.repeat(40_000) + '1',
    ];
    for (const input of cases) {
      const started = performance.now();
      extractDiscriminativeTokens(input);
      expect(performance.now() - started).toBeLessThan(5_000);
    }
  });

  it('rejects partial prefix matches on 4-decimal unit prices and handles suffix-adjacent currency', () => {
    expect([...extractDiscriminativeTokens('£1.2345').amounts]).toEqual(['1.2345 GBP']);
    expect([...extractDiscriminativeTokens('£1.2346').amounts]).toEqual(['1.2346 GBP']);
    expect(computeDiscriminativeScore('£1.2345', '£1.2346')).toBe(0.0);

    expect([...extractDiscriminativeTokens('quantity 1.00 € 200.00').amounts]).toEqual([
      '200.00 EUR',
    ]);
    expect(computeDiscriminativeScore('quantity 1.00 € 200.00', 'quantity 1.00 € 300.00')).toBe(
      0.0,
    );
  });

  it('scans a 50,000-char dotted digit run ending in a 1-digit segment in linear time', () => {
    const input = '111.'.repeat(12_000) + '1';
    const started = performance.now();
    const tokens = extractDiscriminativeTokens(input);
    expect(performance.now() - started).toBeLessThan(100);
    expect(tokens.references.size).toBe(0);
  });

  it('preserves 3-decimal prices without multiplying by 1000 and handles dotted dates after suffix currencies', () => {
    expect([...extractDiscriminativeTokens('£1.234').amounts]).toEqual(['1.234 GBP']);
    expect([...extractDiscriminativeTokens('£1.2340').amounts]).toEqual(['1.234 GBP']);
    expect([...extractDiscriminativeTokens('KWD 1.234').amounts]).toEqual(['1.234 KWD']);
    expect([...extractDiscriminativeTokens('€ 1.000.000').amounts]).toEqual(['1000000.00 EUR']);
    expect(computeDiscriminativeScore('£1.234', '£1.2340')).toBe(1.0);
    expect(computeDiscriminativeScore('£1.234', '£1234')).toBe(0.0);

    const eurWithDate = extractDiscriminativeTokens('100.00 EUR 01.01.2024');
    expect([...eurWithDate.amounts]).toEqual(['100.00 EUR']);
    expect(
      computeDiscriminativeScore('100.00 EUR 01.01.2024', '200.00 EUR 01.01.2024'),
    ).toBeLessThan(1.0);
  });

  it('preserves Indian digit grouping in currency-tagged, standalone, and contextual amounts', () => {
    expect([...extractDiscriminativeTokens('₹1,23,456.78').amounts]).toEqual(['123456.78 INR']);
    expect([...extractDiscriminativeTokens('₹1,23,556.78').amounts]).toEqual(['123556.78 INR']);
    expect([...extractDiscriminativeTokens('₹12,34,567').amounts]).toEqual(['1234567.00 INR']);
    expect([...extractDiscriminativeTokens('1,23,456.78 INR').amounts]).toEqual(['123456.78 INR']);
    expect([...extractDiscriminativeTokens('INR 1,23,456.78').amounts]).toEqual(['123456.78 INR']);
    expect([...extractDiscriminativeTokens('₹1,23,45,678.90').amounts]).toEqual([
      '12345678.90 INR',
    ]);
    expect([...extractDiscriminativeTokens('balance 1,23,456.78 remaining').amounts]).toEqual([
      '123456.78',
    ]);
    expect([...extractDiscriminativeTokens('total 1,23,456.78').amounts]).toEqual(['123456.78']);

    expect(computeDiscriminativeScore('₹1,23,456.78', '₹1,23,556.78')).toBe(0.0);
    expect(computeDiscriminativeScore('₹1,23,456.78', '1,23,456.78 INR')).toBe(1.0);
    expect(computeDiscriminativeScore('₹12,34,567', 'INR 1234567.00')).toBe(1.0);

    // 4-decimal preservation and complete-match enforcement on Indian-grouped numbers
    expect([...extractDiscriminativeTokens('₹1,23,456.7891').amounts]).toEqual(['123456.7891 INR']);
    expect([...extractDiscriminativeTokens('₹1,23,456.78912').amounts]).toEqual([]);
    expect([...extractDiscriminativeTokens('₹1,23,456,78').amounts]).toEqual([]);

    // Suffix currency interaction and dotted date following Indian amount
    expect([...extractDiscriminativeTokens('quantity 1.00 ₹ 1,23,456.78').amounts]).toEqual([
      '123456.78 INR',
    ]);
    const inrWithDate = extractDiscriminativeTokens('1,23,456.78 INR 01.01.2024');
    expect([...inrWithDate.amounts]).toEqual(['123456.78 INR']);
    expect(
      computeDiscriminativeScore('1,23,456.78 INR 01.01.2024', '2,23,456.78 INR 01.01.2024'),
    ).toBeLessThan(1.0);

    // Adversarial 2-digit comma runs remain linear-time
    for (const input of ['₹' + '11,'.repeat(40_000) + '1', 'total ' + '11,'.repeat(40_000)]) {
      const started = performance.now();
      extractDiscriminativeTokens(input);
      expect(performance.now() - started).toBeLessThan(5_000);
    }
  });
});

function scorePairUnderDefaultConfig(text1: string, text2: string) {
  const shingles1 = textToShingles(
    text1,
    DEFAULT_DEDUP_CONFIG.ngramSize,
    DEFAULT_DEDUP_CONFIG.minWords,
  );
  const shingles2 = textToShingles(
    text2,
    DEFAULT_DEDUP_CONFIG.ngramSize,
    DEFAULT_DEDUP_CONFIG.minWords,
  );
  expect(shingles1).not.toBeNull();
  expect(shingles2).not.toBeNull();

  const mh1 = new MinHash(DEFAULT_DEDUP_CONFIG.numPermutations);
  const mh2 = new MinHash(DEFAULT_DEDUP_CONFIG.numPermutations);
  mh1.update(shingles1!);
  mh2.update(shingles2!);

  return computeSimilarityScore(
    { id: 'doc-1', title: 'Doc 1', normalizedText: text1.toLowerCase() },
    { id: 'doc-2', title: 'Doc 2', normalizedText: text2.toLowerCase() },
    mh1.jaccard(mh2),
    {
      jaccard: DEFAULT_DEDUP_CONFIG.confidenceWeightJaccard,
      fuzzy: DEFAULT_DEDUP_CONFIG.confidenceWeightFuzzy,
      discriminativePenaltyStrength: DEFAULT_DEDUP_CONFIG.discriminativePenaltyStrength,
    },
    { fuzzySampleSize: DEFAULT_DEDUP_CONFIG.fuzzySampleSize },
  );
}

describe('deliberate revisions and OCR-noisy copies (#1449)', () => {
  it('penalises a one-sided revision even with matching invoice details', () => {
    const text =
      'invoice ab123 dated 15 january 2025 reference 12345678 total $500.00 for equipment and materials supplied to the main office in accordance with the terms of the agreement';
    for (const marker of ['revised', 'draft']) {
      expect(scorePairUnderDefaultConfig(text, `${marker} ${text}`).overall).toBeLessThan(0.75);
    }
    expect(computeDiscriminativeScore('draft memo', 'memo')).toBeLessThan(0.5);
  });

  it('recognises a final heading after a normalised invoice title but not a payment phrase', () => {
    const invoice = (line: string) =>
      normalizeText(`Invoice AB123\n${line}\nDated 15 January 2025 Total $500.00`).normalizedText;
    expect(computeDiscriminativeScore(invoice('FINAL'), invoice(''))).toBeLessThan(0.6);
    expect(extractDiscriminativeTokens(invoice('Final payment due')).revisions).toEqual(new Set());
    expect(
      extractDiscriminativeTokens(normalizeText('Final payment due today').normalizedText)
        .revisions,
    ).toEqual(new Set());
  });

  it('distinguishes a final status from ordinary prose', () => {
    expect(extractDiscriminativeTokens('please make the final payment today').revisions).toEqual(
      new Set(),
    );
    expect(extractDiscriminativeTokens('status: final').revisions).toContain('status:final');
  });

  it.each([
    {
      name: 'policy versions (DRAFT Version 1.0 vs FINAL Version 2.0)',
      left:
        'information security acceptable use policy status draft version 1.0 applies to all ' +
        'employees contractors and third party vendors accessing corporate networks data storage ' +
        'systems and remote endpoints compliance with encryption standards access controls and ' +
        'incident reporting procedures is mandatory across every business unit',
      right:
        'information security acceptable use policy status final version 2.0 applies to all ' +
        'employees contractors and third party vendors accessing corporate networks data storage ' +
        'systems and remote endpoints compliance with encryption standards access controls and ' +
        'incident reporting procedures is mandatory across every business unit',
    },
    {
      name: 'quarterly fund reports (Q1 2025 4.2% vs Q2 2025 6.8%)',
      left:
        'meridian balanced growth fund quarterly performance summary reporting period q1 2025 ' +
        'net annualized return 4.2% benchmark allocation across global equities sovereign bonds ' +
        'and short duration cash reserves remained within target risk tolerances throughout the ' +
        'reporting cycle for institutional investors',
      right:
        'meridian balanced growth fund quarterly performance summary reporting period q2 2025 ' +
        'net annualized return 6.8% benchmark allocation across global equities sovereign bonds ' +
        'and short duration cash reserves remained within target risk tolerances throughout the ' +
        'reporting cycle for institutional investors',
    },
    {
      name: 'tax notices (Tax Year 2024 15% vs Tax Year 2025 22%)',
      left:
        'annual income tax withholding assessment notice for tax year 2024 effective statutory ' +
        'rate 15% calculated against declared taxable wages employer deductions and eligible ' +
        'pension contributions please retain this official assessment statement for your personal ' +
        'financial records and statutory filing',
      right:
        'annual income tax withholding assessment notice for tax year 2025 effective statutory ' +
        'rate 22% calculated against declared taxable wages employer deductions and eligible ' +
        'pension contributions please retain this official assessment statement for your personal ' +
        'financial records and statutory filing',
    },
    {
      name: 'contract schedules (5 seats / 30 days / 12 months vs 15 seats / 60 days / 24 months)',
      left:
        'enterprise software subscription schedule granting 5 seats with a 30 days evaluation ' +
        'window and an initial commitment term of 12 months including standard support ' +
        'onboarding assistance workspace backups automated audit logging single sign on ' +
        'integration dedicated account management quarterly service reviews disaster recovery ' +
        'replicas priority incident response and uptime service credits under the master ' +
        'services agreement executed between customer and provider',
      right:
        'enterprise software subscription schedule granting 15 seats with a 60 days evaluation ' +
        'window and an initial commitment term of 24 months including standard support ' +
        'onboarding assistance workspace backups automated audit logging single sign on ' +
        'integration dedicated account management quarterly service reviews disaster recovery ' +
        'replicas priority incident response and uptime service credits under the master ' +
        'services agreement executed between customer and provider',
    },
    {
      name: 'revised multi-line invoice with changed Travel Expenses and Total',
      left:
        'northwind consulting services invoice number inv-2025-410 invoice date 15/01/2025 due ' +
        'date 14/02/2025 account number 98765432 billing reference 4411-2233-5566 architecture ' +
        'workshop $1,000.00 platform engineering $850.00 security review $500.00 documentation ' +
        '$300.00 travel expenses $120.00 subtotal $2,650.00 total $2,770.00',
      right:
        'northwind consulting services invoice number inv-2025-410 invoice date 15/01/2025 due ' +
        'date 14/02/2025 account number 98765432 billing reference 4411-2233-5566 architecture ' +
        'workshop $1,000.00 platform engineering $850.00 security review $500.00 documentation ' +
        '$300.00 travel expenses $320.00 subtotal $2,650.00 total $2,970.00',
    },
  ])('separates deliberate revision below 0.75: $name', ({ left, right }) => {
    const result = scorePairUnderDefaultConfig(left, right);
    expect(result.overall).toBeLessThan(DEFAULT_DEDUP_CONFIG.similarityThreshold);
  });

  it('keeps OCR-noisy true duplicates at or above 0.75 under DEFAULT_DEDUP_CONFIG', () => {
    const original =
      'meridian balanced growth fund quarterly report status final version 2.1 reporting period ' +
      'q1 2025 return rate 4.2% allocation 5 seats term 12 months invoice number inv-2025-100 ' +
      'date 15/01/2025 total $1,234.56 standard governance compliance controls risk management ' +
      'framework quarterly portfolio rebalancing custody oversight regulatory disclosures ' +
      'internal audit verification independent valuation procedures fiduciary reporting ' +
      'standards and archival retention policy apply across all participating institutional ' +
      'and retail investment accounts without exception during the fiscal period';
    const ocrNoisyCopy =
      'meridian balanced growth fund quarterly report status final version 2.1 reporting period ' +
      'q1 2025 return rate 4.2 % allocation 5 seats term 12 months invoice number inv-2025-100 ' +
      'date 15/01/2025 total $1,234.56 standrd governance compliance controls risk management ' +
      'framework quarterly portfolio rebalancing custody oversight regulatory disclosures ' +
      'internal audit verification independent valuation procedures fiduciary reporting ' +
      'standards and archival retenton policy apply across all particpating institutional ' +
      'and retail investment accounts without exception during the fiscal period';

    expect(scorePairUnderDefaultConfig(original, ocrNoisyCopy).overall).toBeGreaterThanOrEqual(
      DEFAULT_DEDUP_CONFIG.similarityThreshold,
    );

    const ocrReferenceGlitch =
      'northwind consulting services invoice number inv-2025-410 invoice date 15/01/2025 due ' +
      'date 14/02/2025 account number 98765432 billing reference 4411-2233-5566 architecture ' +
      'workshop $1,000.00 platform engineering $850.00 security review $500.00 documentation ' +
      '$300.00 travel expenses $120.00 subtotal $2,650.00 total $2,770.00';
    const ocrReferenceGlitchCopy =
      'northwind consulting services invoice number inv-2025-410 invoice date 15/01/2025 due ' +
      'date 14/02/2025 account number 98765432 billing reference 4411-2233-5568 architecture ' +
      'workshop $1,000.00 platform engineering $850.00 security review $500.00 documentation ' +
      '$300.00 travel expenses $120.00 subtotal $2,650.00 total $2,770.00';

    expect(
      scorePairUnderDefaultConfig(ocrReferenceGlitch, ocrReferenceGlitchCopy).overall,
    ).toBeGreaterThanOrEqual(DEFAULT_DEDUP_CONFIG.similarityThreshold);
  });

  it('scans adversarial revision, period, rate, quantity, and total strings in linear time', () => {
    const cases = [
      'version ' + '1.'.repeat(10_000),
      'q1 fy tax year '.repeat(3_000),
      '123,456,789 '.repeat(3_500) + 'seats',
      '4.' + '2'.repeat(10_000) + '%',
      'total subtotal grand total amount due '.repeat(1_200),
    ];

    for (const input of cases) {
      const started = performance.now();
      extractDiscriminativeTokens(input);
      expect(performance.now() - started).toBeLessThan(5_000);
    }
  });

  it('extracts and normalizes revisions, periods, rates, quantities, and totals without cross-category leakage', () => {
    const revA = extractDiscriminativeTokens('Policy DRAFT Version 1.0 Rev 3');
    const revB = extractDiscriminativeTokens('Policy draft v1.0 Revision 3');
    expect(revA.revisions).toEqual(new Set(['status:draft', 'v1.0', 'rev:3']));
    expect(revB.revisions).toEqual(revA.revisions);

    const periodA = extractDiscriminativeTokens('Q1 2025 H2 2024 FY 2025 Tax Year 2024');
    const periodB = extractDiscriminativeTokens(
      '2025 Q1 2024-H2 Fiscal Year 2025 Assessment Year 2024',
    );
    expect(periodA.periods).toEqual(new Set(['2025-q1', '2024-h2', 'fy:2025', 'tax-year:2024']));
    expect(periodB.periods).toEqual(periodA.periods);

    const rateTokens = extractDiscriminativeTokens('Fee 4,20% APR 22 percent 150 bps');
    expect(rateTokens.rates).toEqual(new Set(['4.2%', '22%', '150bps']));
    expect(rateTokens.amounts.size).toBe(0);

    const qtyA = extractDiscriminativeTokens('Plan: 5-seat 30-day 12 months eta 1430 hrs');
    const qtyB = extractDiscriminativeTokens('Plan: 5 seats 30 days 12-month eta 14:30');
    expect(qtyA.quantities).toEqual(new Set(['5 seats', '30 days', '12 months']));
    expect(qtyB.quantities).toEqual(qtyA.quantities);
    expect(qtyA.times).toEqual(new Set(['14:30']));

    const invoiceTokens = extractDiscriminativeTokens(
      'Subtotal $2,650.00 Travel $120.00 Grand Total $2,770.00 Closing Balance £500.00',
    );
    expect(invoiceTokens.totals).toEqual(new Set(['2770.00 $', '500.00 GBP']));
    expect(invoiceTokens.amounts).toEqual(
      new Set(['2650.00 $', '120.00 $', '2770.00 $', '500.00 GBP']),
    );
  });

  it('does not apply conflict attenuation when a high-signal label is only lost on one side in OCR', () => {
    const cleanInvoice =
      'northwind services invoice number inv-2025-500 invoice date 15/01/2025 reporting ' +
      'period q1 2025 account number 98765432 standard consulting engagement terms payment ' +
      'methods wire transfer instructions compliance certifications confidentiality covenants ' +
      'service level warranties acceptance criteria project deliverables and billing schedule ' +
      'apply without modification for all delivered engineering milestones under this statement ' +
      'of work grand total $100.00';
    const ocrGlitchedLabel =
      'northwind services invoice number inv-2025-500 invoice date 15/01/2025 reporting ' +
      'period q1 2025 account number 98765432 standard consulting engagement terms payment ' +
      'methods wire transfer instructions compliance certifications confidentiality covenants ' +
      'service level warranties acceptance criteria project deliverables and billing schedule ' +
      'apply without modification for all delivered engineering milestones under this statement ' +
      'of work grand tota1 $100.00';

    const discScore = computeDiscriminativeScore(cleanInvoice, ocrGlitchedLabel);
    expect(discScore).toBeGreaterThanOrEqual(0.75);
    expect(
      scorePairUnderDefaultConfig(cleanInvoice, ocrGlitchedLabel).overall,
    ).toBeGreaterThanOrEqual(DEFAULT_DEDUP_CONFIG.similarityThreshold);
  });

  it('preserves ASCII and Unicode minus signs in rate extraction and separates conflicting returns', () => {
    expect(extractDiscriminativeTokens('return -4.2% benchmark -6.8%').rates).toEqual(
      new Set(['-4.2%', '-6.8%']),
    );
    expect(extractDiscriminativeTokens('return \u22124.2% vs +4.2% and -150 bps').rates).toEqual(
      new Set(['-4.2%', '4.2%', '-150bps']),
    );
    expect(computeDiscriminativeScore('return \u22124.2%', 'return 4.2%')).toBe(0.0);

    const negReturnA =
      'meridian balanced growth fund quarterly performance summary reporting period q1 2025 ' +
      'net annualized return -4.2% benchmark allocation across global equities sovereign bonds ' +
      'and short duration cash reserves remained within target risk tolerances throughout the ' +
      'reporting cycle for institutional investors';
    const negReturnB =
      'meridian balanced growth fund quarterly performance summary reporting period q1 2025 ' +
      'net annualized return -6.8% benchmark allocation across global equities sovereign bonds ' +
      'and short duration cash reserves remained within target risk tolerances throughout the ' +
      'reporting cycle for institutional investors';
    expect(scorePairUnderDefaultConfig(negReturnA, negReturnB).overall).toBeLessThan(
      DEFAULT_DEDUP_CONFIG.similarityThreshold,
    );

    const negVsPosA = negReturnA.replace('-4.2%', '\u22124.2%');
    const negVsPosB = negReturnA.replace('-4.2%', '4.2%');
    expect(scorePairUnderDefaultConfig(negVsPosA, negVsPosB).overall).toBeLessThan(
      DEFAULT_DEDUP_CONFIG.similarityThreshold,
    );
  });

  it('extracts revision numbers followed by terminal sentence punctuation', () => {
    expect(
      extractDiscriminativeTokens('Approved under version 1.0. Refer to v2. and rev 3.').revisions,
    ).toEqual(new Set(['v1.0', 'v2', 'rev:3']));
    expect(extractDiscriminativeTokens('See v2.0. and ver. 4.1.2,').revisions).toEqual(
      new Set(['v2.0', 'v4.1.2']),
    );

    const sentenceVer1 =
      'information security acceptable use policy applies to all employees contractors and ' +
      'third party vendors accessing corporate networks data storage systems and remote ' +
      'endpoints compliance with encryption standards access controls and incident reporting ' +
      'procedures is mandatory across every business unit under version 1.0.';
    const sentenceVer2 = sentenceVer1.replace('version 1.0.', 'version 2.0.');
    expect(scorePairUnderDefaultConfig(sentenceVer1, sentenceVer2).overall).toBeLessThan(
      DEFAULT_DEDUP_CONFIG.similarityThreshold,
    );
  });
});
