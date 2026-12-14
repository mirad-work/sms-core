import { BaseSmsDriver } from "./base-driver";
import { ISmsMessage, ISmsResponse } from "../interfaces/sms-driver.interface";
import { IMockConfig } from "../interfaces/sms-config.interface";
import { IHttpClient } from "../interfaces/http-client.interface";
import { ISmsStatusResult } from "../interfaces/sms-outcome.interface";
import { DriverType, SmsStatus } from "../types/driver-types";
import { maskPhone } from "../utils/phone-mask";
import { buildNamedParameters } from "./pattern-tokens";

/**
 * Mock SMS driver for testing purposes
 * Simulates SMS operations without making actual API calls
 */
export class MockDriver extends BaseSmsDriver {
  protected readonly driverType = DriverType.MOCK;
  private readonly mockConfig: IMockConfig;
  private readonly sentMessages: Map<
    string,
    {
      message: ISmsMessage;
      messageId: string;
      status: SmsStatus;
      sentAt: Date;
    }
  > = new Map();
  private messageIdCounter = 1;

  constructor(config: IMockConfig, httpClient: IHttpClient) {
    // Mock driver doesn't need a real URL, so we provide a dummy one
    const mockBaseConfig = {
      url: "https://mock-sms-provider.com",
    };
    super(mockBaseConfig, httpClient);
    this.mockConfig = config;
  }

  /**
   * Mock verify SMS implementation
   */
  async verify(message: ISmsMessage): Promise<ISmsResponse> {
    try {
      this.validateMessage(message);
      this.requirePattern(message);
      // Same "no missing or empty argument" rule as the real drivers.
      buildNamedParameters(message.tokens, (index) => String(index + 1));
    } catch (error) {
      return this.createExceptionResponse(error);
    }

    // Simulate network delay
    if (this.mockConfig.delay) {
      await this.delay(this.mockConfig.delay);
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
    const status: SmsStatus = "sent";

    // Generate mock content based on template and tokens
    const mockContent = this.processTemplate(message);

    // Store message for later retrieval
    this.sentMessages.set(messageId, {
      message: {
        ...message,
        content: mockContent,
      },
      messageId,
      status,
      sentAt: new Date(),
    });

    this.log("info", "Mock verification SMS sent successfully", {
      messageId,
      to: maskPhone(message.to),
      template: message.template,
    });

    return this.createSuccessResponse(
      {
        provider: "mock",
        timestamp: new Date().toISOString(),
        recipient: maskPhone(message.to),
        template: message.template,
        processedContent: mockContent,
      },
      messageId,
    );
  }

  /**
   * Report the configured delivery status for a mock message id
   * (`mock-<timestamp>-<n>`), whichever instance issued it. Any other id is
   * UNKNOWN.
   */
  async getStatus(messageId: string): Promise<ISmsStatusResult> {
    const id = String(messageId);
    // Callers often send with one short-lived driver and poll with another,
    // so any id in this driver's own format counts as known.
    if (!this.sentMessages.has(id) && !/^mock-\d+-\d+$/.test(id)) {
      return {
        messageId: id,
        status: "UNKNOWN",
        supported: true,
        providerCode: "NOT_FOUND",
        providerStatusText: "Unknown mock message id",
      };
    }

    const status = this.mockConfig.deliveryStatus || "DELIVERED";
    return {
      messageId: id,
      status,
      supported: true,
      providerCode: status,
      providerStatusText: `Mock ${status.toLowerCase()}`,
    };
  }

  /**
   * Generate a mock message ID
   */
  private generateMessageId(): string {
    return `mock-${Date.now()}-${this.messageIdCounter++}`;
  }

  /**
   * Process template with tokens to create mock content
   */
  private processTemplate(message: ISmsMessage): string {
    let content = `[Template: ${message.template}]`;

    if (message.tokens) {
      if (Array.isArray(message.tokens)) {
        content += ` Tokens: [${message.tokens.join(", ")}]`;
      } else {
        content += ` Tokens: ${JSON.stringify(message.tokens)}`;
      }
    }

    return content;
  }

  /**
   * Simple delay utility for simulating network latency
   */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
