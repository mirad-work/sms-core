import { BaseSmsDriver } from "./base-driver";
import { ISmsMessage, ISmsResponse } from "../interfaces/sms-driver.interface";
import { ISmsIrConfig } from "../interfaces/sms-config.interface";
import { IHttpClient } from "../interfaces/http-client.interface";
import {
  ISmsStatusResult,
  SmsRejectionCategory,
} from "../interfaces/sms-outcome.interface";
import { HttpException } from "../exceptions/sms-exceptions";
import { DriverType } from "../types/driver-types";
import { maskPhone } from "../utils/phone-mask";
import { SMSIR_DELIVERY_STATUSES } from "./delivery-status-maps";
import { buildNamedParameters, smsIrLegacyName } from "./pattern-tokens";

/**
 * SMS.ir API response structures
 */
interface SmsIrApiResponse {
  status?: number;
  message?: string;
  data?: {
    messageId?: string | number;
    deliveryState?: number | string | null;
    [key: string]: unknown;
  } | null;
}

/**
 * SMS.ir `status` codes with a rejection category.
 *
 * unverified: taken from the provider's error list, not from live responses;
 * every response classified through this table carries `unverified: true`.
 * Unlisted codes are `OTHER`.
 */
const SMSIR_REJECTIONS: Readonly<Record<string, SmsRejectionCategory>> = {
  "10": "ACCOUNT", // invalid API key
  "11": "ACCOUNT", // inactive API key
  "12": "ACCOUNT", // IP restriction
  "13": "ACCOUNT", // inactive account
  "14": "ACCOUNT", // suspended account
  "102": "CREDIT", // insufficient credit
  "104": "RECIPIENT", // invalid mobile
  "112": "PATTERN", // template not found
  "113": "PATTERN", // invalid template parameters
};

/**
 * SMS.ir SMS driver implementation
 * Implements the Iranian SMS.ir API
 */
export class SmsIrDriver extends BaseSmsDriver {
  protected readonly driverType = DriverType.SMSIR;
  private readonly smsIrConfig: ISmsIrConfig;

  constructor(config: ISmsIrConfig, httpClient: IHttpClient) {
    super(config, httpClient);
    this.smsIrConfig = config;
  }

  /**
   * Send a template-based SMS message (send/verify)
   */
  async verify(message: ISmsMessage): Promise<ISmsResponse> {
    try {
      this.validateMessage(message);
      this.requirePattern(message);

      const url = this.buildUrl("send/verify");
      const payload = {
        mobile: message.to,
        templateId: message.template!,
        parameters: buildNamedParameters(message.tokens, smsIrLegacyName),
      };

      this.log("info", "Sending verification SMS via SMS.ir", {
        to: maskPhone(message.to),
        template: message.template,
      });

      const response = await this.handleHttpRequest(() =>
        this.httpClient.post<SmsIrApiResponse>(url, payload, {
          headers: this.buildHeaders({
            "X-API-KEY": this.smsIrConfig.apiKey,
          }),
        }),
      );

      return this.processSmsIrResponse(response.data);
    } catch (error) {
      const envelope = this.envelopeFromHttpError(error);
      if (envelope) {
        return this.processSmsIrResponse(envelope);
      }

      this.log("error", "SMS.ir submission failed");
      return this.createExceptionResponse(error);
    }
  }

  /**
   * Look up delivery status with `GET send/{messageId}`.
   *
   * The `deliveryState` values are not in the published spec; the mapping is
   * conservative and every result is flagged `unverified`.
   */
  async getStatus(messageId: string): Promise<ISmsStatusResult> {
    try {
      const id = this.requireMessageId(messageId);
      const url = this.buildUrl(`send/${encodeURIComponent(id)}`);

      const response = await this.handleHttpRequest(() =>
        this.httpClient.get<SmsIrApiResponse>(url, {
          headers: this.buildHeaders({
            "X-API-KEY": this.smsIrConfig.apiKey,
          }),
        }),
      );

      const body = response.data;
      if (
        !body ||
        typeof body !== "object" ||
        body.status !== 1 ||
        !body.data ||
        typeof body.data !== "object"
      ) {
        return this.createStatusError(
          id,
          (body && typeof body === "object" && body.message) ||
            "SMS.ir status lookup failed",
          body,
        );
      }

      return {
        ...this.createStatusResult(
          id,
          body.data.deliveryState,
          SMSIR_DELIVERY_STATUSES,
          body,
        ),
        unverified: true,
      };
    } catch (error) {
      this.log("error", "SMS.ir status lookup failed");
      return this.createStatusError(String(messageId), error);
    }
  }

  private envelopeFromHttpError(error: unknown): SmsIrApiResponse | undefined {
    if (!(error instanceof HttpException)) return undefined;
    // A 5xx may come from a gateway after the request was forwarded.
    if (!error._status || error._status >= 500) return undefined;
    const body = error._originalError as SmsIrApiResponse | undefined;
    if (
      body &&
      typeof body === "object" &&
      typeof body.status === "number" &&
      body.status !== 1
    ) {
      return body;
    }
    return undefined;
  }

  /**
   * Process SMS.ir API response and convert to standard format
   */
  private processSmsIrResponse(response: SmsIrApiResponse): ISmsResponse {
    if (
      !response ||
      typeof response !== "object" ||
      typeof response.status !== "number"
    ) {
      return this.createUnparseableResponse(response);
    }

    if (response.status === 1) {
      // SMS.ir uses status 1 for success
      const messageId = response.data?.messageId;
      return this.createSuccessResponse(
        response,
        messageId === undefined || messageId === null
          ? undefined
          : String(messageId),
      );
    }

    const code = String(response.status);
    const rejection = SMSIR_REJECTIONS[code];
    return this.createErrorResponse(
      response.message || "Unknown error",
      `SMSIR_${code}`,
      response,
      rejection === "RECIPIENT" ? "recipient" : "provider_rejection",
      "rejected",
      {
        rejection: rejection || "OTHER",
        providerCode: code,
        unverified: Boolean(rejection),
      },
    );
  }
}
