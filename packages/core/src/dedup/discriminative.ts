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

const MONEY_PATTERNS = [
  // Currency symbol followed by amount: $1,234.56  ₹50,000  €12.99
  new RegExp(`${CURRENCY_SYMBOLS}\\s*[\\d,]+\\.?\\d*`, 'g'),
  // Amount followed by currency code: 1234.56 usd
  // The lookbehind stops a retry from every position inside one long digit-and-comma run.
  new RegExp(
    `(?<![\\d,])(?:\\d{1,3}(?:,\\d{3})*|\\d{1,20})\\.\\d{2}\\s*(?:${CURRENCY_CODES})`,
    'g',
  ),
  // Standalone comma-formatted decimal: 1,234.56 (no symbol)
  /(?<![\d,])\b\d{1,3}(?:,\d{3})+\.\d{2}\b/g,
];

// Amounts near financial keywords without currency symbols (capture group).
// Gap uses [^0-9] to avoid eating into the number; \d+ allows 4+ digit amounts like 5000.00.
const CONTEXTUAL_MONEY_PATTERNS = [
  /\b(?:total|subtotal|sub-total|amount|balance|net|gross|price|fee|charge|cost|due|payment)\b[^0-9]{0,30}?(\d+(?:,\d{3})*\.\d{2})\b/g,
];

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
  // Dash/dot-separated digit groups: "7846-3149-2683", "6148-3520-5426-7949"
  // First segment 3+ digits to avoid matching dates like 01-15-2024
  /\b\d{3,}(?:[-./]\d{2,})+\b/g,
];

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

/** Normalize a monetary amount to digits + decimal point only. */
function normalizeAmount(token: string): string {
  return token.replace(/[^0-9.]/g, '');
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
  const rawAmounts = [
    ...extractByPatterns(text, MONEY_PATTERNS),
    ...extractByCaptureGroups(text, CONTEXTUAL_MONEY_PATTERNS),
  ];
  const rawIdentifiers = extractByCaptureGroups(text, IDENTIFIER_PATTERNS);
  // Exclude ISO dates (YYYY-MM-DD) from segmented reference patterns so cross-format dates aren't double-counted.
  const rawReferences = extractByPatterns(text, REFERENCE_PATTERNS).filter(
    (token) => parseIsoDate(token.trim().toLowerCase()) === null,
  );
  const rawRoutes = extractRoutes(text, ROUTE_PATTERNS);

  const dates = new Set(rawDates.map(normalizeDate).filter((t) => t.length > 0));
  const times = new Set(rawTimes.map(normalizeTime).filter((t) => t.length > 0));
  const amounts = new Set(rawAmounts.map(normalizeAmount).filter((t) => t.length > 0));
  const identifiers = new Set(rawIdentifiers.map(normalizeIdentifier).filter((t) => t.length > 0));
  const references = new Set(rawReferences.map(normalizeReference).filter((t) => t.length > 0));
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

// ── Jaccard on sets ─────────────────────────────────────────────────────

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
    weightedSum += setJaccard(tokens1.amounts, tokens2.amounts) * 2;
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
