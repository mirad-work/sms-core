import { SmsFault } from "../interfaces/sms-outcome.interface";

/**
 * The single source of truth for Melipayamak `BaseServiceNumber` return codes.
 *
 * SIGNS ARE NOT SETTLED. The documentation page is right-to-left and renders
 * some codes as `110-` and others as `-111`; before 0.7.0 this driver carried
 * most codes with the sign opposite to the page (driver `-18` invalid number vs
 * page `18`; driver `4` bad template vs page `-4`). Until the codes are checked
 * against recorded live responses (`scripts/record-live-responses.mjs`):
 *
 * - every entry whose sign or meaning is not confirmed carries
 *   `unverified: true`;
 * - `source: "docs"` entries follow the documentation page as read;
 * - `source: "legacy-sign"` entries are the opposite-sign spelling of a
 *   documented code, kept only where that key has NO competing documented
 *   meaning, so a response is classified the same whichever sign is real;
 * - where the two readings collide on one key (`2`, `6`, `-5`, `-6`, `-7`,
 *   `-10`) the documentation reading wins and `note` records the pre-0.7.0
 *   driver reading.
 *
 * Recipient codes (16, 18, 35) are registered under both signs, so "never fall
 * back for a recipient problem" holds either way.
 *
 * After live verification: fix the sign, drop `unverified`, and delete the
 * `legacy-sign` twin of each confirmed code.
 *
 * Live record of 2026-12-14 (no-delivery probes, `--no-delivery`): `0`, `18`,
 * `-2`, `-4` and `-10` came back exactly as the page prints them, with both
 * signs represented, so the page's signs look real. Also seen:
 *
 * - `RetStatus` is `1` / `"Ok"` for `18` (invalid number) and `35` /
 *   `"InvalidData"` for the negative codes: only `Value` decides the outcome;
 * - the provider checks the recipient count (`-2`), the bodyId (`-4`) and links
 *   in the variables (`-10`) before the number (`18`);
 * - extra values are NOT rejected: three values on a one-variable pattern, to a
 *   valid number, were accepted and the SMS was delivered. So `-5` does not
 *   cover extra values; what it does cover is unverified;
 * - a rejected call (`18`) is not billed; one delivered pattern SMS cost 0.99.
 */
export interface IMelipayamakErrorEntry {
  /** Exact `Value` returned by the provider. */
  code: string;
  message: string;
  category: SmsFault;
  /** True when the sign or the meaning is not verified against a live response. */
  unverified: boolean;
  source: "docs" | "legacy-sign";
  note?: string;
}

const entry = (
  code: string,
  message: string,
  category: SmsFault,
  source: IMelipayamakErrorEntry["source"],
  unverified: boolean,
  note?: string,
): IMelipayamakErrorEntry => ({
  code,
  message,
  category,
  unverified,
  source,
  ...(note ? { note } : {}),
});

