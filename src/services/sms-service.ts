import { ISmsMessage, ISmsResponse } from "../interfaces/sms-driver.interface";
import { ISmsConfig } from "../interfaces/sms-config.interface";
import { DriverType } from "../types/driver-types";
import { randomUUID } from "crypto";
import { SmsDriverFactory } from "./sms-driver-factory";
import {
  ConfigurationException,
  MessageValidationException,
  SmsException,
} from "../exceptions/sms-exceptions";
import { ISmsProviderAttempt } from "../interfaces/sms-fallback.interface";
import {
  ISmsCallOptions,
  ISmsCreditResult,
  ISmsDriverCapabilities,
  ISmsInquiryResult,
  ISmsStatusResult,
  SmsSubmissionState,
} from "../interfaces/sms-outcome.interface";
import { SMS_DRIVER_CAPABILITIES } from "../drivers/capabilities";

/**
 * State of a response, derived from the legacy fields when a custom driver
 * does not set `state`. Anything that is not a clear acceptance or a clear
 * refusal is UNKNOWN.
 */
export function resolveSubmissionState(
  response: ISmsResponse,
): SmsSubmissionState {
  if (response.state) return response.state;
  // Raw driver view. `SmsService` additionally turns an ACCEPTED result
  // without a message id into UNKNOWN.
  if (response.success) return "ACCEPTED";
  return response.submissionStatus === "rejected" ? "REJECTED" : "UNKNOWN";
}

/** Fill in `state`, `fault`, `fallbackEligible` and the legacy fields. */
function withState(response: ISmsResponse): ISmsResponse {
  let state = resolveSubmissionState(response);

  // ACCEPTED always carries the provider id as a string, also for a custom
  // driver. A success without one may well have been sent, but it cannot be
  // tracked: UNKNOWN, never ACCEPTED without an id.
  if (state === "ACCEPTED") {
    const raw: unknown = response.messageId;
    const messageId =
      typeof raw === "number" && Number.isSafeInteger(raw) ? String(raw) : raw;
    if (typeof messageId !== "string" || messageId.trim() === "") {
      state = "UNKNOWN";
      response = {
        ...response,
        messageId: undefined,
        error:
          "Provider accepted the message but its id could not be read exactly",
        errorCode: "MESSAGE_ID_UNREADABLE",
        failureKind: "unparseable",
      };
    } else {
      response = { ...response, messageId };
    }
  }
  const definite = state === "REJECTED" || state === "NOT_SUBMITTED";
  const result: ISmsResponse = {
    ...response,
    success: state === "ACCEPTED",
    state,
    submissionStatus:
      state === "ACCEPTED" ? "accepted" : definite ? "rejected" : "unknown",
  };

  if (state === "REJECTED" && !result.fault) {
    result.fault =
      response.failureKind === "recipient" ? "RECIPIENT" : "PROVIDER";
  }

  if (state === "ACCEPTED") {
    delete result.fallbackEligible;
  } else if (!definite) {
    result.fallbackEligible = false;
  } else if (typeof response.fallbackEligible !== "boolean") {
    // A custom driver that predates the flag: derive it conservatively.
    result.fallbackEligible =
      result.fault !== "RECIPIENT" &&
      response.failureKind !== "recipient" &&
      !response.unverified;
  }

  return result;
}

/**
 * Main SMS service class - provides a high-level interface for SMS operations
 * This is the primary class that applications should use
 */
export class SmsService {
  private readonly driverFactory: SmsDriverFactory;
  private readonly config: ISmsConfig;

  constructor(config: ISmsConfig, driverFactory?: SmsDriverFactory) {
    this.validateConfig(config);
    this.config = config;
    this.driverFactory = driverFactory || new SmsDriverFactory(config);
  }

