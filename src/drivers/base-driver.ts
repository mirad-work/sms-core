import {
  ISmsDriver,
  ISmsMessage,
  ISmsResponse,
} from "../interfaces/sms-driver.interface";
import { IHttpClient } from "../interfaces/http-client.interface";
import {
  ConfigurationException,
  SmsDriverException,
  MessageValidationException,
  HttpException,
  SmsTransportException,
} from "../exceptions/sms-exceptions";
import { SmsFailureKind } from "../interfaces/sms-fallback.interface";
import {
  ISmsCallOptions,
  ISmsCreditResult,
  ISmsDebugEvent,
  ISmsDriverCapabilities,
  ISmsDriverOptions,
  ISmsInquiryResult,
  ISmsLogEvent,
  ISmsStatusResult,
  SmsCreditUnit,
  SmsFault,
} from "../interfaces/sms-outcome.interface";
import { DriverType, HttpResponse } from "../types/driver-types";
import {
  maskPhone,
  redactPhones,
  redactProviderPayload,
} from "../utils/phone-mask";
import { SMS_DRIVER_CAPABILITIES } from "./capabilities";
import { IProviderStatusEntry } from "./delivery-status-maps";

/**
 * Base configuration interface for all drivers
 */
export interface IBaseDriverConfig {
  url: string;
  timeout?: number;
}

/** Extra classification attached to a failed submission. */
export interface ISmsErrorDetails {
  fault?: SmsFault;
  providerCode?: string;
  /** The classification comes from a code that is not verified live. */
  unverified?: boolean;
  /** The request provably never left: report `NOT_SUBMITTED`. */
  notSubmitted?: boolean;
  /** Overrides the computed `fallbackEligible`. */
  fallbackEligible?: boolean;
}

/**
 * Abstract base class for all SMS drivers
 * Provides common functionality and enforces interface implementation
 */
export abstract class BaseSmsDriver implements ISmsDriver {
  protected readonly httpClient: IHttpClient;
  protected readonly config: IBaseDriverConfig;
  protected readonly options: ISmsDriverOptions;

  constructor(
    config: IBaseDriverConfig,
    httpClient: IHttpClient,
    options: ISmsDriverOptions = {},
  ) {
    this.validateConfig(config);
    this.config = config;
    this.httpClient = httpClient;
    this.options = options;
  }

  // Abstract methods that must be implemented by concrete drivers
  abstract verify(
    _message: ISmsMessage,
    _options?: ISmsCallOptions,
  ): Promise<ISmsResponse>;

  /**
   * Driver type used to look up capability flags. Built-in drivers override
   * it; a custom driver that does not gets conservative "pattern only" flags.
   */
  protected readonly driverType?: DriverType;

  /** Static description of what this driver supports. */
  get capabilities(): ISmsDriverCapabilities {
    if (this.driverType) {
      return SMS_DRIVER_CAPABILITIES[this.driverType];
    }

    return {
      driver: DriverType.MOCK,
      pattern: true,
      text: false,
      status: false,
      batchStatus: false,
      statusMappingVerified: false,
      statusRetentionHours: "unknown",
      clientReference: { patternSend: false, textSend: false },
      credit: { supported: false, verified: false },
      phoneFormat: "as-given",
      tokens: {
        style: "named",
        preferredForm: "object",
        forbiddenSubstrings: [],
        allowEmpty: false,
      },
    };
  }

  /**
   * Look up the delivery status of an accepted message. Drivers without status
   * support report it through the result instead of throwing.
   */
  async getStatus(
    messageId: string,
    _options?: ISmsCallOptions,
  ): Promise<ISmsStatusResult> {
    return this.createUnsupportedStatus(messageId);
  }

  /**
   * Batch status lookup. The default issues one lookup per id, sequentially,
   * and returns results in the order of `messageIds`.
   */
  async getStatuses(
    messageIds: readonly string[],
    options?: ISmsCallOptions,
  ): Promise<ISmsStatusResult[]> {
    const results: ISmsStatusResult[] = [];
    for (const messageId of messageIds) {
      results.push(await this.getStatus(messageId, options));
    }
    return results;
  }

  /**
   * Remaining account credit. Drivers without a credit lookup report it
   * through the result instead of throwing.
   */
  async getCredit(_options?: ISmsCallOptions): Promise<ISmsCreditResult> {
    return {
      supported: false,
      observedAt: new Date().toISOString(),
      error: "This driver does not support credit lookups",
      errorCode: "CREDIT_NOT_SUPPORTED",
    };
  }

