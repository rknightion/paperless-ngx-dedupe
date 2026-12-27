/**
 * Discriminative content scoring — extracts structured data (dates, times,
 * monetary amounts, identifiers, reference numbers) from document text and
 * compares the token sets via weighted Jaccard similarity.
 *
 * Template-based documents (bank statements, invoices, receipts, boarding
 * passes, travel itineraries) share most of their text but differ in specific
 * structured data, yielding a low discriminative score. True duplicates share
 * the same structured data, scoring high.
 */

/**
 * Maximum characters scanned per document for discriminative token extraction.
 * Shared across Stage 6 analysis and request-thread match explanations so
 * scoring inspects beyond the default fuzzy sample while remaining bounded.
 */
export const MAX_DISCRIMINATIVE_TEXT_CHARS = 50_000;

// ── Regex patterns (operate on lowercased, whitespace-collapsed text) ───

const MONTH_NAMES =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

const DATE_PATTERNS = [
  // DD/MM/YYYY, MM/DD/YYYY, DD-MM-YY, etc.
  /\b\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}\b/g,
  // DD Mon YYYY, DD-Mon-YYYY, DD.Mon.YYYY (e.g. "22-nov-2024", "15 aug 2019", "30-apr-2016")
  new RegExp(`\\b\\d{1,2}[\\s/\\-.]+${MONTH_NAMES}[\\s/\\-.,]*\\d{2,4}\\b`, 'g'),
  // Month DD, YYYY or Month DD YYYY (e.g. "january 15, 2024"); require comma or whitespace before year
  // so "15 aug 2019" and "march 2025" are not misparsed as day 20 + 2-digit year.
  new RegExp(`\\b${MONTH_NAMES}\\s+\\d{1,2}(?:,\\s*|\\s+)\\d{2,4}\\b`, 'g'),
  // ISO format: YYYY-MM-DD or YYYY/MM/DD
  /\b\d{4}[/\-.]\d{1,2}[/\-.]\d{1,2}\b/g,
  // Month YYYY without day (e.g. "march 2025"), skipping DD Mon YYYY matches
  new RegExp(`(?<!\\b\\d{1,2}[\\s/\\-.]+)\\b${MONTH_NAMES}[\\s,]+(?:19|20)\\d{2}\\b`, 'g'),
];

const TIME_PATTERNS = [
  // 12-hour with am/pm: 2:30 pm, 11:45am, 2:30:00 pm
  /\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)\b/g,
  // 24-hour: 14:30, 08:15, 23:59:59 (reject partial colon/digit prefixes and tokens followed by am/pm)
  /(?<!\d:)\b(?:[01]\d|2[0-3]):\d{2}(?::\d{2})?\b(?!:\d|\s*(?:am|pm)\b)/g,
  // Military/aviation: 0830h, 1430 hrs
  /\b\d{4}\s*(?:h|hrs?)\b/g,
];

const MONTH_MAP: Record<string, string> = {
  jan: '01',
  january: '01',
  feb: '02',
  february: '02',
  mar: '03',
  march: '03',
  apr: '04',
  april: '04',
  may: '05',
  jun: '06',
  june: '06',
  jul: '07',
  july: '07',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  dec: '12',
  december: '12',
};

const ISO_DATE_RE = /^(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})$/;
const DD_MON_YYYY_RE = new RegExp(`^(\\d{1,2})[\\s/\\-.]+(${MONTH_NAMES})[\\s/\\-.,]*(\\d{2,4})$`);
const MON_DD_YYYY_RE = new RegExp(`^(${MONTH_NAMES})\\s+(\\d{1,2})(?:,\\s*|\\s+)(\\d{2,4})$`);
const MON_YYYY_RE = new RegExp(`^(${MONTH_NAMES})[\\s,]+(\\d{4})$`);
const NUMERIC_DATE_RE = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/;

const TIME_12H_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)$/;
const TIME_24H_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const TIME_MIL_RE = /^(\d{2})(\d{2})\s*(?:h|hrs?)$/;

// Currency symbols: major global currencies
const CURRENCY_SYMBOLS = '[$£€¥₹₩₽₺₴₱₫₦₵₡₿₸₼₾₮฿₪ƒ]';

const SYMBOL_TO_CURRENCY: Record<string, string> = {
  '€': 'EUR',
  '£': 'GBP',
  '₹': 'INR',
  '₩': 'KRW',
  '₽': 'RUB',
  '₺': 'TRY',
  '₴': 'UAH',
  '₱': 'PHP',
  '₫': 'VND',
  '₦': 'NGN',
  '₵': 'GHS',
  '₡': 'CRC',
  '₿': 'BTC',
  '₸': 'KZT',
  '₼': 'AZN',
  '₾': 'GEL',
  '₮': 'MNT',
  '฿': 'THB',
  '₪': 'ILS',
  $: '$',
  '¥': '¥',
  ƒ: 'ƒ',
};