  /**
   * Send a template-based SMS message (OTP, verification codes, etc.)
   */
  async verify(
    message: ISmsMessage,
    options: ISmsCallOptions = {},
  ): Promise<ISmsResponse> {
    this.validateMessage(message);

    if (!message.template) {
      throw new MessageValidationException(
        "Template is required for verify operation",
      );
    }

    if (!message.tokens) {
      throw new MessageValidationException(
        "Tokens are required for verify operation",
      );
    }

    const requestId = message.requestId || randomUUID();
    // `fallback.disabled` is a hard switch: a per-message flag cannot undo it.
    const fallbackEnabled =
      this.config.fallback?.disabled === true
        ? false
        : (message.fallback ?? this.config.fallback?.enabled ?? false);

    if (!fallbackEnabled) {
      const driverType = message.driver || this.config.defaultDriver;
      try {
        const response = await this.driverFactory
          .createDriver(driverType)
          .verify(
            this.applyProviderOverride(message, driverType, requestId),
            options,
          );
        return withState({ ...response, requestId, driver: driverType });
      } catch (error) {
        throw this.handleError(error, "Send verification SMS");
      }
    }

    return this.verifyWithFallback(message, requestId, options);
  }

  /**
   * Look up the delivery status of an accepted message on the given (or
   * default) driver. Provider and transport failures come back as
   * `status: "UNKNOWN"` with `error`; a driver without status support returns
   * `supported: false`.
   */
  async getStatus(
    messageId: string,
    driver?: DriverType,
    options?: ISmsCallOptions,
  ): Promise<ISmsStatusResult> {
    const [result] = await this.getStatuses([messageId], driver, options);
    return result;
  }

  /** Batch form of `getStatus`; results are in the order of `messageIds`. */
  async getStatuses(
    messageIds: readonly string[],
    driver?: DriverType,
    options?: ISmsCallOptions,
  ): Promise<ISmsStatusResult[]> {
    const driverType = driver || this.config.defaultDriver;
    const instance = this.driverFor(driverType, "Get SMS delivery status");

    let results: ISmsStatusResult[];
    if (instance.getStatuses) {
      results = await instance.getStatuses(messageIds, options);
    } else if (instance.getStatus) {
      results = [];
      for (const messageId of messageIds) {
        results.push(await instance.getStatus(messageId, options));
      }
    } else {
      results = messageIds.map((messageId) => ({
        messageId: String(messageId),
        status: "UNKNOWN" as const,
        supported: false,
        error: "This driver does not support delivery status lookups",
        errorCode: "STATUS_NOT_SUPPORTED",
      }));
    }

    return results.map((result) => ({ ...result, driver: driverType }));
  }

  /**
   * Remaining credit on the given (or default) driver. Never throws for
   * provider failures; a driver without a credit lookup returns
   * `supported: false`.
   */
  async getCredit(
    driver?: DriverType,
    options?: ISmsCallOptions,
  ): Promise<ISmsCreditResult> {
    const driverType = driver || this.config.defaultDriver;
    const instance = this.driverFor(driverType, "Get SMS credit");
    const result: ISmsCreditResult = instance.getCredit
      ? await instance.getCredit(options)
      : {
          supported: false,
          observedAt: new Date().toISOString(),
          error: "This driver does not support credit lookups",
          errorCode: "CREDIT_NOT_SUPPORTED",
        };
    return { ...result, driver: driverType };
  }

  /**
   * Ask the provider about a send by the caller's own reference. Returns
   * `supported: false` where the send operation has no reliable reference.
   */
  async inquireByClientReference(
    clientReference: string,
    driver?: DriverType,
    options?: ISmsCallOptions,
  ): Promise<ISmsInquiryResult> {
    const driverType = driver || this.config.defaultDriver;
    const instance = this.driverFor(driverType, "Inquire SMS submission");
    const result: ISmsInquiryResult = instance.inquireByClientReference
      ? await instance.inquireByClientReference(clientReference, options)
      : {
          supported: false,
          clientReference: String(clientReference),
          error: "This driver has no client reference for its send operation",
          errorCode: "CLIENT_REFERENCE_NOT_SUPPORTED",
        };
    return { ...result, driver: driverType };
  }

  private driverFor(driverType: DriverType, context: string) {
    try {
      return this.driverFactory.createDriver(driverType);
    } catch (error) {
      throw this.handleError(error, context);
    }
  }

  /** Capability flags for the given (or default) driver; needs no credentials. */
  getCapabilities(driver?: DriverType): ISmsDriverCapabilities {
    return SMS_DRIVER_CAPABILITIES[driver || this.config.defaultDriver];
  }