  /**
   * Ask the provider about a send by the caller's own reference. No built-in
   * operation has a reliable client reference (see
   * `capabilities.clientReference`), so this reports `supported: false`.
   */
  async inquireByClientReference(
    clientReference: string,
    _options?: ISmsCallOptions,
  ): Promise<ISmsInquiryResult> {
    return {
      supported: false,
      clientReference: String(clientReference),
      error: "This driver has no client reference for its send operation",
      errorCode: "CLIENT_REFERENCE_NOT_SUPPORTED",
    };
  }

  protected createUnsupportedStatus(messageId: string): ISmsStatusResult {
    return {
      messageId: String(messageId),
      status: "UNKNOWN",
      supported: false,
      error: "This driver does not support delivery status lookups",
      errorCode: "STATUS_NOT_SUPPORTED",
    };
  }

  /** Build a status result from a provider code and a code table. */
  protected createStatusResult(
    messageId: string,
    providerCode: unknown,
    table: Readonly<Record<string, IProviderStatusEntry>>,
  ): ISmsStatusResult {
    const code =
      providerCode === undefined || providerCode === null
        ? undefined
        : String(providerCode).trim();
    const known =
      code !== undefined && Object.prototype.hasOwnProperty.call(table, code)
        ? table[code]
        : undefined;

    const result: ISmsStatusResult = {
      messageId: String(messageId),
      status: known ? known.status : "UNKNOWN",
      supported: true,
      providerCode: code,
      // An unlisted code is by definition an unverified mapping.
      unverified: known ? known.unverified : true,
      observedAt: new Date().toISOString(),
    };
    this.emit({
      level: "debug",
      event: "status.result",
      messageId: result.messageId,
      status: result.status,
      providerCode: code,
    });
    return result;
  }

  /** Status result for a lookup that itself failed. The status stays UNKNOWN. */
  protected createStatusError(
    messageId: string,
    error: unknown,
  ): ISmsStatusResult {
    const failure = this.describeLookupError(error, "STATUS_LOOKUP_FAILED");
    this.emit({
      level: "warn",
      event: "status.failed",
      messageId: String(messageId),
      code: failure.errorCode,
    });
    return {
      messageId: String(messageId),
      status: "UNKNOWN",
      supported: true,
      observedAt: new Date().toISOString(),
      ...failure,
    };
  }

  protected createCreditResult(
    value: unknown,
    unit: SmsCreditUnit,
  ): ISmsCreditResult {
    const amount =
      typeof value === "number"
        ? value
        : typeof value === "string" && value.trim() !== ""
          ? Number(value)
          : NaN;
    if (!Number.isFinite(amount)) {
      return this.createCreditError("Provider did not return a credit value");
    }

    const verified = this.capabilities.credit.verified;
    this.emit({ level: "debug", event: "credit.result" });
    return {
      supported: true,
      value: amount,
      unit,
      observedAt: new Date().toISOString(),
      ...(verified ? {} : { unverified: true }),
    };
  }

  protected createCreditError(error: unknown): ISmsCreditResult {
    const failure = this.describeLookupError(error, "CREDIT_LOOKUP_FAILED");
    this.emit({
      level: "warn",
      event: "credit.failed",
      code: failure.errorCode,
    });
    return {
      supported: true,
      observedAt: new Date().toISOString(),
      ...failure,
    };
  }

  private describeLookupError(
    error: unknown,
    fallbackCode: string,
  ): { error: string; errorCode: string } {
    let message = "Provider lookup failed";
    let errorCode = fallbackCode;

    if (error instanceof HttpException) {
      message = error.message;
      errorCode = `HTTP_${error._status || "ERROR"}`;
    } else if (error instanceof SmsTransportException) {
      message = error.message;
      errorCode = error._code || errorCode;
    } else if (error instanceof MessageValidationException) {
      message = error.message;
      errorCode = error._code || "INVALID_MESSAGE_ID";
    } else if (error instanceof ConfigurationException) {
      message = error.message;
      errorCode = error._code || "CONFIGURATION_ERROR";
    } else if (typeof error === "string") {
      message = error;
    }

    return { error: redactPhones(message), errorCode };
  }

