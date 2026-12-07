/**
 * Number / entity guard for semantic cache hits.
 *
 * Embeddings put "What is 15% of 200?" and "What is 15% of 300?" very close together, but the
 * answers differ. Before a semantic hit is returned, the facts that change an answer must match
 * exactly in both queries:
 *   - numbers (digits, decimals, percentages, number words),
 *   - dates and times (month and weekday names, relative days like "tomorrow"),
 *   - named entities (capitalized words that are not common words, acronyms, quoted text),
 *   - negation (not, never, no, n't, without, ...),
 *   - comparison and direction words (more/less, before/after, increase/decrease, ...),
 *   - conversion direction ("USD to INR" vs "INR to USD", "from English to Hindi"), compared
 *     when both queries state one (word order alone is not compared, so paraphrases still hit).
 * Any difference makes it a miss. This is deliberately strict: a false miss costs one LLM call,
 * a false hit gives a user a wrong answer.
 */

export interface GuardResult {
  match: boolean;
  /** Which kind of fact differed. */
  reason: 'numbers' | 'dates' | 'entities' | 'negation' | 'comparison' | 'direction' | null;
}

const NUMBER_WORDS: Record<string, string> = {
  zero: '0', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
  eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18',
  nineteen: '19', twenty: '20', thirty: '30', forty: '40', fifty: '50', sixty: '60', seventy: '70', eighty: '80', ninety: '90',
  hundred: '100', thousand: '1000', million: '1000000', billion: '1000000000', half: '0.5', twice: '2x', double: '2x', triple: '3x',
  dozen: '12', first: '1st', third: '3rd', fourth: '4th', fifth: '5th',
};

const DATE_WORDS = new Set([
  'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'today', 'tomorrow', 'yesterday', 'tonight', 'morning', 'evening', 'noon', 'midnight', 'weekend', 'ago', 'next', 'previous', 'am', 'pm',
]);

const NEGATIONS = new Set(['not', 'no', 'never', 'none', 'nothing', 'nobody', 'neither', 'nor', 'without', 'cannot', 'cant', 'dont', 'doesnt', 'isnt', 'arent', 'wasnt', 'werent', 'wont', 'shouldnt', 'wouldnt', 'couldnt', 'didnt', 'hasnt', 'havent', 'unsafe', 'illegal', 'impossible', 'avoid']);

const COMPARISON = new Set([
  'more', 'less', 'fewer', 'most', 'least', 'greater', 'smaller', 'larger', 'bigger', 'higher', 'lower', 'above', 'below', 'over', 'under',
  'before', 'after', 'increase', 'decrease', 'increasing', 'decreasing', 'subtract', 'plus', 'minus', 'divided', 'multiply', 'multiplied',
  'max', 'maximum', 'min', 'minimum', 'best', 'worst', 'better', 'worse', 'faster', 'slower', 'cheaper', 'oldest', 'newest',
  'buy', 'sell', 'celsius', 'fahrenheit', 'km', 'miles', 'usd', 'inr', 'eur',
]);

/** Capitalized words that do not name anything (sentence starters, question words, pronouns). */
const COMMON = new Set([
  'a', 'an', 'the', 'i', 'im', 'ive', 'id', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'she', 'it', 'its', 'they', 'them', 'their', 'this', 'that', 'these', 'those',
  'what', 'whats', 'which', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how', 'is', 'are', 'was', 'were', 'be', 'do', 'does', 'did', 'can', 'could',
  'should', 'would', 'will', 'shall', 'may', 'might', 'must', 'please', 'tell', 'explain', 'describe', 'give', 'list', 'show', 'write', 'help', 'find',
  'define', 'compare', 'summarize', 'translate', 'and', 'or', 'but', 'if', 'so', 'also', 'then', 'hi', 'hello', 'hey', 'thanks', 'thank', 'ok', 'okay',
  'yes', 'in', 'on', 'at', 'for', 'of', 'with', 'about', 'as', 'by', 'any', 'some', 'all', 'each', 'every', 'there', 'here', 'user', 'assistant',
  'like', 'make', 'get', 'use', 'using', 'why', 'is', 'let', 'lets', 'need', 'want', 'know', 'could', 'quick', 'question', 'answer', 'one',
]);