const AMBIGUOUS_SYMBOL_CURRENCIES: Record<string, ReadonlySet<string>> = {
  $: new Set([
    'USD',
    'CAD',
    'AUD',
    'NZD',
    'HKD',
    'SGD',
    'TWD',
    'MXN',
    'ARS',
    'CLP',
    'COP',
    'JMD',
    'TTD',
    'BRL',
  ]),
  '¥': new Set(['JPY', 'CNY']),
};

// ISO 4217 currency codes (lowercased, grouped by region)
const CURRENCY_CODES = [
  // Major / reserve
  'usd',
  'eur',
  'gbp',
  'jpy',
  'chf',
  'cad',
  'aud',
  'nzd',
  // Asia-Pacific
  'cny',
  'rmb',
  'hkd',
  'sgd',
  'twd',
  'krw',
  'inr',
  'thb',
  'myr',
  'php',
  'idr',
  'vnd',
  'pkr',
  'bdt',
  'lkr',
  // Europe (non-EUR)
  'sek',
  'nok',
  'dkk',
  'pln',
  'czk',
  'huf',
  'ron',
  'bgn',
  'hrk',
  'isk',
  'rub',
  'uah',
  'try',
  'gel',
  'rsd',
  // Middle East & Africa
  'aed',
  'sar',
  'qar',
  'kwd',
  'bhd',
  'omr',
  'ils',
  'egp',
  'ngn',
  'kes',
  'ghs',
  'zar',
  'mad',
  'tnd',
  'tzs',
  // Americas
  'brl',
  'mxn',
  'ars',
  'clp',
  'cop',
  'pen',
  'uyp',
  'dop',
  'jmd',
  'ttd',
  'crc',
].join('|');

// Linear-time numeric building blocks (no nested quantifiers; lookbehinds stop mid-run retries)
const GROUPED_US_NUM = '[1-9]\\d{0,2}(?:,\\d{3})+(?:\\.\\d{1,4})?';
const GROUPED_IN_NUM = '[1-9]\\d{0,2}(?:,\\d{2})+,\\d{3}(?:\\.\\d{1,4})?';
const GROUPED_EU_NUM = '[1-9]\\d{0,2}(?:\\.\\d{3})+(?:,\\d{1,4})?';
const UNGROUPED_DEC_NUM = '\\d{1,20}[.,]\\d{1,4}';
const PLAIN_INT_NUM = '\\d{1,20}';
// Reject trailing digits (e.g. £1.2345 must not match as £1.234) and continuing decimals/dates
const NUM_END = '(?![\\d]|[.,]\\d|[/-]\\d)';
// Reject suffix currency binding when whitespace + another non-date number immediately follows
const NOT_DOTTED_DATE = '(?!\\d{1,2}\\.\\d{1,2}\\.\\d{2,4}\\b)';
const SUFFIX_NOT_PREFIXING = `(?!\\s*(?::\\s*)?${NOT_DOTTED_DATE}\\d{1,20}(?![\\d/-]))`;
const SUFFIX_SYM_NOT_PREFIXING = `(?!\\s*${NOT_DOTTED_DATE}\\d{1,20}(?![\\d/-]))`;

const DEC_OR_GROUPED_NUM = `(?:${GROUPED_US_NUM}|${GROUPED_IN_NUM}|${GROUPED_EU_NUM}|${UNGROUPED_DEC_NUM})`;
const ANY_MONEY_NUM = `(?:${DEC_OR_GROUPED_NUM}|${PLAIN_INT_NUM})`;

