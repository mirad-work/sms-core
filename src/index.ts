/**
 * Mirad SMS Core - Framework-agnostic TypeScript SMS service
 *
 * A flexible, provider-agnostic SMS service with support for multiple Iranian providers.
 */

// Main service class
export { SmsService, resolveSubmissionState } from "./services/sms-service";

// Driver factory
export { SmsDriverFactory } from "./services/sms-driver-factory";

// Configuration
export { SmsConfigManager } from "./config/sms-config";

// Core interfaces
export {
  ISmsDriver,
  ISmsMessage,
  ISmsResponse,
} from "./interfaces/sms-driver.interface";

export {
  ISmsFallbackConfig,
  ISmsFallbackObserver,
  ISmsFallbackResolver,
  ISmsFallbackResolverContext,
  ISmsProviderAttempt,
  ISmsProviderMessageOverride,
  SmsAttemptOutcome,
  SmsFailureKind,
  SmsSubmissionStatus,
} from "./interfaces/sms-fallback.interface";

export {
  ISmsCallOptions,
  ISmsClientReferenceCapability,
  ISmsCreditCapability,
  ISmsCreditResult,
  ISmsDebugEvent,
  ISmsDriverCapabilities,
  ISmsDriverOptions,
  ISmsInquiryResult,
  ISmsLogEvent,
  ISmsStatusResult,
  ISmsTokenRules,
  ISmsTokenSlot,
  SmsCreditUnit,
  SmsDebugHook,
  SmsDeliveryStatus,
  SmsFault,
  SmsLogger,
  SmsSubmissionState,
} from "./interfaces/sms-outcome.interface";

export {
  ISmsConfig,
  IKavenegarConfig,
  ISmsIrConfig,
  IMelipayamakConfig,
  IIppanelConfig,
  IFarazSmsConfig,
  IMockConfig,
} from "./interfaces/sms-config.interface";

export { IHttpClient } from "./interfaces/http-client.interface";

// Types and enums
export {
  DriverType,
  SmsStatus,
  HttpMethod,
  HttpRequestConfig,
  HttpResponse,
} from "./types/driver-types";

// HTTP client
export { HttpClient } from "./utils/http-client";

// Exceptions
export {
  SmsException,
  UnsupportedDriverException,
  SmsDriverException,
  ConfigurationException,
  MissingConfigException,
  MessageValidationException,
  RateLimitException,
  HttpException,
  SmsTransportException,
} from "./exceptions/sms-exceptions";

// Phone-number redaction helpers
export {
  maskPhone,
  redactPhones,
  redactLogData,
  redactProviderPayload,
} from "./utils/phone-mask";
export { toIranNationalMobile } from "./utils/phone-format";
export { parseJsonLossless } from "./utils/lossless-json";

// Capabilities, pattern-argument rules and provider code tables
export {
  SMS_DRIVER_CAPABILITIES,
  getDriverCapabilities,
} from "./drivers/capabilities";
export {
  IPatternTokenValidation,
  validatePatternTokens,
} from "./drivers/pattern-tokens";
export {
  IMelipayamakErrorEntry,
  MELIPAYAMAK_SEND_ERRORS,
  lookupMelipayamakSendError,
} from "./drivers/melipayamak-errors";
export {
  IProviderStatusEntry,
  KAVENEGAR_DELIVERY_STATUSES,
  MELIPAYAMAK_DELIVERY_STATUSES,
  SMSIR_DELIVERY_STATUSES,
} from "./drivers/delivery-status-maps";

// Drivers
export { BaseSmsDriver, ISmsErrorDetails } from "./drivers/base-driver";
export { KavenegarDriver } from "./drivers/kavenegar-driver";
export { SmsIrDriver } from "./drivers/smsir-driver";
export { MelipayamakDriver } from "./drivers/melipayamak-driver";
export { IppanelDriver } from "./drivers/ippanel-driver";
export { FarazSmsDriver } from "./drivers/farazsms-driver";
export { MockDriver } from "./drivers/mock-driver";

// Convenience factory functions
import { SmsService } from "./services/sms-service";
import { SmsConfigManager } from "./config/sms-config";
import { ISmsConfig } from "./interfaces/sms-config.interface";

export const createSmsService = (config: ISmsConfig) => new SmsService(config);

export const createMockSmsService = (options?: {
  shouldFail?: boolean;
  delay?: number;
  failureMode?: "rejected" | "timeout" | "network" | "unexpected";
}) => new SmsService(SmsConfigManager.createForTesting(options));

export const createKavenegarSmsService = (options: {
  apiKey: string;
  lineNumber?: string;
  url?: string;
}): SmsService =>
  new SmsService(SmsConfigManager.createKavenegarConfig(options));

export const createSmsIrSmsService = (options: {
  apiKey: string;
  lineNumber?: string;
  url?: string;
}): SmsService => new SmsService(SmsConfigManager.createSmsIrConfig(options));

export const createMelipayamakSmsService = (options: {
  username: string;
  password?: string;
  apiKey?: string;
  url?: string;
}): SmsService =>
  new SmsService(SmsConfigManager.createMelipayamakConfig(options));

export const createIppanelSmsService = (options: {
  apiKey: string;
  lineNumber: string;
  url?: string;
}): SmsService => new SmsService(SmsConfigManager.createIppanelConfig(options));

export const createFarazSmsSmsService = (options: {
  apiKey: string;
  lineNumber: string;
  url?: string;
}): SmsService =>
  new SmsService(SmsConfigManager.createFarazSmsConfig(options));