  /**
   * Get list of available drivers
   */
  getAvailableDrivers(): DriverType[] {
    return this.driverFactory.getAvailableDrivers();
  }

  /**
   * Check if a specific driver is available
   */
  isDriverAvailable(driverType: DriverType): boolean {
    return this.driverFactory.isDriverAvailable(driverType);
  }

  /**
   * Get the default driver type
   */
  getDefaultDriver(): DriverType {
    return this.config.defaultDriver;
  }

  /**
   * Create a template-based SMS message object
   */
  createVerificationMessage(
    to: string,
    template: string,
    tokens: Record<string, unknown> | readonly unknown[],
    options: {
      driver?: DriverType;
      fallback?: boolean;
      requestId?: string;
    } = {},
  ): ISmsMessage {
    return {
      to,
      template,
      tokens,
      driver: options.driver,
      fallback: options.fallback,
      requestId: options.requestId,
    };
  }

  /**
   * Validate SMS message
   */
  private validateMessage(message: ISmsMessage): void {
    if (!message) {
      throw new MessageValidationException("Message is required");
    }

    if (!message.to) {
      throw new MessageValidationException(
        "Recipient phone number is required",
      );
    }

    if (!message.content && !message.template) {
      throw new MessageValidationException(
        "Either content or template must be provided",
      );
    }

    if (message.template && !message.tokens) {
      throw new MessageValidationException(
        "Tokens are required when using templates",
      );
    }
  }

  /**
   * Validate service configuration
   */
  private validateConfig(config: ISmsConfig): void {
    if (!config) {
      throw new MessageValidationException("SMS configuration is required");
    }

    if (!config.defaultDriver) {
      throw new MessageValidationException("Default driver is required");
    }

    if (!config.drivers || Object.keys(config.drivers).length === 0) {
      throw new MessageValidationException(
        "At least one driver configuration is required",
      );
    }
  }

  private async verifyWithFallback(
    message: ISmsMessage,
    requestId: string,
    options: ISmsCallOptions,
  ): Promise<ISmsResponse> {
    const attempts: ISmsProviderAttempt[] = [];
    const candidates = await this.resolveCandidates(message, requestId);
    let lastResponse: ISmsResponse | undefined;
    let lastDriver: DriverType | undefined;
    let anyRejected = false;

    for (const driverType of candidates) {
      // The caller cancelled between attempts: do not start another one.
      if (options.signal?.aborted && lastResponse) {
        return {
          ...lastResponse,
          requestId,
          driver: lastDriver,
          fallbackEligible: false,
          attempts,
        };
      }

      if (!this.driverFactory.isDriverAvailable(driverType)) {
        await this.recordAttempt(attempts, {
          requestId,
          driver: driverType,
          outcome: "skipped",
          durationMs: 0,
          attemptedAt: new Date().toISOString(),
          error: `Driver '${driverType}' is not configured or is invalid`,
          errorCode: "DRIVER_UNAVAILABLE",
          failureKind: "configuration",
        });
        continue;
      }

      lastDriver = driverType;
      const startedAt = Date.now();
      const attemptedAt = new Date().toISOString();
      let response: ISmsResponse;
      try {
        response = await this.driverFactory
          .createDriver(driverType)
          .verify(
            this.applyProviderOverride(message, driverType, requestId),
            options,
          );
      } catch (error) {
        response = this.responseFromThrownError(error);
      }

      response = withState(response);
      lastResponse = response;
      const state = response.state!;
      anyRejected = anyRejected || state === "REJECTED";
      await this.recordAttempt(attempts, {
        requestId,
        driver: driverType,
        outcome:
          state === "ACCEPTED"
            ? "accepted"
            : state === "REJECTED"
              ? "rejected"
              : state === "NOT_SUBMITTED"
                ? "not_submitted"
                : "unknown",
        durationMs: Date.now() - startedAt,
        attemptedAt,
        messageId: response.messageId,
        error: response.error,
        errorCode: response.errorCode,
        failureKind: response.failureKind,
        fault: response.fault,
      });

      if (state === "ACCEPTED") {
        return { ...response, requestId, driver: driverType, attempts };
      }

      // Only a definite failure flagged fallback-eligible may move on to the
      // next driver. After an UNKNOWN outcome another attempt could duplicate
      // the message; a recipient problem cannot be fixed elsewhere; and a
      // classification that rests on an unverified provider code is not
      // trusted enough to send again.
      if (response.fallbackEligible !== true) {
        return {
          ...response,
          requestId,
          driver: driverType,
          errorCode:
            state === "UNKNOWN"
              ? "SUBMISSION_OUTCOME_UNKNOWN"
              : response.errorCode,
          attempts,
        };
      }
    }

    return {
      success: false,
      requestId,
      driver: lastDriver,
      submissionStatus: "rejected",
      // Nothing reached a provider unless one of them actually refused it.
      state: anyRejected ? "REJECTED" : "NOT_SUBMITTED",
      ...(lastResponse?.fault
        ? { fault: lastResponse.fault }
        : anyRejected
          ? { fault: "PROVIDER" as const }
          : {}),
      fallbackEligible: false,
      providerCode: lastResponse?.providerCode,
      failureKind: lastResponse?.failureKind || "configuration",
      error: "All configured SMS drivers rejected or skipped the submission",
      errorCode: "ALL_DRIVERS_FAILED",
      attempts,
    };
  }

