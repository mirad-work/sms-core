/**
 * Phone-number redaction helpers. Recipient numbers are personal data and must
 * never reach logs or error messages in full.
 */

const PHONE_LIKE_KEYS = new Set([
  "to",
  "mobile",
  "mobiles",
  "phone",
  "phonenumber",
  "recipient",
  "recipients",
  "receptor",
  "msisdn",
]);

// International (+/00 prefixed) numbers and Iranian mobile numbers in their
// 09..., 9..., 989... forms. Deliberately narrow so provider message ids and
// timestamps are left alone.
const PHONE_PATTERN =
  /(?<![\d.])(?:\+\d{10,14}|00\d{10,13}|(?:98|0)?9\d{9})(?!\d)/g;

/**
 * Mask a phone number, keeping the first four and last four characters:
 * `09121234567` → `0912***4567`.
 */
export function maskPhone(phone: unknown): string {
  if (phone === undefined || phone === null) return "***";
  const compact = String(phone).replace(/[\s\-()]/g, "");
  if (compact.length < 9) return "***";
  return `${compact.slice(0, 4)}***${compact.slice(-4)}`;
}

/** Mask every phone number found inside free text (e.g. a provider error message). */
export function redactPhones(text: string): string {
  return text.replace(PHONE_PATTERN, (match) => maskPhone(match));
}

/**
 * Deep-copy log data with phone numbers masked: values under phone-like keys
 * are always masked, other strings are scanned for phone numbers.
 */
export function redactLogData(value: unknown, key?: string): unknown {
  const phoneKey = key !== undefined && PHONE_LIKE_KEYS.has(key.toLowerCase());

  if (typeof value === "string") {
    return phoneKey ? maskPhone(value) : redactPhones(value);
  }

  if (typeof value === "number" || typeof value === "bigint") {
    return phoneKey ? maskPhone(value) : value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactLogData(item, key));
  }

  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    Object.entries(value as Record<string, unknown>).forEach(
      ([childKey, child]) => {
        result[childKey] = redactLogData(child, childKey);
      },
    );
    return result;
  }

  return value;
}

// Keys whose values are message text or pattern arguments.
const CONTENT_KEYS = new Set([
  "text",
  "body",
  "content",
  "messagetext",
  "processedcontent",
  "tokens",
  "parameters",
  "variable",
  "attributes",
]);

/**
 * Redacted copy of a provider response body for the opt-in debug hook: phone
 * numbers are masked and message text is removed. Kavenegar echoes the SMS
 * text as `message` inside each entry, so `message` is removed wherever it
 * sits next to a recipient or message id.
 */
export function redactProviderPayload(value: unknown): unknown {
  const walk = (input: unknown, key?: string): unknown => {
    if (key !== undefined && CONTENT_KEYS.has(key.toLowerCase())) {
      return "[redacted]";
    }
    if (Array.isArray(input)) {
      return input.map((item) => walk(item, key));
    }
    if (input && typeof input === "object") {
      const record = input as Record<string, unknown>;
      const isMessageRecord =
        "receptor" in record || "messageid" in record || "mobile" in record;
      const result: Record<string, unknown> = {};
      Object.entries(record).forEach(([childKey, child]) => {
        result[childKey] =
          isMessageRecord && childKey.toLowerCase() === "message"
            ? "[redacted]"
            : walk(child, childKey);
      });
      return result;
    }
    return redactLogData(input, key);
  };

  return walk(value);
}