function normalizeNumber(raw: string): string {
  const cleaned = raw.replace(/[,\s]/g, '');
  const n = Number(cleaned.replace(/%$/, ''));
  if (!Number.isFinite(n)) return cleaned;
  return `${n}${cleaned.endsWith('%') ? '%' : ''}`;
}

/** Units and currencies whose order in "X to Y" / "X in Y" sets the direction of a conversion. */
const UNITS = new Set([
  'usd', 'inr', 'eur', 'gbp', 'jpy', 'aed', 'dollars', 'rupees', 'euros', 'pounds', 'yen', 'celsius', 'fahrenheit', 'kelvin',
  'km', 'kilometers', 'kilometres', 'miles', 'meters', 'metres', 'feet', 'inches', 'cm', 'kg', 'kilograms', 'lbs', 'grams', 'ounces', 'liters', 'litres', 'gallons',
]);

/** Ordered "a>b" pairs: "from A to B" (any words) and "A to/into/in B" (units and currencies). */
function directions(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\bfrom\s+([A-Za-z]+)\s+(?:to|into)\s+([A-Za-z]+)/gi)) out.push(`${m[1]?.toLowerCase()}>${m[2]?.toLowerCase()}`);
  for (const m of text.matchAll(/\b([A-Za-z]+)\s+(?:to|into|in)\s+([A-Za-z]+)\b/gi)) {
    const a = m[1]?.toLowerCase() ?? '';
    const b = m[2]?.toLowerCase() ?? '';
    if (UNITS.has(a) && UNITS.has(b)) out.push(`${a}>${b}`);
  }
  return out.sort();
}

interface Facts {
  numbers: string[];
  dates: string[];
  entities: string[];
  negation: boolean;
  comparison: string[];
  directions: string[];
}

const sorted = (items: Iterable<string>) => [...items].sort();

export function extractFacts(text: string): Facts {
  const numbers: string[] = [];
  const dates = new Set<string>();
  const entities = new Set<string>();
  const comparison = new Set<string>();
  let negation = false;

  for (const m of text.matchAll(/[-+]?\d[\d,]*(?:\.\d+)?(?:\s?%)?/g)) numbers.push(normalizeNumber(m[0]));
  for (const m of text.matchAll(/["“'‘]([^"”'’]{2,60})["”'’]/g)) if (m[1]) entities.add(`"${m[1].toLowerCase().trim()}"`);
  if (/n['’]t\b/i.test(text)) negation = true;

  for (const m of text.matchAll(/[A-Za-z][A-Za-z'’.-]*/g)) {
    const word = m[0].replace(/['’.-]+$/g, '');
    // A capital at the start of a sentence (or after "user:") says nothing about names.
    const sentenceStart = /(^|[.?!:\n])\s*$/.test(text.slice(0, m.index));
    const lower = word.toLowerCase().replace(/['’]/g, '');
    if (lower in NUMBER_WORDS) numbers.push(NUMBER_WORDS[lower] ?? lower);
    if (DATE_WORDS.has(lower)) dates.add(lower);
    if (NEGATIONS.has(lower)) negation = true;
    if (COMPARISON.has(lower)) comparison.add(lower);
    const capitalized = /^[A-Z]/.test(word) && !sentenceStart && !COMMON.has(lower) && !DATE_WORDS.has(lower) && !(lower in NUMBER_WORDS);
    const acronym = /^[A-Z]{2,}$/.test(word);
    if (capitalized || acronym) entities.add(lower);
  }
  return { numbers: numbers.sort(), dates: sorted(dates), entities: sorted(entities), negation, comparison: sorted(comparison), directions: directions(text) };
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** True when the two queries ask about the same numbers, dates, entities and polarity. */
export function factsMatch(query: string, cached: string): GuardResult {
  const a = extractFacts(query);
  const b = extractFacts(cached);
  if (!same(a.numbers, b.numbers)) return { match: false, reason: 'numbers' };
  if (!same(a.dates, b.dates)) return { match: false, reason: 'dates' };
  if (a.negation !== b.negation) return { match: false, reason: 'negation' };
  if (!same(a.comparison, b.comparison)) return { match: false, reason: 'comparison' };
  if (!same(a.entities, b.entities)) return { match: false, reason: 'entities' };
  if (a.directions.length > 0 && b.directions.length > 0 && !same(a.directions, b.directions)) return { match: false, reason: 'direction' };
  return { match: true, reason: null };
}
