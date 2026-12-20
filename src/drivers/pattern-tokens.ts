import { MessageValidationException } from "../exceptions/sms-exceptions";
import { DriverType } from "../types/driver-types";
import { SMS_DRIVER_CAPABILITIES } from "./capabilities";

type Tokens = Record<string, unknown> | readonly unknown[];

const POSITIONAL_KEYS = [
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];

const fail = (message: string, code: string): never => {
  throw new MessageValidationException(message, code, "PATTERN");
};

/**
 * Convert one pattern argument to its wire string. Fails fast on a missing or
 * empty value instead of silently dropping it (which shifts later arguments).
 */
function tokenValue(value: unknown, label: string): string {
  if (value === undefined || value === null) {
    return fail(`Pattern argument ${label} is missing`, "MISSING_TOKEN_VALUE");
  }

  if (typeof value === "number" || typeof value === "bigint") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      return fail(
        `Pattern argument ${label} is not a finite number`,
        "INVALID_TOKEN_VALUE",
      );
    }
    return String(value);
  }

  if (typeof value !== "string") {
    return fail(
      `Pattern argument ${label} must be a string or a number`,
      "INVALID_TOKEN_VALUE",
    );
  }

  if (value.trim() === "") {
    return fail(`Pattern argument ${label} is empty`, "EMPTY_TOKEN_VALUE");
  }

  return value;
}

function requireTokens(tokens: Tokens | undefined): Tokens {
  if (!tokens || typeof tokens !== "object") {
    return fail("Tokens are required for verify operation", "MISSING_TOKENS");
  }

  const count = Array.isArray(tokens)
    ? tokens.length
    : Object.keys(tokens).length;
  if (count === 0) {
    return fail("At least one pattern argument is required", "MISSING_TOKENS");
  }

  return tokens;
}

/**
 * Melipayamak: exact positional arguments, joined by `;` on the wire.
 *
 * - Array: the canonical form; position N is pattern variable `{N}`.
 * - Object (deprecated): accepted only when it is unambiguous, i.e. its keys are
 *   exactly `one`, `two`, ... with no gaps, or it has a single key. Anything
 *   else used to fall back to object key order and is now rejected.
 */
export function buildMelipayamakArgs(tokens: Tokens | undefined): string[] {
  const input = requireTokens(tokens);
  const separator = SMS_DRIVER_CAPABILITIES.melipayamak.tokens.separator!;
  let values: unknown[];

  if (Array.isArray(input)) {
    values = Array.from({ length: input.length }, (_, index) => input[index]);
  } else {
    const record = input as Record<string, unknown>;
    const keys = Object.keys(record);
    const positional = keys.every((key) => POSITIONAL_KEYS.includes(key));

    if (positional) {
      values = POSITIONAL_KEYS.slice(0, keys.length).map((key, index) => {
        if (!Object.prototype.hasOwnProperty.call(record, key)) {
          return fail(
            `Pattern argument ${index + 1} ('${key}') is missing; positional keys must be contiguous from 'one'`,
            "MISSING_TOKEN_VALUE",
          );
        }
        return record[key];
      });
    } else if (keys.length === 1) {
      values = [record[keys[0]]];
    } else {
      return fail(
        "Melipayamak pattern arguments are positional: pass an ordered array (object key order is ambiguous)",
        "AMBIGUOUS_TOKENS",
      );
    }
  }

  return values.map((value, index) => {
    const text = tokenValue(value, String(index + 1));
    if (text.includes(separator)) {
      return fail(
        `Pattern argument ${index + 1} contains '${separator}', which Melipayamak uses as the argument separator`,
        "INVALID_TOKEN_VALUE",
      );
    }
    return text;
  });
}

/**
 * Kavenegar: fixed slots `token`, `token2`, `token3`, `token10`, `token20`.
 *
 * - Object: slot names as keys (`code` is an alias for `token`); patterns may
 *   be sparse (e.g. `token` + `token10`). Unknown keys are rejected.
 * - Array: position 0..4 maps to token, token2, token3, token10, token20.
 *
 * `token`, `token2` and `token3` allow no whitespace; `token10` up to 5 spaces
 * and `token20` up to 8.
 */
