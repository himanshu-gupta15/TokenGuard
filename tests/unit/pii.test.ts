import { describe, expect, it } from 'vitest';
import { luhnCheckDigit, luhnValid, verhoeffCheckDigit, verhoeffValid } from '../../src/pii/checksums.js';
import { aadhaar, card, mulberry32 } from '../helpers/pii.js';
import { detectPii, looksLikeTimestamp, PII_TYPES, type PiiType } from '../../src/pii/detectors.js';
import { piiTypesFor, redactChatRequest, restoreCompletion } from '../../src/pii/chat.js';
import { PiiSession } from '../../src/pii/session.js';
import { ChunkRestorer, holdFrom, StreamRestorer } from '../../src/pii/streamRestorer.js';
import type { ChatChunk, ChatCompletion } from '../../src/providers/types.js';
import { parseChatRequest } from '../../src/validation/chatRequest.js';

const ALL = new Set<PiiType>(PII_TYPES);
const found = (text: string, types: ReadonlySet<PiiType> = ALL) => detectPii(text, types).map((m) => [m.type, m.value]);

describe('checksums', () => {
  it('Verhoeff: known vectors and single-digit errors are caught', () => {
    expect(verhoeffValid('2363')).toBe(true);
    expect(verhoeffCheckDigit('236')).toBe(3);
    expect(verhoeffValid('2364')).toBe(false);
    const valid = aadhaar('23412341234');
    expect(verhoeffValid(valid)).toBe(true);
    for (let i = 0; i < valid.length; i++) {
      const digit = Number(valid[i]);
      const typo = `${valid.slice(0, i)}${(digit + 1) % 10}${valid.slice(i + 1)}`;
      expect(verhoeffValid(typo), typo).toBe(false);
    }
    // Adjacent transposition is caught too (Luhn would miss some of these).
    expect(verhoeffValid(`${valid[1]}${valid[0]}${valid.slice(2)}`)).toBe(valid[0] === valid[1]);
  });

  it('Luhn: known vectors', () => {
    expect(luhnValid('79927398713')).toBe(true);
    expect(luhnValid('79927398710')).toBe(false);
    expect(luhnValid('4111111111111111')).toBe(true);
    expect(luhnCheckDigit('411111111111111')).toBe(1);
    expect(luhnValid('12a4')).toBe(false);
  });
});

