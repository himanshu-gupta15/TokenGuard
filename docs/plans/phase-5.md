# Phase 5 – PII redaction & restoration

## Flow (POST /v1/chat/completions, /v1/embeddings)

validate → **redact** (per-request `PiiSession`) → cache lookup on the *redacted* request →
provider gets only placeholders → **restore** real values in the response (JSON, stream, or a
cached answer) → usage event `pii_counts` (counts by type, never values).

The mapping lives only in the request's memory: never logged, cached, or sent to ClickHouse.

## Detectors (`src/pii/detectors.ts`): regex finds candidates, validation decides

| Type | Candidate | Validation |
| --- | --- | --- |
| `AADHAAR` | 12 digits, optional 4-4-4 groups (same separator), first digit 2–9 | Verhoeff checksum |
| `PAN` | `[A-Z]{3}[PCHFATBLJG][A-Z][0-9]{4}[A-Z]` as a whole word | 4th char = holder type |
| `PHONE` | optional `+91` / `91` / `0`, 10 digits starting 6–9, spaces/hyphens | digit count, prefix |
| `EMAIL` | standard local@domain.tld | TLD letters, no `..` |
| `CARD` | 13–19 digits, optional space/hyphen groups | Luhn + known card prefix (Visa, Mastercard, Amex, RuPay, Discover, Diners, JCB, Maestro) |

False-positive defenses (all digit detectors):
- not inside URLs, fenced code blocks or inline code;
- not part of a longer digit/letter run;
- not right after an id keyword (`order`, `invoice`, `txn`, `ref`, `tracking`, `awb`, `pnr`,
  `booking`, `ticket`, `sku`, `serial`, `#`, ...);
- not a compact timestamp (`YYYYMMDDhhmm[ss]`, epoch seconds/ms).

Overlaps: email > card > aadhaar > PAN > phone, then the longest match.

## Placeholders

`[[PII_EMAIL_1]]`. Same value (normalized: lower-case email, last 10 phone digits, digits for
numbers, upper-case PAN) → same placeholder everywhere in the request, including earlier turns,
tool-call arguments, tool results and `user`. Numbering starts after any placeholder-like text
already in the request (a user cannot pre-plant `[[PII_EMAIL_1]]` to alias a value).

## Restore

- Tolerant: `[[pii_email_1]]`, `[[ PII_EMAIL_1 ]]`, `PII_EMAIL_1`, `[PII-EMAIL-1]`, `PII EMAIL 1`.
  Unknown placeholders stay as they are.
- JSON: message content, refusal, tool-call arguments.
- Stream: per choice and per field (content, refusal, each tool call's arguments) a
  `StreamRestorer` holds back the tail that could still be a placeholder prefix, releases it when
  it completes or clearly is not one, and flushes on finish_reason, end of stream, or error.
- Cache hit: the stored (redacted) answer is restored with this request's mapping.

## Configuration

- Env: `PII_ENABLED` (default true), `PII_DETECTORS` (default all).
- Per tenant (nullable = env default): `pii_enabled`, `pii_detectors` via
  `PATCH /admin/tenants/:id`; carried in the cached key entry.
- `DEBUG_LOG_PROMPTS=true` logs the *redacted* messages at debug level.
- Answers in which the detectors still find PII are not cached (self-review: the cache is
  shared by all users of a tenant).

## Tests

Unit: Verhoeff / Luhn vectors; each detector positive cases (formats, separators, prefixes) and
realistic negatives (order ids, timestamps, invoice numbers, phone-like numbers in URLs, code
blocks, version strings, prices, Luhn-valid numbers with id keywords); placeholder consistency;
tolerant restore; stream restore with random chunk splits (property test, many seeds).
Integration (mock provider echoes): provider never sees raw values (content, tool args, tool
results, earlier turns); response restored (JSON, stream, tool calls); cache stores redacted
text and restores per request; per-tenant switches; pii_counts in usage events; mapping never in
logs. PII precision/recall eval set (`bench/pii-eval.json`) checked in a test.
