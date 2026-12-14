import { BaseSmsDriver } from "./base-driver";
import { ISmsMessage, ISmsResponse } from "../interfaces/sms-driver.interface";
import { IIppanelConfig } from "../interfaces/sms-config.interface";
import { IHttpClient } from "../interfaces/http-client.interface";
import { HttpException } from "../exceptions/sms-exceptions";
import { DriverType } from "../types/driver-types";
import { maskPhone } from "../utils/phone-mask";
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

  constructor(config: IIppanelConfig, httpClient: IHttpClient) {
    super(config, httpClient);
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
  async verify(message: ISmsMessage): Promise<ISmsResponse> {
    try {
      this.validateMessage(message);
      this.requirePattern(message);

      const url = this.buildUrl("api/v1/sms/pattern/normal/send");
      const payload = this.buildVerifyPayload(message);

      this.log("info", "Sending verification SMS via IPPanel", {
        to: maskPhone(message.to),
        template: message.template,
      });

      const response = await this.handleHttpRequest(() =>
        this.httpClient.post<IppanelApiResponse>(url, payload, {
          headers: this.buildHeaders(),
        }),
      );

      return this.processIppanelResponse(response.data);
    } catch (error) {
      // A 4xx with an IPPanel envelope is a definite provider answer. A 5xx
      // may come from a gateway after the request was forwarded: stay UNKNOWN.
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
          return this.processIppanelResponse(
            responseData as IppanelApiResponse,
          );
        }
      }

      this.log("error", "IPPanel submission failed");
      return this.createExceptionResponse(error);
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
      return this.createErrorResponse(
        errorMessage,
        `IPPANEL_${code}`,
        response,
        "provider_rejection",
        code >= 500 ? "unknown" : "rejected",
        {
          rejection: code === 401 || code === 403 ? "ACCOUNT" : "OTHER",
          providerCode: String(code),
        },
      );
    }
  }
}
