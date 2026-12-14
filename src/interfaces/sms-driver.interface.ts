import { DriverType } from "../types/driver-types";
import {
  ISmsProviderAttempt,
  ISmsProviderMessageOverride,
  SmsFailureKind,
  SmsSubmissionStatus,
} from "./sms-fallback.interface";
import {
  ISmsDriverCapabilities,
  ISmsStatusResult,
  SmsCertainty,
  SmsRejectionCategory,
} from "./sms-outcome.interface";

/**
 * SMS message structure
 */
export interface ISmsMessage {
  /** Recipient phone number */
  to: string;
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
  /** Whether the operation was successful */
  success: boolean;
  /**
   * What is known about the submission: `ACCEPTED`, `REJECTED` (definitely not
   * sent) or `UNKNOWN` (may have been sent; never resend). Always set by the
   * built-in drivers and by `SmsService`.
   */
  certainty?: SmsCertainty;
  /** Why the submission was rejected; set when `certainty` is `REJECTED`. */
  rejection?: SmsRejectionCategory;
  /** Raw provider result/error code, when the provider returned one. */
  providerCode?: string;
  /** True when `rejection` comes from an error-table entry not yet verified live. */
  unverified?: boolean;
  /** Message ID from the provider (if available) */
  messageId?: string;
  /** Raw response data from the provider */
  data?: unknown;
  /** Error message if the operation failed */
  error?: string;
  /** Error code if the operation failed */
  errorCode?: string;
  /** Correlation ID shared by every attempt. */
  requestId?: string;
  /** Driver that produced the final result. */
  driver?: DriverType;
  /** Submission certainty; accepted does not mean delivered. */
  submissionStatus?: SmsSubmissionStatus;
  /** Normalized failure category used by the fallback safety policy. */
  failureKind?: SmsFailureKind;
  /** Sanitized attempt history, populated when fallback is enabled. */
  attempts?: ISmsProviderAttempt[];
}

/**
 * Core SMS driver interface that all providers must implement
 */
export interface ISmsDriver {
  /**
   * Send a template-based SMS message (OTP, verification codes, etc.)
   */
  verify(message: ISmsMessage): Promise<ISmsResponse>;

  /** Static description of what this driver supports. */
  readonly capabilities?: ISmsDriverCapabilities;

  /**
   * Look up the delivery status of a previously accepted message. Never throws
   * for provider or transport failures; a driver without status support
   * returns `{ supported: false, status: "UNKNOWN" }`.
   */
  getStatus?(messageId: string): Promise<ISmsStatusResult>;

  /** Batch form of `getStatus`; results are in the order of `messageIds`. */
  getStatuses?(messageIds: readonly string[]): Promise<ISmsStatusResult[]>;
}
