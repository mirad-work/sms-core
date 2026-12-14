import {
  ISmsDriver,
  ISmsMessage,
  ISmsResponse,
} from "../interfaces/sms-driver.interface";
import { IHttpClient } from "../interfaces/http-client.interface";
import {
  SmsDriverException,
  MessageValidationException,
  HttpException,
  SmsTransportException,
} from "../exceptions/sms-exceptions";
import { SmsFailureKind } from "../interfaces/sms-fallback.interface";
import {
  ISmsDriverCapabilities,
  ISmsStatusResult,
  SmsRejectionCategory,
} from "../interfaces/sms-outcome.interface";
import { DriverType, HttpResponse } from "../types/driver-types";
import { redactLogData, redactPhones } from "../utils/phone-mask";
import { SMS_DRIVER_CAPABILITIES } from "./capabilities";
import { IProviderStatusEntry } from "./delivery-status-maps";

/** Extra classification attached to a failed submission. */
export interface ISmsErrorDetails {
  rejection?: SmsRejectionCategory;
  providerCode?: string;
  unverified?: boolean;
}

/**
 * Base configuration interface for all drivers
 */
export interface IBaseDriverConfig {
  url: string;
  timeout?: number;
}

/**
 * Abstract base class for all SMS drivers
 * Provides common functionality and enforces interface implementation
 */
export abstract class BaseSmsDriver implements ISmsDriver {
  protected readonly httpClient: IHttpClient;
  protected readonly config: IBaseDriverConfig;

  constructor(config: IBaseDriverConfig, httpClient: IHttpClient) {
    this.validateConfig(config);
    this.config = config;
    this.httpClient = httpClient;
  }

  // Abstract methods that must be implemented by concrete drivers
  abstract verify(_message: ISmsMessage): Promise<ISmsResponse>;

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
      clientReference: false,
      creditBalance: false,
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
  async getStatus(messageId: string): Promise<ISmsStatusResult> {
    return this.createUnsupportedStatus(messageId);
  }

  /**
   * Batch status lookup. The default issues one lookup per id, sequentially,
   * and returns results in the order of `messageIds`.
   */
  async getStatuses(
    messageIds: readonly string[],
  ): Promise<ISmsStatusResult[]> {
    const results: ISmsStatusResult[] = [];
    for (const messageId of messageIds) {
      results.push(await this.getStatus(messageId));
    }
    return results;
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
    data?: unknown,
    providerStatusText?: string,
  ): ISmsStatusResult {
    const code =
      providerCode === undefined || providerCode === null
        ? undefined
        : String(providerCode).trim();
    const known =
      code !== undefined && Object.prototype.hasOwnProperty.call(table, code)
        ? table[code]
        : undefined;

    return {
      messageId: String(messageId),
      status: known ? known.status : "UNKNOWN",
      supported: true,
      providerCode: code,
      providerStatusText: providerStatusText || known?.meaning,
      // An unlisted code is by definition an unverified mapping.
      unverified: known ? known.unverified : true,
      data,
    };
  }

  /** Status result for a lookup that itself failed. The status stays UNKNOWN. */
  protected createStatusError(
    messageId: string,
    error: unknown,
    data?: unknown,
  ): ISmsStatusResult {
    let message = "Status lookup failed";
    let errorCode = "STATUS_LOOKUP_FAILED";

    if (error instanceof HttpException) {
      message = error.message;
      errorCode = `HTTP_${error._status || "ERROR"}`;
      data = data ?? error._originalError;
    } else if (error instanceof SmsTransportException) {
      message = error.message;
      errorCode = error._code || errorCode;
    } else if (error instanceof MessageValidationException) {
      message = error.message;
      errorCode = error._code || "INVALID_MESSAGE_ID";
    } else if (typeof error === "string") {
      message = error;
    }

    return {
      messageId: String(messageId),
      status: "UNKNOWN",
      supported: true,
      error: redactPhones(message),
      errorCode,
      data,
    };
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
   * Create a standardized success response
   */
  protected createSuccessResponse(
    data: unknown,
    messageId?: string,
  ): ISmsResponse {
    return {
      success: true,
      messageId,
      data,
      submissionStatus: "accepted",
      certainty: "ACCEPTED",
    };
  }

  /**
   * Create a standardized error response. `submissionStatus: "rejected"` means
   * the message was definitely not sent; `"unknown"` means it may have been.
   */
  protected createErrorResponse(
    error: string,
    errorCode?: string,
    data?: unknown,
    failureKind: SmsFailureKind = "provider_rejection",
    submissionStatus: "rejected" | "unknown" = "rejected",
    details: ISmsErrorDetails = {},
  ): ISmsResponse {
    const response: ISmsResponse = {
      success: false,
      // Provider messages can echo the recipient; never pass a full number on.
      error: redactPhones(error),
      errorCode,
      data,
      failureKind,
      submissionStatus,
      certainty: submissionStatus === "rejected" ? "REJECTED" : "UNKNOWN",
    };

    if (submissionStatus === "rejected") {
      response.rejection =
        details.rejection ||
        (failureKind === "recipient" ? "RECIPIENT" : "OTHER");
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
  protected createUnparseableResponse(data: unknown): ISmsResponse {
    return this.createErrorResponse(
      "Provider response could not be interpreted",
      "UNPARSEABLE_RESPONSE",
      data,
      "unparseable",
      "unknown",
    );
  }

  /** Convert thrown failures into a safe response while preserving retry certainty. */
  protected createExceptionResponse(error: unknown): ISmsResponse {
    if (error instanceof HttpException) {
      const status = error._status || 0;
      // A 4xx is the provider refusing the request. A 5xx (or 408) can come
      // from a gateway after the request was forwarded, so it is not definite.
      const definite = status >= 400 && status < 500 && status !== 408;
      return this.createErrorResponse(
        error.message,
        `HTTP_${error._status || "ERROR"}`,
        error._originalError,
        "http",
        definite ? "rejected" : "unknown",
        {
          rejection:
            status === 401 || status === 403
              ? "ACCOUNT"
              : status === 402
                ? "CREDIT"
                : "OTHER",
          providerCode: status ? String(status) : undefined,
        },
      );
    }

    if (error instanceof SmsTransportException) {
      return this.createErrorResponse(
        error.message,
        error._code,
        undefined,
        error.kind,
        error.requestSent ? "unknown" : "rejected",
      );
    }

    if (error instanceof MessageValidationException) {
      return this.createErrorResponse(
        error.message,
        error._code || "MESSAGE_VALIDATION_FAILED",
        undefined,
        "validation",
        "rejected",
        { rejection: error.rejection },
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
   * Log request/response for debugging (can be overridden). Phone numbers are
   * masked before anything is written.
   */
  protected log(
    level: "info" | "error" | "warn" | "debug",
    message: string,
    data?: unknown,
  ): void {
    // Simple console logging - can be replaced with proper logging library
    const timestamp = new Date().toISOString();
    const logData = data ? JSON.stringify(redactLogData(data), null, 2) : "";

    // eslint-disable-next-line no-console
    console[level](
      `[${timestamp}] [SMS-Driver] ${redactPhones(message)}`,
      logData,
    );
  }
}