const ENTRIES: IMelipayamakErrorEntry[] = [
  // Docs and the old driver agree and there is no sign. Seen live 2026-12-14.
  entry("0", "Invalid username or password", "ACCOUNT", "docs", false),

  // --- Documentation reading (sign as printed on the page) ---
  // unverified: sign (page prints -1; old driver used 1)
  entry(
    "-1",
    "Access to this web service is disabled",
    "ACCOUNT",
    "docs",
    true,
  ),
  // Verified live 2026-12-14 (two recipients in one request).
  entry(
    "-2",
    "Only one mobile number is allowed per request",
    "PROVIDER",
    "docs",
    false,
  ),
  // unverified: sign (page -3; old driver 3)
  entry(
    "-3",
    "Sender line is not defined in the system",
    "ACCOUNT",
    "docs",
    true,
  ),
  // Verified live 2026-12-14 (unknown bodyId).
  entry("-4", "Invalid or unapproved pattern bodyId", "PATTERN", "docs", false),
  // unverified: sign AND meaning. Collision: old driver read -5 as "insufficient credit".
  entry(
    "-5",
    "Pattern variables do not match the approved pattern",
    "PATTERN",
    "docs",
    true,
    "pre-0.7.0 driver meaning for -5: insufficient credit",
  ),
  // unverified: sign AND meaning. Collision: old driver read -6 as "system is being updated".
  entry(
    "-6",
    "Internal error, contact support",
    "PROVIDER",
    "docs",
    true,
    "pre-0.7.0 driver meaning for -6: system is being updated",
  ),
  // unverified: sign AND meaning. Collision: old driver read -7 as "message contains filtered words".
  entry(
    "-7",
    "Sender number error, contact support",
    "PROVIDER",
    "docs",
    true,
    "pre-0.7.0 driver meaning for -7: message contains filtered words",
  ),
  // Verified live 2026-12-14 (a URL as the first variable). The old driver's
  // reading of -10 ("user account is not active") was wrong.
  entry(
    "-10",
    "Pattern variables contain a link",
    "PATTERN",
    "docs",
    false,
    "pre-0.7.0 driver meaning for -10: user account is not active",
  ),
  // unverified: sign AND meaning. Collision: old driver read 2 as "only one mobile number per request".
  entry(
    "2",
    "Insufficient credit",
    "CREDIT",
    "docs",
    true,
    "pre-0.7.0 driver meaning for 2: only one mobile number per request",
  ),
  // unverified: sign AND meaning. Collision: old driver read 6 as "internal error".
  entry(
    "6",
    "System is being updated",
    "PROVIDER",
    "docs",
    true,
    "pre-0.7.0 driver meaning for 6: internal error, contact support",
  ),
  // unverified: sign (page 7; old driver -7)
  entry("7", "Message contains filtered words", "PATTERN", "docs", true),
  // unverified: sign (page 10; old driver -10)
  entry("10", "User account is not active", "ACCOUNT", "docs", true),
  // unverified: sign (page 11; old driver -11)
  entry("11", "Message was not sent", "PROVIDER", "docs", true),
  // unverified: sign (page 12; old driver -12)
  entry("12", "User documents are incomplete", "ACCOUNT", "docs", true),
  // unverified: sign and meaning (new in 0.7.0)
  entry("16", "No recipient number found", "RECIPIENT", "docs", true),
  // unverified: sign and meaning (new in 0.7.0)
  entry("17", "Message text is empty", "PATTERN", "docs", true),
  // Verified live 2026-12-14 (a four-digit number), with RetStatus 1 "Ok".
  entry("18", "Invalid mobile number", "RECIPIENT", "docs", false),
  // unverified: sign and meaning (page: 19 hourly limit; old driver: -19 daily limit)
  entry("19", "Send limit reached", "PROVIDER", "docs", true),
  // unverified: sign and meaning (new in 0.7.0). The docs also say the shared
  // service line reaches numbers that blocked advertising, so confirm live.
  entry(
    "35",
    "Recipient is on the telecom blacklist",
    "RECIPIENT",
    "docs",
    true,
  ),
  // unverified: sign. The send page prints these as "108-"/"109-"/"110-", the
  // delivery page as -108/-109/-110; the old driver used 108/109/110.
  entry(
    "-108",
    "IP blocked due to failed API attempts",
    "ACCOUNT",
    "docs",
    true,
  ),
  entry(
    "-109",
    "Allowed IP must be configured for API usage",
    "ACCOUNT",
    "docs",
    true,
  ),
  entry(
    "-110",
    "ApiKey must be used instead of password",
    "ACCOUNT",
    "docs",
    true,
  ),
  // unverified: sign and meaning (new in 0.7.0)
  entry("-111", "Requesting IP is not allowed", "ACCOUNT", "docs", true),

  // --- Opposite-sign twins (no competing documented meaning on these keys) ---
  // unverified: these exist only in case the page's sign is a rendering artefact.
  entry(
    "1",
    "Access to this web service is disabled",
    "ACCOUNT",
    "legacy-sign",
    true,
  ),
  entry(
    "3",
    "Sender line is not defined in the system",
    "ACCOUNT",
    "legacy-sign",
    true,
  ),
  entry(
    "5",
    "Pattern variables do not match the approved pattern",
    "PATTERN",
    "legacy-sign",
    true,
  ),
  entry("-11", "Message was not sent", "PROVIDER", "legacy-sign", true),
  entry("-12", "User documents are incomplete", "ACCOUNT", "legacy-sign", true),
  entry("-16", "No recipient number found", "RECIPIENT", "legacy-sign", true),
  entry("-17", "Message text is empty", "PATTERN", "legacy-sign", true),
  entry("-19", "Send limit reached", "PROVIDER", "legacy-sign", true),
  entry(
    "-35",
    "Recipient is on the telecom blacklist",
    "RECIPIENT",
    "legacy-sign",
    true,
  ),
  entry(
    "108",
    "IP blocked due to failed API attempts",
    "ACCOUNT",
    "legacy-sign",
    true,
  ),
  entry(
    "109",
    "Allowed IP must be configured for API usage",
    "ACCOUNT",
    "legacy-sign",
    true,
  ),
  entry(
    "110",
    "ApiKey must be used instead of password",
    "ACCOUNT",
    "legacy-sign",
    true,
  ),
  entry("111", "Requesting IP is not allowed", "ACCOUNT", "legacy-sign", true),
];

/** Melipayamak send error table, keyed by the exact returned `Value`. */
export const MELIPAYAMAK_SEND_ERRORS: Readonly<
  Record<string, IMelipayamakErrorEntry>
> = Object.freeze(
  ENTRIES.reduce<Record<string, IMelipayamakErrorEntry>>((table, item) => {
    table[item.code] = Object.freeze(item);
    return table;
  }, {}),
);

/** Look up a returned `Value`. Undefined for a recId or an unlisted code. */
export function lookupMelipayamakSendError(
  code: string,
): IMelipayamakErrorEntry | undefined {
  return Object.prototype.hasOwnProperty.call(MELIPAYAMAK_SEND_ERRORS, code)
    ? MELIPAYAMAK_SEND_ERRORS[code]
    : undefined;
}

/** A successful send returns a numeric recId longer than 15 digits. */
export function isMelipayamakRecId(value: string): boolean {
  return /^\d{16,}$/.test(value);
}