// Single left-to-right money pattern ordered from currency-tagged forms to standalone decimals
const EXPLICIT_MONEY_PATTERN = new RegExp(
  [
    // 1. Prefix currency symbol: € 12,50  $1,234.56  ₹1,23,456.78  £50  (optional trailing ISO code when not starting another amount)
    `(?<pSym>${CURRENCY_SYMBOLS})\\s{0,3}(?<pSymNum>${ANY_MONEY_NUM})${NUM_END}(?:\\s{0,3}(?<pSymCode>${CURRENCY_CODES})\\b${SUFFIX_SYM_NOT_PREFIXING})?`,
    // 2. Prefix ISO code: EUR 100.00  GBP 50.00  INR 1,23,456.78  USD 100  gbp: 6.58
    `\\b(?<pCode>${CURRENCY_CODES})\\b(?:\\s{1,3}|:\\s{0,2})(?<pCodeNum>${ANY_MONEY_NUM})${NUM_END}`,
    // 3. Decimal or grouped number + suffix ISO code or suffix symbol: 12,50 EUR  100.00 USD  1,23,456.78 INR  1.234,56 €
    `(?<![\\d.,-/])(?<sNum>${DEC_OR_GROUPED_NUM})${NUM_END}\\s{0,3}(?:(?<sCode>${CURRENCY_CODES})\\b${SUFFIX_NOT_PREFIXING}|(?<sSym>${CURRENCY_SYMBOLS})${SUFFIX_SYM_NOT_PREFIXING})`,
    // 4. Plain integer + suffix ISO code or suffix symbol (only when currency token is not prefixing a following number)
    `(?<![\\d.,-/])(?<sIntNum>${PLAIN_INT_NUM})${NUM_END}\\s{0,3}(?:(?<sIntCode>${CURRENCY_CODES})\\b${SUFFIX_NOT_PREFIXING}|(?<sIntSym>${CURRENCY_SYMBOLS})${SUFFIX_SYM_NOT_PREFIXING})`,
    // 5. Standalone US/UK comma-grouped decimal: 1,234.56
    `(?<![\\d.,-/])(?<usDec>\\d{1,3}(?:,\\d{3})+\\.\\d{2})\\b${NUM_END}`,
    // 6. Standalone Indian comma-grouped decimal: 1,23,456.78
    `(?<![\\d.,-/])(?<inDec>[1-9]\\d{0,2}(?:,\\d{2})+,\\d{3}\\.\\d{2})\\b${NUM_END}`,
    // 7. Standalone European dot-grouped decimal: 1.234,56
    `(?<![\\d.,-/])(?<euGrpDec>\\d{1,3}(?:\\.\\d{3})+,\\d{2})\\b${NUM_END}`,
    // 8. Standalone European comma decimal: 49,95
    `(?<![\\d.,-/])(?<euDec>\\d{1,20},\\d{2})\\b${NUM_END}`,
  ].join('|'),
  'gi',
);

// Amounts near financial keywords without currency symbols (capture group).
// Gap uses [^0-9] to avoid eating into the number; supports US dot, Indian, and European comma decimals.
const CONTEXTUAL_MONEY_PATTERN =
  /\b(?:total|subtotal|sub-total|amount|balance|net|gross|price|fee|charge|cost|due|payment)\b[^0-9]{0,30}?(?<![\d.,-/])((?:\d{1,3}(?:,\d{3})+|[1-9]\d{0,2}(?:,\d{2})+,\d{3}|\d{1,3}(?:\.\d{3})+|\d{1,20})[.,]\d{2})\b(?![\d]|[.,]\d|[/-]\d)/gi;

