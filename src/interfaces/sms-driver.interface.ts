import { DriverType } from "../types/driver-types";
import {
  ISmsProviderAttempt,
  ISmsProviderMessageOverride,
  SmsFailureKind,
  SmsSubmissionStatus,
} from "./sms-fallback.interface";
import {
  ISmsCallOptions,
  ISmsCreditResult,
  ISmsDriverCapabilities,
  ISmsInquiryResult,
  ISmsStatusResult,
  SmsSubmissionState,
  SmsFault,
} from "./sms-outcome.interface";

/**
 * SMS message structure
 */
export interface ISmsMessage {
  /** Recipient phone number */
  to: string;
  /**
   * Extra recipients for a bulk simple send. When omitted, `to` is the only
   * destination. Used by drivers that implement free-text sends.
   */
  recipients?: readonly string[];
  /** Sender number or identifier (optional, will use default from config) */
  from?: string;
  /** Message content for simple messages */
  content?: string;
  /** Template identifier for template-based messages */
  template?: string;
  /**
   * Pattern arguments. Use an ordered array for positional providers
   * (Melipayamak) and an object for named providers (Kavenegar slots, SMS.ir
   * and IPPanel parameter names). Every value must be a non-empty string or a
   * number; a missing, empty or malformed value rejects the message before
   * anything is sent. See `SMS_DRIVER_CAPABILITIES` for per-driver rules.
   */
  tokens?: Record<string, unknown> | readonly unknown[];
  /** Specific driver to use (optional, will use default from config) */
  driver?: DriverType;
  /** Correlation ID. A UUID is generated when omitted. */
  requestId?: string;
  /** Override the service-level fallback switch for this message. */
  fallback?: boolean;
  /** Provider-specific template, token, or sender mappings. */
  providerOverrides?: Partial<Record<DriverType, ISmsProviderMessageOverride>>;
}

/**
 * SMS operation response
 */
export interface ISmsResponse {
  /** True only when `state` is `ACCEPTED`. */
  success: boolean;
  /**
   * What is known about the submission:
   * - `ACCEPTED`: the provider took the message (`messageId` is its id);
   * - `REJECTED`: the provider answered and refused it (`fault`);
   * - `NOT_SUBMITTED`: the request provably never left (validation, abort
   *   before the request, connection never established);
   * - `UNKNOWN`: it may have been sent. Never resend.
   *
   * Always set by the built-in drivers and by `SmsService`.
   */
  state?: SmsSubmissionState;
  /**
   * Normalised cause. Always set for `REJECTED`; set for `NOT_SUBMITTED` when
   * the message itself was invalid (`RECIPIENT` or `PATTERN`).
   */
  fault?: SmsFault;
  /**
   * True only when another provider may safely be tried: a `REJECTED` or
   * `NOT_SUBMITTED` outcome that is not the recipient's fault and does not rest
   * on an unverified provider code. Always false for `UNKNOWN`, and false when
   * the caller aborted the call.
   */
  fallbackEligible?: boolean;
  /** Raw provider result/error code, when the provider returned one. */
  providerCode?: string;
  /** True when `fault` comes from a provider code not yet verified live. */
  unverified?: boolean;
  /** Message ID from the provider (if available) */
  messageId?: string;
  /**
   * @deprecated Never set by the built-in drivers since 0.7.0: results carry
   * no raw provider payloads. Use the opt-in `debug` hook for a redacted copy.
   */
  data?: unknown;
  /** Error message if the operation failed (phone numbers masked) */
  error?: string;
  /** Normalised result code if the operation failed */
  errorCode?: string;
  /** Correlation ID shared by every attempt. */
  requestId?: string;
  /** Driver that produced the final result. */
  driver?: DriverType;
  /**
   * Legacy three-value form of `state`; `NOT_SUBMITTED` appears here as
   * `rejected` (definitely not sent). Accepted does not mean delivered.
   */
  submissionStatus?: SmsSubmissionStatus;
  /** Normalized failure category. */
  failureKind?: SmsFailureKind;
  /** Sanitized attempt history, populated when fallback is enabled. */
  attempts?: ISmsProviderAttempt[];
}

/**
 * Core SMS driver interface that all providers must implement
 */
export interface ISmsDriver {
  /**
   * Send a template-based SMS message (OTP, verification codes, etc.).
   * Exactly one request is made: a driver never retries a send.
   */
  verify(
    message: ISmsMessage,
    options?: ISmsCallOptions,
  ): Promise<ISmsResponse>;

  /**
   * Send a free-text SMS. Optional: only drivers whose capabilities report
   * `text: true` implement it. Exactly one request is made.
   */
  send?(message: ISmsMessage, options?: ISmsCallOptions): Promise<ISmsResponse>;

  /** Static description of what this driver supports. */
  readonly capabilities?: ISmsDriverCapabilities;

  /**
   * Look up the delivery status of a previously accepted message. Never throws
   * for provider or transport failures; a driver without status support
   * returns `{ supported: false, status: "UNKNOWN" }`.
   */
  getStatus?(
    messageId: string,
    options?: ISmsCallOptions,
  ): Promise<ISmsStatusResult>;

  /** Batch form of `getStatus`; results are in the order of `messageIds`. */
  getStatuses?(
    messageIds: readonly string[],
    options?: ISmsCallOptions,
  ): Promise<ISmsStatusResult[]>;

  /** Remaining account credit, where the provider exposes it. */
  getCredit?(options?: ISmsCallOptions): Promise<ISmsCreditResult>;

  /**
   * Ask the provider about a send by the caller's own reference, where the
   * send operation has a reliable one (see `capabilities.clientReference`).
   */
  inquireByClientReference?(
    clientReference: string,
    options?: ISmsCallOptions,
  ): Promise<ISmsInquiryResult>;
}