export function buildKavenegarTokens(
  tokens: Tokens | undefined,
): Record<string, string> {
  const input = requireTokens(tokens);
  const rules = SMS_DRIVER_CAPABILITIES.kavenegar.tokens;
  const slots = rules.slots!;
  const raw: Record<string, unknown> = {};

  if (Array.isArray(input)) {
    if (input.length > slots.length) {
      return fail(
        `Kavenegar accepts at most ${slots.length} pattern arguments`,
        "TOO_MANY_TOKENS",
      );
    }
    for (let index = 0; index < input.length; index++) {
      raw[slots[index].name] = input[index];
    }
  } else {
    const record = input as Record<string, unknown>;
    Object.keys(record).forEach((key) => {
      const name = key === "code" ? "token" : key;
      if (!slots.some((slot) => slot.name === name)) {
        return fail(
          `Unknown Kavenegar token '${key}'; allowed: ${slots.map((slot) => slot.name).join(", ")}`,
          "UNKNOWN_TOKEN",
        );
      }
      if (Object.prototype.hasOwnProperty.call(raw, name)) {
        return fail(
          "Both 'token' and its alias 'code' were given",
          "AMBIGUOUS_TOKENS",
        );
      }
      raw[name] = record[key];
      return undefined;
    });
  }

  const result: Record<string, string> = {};
  slots.forEach((slot) => {
    if (!Object.prototype.hasOwnProperty.call(raw, slot.name)) {
      if (slot.required) {
        fail(`Kavenegar '${slot.name}' is required`, "MISSING_TOKEN_VALUE");
      }
      return;
    }

    const text = tokenValue(raw[slot.name], `'${slot.name}'`);
    const spaces = (text.match(/\s/g) || []).length;
    if (/[\r\n]/.test(text) || spaces > slot.maxSpaces) {
      fail(
        slot.maxSpaces === 0
          ? `Kavenegar '${slot.name}' must not contain whitespace`
          : `Kavenegar '${slot.name}' allows at most ${slot.maxSpaces} spaces and no line breaks`,
        "INVALID_TOKEN_VALUE",
      );
    }
    if (rules.maxLength !== undefined && text.length > rules.maxLength) {
      fail(
        `Kavenegar '${slot.name}' is longer than ${rules.maxLength} characters`,
        "INVALID_TOKEN_VALUE",
      );
    }
    result[slot.name] = text;
  });

  return result;
}

/**
 * Named-parameter providers (SMS.ir, IPPanel).
 *
 * - Object: parameter names exactly as defined in the provider template.
 * - Array (deprecated): mapped to the invented names given by
 *   `legacyPositionalName`, which only works for templates that use them.
 */
export function buildNamedParameters(
  tokens: Tokens | undefined,
  legacyPositionalName: (_index: number) => string,
): Array<{ name: string; value: string }> {
  const input = requireTokens(tokens);

  if (Array.isArray(input)) {
    return Array.from({ length: input.length }, (_, index) => ({
      name: legacyPositionalName(index),
      value: tokenValue(input[index], String(index + 1)),
    }));
  }

  return Object.entries(input as Record<string, unknown>).map(
    ([name, value]) => {
      if (name.trim() === "") {
        return fail(
          "Pattern parameter names must not be empty",
          "UNKNOWN_TOKEN",
        );
      }
      return { name, value: tokenValue(value, `'${name}'`) };
    },
  );
}

export const smsIrLegacyName = (index: number): string =>
  `Parameter${index + 1}`;

export const ippanelLegacyName = (index: number): string =>
  index === 0 ? "name" : `var${index + 1}`;

export const farazSmsLegacyName = (index: number): string => `var${index + 1}`;

export interface IPatternTokenValidation {
  valid: boolean;
  error?: string;
  errorCode?: string;
}

/**
 * Check pattern arguments against a driver's rules without sending anything.
 * Lets callers validate a stored event→pattern mapping from data.
 */
export function validatePatternTokens(
  driver: DriverType,
  tokens: Record<string, unknown> | readonly unknown[] | undefined,
): IPatternTokenValidation {
  try {
    switch (driver) {
      case DriverType.MELIPAYAMAK:
        buildMelipayamakArgs(tokens);
        break;
      case DriverType.KAVENEGAR:
        buildKavenegarTokens(tokens);
        break;
      case DriverType.SMSIR:
        buildNamedParameters(tokens, smsIrLegacyName);
        break;
      case DriverType.IPPANEL:
        buildNamedParameters(tokens, ippanelLegacyName);
        break;
      case DriverType.FARAZSMS:
        buildNamedParameters(tokens, farazSmsLegacyName);
        break;
      default:
        buildNamedParameters(tokens, (index) => String(index + 1));
    }
    return { valid: true };
  } catch (error) {
    if (error instanceof MessageValidationException) {
      return { valid: false, error: error.message, errorCode: error._code };
    }
    throw error;
  }
}