describe('detectors: real PII is found', () => {
  const a = aadhaar('23456789012');
  it('Aadhaar: contiguous, spaced and hyphenated 4-4-4 groups, first digit 2-9, Verhoeff', () => {
    expect(found(`My Aadhaar is ${a}.`)).toEqual([['AADHAAR', a]]);
    const spaced = `${a.slice(0, 4)} ${a.slice(4, 8)} ${a.slice(8)}`;
    const hyphen = spaced.replace(/ /g, '-');
    expect(found(`aadhaar: ${spaced}`)).toEqual([['AADHAAR', spaced]]);
    expect(found(`UID ${hyphen}, thanks`)).toEqual([['AADHAAR', hyphen]]);
    // Same digits, wrong check digit / first digit 0 or 1 / mixed separators: not Aadhaar.
    const bad = `${a.slice(0, 11)}${(Number(a[11]) + 1) % 10}`;
    expect(found(`Aadhaar ${bad}`, new Set(['AADHAAR']))).toEqual([]);
    const lead1 = aadhaar('13456789012');
    expect(found(`Aadhaar ${lead1}`, new Set(['AADHAAR']))).toEqual([]);
    expect(found(`Aadhaar ${a.slice(0, 4)} ${a.slice(4, 8)}-${a.slice(8)}`, new Set(['AADHAAR']))).toEqual([]);
  });

  it('PAN: holder-type 4th character, whole word, upper case', () => {
    expect(found('PAN: ABCPE1234F')).toEqual([['PAN', 'ABCPE1234F']]);
    for (const holder of 'PCHFATBLJG') expect(found(`pan ABC${holder}E1234F`)).toEqual([['PAN', `ABC${holder}E1234F`]]);
    expect(found('ABCXE1234F')).toEqual([]); // X is not a holder type
    expect(found('XABCPE1234F')).toEqual([]); // part of a longer token
    expect(found('ABCPE1234FG')).toEqual([]);
  });

  it('Indian phone: +91 / 91 / 0 prefixes, spaces and hyphens, 10 digits starting 6-9', () => {
    for (const phone of ['9876543210', '+91 98765 43210', '+91-9876543210', '919876543210', '09876543210', '98765-43210', '987 654 3210', '+919876543210', '6123456789', '0091 98765 43210']) {
      expect(found(`Call me on ${phone} today`), phone).toEqual([['PHONE', phone]]);
    }
    expect(found('Call 5876543210')).toEqual([]); // starts with 5
    expect(found('Call 98765432101')).toEqual([]); // 11 digits, no valid prefix
    expect(found('Call 9 8 7 6 5 4 3 2 1 0')).toEqual([]); // single-digit groups
  });

  it('email: common shapes, normalized key is lower case', () => {
    for (const email of ['priya.sharma@example.com', 'a@b.io', 'first+tag@mail.co.in', 'UPPER_case-1@Sub.Domain.ORG']) {
      expect(found(`write to ${email}, please`), email).toEqual([['EMAIL', email]]);
    }
    expect(detectPii('X@Example.COM', ALL)[0]?.key).toBe('x@example.com');
    expect(found('not an email: a..b@example.com')).toEqual([]);
    expect(found('user@localhost')).toEqual([]);
    expect(found('version@2x.png is an asset name')).toEqual([['EMAIL', 'version@2x.png']]); // shape is an email: accepted trade-off
  });

  it('cards: 13-19 digits, Luhn, known prefixes, 4-4-4-4 / Amex 4-6-5 grouping', () => {
    const visa = card('411111111111111');
    const amex = card('37828224631000');
    const rupay = card('608000000000000');
    expect(found(`card ${visa}`)).toEqual([['CARD', visa]]);
    const grouped = visa.replace(/(\d{4})(?=\d)/g, '$1 ');
    expect(found(`card ${grouped}`)).toEqual([['CARD', grouped]]);
    expect(found(`card ${grouped.replace(/ /g, '-')}`)).toEqual([['CARD', grouped.replace(/ /g, '-')]]);
    const amexGrouped = `${amex.slice(0, 4)} ${amex.slice(4, 10)} ${amex.slice(10)}`;
    expect(found(`amex ${amexGrouped}`)).toEqual([['CARD', amexGrouped]]);
    expect(found(`RuPay ${rupay}`)).toEqual([['CARD', rupay]]);
    expect(found(`card ${visa.slice(0, 15)}${(Number(visa[15]) + 1) % 10}`)).toEqual([]); // Luhn fails
    expect(found(`card ${card('911111111111111')}`)).toEqual([]); // no card network starts with 9
    expect(found(`card ${visa.slice(0, 3)} ${visa.slice(3)}`)).toEqual([]); // odd grouping
  });

  it('several types in one text, in order, without overlaps', () => {
    const text = `Name: Ravi, email ravi@example.in, phone +91 91234 56789, PAN ABCPR1234K, Aadhaar ${a}.`;
    expect(found(text).map(([t]) => t)).toEqual(['EMAIL', 'PHONE', 'PAN', 'AADHAAR']);
  });

  it('only the enabled detectors run', () => {
    expect(found('ravi@example.in 9876543210', new Set(['PHONE']))).toEqual([['PHONE', '9876543210']]);
    expect(found('ravi@example.in', new Set())).toEqual([]);
  });
});

