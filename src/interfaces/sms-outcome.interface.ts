import { DriverType } from "../types/driver-types";

/**
 * What is known about a submission.
 *
 * - `ACCEPTED`: the provider confirmed it took the message.
 * - `REJECTED`: the provider answered and definitely refused the message.
 * - `NOT_SUBMITTED`: the library can prove the request never left (validation
 *   failed before any I/O, the call was aborted before the request was made, or
 *   the connection was never established).
 * - `UNKNOWN`: the message may or may not have been sent (timeout, connection
 *   lost or call aborted after the request left, HTTP 5xx, unparseable body,
 *   unclassified provider code). Never resend after `UNKNOWN`.
 */
export type SmsSubmissionState =
  | "ACCEPTED"
  | "REJECTED"
  | "UNKNOWN"
  | "NOT_SUBMITTED";

/**
 * Normalised cause of a `REJECTED` (or locally invalid `NOT_SUBMITTED`) send.
 *
 * - `RECIPIENT`: the number is invalid, missing or blacklisted; another
 *   provider cannot fix that.
 * - `PATTERN`: the pattern/template or its arguments are wrong.
 * - `CREDIT`: the account has no credit.
 * - `ACCOUNT`: credentials, access, IP or account state.
 * - `PROVIDER`: anything else on the provider's side.
 */
export type SmsFault =
  | "RECIPIENT"
  | "ACCOUNT"
  | "PATTERN"
  | "CREDIT"
  | "PROVIDER";

/** Provider-neutral delivery status. */
export type SmsDeliveryStatus =
  | "PENDING"
  | "DELIVERED"
  | "UNDELIVERED"
  | "BLOCKED"
  | "UNKNOWN";

/** Per-call options accepted by every network operation. */
export interface ISmsCallOptions {
  /**
   * Cancels the call. Aborting before the request is made gives
   * `NOT_SUBMITTED`; aborting a send in flight gives `UNKNOWN`.
   */
  signal?: AbortSignal;
  /** Timeout for this call in milliseconds (default: the client timeout). */
  timeout?: number;
}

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
  /** True when the code→status mapping has not been verified against live responses. */
  unverified?: boolean;
  /** When the lookup was answered (ISO 8601). */
  observedAt?: string;
  /** Set when the lookup itself failed (transport, HTTP, provider error). */
  error?: string;
  errorCode?: string;
  /** Driver that answered (set by SmsService). */
  driver?: DriverType;
}

/** Unit of a credit balance. */
export type SmsCreditUnit = "IRR" | "SMS";

/** Result of a credit-balance lookup. Never throws for provider errors. */
export interface ISmsCreditResult {
  /** False when the driver has no credit lookup (see capabilities.credit). */
  supported: boolean;
  /** Remaining credit; undefined when unsupported or the lookup failed. */
  value?: number;
  unit?: SmsCreditUnit;
  /** When the balance was observed (ISO 8601). */
  observedAt: string;
  /** True when the endpoint, field or unit is not yet verified live. */
  unverified?: boolean;
  error?: string;
  errorCode?: string;
  driver?: DriverType;
}

/** Result of asking a provider about a send by the caller's own reference. */
export interface ISmsInquiryResult {
  /** False when the provider operation has no reliable client reference. */
  supported: boolean;
  clientReference: string;
  /** What the provider knows about that send, when supported. */
  state?: SmsSubmissionState;
  messageId?: string;
  error?: string;
  errorCode?: string;
  driver?: DriverType;
}

/**
 * A safe log event: ids, normalised codes and a masked destination only.
 * It never carries a full phone number, credentials, pattern arguments or a
 * message body.
 */
export interface ISmsLogEvent {
  level: "debug" | "info" | "warn" | "error";
  /** Stable event name, e.g. `submit.start`, `submit.result`, `status.result`. */
  event: string;
  driver?: DriverType;
  requestId?: string;
  messageId?: string;
  /** Masked destination, e.g. `0912***4567`. */
  to?: string;
  /** Pattern/template identifier. */
  template?: string;
  state?: SmsSubmissionState;
  fault?: SmsFault;
  /** Normalised result code (`errorCode`). */
  code?: string;
  providerCode?: string;
  status?: SmsDeliveryStatus;
  durationMs?: number;
}

export type SmsLogger = (_event: ISmsLogEvent) => void;

/**
 * Opt-in debug event with a REDACTED copy of a provider response body: phone
 * numbers are masked and message text is removed. Results themselves never
 * carry raw provider payloads.
 */
export interface ISmsDebugEvent {
  driver?: DriverType;
  operation: "submit" | "status" | "credit";
  requestId?: string;
  httpStatus?: number;
  payload: unknown;
}

export type SmsDebugHook = (_event: ISmsDebugEvent) => void;

/** Options shared by every driver instance. */
export interface ISmsDriverOptions {
  /**
   * Receives safe log events. Omit for the built-in console logger (masked);
   * pass `false` to silence logging.
   */
  logger?: SmsLogger | false;
  /** Opt-in hook receiving redacted provider payloads. Off by default. */
  debug?: SmsDebugHook;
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

/** Whether a reliable caller-chosen reference exists, per provider operation. */
export interface ISmsClientReferenceCapability {
  /** The pattern send implemented by `verify()`. */
  patternSend: boolean;
  /** A free-text send, where the driver implements one. */
  textSend: boolean;
  note?: string;
}

export interface ISmsCreditCapability {
  /** `getCredit()` is implemented. */
  supported: boolean;
  unit?: SmsCreditUnit;
  /** False while the endpoint/field/unit is unverified against live responses. */
  verified: boolean;
}

/** Static, credential-free description of what a driver can do. */
export interface ISmsDriverCapabilities {
  driver: DriverType;
  /** Pattern/template sends through `verify()`. */
  pattern: boolean;
  /** Free-text sends through `send()`, where the driver implements them. */
  text: boolean;
  /** `getStatus(messageId)` is implemented. */
  status: boolean;
  /** `getStatuses()` uses one provider call per batch instead of one per id. */
  batchStatus: boolean;
  /** Maximum ids per provider status call, when `batchStatus` is true. */
  maxStatusBatch?: number;
  /** False while the status code mapping is unverified against live responses. */
  statusMappingVerified: boolean;
  /**
   * How long after a send the provider can still be asked for its delivery
   * status, in hours, or `"unknown"` when the provider does not say.
   */
  statusRetentionHours: number | "unknown";
  /** Client-reference support, per operation. */
  clientReference: ISmsClientReferenceCapability;
  credit: ISmsCreditCapability;
  /** The destination format the driver sends; any E.164 input is converted. */
  phoneFormat: "national" | "e164" | "as-given";
  tokens: ISmsTokenRules;
}