  /** Reject ids that cannot be a provider message id before calling out. */
  protected requireMessageId(
    messageId: unknown,
    pattern = /^[\w.-]+$/,
  ): string {
    const id =
      typeof messageId === "number" || typeof messageId === "bigint"
        ? String(messageId)
        : messageId;
    if (typeof id !== "string" || !pattern.test(id)) {
      throw new MessageValidationException(
        "A valid provider message id is required",
        "INVALID_MESSAGE_ID",
      );
    }
    return id;
  }

  /**
   * Refuse to call the provider without credentials. A driver built directly
   * (not through the factory) skips config validation, and a request with an
   * empty secret is a failed login that providers answer by blocking the IP.
   */
  protected requireCredentials(credentials: Record<string, unknown>): void {
    const missing = Object.entries(credentials)
      .filter(([, value]) => typeof value !== "string" || value.trim() === "")
      .map(([name]) => name);
    if (missing.length) {
      throw new ConfigurationException(
        `Missing driver credentials: ${missing.join(", ")}`,
        "MISSING_CREDENTIALS",
      );
    }
  }

  /** Require the pattern fields of a message, as a definite local rejection. */
  protected requirePattern(message: ISmsMessage): void {
    if (!message.template) {
      throw new MessageValidationException(
        "Template is required for verify operation",
        "MISSING_TEMPLATE",
        "PATTERN",
      );
    }

    if (!message.tokens) {
      throw new MessageValidationException(
        "Tokens are required for verify operation",
        "MISSING_TOKENS",
        "PATTERN",
      );
    }
  }