describe('detectors: realistic non-PII numbers are left alone', () => {
  const a = aadhaar('23456789012');
  const visa = card('411111111111111');
  it.each([
    ['order id', `Your order #${visa} has shipped`],
    ['order no', `Order No: 9876543210 is out for delivery`],
    ['invoice', `Invoice INV-9876543210 is due`],
    ['transaction', `Transaction ID ${a} was refunded`],
    ['tracking', `Tracking number: ${visa}`],
    ['PNR', 'PNR 8765432109 confirmed'],
    ['timestamp ms', 'created_at=1733580000123'],
    ['epoch s', 'expires 1733580000'],
    ['compact timestamp 12', 'log 202412071530 rotated'],
    ['compact timestamp 14', 'batch 20241207153045 done'],
    ['ISO date', 'Meeting on 2024-12-07 at 15:30'],
    ['phone-like in URL', 'See https://example.com/products/9876543210?ref=abc'],
    ['www URL', 'www.shop.in/item/9876543210'],
    ['code block', `Run:\n\`\`\`\nconst id = 9876543210;\nconst big = ${visa};\n\`\`\`\nthen check.`],
    ['inline code', 'Set `MAX_ID=9876543210` in the config'],
    ['price', 'It costs ₹9,876,543,210.50 in total'],
    ['decimal', 'pi is roughly 3.9876543210'],
    ['version', 'Upgrade to v9.876.543.210'],
    ['IP-like', 'server 98.76.54.32 responded'],
    ['short numbers', 'I have 3 cats and 98765 points'],
    ['hex', 'commit 9876543210abcdef'],
    ['UUID digits', 'id 98765432-1012-3456-7890-123456789012'],
    ['SQL id', "SELECT * FROM t WHERE id = '9876543210'"],
  ])('%s', (_name, text) => {
    expect(found(text)).toEqual([]);
  });

  it('a type word nearby beats an id keyword ("Aadhaar ID: ...", "card no ...")', () => {
    expect(found(`Aadhaar ID: ${a}`)).toEqual([['AADHAAR', a]]);
    expect(found(`credit card no ${visa}`)).toEqual([['CARD', visa]]);
    expect(found('mobile no. 9876543210')).toEqual([['PHONE', '9876543210']]);
  });

  it('timestamps', () => {
    expect(looksLikeTimestamp('202412071530')).toBe(true);
    expect(looksLikeTimestamp('20241207153045')).toBe(true);
    expect(looksLikeTimestamp('1733580000')).toBe(true);
    expect(looksLikeTimestamp('202413071530')).toBe(false); // month 13
    expect(looksLikeTimestamp('9876543210')).toBe(false);
  });
});

describe('detector performance', () => {
  it('adversarial inputs stay linear (no catastrophic backtracking)', () => {
    const inputs = [
      `${'a'.repeat(100_000)}@${'a'.repeat(100_000)}`,
      `${'a.'.repeat(50_000)}@x`,
      '9 '.repeat(100_000),
      '4'.repeat(200_000),
      '[[PII_'.repeat(30_000),
      `${'x@y.co '.repeat(20_000)}`,
    ];
    const started = performance.now();
    for (const text of inputs) detectPii(text, ALL);
    expect(performance.now() - started).toBeLessThan(3000);
    const s = new PiiSession(ALL);
    const restoreStarted = performance.now();
    s.redact('a@b.co');
    s.restore('[[PII_EMAIL_'.repeat(50_000));
    new StreamRestorer(s).push('[['.repeat(100_000));
    expect(performance.now() - restoreStarted).toBeLessThan(2000);
  });
});

