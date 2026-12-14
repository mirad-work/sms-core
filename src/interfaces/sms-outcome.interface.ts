import { DriverType } from "../types/driver-types";

/**
 * How certain the library is about what the provider did with a submission.
 *
 * - `ACCEPTED`: the provider confirmed it took the message.
 * - `REJECTED`: the message was definitely NOT sent (provider refusal, local
 *   validation failure, or a connection that was never established).
 * - `UNKNOWN`: the message may or may not have been sent (timeout, network
 *   failure after the request left, HTTP 5xx, unparseable response).
 *   Never resend after `UNKNOWN`: it can duplicate an SMS.
 */
export type SmsCertainty = "ACCEPTED" | "REJECTED" | "UNKNOWN";

/**
 * Why a submission was rejected. Only present with `certainty: "REJECTED"`.
 *
 * - `RECIPIENT`: the recipient's number is invalid, missing or blacklisted;
 *   another provider cannot fix that.
 * - `PATTERN`: the pattern/template or its arguments are wrong.
 * - `CREDIT`: the account has no credit.
 * - `ACCOUNT`: credentials, access, IP or account state.
 * - `OTHER`: anything else (provider internal error, limits, HTTP 4xx...).
 */
export type SmsRejectionCategory =
  | "RECIPIENT"
  | "PATTERN"
  | "CREDIT"
  | "ACCOUNT"
  | "OTHER";

/** Provider-neutral delivery status. */
export type SmsDeliveryStatus =
  | "PENDING"
  | "DELIVERED"
  | "UNDELIVERED"
  | "BLOCKED"
  | "UNKNOWN";

/** Result of a delivery-status lookup. Lookups never throw for provider errors. */
export interface ISmsStatusResult {
  /** The provider message id that was looked up. */
  messageId: string;
  /** Normalised status. `UNKNOWN` when unsupported, unmapped or the lookup failed. */
  status: SmsDeliveryStatus;
  /** False when the driver has no status lookup (see capabilities.status). */
  supported: boolean;
  /** Raw provider status code, as a string. */
  providerCode?: string;
  /** Raw provider status text, when the provider returns one. */
  providerStatusText?: string;
  /** True when the code→status mapping has not been verified against live responses. */
  unverified?: boolean;
  /** Set when the lookup itself failed (transport, HTTP, provider error). */
  error?: string;
  errorCode?: string;
  /** Raw provider response. May contain the recipient number: do not log it. */
  data?: unknown;
  /** Driver that answered (set by SmsService). */
  driver?: DriverType;
}

/** One named Kavenegar-style token slot. */
export interface ISmsTokenSlot {
  /** Parameter name sent to the provider (e.g. `token10`). */
  name: string;
  /** Zero-based position used when tokens are given as an array. */
  position: number;
  required: boolean;
  /** Maximum number of whitespace characters allowed in the value. */
  maxSpaces: number;
}

/** Data describing which pattern arguments a driver accepts. */
export interface ISmsTokenRules {
  /**
   * - `positional`: ordered arguments (Melipayamak).
   * - `slots`: a fixed set of named slots (Kavenegar).
   * - `named`: free parameter names defined by the template (SMS.ir, IPPanel).
   */
  style: "positional" | "slots" | "named";
  /** The recommended `tokens` form for this driver. */
  preferredForm: "array" | "object";
  /** Maximum number of arguments, when the provider limits it. */
  maxTokens?: number;
  /** Maximum length of one value, when the provider limits it. */
  maxLength?: number;
  /** Wire separator between values; values must not contain it. */
  separator?: string;
  /** Substrings a value must not contain. */
  forbiddenSubstrings: string[];
  /** Empty or missing values are never allowed. */
  allowEmpty: false;
  /** Fixed slots, for `style: "slots"`. */
  slots?: ISmsTokenSlot[];
  /** Human-readable notes about legacy/deprecated forms. */
  notes?: string[];
}

/** Static, credential-free description of what a driver can do. */
export interface ISmsDriverCapabilities {
  driver: DriverType;
  /** Pattern/template sends through `verify()`. */
  pattern: boolean;
  /** Free-text sends. Not implemented by any driver yet. */
  text: boolean;
  /** `getStatus(messageId)` is implemented. */
  status: boolean;
  /** `getStatuses()` uses one provider call per batch instead of one per id. */
  batchStatus: boolean;
  /** Maximum ids per provider status call, when `batchStatus` is true. */
  maxStatusBatch?: number;
  /** False while the status code mapping is unverified against live responses. */
  statusMappingVerified: boolean;
  /** The provider can be asked about a send by a caller-chosen reference. */
  clientReference: boolean;
  /** A credit-balance lookup is implemented. */
  creditBalance: boolean;
  tokens: ISmsTokenRules;
}
