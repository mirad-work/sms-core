import { BaseSmsDriver } from "./base-driver";
import { ISmsMessage, ISmsResponse } from "../interfaces/sms-driver.interface";
import { IIppanelConfig } from "../interfaces/sms-config.interface";
import { IHttpClient } from "../interfaces/http-client.interface";
import { HttpException } from "../exceptions/sms-exceptions";
import { DriverType } from "../types/driver-types";
import {
  ISmsCallOptions,
  ISmsDriverOptions,
} from "../interfaces/sms-outcome.interface";
import { buildNamedParameters, ippanelLegacyName } from "./pattern-tokens";

/**
 * IPPanel API response structures
 */
interface IppanelApiResponse {
  status: string;
  code: number;
  errorMessage?:
    | string
    | {
        code?: string[];
        [key: string]: unknown;
      };
  data?: {
    messageId?: string;
    [key: string]: unknown;
  };
}

/**
 * IPPanel verification payload structure
 */
interface IppanelVerifyPayload {
  code: string;
  sender: string;
  recipient: string;
  variable: Record<string, string>;
}

/**
 * IPPanel SMS driver implementation
 * Implements the Iranian IPPanel SMS API
 */
export class IppanelDriver extends BaseSmsDriver {
  protected readonly driverType = DriverType.IPPANEL;
  private readonly ippanelConfig: IIppanelConfig;

  constructor(
    config: IIppanelConfig,
    httpClient: IHttpClient,
    options?: ISmsDriverOptions,
  ) {
    super(config, httpClient, options);
    this.ippanelConfig = config;
  }

  /**
   * Build headers with API key for IPPanel requests
   */
  protected buildHeaders(
    additionalHeaders: Record<string, string> = {},
  ): Record<string, string> {
    return {
      ...super.buildHeaders(),
      apikey: this.ippanelConfig.apiKey,
      ...additionalHeaders,
    };
  }

  /**
   * Send a template-based SMS message (OTP/verification)
   */
  async verify(
    message: ISmsMessage,
    options: ISmsCallOptions = {},
  ): Promise<ISmsResponse> {
    const startedAt = Date.now();
    try {
      this.validateMessage(message);
      this.requirePattern(message);
      this.requireCredentials({
        apiKey: this.ippanelConfig.apiKey,
        lineNumber: message.from || this.ippanelConfig.lineNumber,
      });

      const url = this.buildUrl("api/v1/sms/pattern/normal/send");
      const payload = this.buildVerifyPayload(message);

      this.logSubmit(message);
      const response = await this.handleHttpRequest(() =>
        this.httpClient.post<IppanelApiResponse>(url, payload, {
          headers: this.buildHeaders(),
          signal: options.signal,
          timeout: options.timeout,
        }),
      );

      return this.logOutcome(
        message,
        this.processIppanelResponse(response.data),
        startedAt,
      );
    } catch (error) {
      // A 4xx with an IPPanel envelope is a definite provider answer. A 5xx
      // may come from a gateway after the request was forwarded: stay UNKNOWN.
      let outcome: ISmsResponse | undefined;
      if (
        error instanceof HttpException &&
        error._status &&
        error._status < 500 &&
        error._originalError
      ) {
        const responseData = error._originalError as unknown;
        if (
          responseData &&
          typeof responseData === "object" &&
          "code" in responseData
        ) {
          outcome = this.processIppanelResponse(
            responseData as IppanelApiResponse,
          );
        }
      }

      return this.logOutcome(
        message,
        outcome || this.createExceptionResponse(error),
        startedAt,
      );
    }
  }

  /**
   * Build payload for pattern requests
   */
  private buildVerifyPayload(message: ISmsMessage): IppanelVerifyPayload {
    const variable: Record<string, string> = {};
    buildNamedParameters(message.tokens, ippanelLegacyName).forEach(
      ({ name, value }) => {
        variable[name] = value;
      },
    );

    // Use sender from message or fallback to config lineNumber
    const sender = message.from || this.ippanelConfig.lineNumber;

    return {
      code: message.template!,
      sender,
      recipient: message.to,
      variable,
    };
  }

  /**
   * Process IPPanel API response and convert to standard format
   */
  private processIppanelResponse(response: IppanelApiResponse): ISmsResponse {
    // IPPanel returns 200 status code for successful requests
    // Check the response status field for business logic status
    if (
      !response ||
      typeof response !== "object" ||
      typeof response.code !== "number"
    ) {
      return this.createUnparseableResponse(response);
    }

    if (response.code === 200) {
      const messageId = response.data?.messageId as unknown;
      return this.createSuccessResponse(
        response,
        messageId === undefined || messageId === null
          ? undefined
          : String(messageId),
      );
    } else {
      // Handle different error formats
      let errorMessage = "Unknown error";

      if (typeof response.errorMessage === "string") {
        errorMessage = response.errorMessage;
      } else if (
        response.errorMessage &&
        typeof response.errorMessage === "object"
      ) {
        // Handle validation errors (422) where errorMessage is an object
        const errorObj = response.errorMessage as Record<string, unknown>;
        const errorMessages: string[] = [];

        Object.entries(errorObj).forEach(([key, value]) => {
          if (Array.isArray(value)) {
            errorMessages.push(`${key}: ${value.join(", ")}`);
          } else {
            errorMessages.push(`${key}: ${String(value)}`);
          }
        });

        errorMessage = errorMessages.join("; ") || "Unknown error";
      } else if (response.status) {
        errorMessage = response.status;
      }

      const code = response.code;
      // Only codes with one clear meaning are classified; the rest (including
      // 5xx and the catch-all 400/422 envelopes) are not proven refusals.
      const fault =
        code === 401 || code === 403
          ? ("ACCOUNT" as const)
          : code === 422
            ? ("PATTERN" as const)
            : undefined;
      if (!fault) {
        return this.createUnclassifiedResponse(
          errorMessage,
          `IPPANEL_${code}`,
          response,
          String(code),
        );
      }

      return this.createErrorResponse(
        errorMessage,
        `IPPANEL_${code}`,
        response,
        "provider_rejection",
        "rejected",
        // unverified: IPPanel codes are not checked against live responses.
        { fault, providerCode: String(code), unverified: true },
      );
    }
  }
}