const IDENTIFIER_PATTERNS = [
  // Invoice/receipt/order/ticket numbers: "invoice 12345", "inv-2024-001", "order #ab123"
  // Handles multi-word labels: "invoice number: xyz", "ticket number xyz"
  /\b(?:invoice|inv|receipt|order|po|bill|quote|estimate|credit\s+note|ticket|transaction)\b\s*(?:number|num|nr)?\s*(?:no\.?\s*|#\s*|:\s*)?([a-z0-9][-a-z0-9./]{2,20})\b/g,
  // Flight numbers: "flight ba1234", "flt ua567"
  /\b(?:flight|flt)\b\s*(?:no\.?\s*|#\s*|:\s*)?([a-z0-9]{2}\d{1,4})\b/g,
  // Booking/confirmation codes: "booking ref xkcd42", "confirmation: abc123", "pnr: abcdef"
  /\b(?:booking|confirmation|conf|pnr|reservation|itinerary)\b\s*(?:ref(?:erence)?\s*)?(?:no\.?\s*|#\s*|:\s*)?([a-z0-9]{4,10})\b/g,
  // Policy/claim/case numbers: "policy no. abc-123456", "claim #789012"
  /\b(?:policy|claim|case|file|docket|permit|licen[sc]e)\b\s*(?:no\.?\s*|#\s*|:\s*)?([a-z0-9][-a-z0-9./]{2,20})\b/g,
  // Account/customer IDs: "account: 12345678", "customer number 1234567", "customer id abc123"
  /\b(?:account|acct|customer|member|patient|employee|subscriber)\b\s*(?:number|num|nr|id|no\.?|#|:)\s*:?\s*([a-z0-9][-a-z0-9./]{2,20})\b/g,
  // Gate/seat/zone: "gate b12", "seat 14a", "zone 3"
  /\b(?:gate|seat|zone|boarding\s+group)\b\s*:?\s*([a-z]?\d{1,3}[a-z]?)\b/g,
  // Card last-4 digits: "****1234", "xxxx5678"
  /(?:\*{4}|x{4})\s*(\d{4})\b/g,
  // Tracking/shipment numbers: "tracking: 1z999aa10123456784"
  /\b(?:tracking|shipment|parcel|consignment|waybill|awb)\b\s*(?:no\.?\s*|#\s*|:\s*)?([a-z0-9]{8,30})\b/g,
];

const REFERENCE_PATTERNS = [
  // 6+ digit sequences (account numbers, statement numbers, reference IDs)
  /\b\d{6,}\b/g,
  // Dash/slash-separated digit groups: "7846-3149-2683", "6148-3520-5426-7949"
  // First segment 3+ digits to avoid matching dates like 01-15-2024
  /\b\d{3,}(?:[-/]\d{2,})+\b/g,
];

// Maximal 3+ dot-separated digit runs ("123.456.789"); matched linearly without lookahead
// backtracking and validated in JS so decimal amounts or 1-digit tails don't trigger O(N^2) retries.
const DOTTED_REFERENCE_PATTERN = /(?<![\d.])\b\d{3,}(?:\.\d+){2,}\b/g;

// ── Route/direction patterns ────────────────────────────────────────────

const ROUTE_PATTERNS = [
  // Direction-prefixed: "out: bsk - lon", "ret: lon - bsk", "depart: lhr - jfk"
  /\b(?:out|outbound|outward|ret|return|inbound|depart(?:ure|ing)?|arriv(?:al|ing)?)\s*:?\s*([a-z]{2,5})\s*[-–—]\s*([a-z]{2,5})\b/g,
  // From-to: "from lhr to jfk"
  /\bfrom\s+([a-z]{2,5})\s+to\s+([a-z]{2,5})\b/g,
];

// ── Token extraction ────────────────────────────────────────────────────

function extractByPatterns(text: string, patterns: RegExp[]): string[] {
  const tokens: string[] = [];
  for (const pattern of patterns) {
    // Reset lastIndex for each call since patterns use the g flag
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      tokens.push(match[0]);
    }
  }
  return tokens;
}

/**
 * Extract tokens using capturing groups — returns the first captured group
 * from each match rather than the full match. Falls back to full match if
 * no capturing group is present.
 */
function extractByCaptureGroups(text: string, patterns: RegExp[]): string[] {
  const tokens: string[] = [];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      tokens.push(match[1] ?? match[0]);
    }
  }
  return tokens;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function expandYear(rawYear: string): number | null {
  const parsed = Number.parseInt(rawYear, 10);
  if (Number.isNaN(parsed)) return null;
  if (rawYear.length === 4) return parsed;
  if (rawYear.length === 2) return parsed >= 70 ? 1900 + parsed : 2000 + parsed;
  return null;
}

function parseIsoDate(lower: string): string | null {
  const isoMatch = ISO_DATE_RE.exec(lower);
  if (!isoMatch) return null;
  const year = Number.parseInt(isoMatch[1], 10);
  const month = Number.parseInt(isoMatch[2], 10);
  const day = Number.parseInt(isoMatch[3], 10);
  if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
    return `${year}-${pad2(month)}-${pad2(day)}`;
  }
  return null;
}

/**
 * Canonicalize a date token into YYYY-MM-DD (or YYYY-MM for month+year),
 * keeping a zero-padded positional fallback for locale-ambiguous numeric dates.
 */
function normalizeDate(token: string): string {
  const lower = token.trim().toLowerCase();

  const isoDate = parseIsoDate(lower);
  if (isoDate) return isoDate;

  const ddMonMatch = DD_MON_YYYY_RE.exec(lower);
  if (ddMonMatch) {
    const day = Number.parseInt(ddMonMatch[1], 10);
    const month = MONTH_MAP[ddMonMatch[2]];
    const year = expandYear(ddMonMatch[3]);
    if (month && year !== null && day >= 1 && day <= 31) {
      return `${year}-${month}-${pad2(day)}`;
    }
    return lower;
  }

  const monDdMatch = MON_DD_YYYY_RE.exec(lower);
  if (monDdMatch) {
    const month = MONTH_MAP[monDdMatch[1]];
    const day = Number.parseInt(monDdMatch[2], 10);
    const year = expandYear(monDdMatch[3]);
    if (month && year !== null && day >= 1 && day <= 31) {
      return `${year}-${month}-${pad2(day)}`;
    }
    return lower;
  }

  const monYearMatch = MON_YYYY_RE.exec(lower);
  if (monYearMatch) {
    const month = MONTH_MAP[monYearMatch[1]];
    if (month) {
      return `${monYearMatch[2]}-${month}`;
    }
    return lower;
  }

  const numericMatch = NUMERIC_DATE_RE.exec(lower);
  if (numericMatch) {
    const p1 = Number.parseInt(numericMatch[1], 10);
    const p2 = Number.parseInt(numericMatch[2], 10);
    const year = expandYear(numericMatch[3]);
    if (year === null || p1 < 1 || p2 < 1 || p1 > 31 || p2 > 31) {
      return lower;
    }
    if (p1 > 12 && p2 <= 12) {
      return `${year}-${pad2(p2)}-${pad2(p1)}`;
    }
    if (p2 > 12 && p1 <= 12) {
      return `${year}-${pad2(p1)}-${pad2(p2)}`;
    }
    if (p1 <= 12 && p2 <= 12) {
      if (p1 === p2) {
        return `${year}-${pad2(p1)}-${pad2(p2)}`;
      }
      // Locale-ambiguous numeric date (e.g. 03/04/2025): preserve part order without guessing DD/MM vs MM/DD.
      return `${pad2(p1)}/${pad2(p2)}/${year}`;
    }
    return lower;
  }

  return lower;
}

/** Canonicalize a time token into 24-hour HH:MM or HH:MM:SS. */
function normalizeTime(token: string): string {
  const lower = token.trim().toLowerCase();

  const match12h = TIME_12H_RE.exec(lower);
  if (match12h) {
    const hour = Number.parseInt(match12h[1], 10);
    const minute = Number.parseInt(match12h[2], 10);
    const second = match12h[3] !== undefined ? Number.parseInt(match12h[3], 10) : null;
    if (hour >= 1 && hour <= 12 && minute <= 59 && (second === null || second <= 59)) {
      const hour24 = match12h[4] === 'am' ? (hour === 12 ? 0 : hour) : hour === 12 ? 12 : hour + 12;
      return second !== null
        ? `${pad2(hour24)}:${pad2(minute)}:${pad2(second)}`
        : `${pad2(hour24)}:${pad2(minute)}`;
    }
    return lower;
  }

  const match24h = TIME_24H_RE.exec(lower);
  if (match24h) {
    const hour = Number.parseInt(match24h[1], 10);
    const minute = Number.parseInt(match24h[2], 10);
    const second = match24h[3] !== undefined ? Number.parseInt(match24h[3], 10) : null;
    if (hour <= 23 && minute <= 59 && (second === null || second <= 59)) {
      return second !== null
        ? `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`
        : `${pad2(hour)}:${pad2(minute)}`;
    }
    return lower;
  }

  const matchMil = TIME_MIL_RE.exec(lower);
  if (matchMil) {
    const hour = Number.parseInt(matchMil[1], 10);
    const minute = Number.parseInt(matchMil[2], 10);
    if (hour <= 23 && minute <= 59) {
      return `${pad2(hour)}:${pad2(minute)}`;
    }
    return lower;
  }

  return lower;
}

interface Span {
  start: number;
  end: number;
}

function normalizeCurrencyCode(rawCode: string): string {
  const upper = rawCode.toUpperCase();
  return upper === 'RMB' ? 'CNY' : upper;
}

function normalizeSymbolCurrency(rawSymbol: string): string {
  return SYMBOL_TO_CURRENCY[rawSymbol] ?? rawSymbol;
}

function currenciesAreCompatible(a: string | null, b: string | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  const setA = AMBIGUOUS_SYMBOL_CURRENCIES[a];
  if (setA?.has(b)) return true;
  const setB = AMBIGUOUS_SYMBOL_CURRENCIES[b];
  if (setB?.has(a)) return true;
  return false;
}

/**
 * Parse a US/UK dot-decimal or European comma-decimal numeric string into a
 * canonical fixed-decimal form (at least 2 fractional digits).
 */
function parseNormalizedNumeric(rawNum: string): string | null {
  if (rawNum.length === 0) return null;

  const lastComma = rawNum.lastIndexOf(',');
  const lastDot = rawNum.lastIndexOf('.');
  let intPart: string;
  let fracPart = '';

  if (lastComma !== -1 && lastDot !== -1) {
    if (lastComma > lastDot) {
      intPart = rawNum.slice(0, lastComma).replace(/\./g, '');
      fracPart = rawNum.slice(lastComma + 1);
    } else {
      intPart = rawNum.slice(0, lastDot).replace(/,/g, '');
      fracPart = rawNum.slice(lastDot + 1);
    }
  } else if (lastComma !== -1) {
    if (
      /^[1-9]\d{0,2}(?:,\d{3})+$/.test(rawNum) ||
      /^[1-9]\d{0,2}(?:,\d{2})+,\d{3}$/.test(rawNum)
    ) {
      intPart = rawNum.replace(/,/g, '');
    } else {
      intPart = rawNum.slice(0, lastComma);
      fracPart = rawNum.slice(lastComma + 1);
    }
  } else if (lastDot !== -1) {
    // Only treat dots as thousands separators when 2+ 3-digit groups are present (e.g. 1.000.000);
    // a single dot with 3 digits (e.g. £1.234, KWD 1.234) is preserved as a 3-decimal value.
    if (/^[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(rawNum)) {
      intPart = rawNum.replace(/\./g, '');
    } else {
      intPart = rawNum.slice(0, lastDot);
      fracPart = rawNum.slice(lastDot + 1);
    }
  } else {
    intPart = rawNum;
  }

  const cleanInt = intPart.replace(/^0+/, '') || '0';
  let cleanFrac = fracPart;
  while (cleanFrac.length > 2 && cleanFrac.endsWith('0')) {
    cleanFrac = cleanFrac.slice(0, -1);
  }
  cleanFrac = cleanFrac.padEnd(2, '0');
  return `${cleanInt}.${cleanFrac}`;
}

function formatAmountToken(rawNum: string, currency: string | null): string | null {
  const numeric = parseNormalizedNumeric(rawNum);
  if (numeric === null) return null;
  return currency ? `${numeric} ${currency}` : numeric;
}

function spansOverlap(sortedSpans: readonly Span[], start: number, end: number): boolean {
  let lo = 0;
  let hi = sortedSpans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const span = sortedSpans[mid];
    if (end <= span.start) {
      hi = mid - 1;
    } else if (start >= span.end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function extractAmounts(text: string): { amounts: Set<string>; spans: Span[] } {
  const amounts = new Set<string>();
  const spans: Span[] = [];

  EXPLICIT_MONEY_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EXPLICIT_MONEY_PATTERN.exec(text)) !== null) {
    const groups = match.groups;
    if (!groups) continue;

    let rawNum: string | undefined;
    let currency: string | null = null;

    if (groups.pSymNum !== undefined) {
      rawNum = groups.pSymNum;
      const symCurrency = normalizeSymbolCurrency(groups.pSym);
      if (groups.pSymCode !== undefined) {
        const codeCurrency = normalizeCurrencyCode(groups.pSymCode);
        currency = currenciesAreCompatible(symCurrency, codeCurrency) ? codeCurrency : symCurrency;
      } else {
        currency = symCurrency;
      }
    } else if (groups.pCodeNum !== undefined) {
      rawNum = groups.pCodeNum;
      currency = normalizeCurrencyCode(groups.pCode);
    } else if (groups.sNum !== undefined) {
      rawNum = groups.sNum;
      currency =
        groups.sCode !== undefined
          ? normalizeCurrencyCode(groups.sCode)
          : normalizeSymbolCurrency(groups.sSym);
    } else if (groups.sIntNum !== undefined) {
      rawNum = groups.sIntNum;
      currency =
        groups.sIntCode !== undefined
          ? normalizeCurrencyCode(groups.sIntCode)
          : normalizeSymbolCurrency(groups.sIntSym);
    } else {
      rawNum = groups.usDec ?? groups.inDec ?? groups.euGrpDec ?? groups.euDec;
    }

    if (rawNum !== undefined) {
      const formatted = formatAmountToken(rawNum, currency);
      if (formatted !== null) {
        amounts.add(formatted);
        spans.push({ start: match.index, end: match.index + match[0].length });
      }
    }
  }

  CONTEXTUAL_MONEY_PATTERN.lastIndex = 0;
  while ((match = CONTEXTUAL_MONEY_PATTERN.exec(text)) !== null) {
    const captured = match[1];
    if (!captured) continue;
    const numStart = match.index + match[0].lastIndexOf(captured);
    const numEnd = numStart + captured.length;
    if (spansOverlap(spans, numStart, numEnd)) continue;

    const formatted = formatAmountToken(captured, null);
    if (formatted !== null) {
      amounts.add(formatted);
    }
  }

  return { amounts, spans };
}

function extractReferences(text: string, amountSpans: readonly Span[]): Set<string> {
  const references = new Set<string>();
  for (const pattern of REFERENCE_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const token = match[0];
      // Exclude ISO dates (YYYY-MM-DD) so cross-format dates aren't double-counted.
      if (parseIsoDate(token.trim().toLowerCase()) !== null) continue;
      if (spansOverlap(amountSpans, match.index, match.index + token.length)) continue;
      const normalized = normalizeReference(token);
      if (normalized.length > 0) {
        references.add(normalized);
      }
    }
  }

  DOTTED_REFERENCE_PATTERN.lastIndex = 0;
  let dottedMatch: RegExpExecArray | null;
  while ((dottedMatch = DOTTED_REFERENCE_PATTERN.exec(text)) !== null) {
    const token = dottedMatch[0];
    const end = dottedMatch.index + token.length;
    const nextChar = text[end];
    const afterNext = text[end + 1];
    if (
      (nextChar === '.' || nextChar === ',') &&
      afterNext !== undefined &&
      afterNext >= '0' &&
      afterNext <= '9'
    ) {
      continue;
    }
    if (
      token
        .split('.')
        .slice(1)
        .some((segment) => segment.length < 2)
    )
      continue;
    if (spansOverlap(amountSpans, dottedMatch.index, end)) continue;
    const normalized = normalizeReference(token);
    if (normalized.length > 0) {
      references.add(normalized);
    }
  }

  return references;
}

/** Normalize an identifier to lowercase alphanumeric only. */
function normalizeIdentifier(token: string): string {
  return token.replace(/[-./\s]/g, '').toLowerCase();
}

/** Normalize a reference number to digits only. */
function normalizeReference(token: string): string {
  return token.replace(/[^0-9]/g, '');
}

/** Extract route tokens preserving directionality: "bsk>lon" ≠ "lon>bsk". */
function extractRoutes(text: string, patterns: RegExp[]): string[] {
  const tokens: string[] = [];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      if (match[1] && match[2]) {
        tokens.push(`${match[1].toLowerCase()}>${match[2].toLowerCase()}`);
      }
    }
  }
  return tokens;
}

export interface DiscriminativeTokens {
  dates: Set<string>;
  times: Set<string>;
  amounts: Set<string>;
  identifiers: Set<string>;
  references: Set<string>;
  routes: Set<string>;
  total: number;
}

export function extractDiscriminativeTokens(text: string): DiscriminativeTokens {
  const rawDates = extractByPatterns(text, DATE_PATTERNS);
  const rawTimes = extractByPatterns(text, TIME_PATTERNS);
  const { amounts, spans: amountSpans } = extractAmounts(text);
  const rawIdentifiers = extractByCaptureGroups(text, IDENTIFIER_PATTERNS);
  const references = extractReferences(text, amountSpans);
  const rawRoutes = extractRoutes(text, ROUTE_PATTERNS);

  const dates = new Set(rawDates.map(normalizeDate).filter((t) => t.length > 0));
  const times = new Set(rawTimes.map(normalizeTime).filter((t) => t.length > 0));
  const identifiers = new Set(rawIdentifiers.map(normalizeIdentifier).filter((t) => t.length > 0));
  const routes = new Set(rawRoutes);

  return {
    dates,
    times,
    amounts,
    identifiers,
    references,
    routes,
    total:
      dates.size + times.size + amounts.size + identifiers.size + references.size + routes.size,
  };
}

export function emptyDiscriminativeTokens(): DiscriminativeTokens {
  return {
    dates: new Set(),
    times: new Set(),
    amounts: new Set(),
    identifiers: new Set(),
    references: new Set(),
    routes: new Set(),
    total: 0,
  };
}

// ── Currency-aware amount matching & Jaccard on sets ────────────────────

interface ParsedAmountToken {
  token: string;
  value: string;
  currency: string | null;
}

function parseAmountToken(token: string): ParsedAmountToken {
  const spaceIdx = token.indexOf(' ');
  if (spaceIdx === -1) {
    return { token, value: token, currency: null };
  }
  return {
    token,
    value: token.slice(0, spaceIdx),
    currency: token.slice(spaceIdx + 1),
  };
}

export interface AmountMatchPartition {
  shared: string[];
  onlyLeft: string[];
  onlyRight: string[];
  matchedCount: number;
}

/**
 * Partition two normalized amount token sets into shared and differing entries,
 * matching identical tokens first and then pairing ambiguous currency symbols
 * (e.g. `$`, `¥`) with compatible explicit ISO currencies of the same value.
 */
export function partitionAmountMatches(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): AmountMatchPartition {
  const remainingLeft = new Set(left);
  const remainingRight = new Set(right);
  const shared: string[] = [];
  let matchedCount = 0;

  for (const token of left) {
    if (remainingRight.has(token)) {
      shared.push(token);
      matchedCount++;
      remainingLeft.delete(token);
      remainingRight.delete(token);
    }
  }

  if (remainingLeft.size > 0 && remainingRight.size > 0) {
    const leftByValue = new Map<string, ParsedAmountToken[]>();
    for (const token of [...remainingLeft].sort((a, b) => a.localeCompare(b))) {
      const parsed = parseAmountToken(token);
      const bucket = leftByValue.get(parsed.value);
      if (bucket) bucket.push(parsed);
      else leftByValue.set(parsed.value, [parsed]);
    }

    const rightByValue = new Map<string, ParsedAmountToken[]>();
    for (const token of [...remainingRight].sort((a, b) => a.localeCompare(b))) {
      const parsed = parseAmountToken(token);
      const bucket = rightByValue.get(parsed.value);
      if (bucket) bucket.push(parsed);
      else rightByValue.set(parsed.value, [parsed]);
    }

    for (const [value, leftBucket] of leftByValue) {
      const rightBucket = rightByValue.get(value);
      if (!rightBucket) continue;

      for (const leftItem of leftBucket) {
        if (!remainingLeft.has(leftItem.token)) continue;
        const matchItem = rightBucket.find(
          (rightItem) =>
            remainingRight.has(rightItem.token) &&
            currenciesAreCompatible(leftItem.currency, rightItem.currency),
        );
        if (matchItem) {
          matchedCount++;
          remainingLeft.delete(leftItem.token);
          remainingRight.delete(matchItem.token);
          // Prefer the explicit ISO-coded token when an ambiguous symbol matches an ISO currency.
          const display =
            leftItem.currency !== null && leftItem.currency in AMBIGUOUS_SYMBOL_CURRENCIES
              ? matchItem.token
              : leftItem.token;
          shared.push(display);
        }
      }
    }
  }

  return {
    shared,
    onlyLeft: [...remainingLeft],
    onlyRight: [...remainingRight],
    matchedCount,
  };
}

function setJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1.0;
  if (a.size === 0 || b.size === 0) return 0.0;

  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }

  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 1.0;
}

function amountSetJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1.0;
  if (a.size === 0 || b.size === 0) return 0.0;

  const { matchedCount } = partitionAmountMatches(a, b);
  const union = a.size + b.size - matchedCount;
  return union > 0 ? matchedCount / union : 1.0;
}

// ── Public scoring function ─────────────────────────────────────────────

/**
 * Compute discriminative similarity from pre-extracted token sets.
 *
 * Returns:
 * - 1.0 when both documents have no discriminative tokens (neutral — does not
 *   penalize documents without structured data).
 * - 0.5 when only one document has tokens (ambiguous).
 * - Weighted Jaccard of token-set categories otherwise.
 *   Dates 3x, times 2x, amounts 2x, identifiers 2x, references 1x, routes 3x.
 */
export function computeDiscriminativeScoreFromTokens(
  tokens1: DiscriminativeTokens,
  tokens2: DiscriminativeTokens,
): number {
  // Neither document has discriminative tokens — neutral score
  if (tokens1.total === 0 && tokens2.total === 0) return 1.0;

  // Only one document has tokens — ambiguous
  if (tokens1.total === 0 || tokens2.total === 0) return 0.5;

  // Weighted Jaccard across token categories
  let weightedSum = 0;
  let totalWeight = 0;

  if (tokens1.dates.size > 0 || tokens2.dates.size > 0) {
    weightedSum += setJaccard(tokens1.dates, tokens2.dates) * 3;
    totalWeight += 3;
  }
  if (tokens1.times.size > 0 || tokens2.times.size > 0) {
    weightedSum += setJaccard(tokens1.times, tokens2.times) * 2;
    totalWeight += 2;
  }
  if (tokens1.amounts.size > 0 || tokens2.amounts.size > 0) {
    weightedSum += amountSetJaccard(tokens1.amounts, tokens2.amounts) * 2;
    totalWeight += 2;
  }
  if (tokens1.identifiers.size > 0 || tokens2.identifiers.size > 0) {
    weightedSum += setJaccard(tokens1.identifiers, tokens2.identifiers) * 2;
    totalWeight += 2;
  }
  if (tokens1.references.size > 0 || tokens2.references.size > 0) {
    weightedSum += setJaccard(tokens1.references, tokens2.references) * 1;
    totalWeight += 1;
  }
  if (tokens1.routes.size > 0 || tokens2.routes.size > 0) {
    weightedSum += setJaccard(tokens1.routes, tokens2.routes) * 3;
    totalWeight += 3;
  }

  return totalWeight > 0 ? weightedSum / totalWeight : 1.0;
}

/**
 * Compute discriminative similarity between two documents.
 *
 * Returns:
 * - 1.0 when both documents have no discriminative tokens (neutral — does not
 *   penalize documents without structured data).
 * - 0.5 when only one document has tokens (ambiguous).
 * - Weighted Jaccard of token-set categories otherwise.
 *   Dates 3x, times 2x, amounts 2x, identifiers 2x, references 1x, routes 3x.
 */
export function computeDiscriminativeScore(text1: string, text2: string): number {
  return computeDiscriminativeScoreFromTokens(
    extractDiscriminativeTokens(text1),
    extractDiscriminativeTokens(text2),
  );
}