describe('PII session', () => {
  it('the same value gets the same placeholder everywhere, even written differently', () => {
    const s = new PiiSession(ALL);
    expect(s.redact('Call 9876543210 or mail ravi@example.in')).toBe('Call [[PII_PHONE_1]] or mail [[PII_EMAIL_1]]');
    expect(s.redact('Again: +91 98765 43210, RAVI@example.in, and asha@example.in')).toBe(
      'Again: [[PII_PHONE_1]], [[PII_EMAIL_1]], and [[PII_EMAIL_2]]',
    );
    expect(s.counts).toEqual({ PHONE: 2, EMAIL: 3 });
    expect(s.countsForUsage()).toEqual({ phone: 2, email: 3 });
  });

  it('restores the original text of the first occurrence; unknown placeholders stay', () => {
    const s = new PiiSession(ALL);
    s.redact('mail Ravi@Example.in');
    expect(s.restore('Sent to [[PII_EMAIL_1]] and [[PII_EMAIL_9]] and [[PII_PHONE_1]].')).toBe('Sent to Ravi@Example.in and [[PII_EMAIL_9]] and [[PII_PHONE_1]].');
  });

  it.each([
    '[[PII_EMAIL_1]]',
    '[[pii_email_1]]',
    '[[ PII_EMAIL_1 ]]',
    '[PII_EMAIL_1]',
    'PII_EMAIL_1',
    'PII-EMAIL-1',
    'PII EMAIL 1',
    '[[PII_EMAIL_1]',
    '[[PIIEMAIL1]]',
  ])('tolerant restore: %s', (variant) => {
    const s = new PiiSession(ALL);
    s.redact('ravi@example.in');
    expect(s.restore(`to ${variant}, ok`)).toBe('to ravi@example.in, ok');
  });

  it('does not restore look-alikes: other numbers, glued words', () => {
    const s = new PiiSession(ALL);
    s.redact('ravi@example.in');
    expect(s.restore('[[PII_EMAIL_10]] xPII_EMAIL_1 PII_EMAIL_1x')).toBe('[[PII_EMAIL_10]] xPII_EMAIL_1 PII_EMAIL_1x');
  });

  it('a client cannot plant a placeholder to alias a value', () => {
    const s = new PiiSession(ALL);
    s.reserve(['my note says [[PII_EMAIL_1]] and [[PII_EMAIL_3]]']);
    expect(s.redact('real: ravi@example.in')).toBe('real: [[PII_EMAIL_4]]');
    expect(s.restore('[[PII_EMAIL_1]] / [[PII_EMAIL_4]]')).toBe('[[PII_EMAIL_1]] / ravi@example.in');
  });

  it('per-tenant settings pick the detectors', () => {
    const base = { defaultEnabled: true, defaultDetectors: [...PII_TYPES] };
    expect(piiTypesFor({ ...base, tenantEnabled: null, tenantDetectors: [] })).toEqual(ALL);
    expect(piiTypesFor({ ...base, tenantEnabled: false, tenantDetectors: [] }).size).toBe(0);
    expect([...piiTypesFor({ ...base, tenantEnabled: null, tenantDetectors: ['email', 'PAN', 'bogus'] })]).toEqual(['EMAIL', 'PAN']);
    expect(piiTypesFor({ ...base, defaultEnabled: false, tenantEnabled: true, tenantDetectors: [] })).toEqual(ALL);
  });
});

describe('chat request redaction and completion restore', () => {
  it('redacts every message, earlier turns, tool-call arguments, tool results and user', () => {
    const s = new PiiSession(ALL);
    const request = parseChatRequest({
      model: 'm',
      user: 'ravi@example.in',
      messages: [
        { role: 'system', content: 'Support agent. Escalations: boss@example.in' },
        { role: 'user', content: [{ type: 'text', text: 'I am ravi@example.in, phone 9876543210' }] },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"phone":"9876543210"}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'Customer ravi@example.in, PAN ABCPE1234F' },
        { role: 'user', content: 'Thanks' },
      ],
    });
    const redacted = redactChatRequest(request, s);
    const text = JSON.stringify(redacted);
    for (const value of ['ravi@example.in', 'boss@example.in', '9876543210', 'ABCPE1234F']) expect(text).not.toContain(value);
    expect(redacted.user).toBe('[[PII_EMAIL_2]]');
    expect(JSON.stringify(redacted.messages[2])).toContain('{\\"phone\\":\\"[[PII_PHONE_1]]\\"}');
    expect(JSON.stringify(request)).toContain('ravi@example.in'); // the original is untouched
  });

  it('restores content, refusal and tool-call arguments in a completion', () => {
    const s = new PiiSession(ALL);
    s.redact('ravi@example.in 9876543210');
    const body: ChatCompletion = {
      id: 'x',
      created: 1,
      model: 'm',
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: { role: 'assistant', content: 'Emailing [[pii_email_1]]', refusal: 'no PII_PHONE_1', tool_calls: [{ id: 't', type: 'function', function: { name: 'send', arguments: '{"to":"[[PII_EMAIL_1]]"}' } }] },
        },
      ],
    };
    const restored = restoreCompletion(body, s);
    expect(restored.choices[0]?.message).toMatchObject({ content: 'Emailing ravi@example.in', refusal: 'no 9876543210' });
    expect(JSON.stringify(restored.choices[0]?.message.tool_calls)).toContain('{\\"to\\":\\"ravi@example.in\\"}');
    expect(body.choices[0]?.message.content).toBe('Emailing [[pii_email_1]]');
  });
});

