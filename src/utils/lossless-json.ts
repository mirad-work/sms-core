/**
 * JSON.parse that does not corrupt long integers.
 *
 * Provider message ids (a Melipayamak recId, a Kavenegar messageid) can be
 * JSON numbers beyond Number.MAX_SAFE_INTEGER, which JSON.parse rounds. Every
 * integer literal of 16 or more digits is therefore returned as a string with
 * its exact digits. Shorter integers, decimals and exponents stay numbers.
 *
 * Node 18 has no reviver source access, so the literals are quoted in the
 * source text before parsing. Invalid JSON still throws a SyntaxError.
 */
const QUOTE = String.fromCharCode(34);

export function parseJsonLossless(text: string): unknown {
  let out = "";
  let i = 0;
  const length = text.length;

  while (i < length) {
    const char = text[i];

    if (char === QUOTE) {
      // Copy a string literal untouched, honouring escapes.
      let end = i + 1;
      while (end < length && text[end] !== QUOTE) {
        end += text[end] === "\\" ? 2 : 1;
      }
      out += text.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    if (char === "-" || (char >= "0" && char <= "9")) {
      let end = i + 1;
      while (end < length && /[0-9.eE+-]/.test(text[end])) end++;
      const literal = text.slice(i, end);
      out += /^-?\d{16,}$/.test(literal) ? `"${literal}"` : literal;
      i = end;
      continue;
    }

    out += char;
    i++;
  }

  return JSON.parse(out);
}