  private async resolveCandidates(
    message: ISmsMessage,
    requestId: string,
  ): Promise<DriverType[]> {
    const primary = message.driver || this.config.defaultDriver;
    const configuredOrder = this.config.fallback?.order || [];
    let resolvedOrder: readonly DriverType[] = [];

    if (this.config.fallback?.resolver) {
      try {
        resolvedOrder = await this.config.fallback.resolver({
          requestId,
          requestedDriver: message.driver,
          defaultDriver: this.config.defaultDriver,
          availableDrivers: this.driverFactory.getAvailableDrivers(),
          configuredOrder,
        });
      } catch {
        // A policy-store outage must not prevent the static fallback policy.
        resolvedOrder = [];
      }
    }

    const validDrivers = new Set(Object.values(DriverType));
    return Array.from(
      new Set(
        [primary, ...resolvedOrder, ...configuredOrder].filter(
          (driver): driver is DriverType => validDrivers.has(driver),
        ),
      ),
    );
  }

  private applyProviderOverride(
    message: ISmsMessage,
    driver: DriverType,
    requestId: string,
  ): ISmsMessage {
    const override = message.providerOverrides?.[driver];
    return {
      ...message,
      ...override,
      driver,
      requestId,
    };
  }

  private async recordAttempt(
    attempts: ISmsProviderAttempt[],
    attempt: ISmsProviderAttempt,
  ): Promise<void> {
    attempts.push(attempt);
    try {
      await this.config.fallback?.observer?.({ ...attempt });
    } catch {
      // Observability is best-effort and must not alter delivery behavior.
    }
  }

  private responseFromThrownError(error: unknown): ISmsResponse {
    // Validation and configuration errors are raised before any I/O.
    if (error instanceof MessageValidationException) {
      return {
        success: false,
        state: "NOT_SUBMITTED",
        submissionStatus: "rejected",
        failureKind: "validation",
        fault: error.fault,
        fallbackEligible: error.fault !== "RECIPIENT",
        error: error.message,
        errorCode: error._code || "MESSAGE_VALIDATION_FAILED",
      };
    }

    if (error instanceof ConfigurationException) {
      return {
        success: false,
        state: "NOT_SUBMITTED",
        submissionStatus: "rejected",
        failureKind: "configuration",
        fault: "ACCOUNT",
        fallbackEligible: true,
        error: error.message,
        errorCode: error._code || "CONFIGURATION_ERROR",
      };
    }

    return {
      success: false,
      state: "UNKNOWN",
      submissionStatus: "unknown",
      failureKind: "unexpected",
      fallbackEligible: false,
      error: "Unexpected driver failure",
      errorCode: "DRIVER_ERROR",
    };
  }

  /**
   * Handle and standardize errors
   */
  private handleError(error: unknown, context: string): SmsException {
    if (error instanceof SmsException) {
      return error;
    }

    const errorMessage = error instanceof Error ? error.message : String(error);
    return new SmsException(
      `${context} failed: ${errorMessage}`,
      error,
      "SERVICE_ERROR",
    );
  }
}