describe('streaming restore', () => {
  const session = () => {
    const s = new PiiSession(ALL);
    s.redact(`ravi@example.in, 9876543210, ABCPE1234F, asha@example.in, ${aadhaar('23456789012')}`);
    return s;
  };

  it('holds back only what could still be a placeholder', () => {
    expect(holdFrom('Hello [[PII_EM')).toBe(6);
    expect(holdFrom('Hello [')).toBe(6);
    expect(holdFrom('Hello PII_EMAIL_1')).toBe(6);
    expect(holdFrom('Hello [[PII_EMAIL_1]]')).toBe(21); // complete: nothing held
    expect(holdFrom('Hello [1]')).toBe(9);
    expect(holdFrom('Hello p')).toBe(6);
    expect(holdFrom('Help')).toBe(4); // "p" inside a word
    expect(holdFrom('array[i')).toBe(7);
  });

  it('[[PII_EM + AIL_1]] split across chunks is restored', () => {
    const r = new StreamRestorer(session());
    expect(r.push('Mail [[PII_EM')).toBe('Mail ');
    expect(r.push('AIL_1]] now')).toBe('ravi@example.in now');
    expect(r.flush()).toBe('');
  });

  it('a held prefix that turns out not to be a placeholder is released unchanged', () => {
    const r = new StreamRestorer(session());
    expect(r.push('see [')).toBe('see ');
    expect(r.push('1] and P')).toBe('[1] and ');
    expect(r.push('ython')).toBe('Python');
    expect(r.push(' [[PII_EMAIL_7]]')).toBe(' [[PII_EMAIL_7]]');
    expect(r.push(' tail [[PII')).toBe(' tail ');
    expect(r.flush()).toBe('[[PII');
  });

  it('random chunk splits (500 seeds) always give exactly the fully restored text', () => {
    const s = session();
    const texts = [
      'Contact [[PII_EMAIL_1]] or [[PII_PHONE_1]]. PAN: [[PII_PAN_1]]; also [[pii_email_2]] and PII_AADHAAR_1.',
      '[[PII_EMAIL_1]][[PII_EMAIL_2]][[ PII_PHONE_1 ]] [PII-PAN-1] PII EMAIL 2 end',
      'Unknown [[PII_CARD_3]] stays, array[1] stays, Pizza stays, [[PII_EMAIL_1',
      'No placeholders at all, just [brackets] and Pii-adjacent words like Pied Piper.',
    ];
    for (let seed = 1; seed <= 500; seed++) {
      const random = mulberry32(seed);
      for (const text of texts) {
        const r = new StreamRestorer(s);
        let out = '';
        let i = 0;
        while (i < text.length) {
          const size = 1 + Math.floor(random() * 8);
          out += r.push(text.slice(i, i + size));
          i += size;
        }
        out += r.flush();
        expect(out, `seed ${seed}`).toBe(s.restore(text));
      }
    }
  });

  it('chunk restorer: content split across chunks, held text released with finish_reason', () => {
    const r = new ChunkRestorer(session());
    const chunk = (content: string | null, finish: string | null = null): ChatChunk => ({ id: 'c', model: 'm', choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason: finish }] });
    const out = [chunk('Hi [[PII_'), chunk('EMAIL_1'), chunk(']], bye PII_PHO'), chunk('NE_1', 'stop')].map((c) => r.transform(c));
    expect(out.map((c) => c.choices[0]?.delta?.content ?? '').join('')).toBe('Hi ravi@example.in, bye 9876543210');
    expect(out.at(-1)?.choices[0]?.finish_reason).toBe('stop');
  });

  it('chunk restorer: tool-call arguments per tool index, and flush() when the stream ends without a finish', () => {
    const r = new ChunkRestorer(session());
    const tool = (index: number, args: string): ChatChunk => ({ choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: args } }] }, finish_reason: null }] });
    const parts = [tool(0, '{"to":"[[PII_EM'), tool(1, '{"pan":"[[PII_'), tool(0, 'AIL_1]]"}'), tool(1, 'PAN_1')].map((c) => r.transform(c));
    const flushed = r.flush({ id: 'c' });
    const args = (index: number) =>
      [...parts, ...(flushed ? [flushed] : [])]
        .flatMap((c) => c.choices[0]?.delta?.tool_calls ?? [])
        .filter((t) => t.index === index)
        .map((t) => t.function?.arguments ?? '')
        .join('');
    expect(args(0)).toBe('{"to":"ravi@example.in"}');
    expect(args(1)).toBe('{"pan":"ABCPE1234F');
    expect(r.flush({ id: 'c' })).toBeNull();
  });
});
