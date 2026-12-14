import { BaseSmsDriver } from "./base-driver";
import { ISmsMessage, ISmsResponse } from "../interfaces/sms-driver.interface";
import { IMockConfig } from "../interfaces/sms-config.interface";
import { IHttpClient } from "../interfaces/http-client.interface";
import {
  ISmsCallOptions,
  ISmsCreditResult,
  ISmsDriverOptions,
  ISmsStatusResult,
} from "../interfaces/sms-outcome.interface";
import { SmsTransportException } from "../exceptions/sms-exceptions";
import { DriverType } from "../types/driver-types";
import { buildNamedParameters } from "./pattern-tokens";

/**
 * Mock SMS driver for testing purposes
 * Simulates SMS operations without making actual API calls
 */
export class MockDriver extends BaseSmsDriver {
  protected readonly driverType = DriverType.MOCK;
  private readonly mockConfig: IMockConfig;
  private readonly sentMessageIds = new Set<string>();
  private messageIdCounter = 1;

  constructor(
    config: IMockConfig,
    httpClient: IHttpClient,
    options?: ISmsDriverOptions,
  ) {
    // Mock driver doesn't need a real URL, so we provide a dummy one
    super({ url: "https://mock-sms-provider.com" }, httpClient, options);
    this.mockConfig = config;
  }

  /**
   * Mock verify SMS implementation
   */
  async verify(
    message: ISmsMessage,
    options: ISmsCallOptions = {},
  ): Promise<ISmsResponse> {
    const startedAt = Date.now();
    return this.logOutcome(
      message,
      await this.simulate(message, options),
      startedAt,
    );
  }

  private async simulate(
    message: ISmsMessage,
    options: ISmsCallOptions,
  ): Promise<ISmsResponse> {
    try {
      this.validateMessage(message);
      this.requirePattern(message);
      // Same "no missing or empty argument" rule as the real drivers.
      buildNamedParameters(message.tokens, (index) => String(index + 1));

      if (options.signal?.aborted) {
        throw new SmsTransportException(
          "Request aborted before it was sent",
          "aborted",
          undefined,
          false,
        );
      }
    } catch (error) {
      return this.createExceptionResponse(error);
    }

    this.logSubmit(message);

    // Simulate network delay
    if (this.mockConfig.delay) {
      await this.delay(this.mockConfig.delay);
    }

    if (options.signal?.aborted) {
      // Cancelled while "in flight": the outcome is not known.
      return this.createExceptionResponse(
        new SmsTransportException("Request aborted", "aborted"),
      );
    }

    const failureMode =
      this.mockConfig.failureMode ||
      (this.mockConfig.shouldFail ? "rejected" : undefined);

    if (failureMode === "timeout" || failureMode === "network") {
      return this.createErrorResponse(
        failureMode === "timeout"
          ? "Mock request timed out"
          : "Mock network failure",
        failureMode === "timeout" ? "HTTP_TIMEOUT" : "NETWORK_ERROR",
        undefined,
        failureMode,
        "unknown",
      );
    }

    if (failureMode === "unexpected") {
      return this.createErrorResponse(
        "Mock unexpected failure",
        "DRIVER_ERROR",
        undefined,
        "unexpected",
        "unknown",
      );
    }

    // Simulate a provider-confirmed rejection if configured
    if (failureMode === "rejected") {
      return this.createErrorResponse(
        "Mock driver configured to fail",
        "MOCK_FAILURE",
      );
    }

    const messageId = this.generateMessageId();
    this.sentMessageIds.add(messageId);

    return this.createSuccessResponse(
      { provider: "mock", template: message.template },
      messageId,
    );
  }

  /**
   * Report the configured delivery status for a mock message id
   * (`mock-<timestamp>-<n>`), whichever instance issued it. Any other id is
   * UNKNOWN.
   */
  async getStatus(
    messageId: string,
    _options?: ISmsCallOptions,
  ): Promise<ISmsStatusResult> {
    const id = String(messageId);
    const observedAt = new Date().toISOString();
    // Callers often send with one short-lived driver and poll with another,
    // so any id in this driver's own format counts as known.
    if (!this.sentMessageIds.has(id) && !/^mock-\d+-\d+$/.test(id)) {
      return {
        messageId: id,
        status: "UNKNOWN",
        supported: true,
        providerCode: "NOT_FOUND",
        observedAt,
      };
    }

    const status = this.mockConfig.deliveryStatus || "DELIVERED";
    return {
      messageId: id,
      status,
      supported: true,
      providerCode: status,
      observedAt,
    };
  }

  /** Report the configured credit (default 1000 SMS). */
  async getCredit(_options?: ISmsCallOptions): Promise<ISmsCreditResult> {
    return this.createCreditResult(this.mockConfig.credit ?? 1000, "SMS");
  }

  /**
   * Generate a mock message ID
   */
  private generateMessageId(): string {
    return `mock-${Date.now()}-${this.messageIdCounter++}`;
  }

  /**
   * Simple delay utility for simulating network latency
   */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