  /**
   * Build default headers for HTTP requests
   */
  protected buildHeaders(
    additionalHeaders: Record<string, string> = {},
  ): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "@mirad-work/sms-core",
      ...additionalHeaders,
    };
  }

  /**
   * Build URL by combining base URL with endpoint
   */
  protected buildUrl(endpoint: string): string {
    if (!this.config.url) {
      throw new SmsDriverException("Driver URL is not configured");
    }

    const baseUrl = this.config.url.replace(/\/$/, "");
    const cleanEndpoint = endpoint.replace(/^\//, "");
    return `${baseUrl}/${cleanEndpoint}`;
  }

  /**
   * Validate SMS message before sending
   */
  protected validateMessage(message: ISmsMessage): void {
    if (!message) {
      throw new MessageValidationException("Message is required");
    }

    if (!message.to) {
      throw new MessageValidationException(
        "Recipient phone number is required",
        "MISSING_RECIPIENT",
        "RECIPIENT",
      );
    }

    if (!message.content && !message.template) {
      throw new MessageValidationException(
        "Either content or template must be provided",
        "MISSING_TEMPLATE",
        "PATTERN",
      );
    }

    if (message.template && !message.tokens) {
      throw new MessageValidationException(
        "Tokens are required when using templates",
        "MISSING_TOKENS",
        "PATTERN",
      );
    }

    // Basic phone number validation (should start with + or digits)
    if (!/^[+\d][\d\s-()]*$/.test(message.to)) {
      throw new MessageValidationException(
        "Invalid phone number format",
        "INVALID_RECIPIENT",
        "RECIPIENT",
      );
    }
  }

  /**
   * Validate driver configuration
   */
  private validateConfig(config: IBaseDriverConfig): void {
    if (!config) {
      throw new SmsDriverException("Driver configuration is required");
    }

    if (!config.url) {
      throw new SmsDriverException("Driver URL is required");
    }

    try {
      new URL(config.url);
    } catch {
      throw new SmsDriverException("Invalid driver URL format");
    }
  }

  /**
   * Handle HTTP errors and convert to appropriate exceptions
   */
  protected async handleHttpRequest<T>(
    requestFn: () => Promise<HttpResponse<T>>,
  ): Promise<HttpResponse<T>> {
    try {
      const response = await requestFn();

      // Check for HTTP error status codes
      if (response.status >= 400) {
        throw new HttpException(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          response.data,
        );
      }

      return response;
    } catch (error) {
      if (
        error instanceof HttpException ||
        error instanceof SmsTransportException
      ) {
        throw error;
      }

      throw new SmsDriverException(
        `HTTP request failed: ${(error as Error).message}`,
        error,
        "HTTP_REQUEST_FAILED",
      );
    }
  }

  /**
   * Handle and standardize driver errors
   */
  protected handleError(error: unknown, context = "Driver operation"): never {
    if (
      error instanceof SmsDriverException ||
      error instanceof MessageValidationException
    ) {
      throw error;
    }

    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new SmsDriverException(
      `${context} failed: ${errorMessage}`,
      error,
      "DRIVER_ERROR",
    );
  }

  /**
   * Create a standardized success response. The raw provider body is not put
   * on the result; it only reaches the opt-in debug hook, redacted.
   */
  protected createSuccessResponse(
    data: unknown,
    messageId?: string,
  ): ISmsResponse {
    this.debugPayload("submit", data);
    return {
      success: true,
      messageId,
      submissionStatus: "accepted",
      state: "ACCEPTED",
    };
  }

  /**
   * Create a standardized error response.
   *
   * - `submissionStatus: "rejected"` → `REJECTED` (the provider refused), or
   *   `NOT_SUBMITTED` with `details.notSubmitted` (the request never left);
   * - `"unknown"` → `UNKNOWN` (the message may have been sent).
   *
   * `fallbackEligible` is true only for a definite failure that is not the
   * recipient's fault and does not rest on an unverified provider code.
   */
  protected createErrorResponse(
    error: string,
    errorCode?: string,
    data?: unknown,
    failureKind: SmsFailureKind = "provider_rejection",
    submissionStatus: "rejected" | "unknown" = "rejected",
    details: ISmsErrorDetails = {},
  ): ISmsResponse {
    this.debugPayload("submit", data);

    const definite = submissionStatus === "rejected";
    const response: ISmsResponse = {
      success: false,
      // Provider messages can echo the recipient; never pass a full number on.
      error: redactPhones(error),
      errorCode,
      failureKind,
      submissionStatus,
      state: !definite
        ? "UNKNOWN"
        : details.notSubmitted
          ? "NOT_SUBMITTED"
          : "REJECTED",
      fallbackEligible: false,
    };

    if (definite) {
      const fault =
        details.fault ||
        (failureKind === "recipient"
          ? "RECIPIENT"
          : details.notSubmitted
            ? undefined
            : "PROVIDER");
      if (fault) response.fault = fault;
      response.fallbackEligible =
        details.fallbackEligible ??
        (fault !== "RECIPIENT" && !details.unverified);
    }
    if (details.providerCode !== undefined) {
      response.providerCode = details.providerCode;
    }
    if (details.unverified) {
      response.unverified = true;
    }

    return response;
  }

  /**
   * The provider answered, but not in a shape this driver understands. The
   * message may have been sent, so the outcome is UNKNOWN.
   */
  protected createUnparseableResponse(
    data: unknown,
    providerCode?: string,
  ): ISmsResponse {
    return this.createErrorResponse(
      "Provider response could not be interpreted",
      "UNPARSEABLE_RESPONSE",
      data,
      "unparseable",
      "unknown",
      { providerCode },
    );
  }

  /**
   * The provider returned a code this driver has no classification for. It is
   * probably a refusal, but that is not certain: the outcome is UNKNOWN.
   */
  protected createUnclassifiedResponse(
    error: string,
    errorCode: string,
    data: unknown,
    providerCode: string,
  ): ISmsResponse {
    return this.createErrorResponse(
      error,
      errorCode,
      data,
      "provider_rejection",
      "unknown",
      { providerCode },
    );
  }

  /** Convert thrown failures into a safe response while preserving retry certainty. */
  protected createExceptionResponse(error: unknown): ISmsResponse {
    if (error instanceof HttpException) {
      const status = error._status || 0;
      // A 4xx is the provider refusing the request. A 5xx (or 408) can come
      // from a gateway after the request was forwarded, so it is not definite.
      const definite = status >= 400 && status < 500 && status !== 408;
      const fault: SmsFault =
        status === 401 || status === 403
          ? "ACCOUNT"
          : status === 402
            ? "CREDIT"
            : "PROVIDER";
      return this.createErrorResponse(
        error.message,
        `HTTP_${error._status || "ERROR"}`,
        error._originalError,
        "http",
        definite ? "rejected" : "unknown",
        {
          fault,
          providerCode: status ? String(status) : undefined,
          // Only statuses with one clear meaning are safe to fall back on.
          fallbackEligible: [401, 402, 403, 429].includes(status),
        },
      );
    }

    if (error instanceof SmsTransportException) {
      const neverLeft = !error.requestSent;
      return this.createErrorResponse(
        error.message,
        error._code,
        undefined,
        error.kind,
        neverLeft ? "rejected" : "unknown",
        {
          notSubmitted: neverLeft,
          // A cancelled call must not be continued on another provider.
          fallbackEligible: neverLeft && error.kind !== "aborted",
        },
      );
    }

    if (error instanceof MessageValidationException) {
      return this.createErrorResponse(
        error.message,
        error._code || "MESSAGE_VALIDATION_FAILED",
        undefined,
        "validation",
        "rejected",
        { fault: error.fault, notSubmitted: true },
      );
    }

    // Raised before any I/O, e.g. a driver built without its credentials.
    if (error instanceof ConfigurationException) {
      return this.createErrorResponse(
        error.message,
        error._code || "CONFIGURATION_ERROR",
        undefined,
        "configuration",
        "rejected",
        { fault: "ACCOUNT", notSubmitted: true },
      );
    }

    return this.createErrorResponse(
      "Unexpected driver failure",
      "DRIVER_ERROR",
      undefined,
      "unexpected",
      "unknown",
    );
  }

  /** Log the start of a submission: ids and a masked destination only. */
  protected logSubmit(message: ISmsMessage): void {
    this.emit({
      level: "info",
      event: "submit.start",
      requestId: message.requestId,
      to: maskPhone(message.to),
      template: message.template,
    });
  }

  /** Log the outcome of a submission and hand the response back. */
  protected logOutcome(
    message: ISmsMessage | undefined,
    response: ISmsResponse,
    startedAt: number,
  ): ISmsResponse {
    this.emit({
      level:
        response.state === "ACCEPTED"
          ? "info"
          : response.state === "UNKNOWN"
            ? "error"
            : "warn",
      event: "submit.result",
      requestId: message?.requestId,
      messageId: response.messageId,
      to: message?.to ? maskPhone(message.to) : undefined,
      template: message?.template,
      state: response.state,
      fault: response.fault,
      code: response.errorCode,
      providerCode: response.providerCode,
      durationMs: Date.now() - startedAt,
    });
    return response;
  }

  /**
   * Extract message ID from provider response
   * This method can be overridden by concrete drivers if needed
   */
  protected extractMessageId(response: unknown): string | undefined {
    if (!response || typeof response !== "object") {
      return undefined;
    }

    const responseObj = response as Record<string, unknown>;

    // Common patterns for message ID extraction
    const messageId =
      responseObj.messageId ||
      responseObj.id ||
      responseObj.message_id ||
      (responseObj.data &&
        typeof responseObj.data === "object" &&
        (responseObj.data as Record<string, unknown>).messageId) ||
      (responseObj.data &&
        typeof responseObj.data === "object" &&
        (responseObj.data as Record<string, unknown>).id);

    return typeof messageId === "string" ? messageId : undefined;
  }

  /**
   * Send a safe log event to the injected logger, or to the console when none
   * was given. Events carry ids, normalised codes and a masked destination;
   * never a phone number, a credential, pattern arguments or a message body.
   */
  protected emit(event: Omit<ISmsLogEvent, "driver">): void {
    const logger = this.options.logger;
    if (logger === false) return;

    const full: ISmsLogEvent = { driver: this.driverType, ...event };
    (Object.keys(full) as Array<keyof ISmsLogEvent>).forEach((key) => {
      if (full[key] === undefined) delete full[key];
    });

    try {
      if (logger) {
        logger(full);
        return;
      }

      const { level, event: name, ...fields } = full;
      // eslint-disable-next-line no-console
      console[level](
        `[${new Date().toISOString()}] [SMS-Driver] ${name}`,
        JSON.stringify(fields),
      );
    } catch {
      // Logging must never change the outcome of a send.
    }
  }

  /**
   * Hand a redacted copy of a provider body to the opt-in debug hook.
   */
  protected debugPayload(
    operation: ISmsDebugEvent["operation"],
    payload: unknown,
  ): void {
    const hook = this.options.debug;
    if (!hook || payload === undefined) return;

    try {
      hook({
        driver: this.driverType,
        operation,
        payload: redactProviderPayload(payload),
      });
    } catch {
      // A debug hook must never change the outcome of a send.
    }
  }

  /**
   * @deprecated Use `emit()` with a structured event. Kept for custom drivers:
   * the message is redacted and `data` is no longer logged.
   */
  protected log(
    level: "info" | "error" | "warn" | "debug",
    message: string,
    _data?: unknown,
  ): void {
    this.emit({ level, event: redactPhones(message) });
  }
}
