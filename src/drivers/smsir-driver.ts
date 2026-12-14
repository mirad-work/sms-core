import { BaseSmsDriver } from "./base-driver";
import { ISmsMessage, ISmsResponse } from "../interfaces/sms-driver.interface";
import { ISmsIrConfig } from "../interfaces/sms-config.interface";
import { IHttpClient } from "../interfaces/http-client.interface";
import {
  ISmsCallOptions,
  ISmsCreditResult,
  ISmsDriverOptions,
  ISmsStatusResult,
  SmsFault,
} from "../interfaces/sms-outcome.interface";
import { HttpException } from "../exceptions/sms-exceptions";
import { DriverType } from "../types/driver-types";
import { toIranNationalMobile } from "../utils/phone-format";
import { SMSIR_DELIVERY_STATUSES } from "./delivery-status-maps";
import { buildNamedParameters, smsIrLegacyName } from "./pattern-tokens";

/**
 * SMS.ir API response structures
 */
interface SmsIrApiResponse {
  status?: number;
  message?: string;
  data?:
    | {
        messageId?: string | number;
        deliveryState?: number | string | null;
        [key: string]: unknown;
      }
    | number
    | null;
}

/**
 * SMS.ir `status` codes with a fault category.
 *
 * unverified: taken from the provider's error list, not from live responses;
 * every response classified through this table carries `unverified: true`.
 * Unlisted codes are `OTHER`.
 */
const SMSIR_REJECTIONS: Readonly<Record<string, SmsFault>> = {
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

  constructor(
    config: ISmsIrConfig,
    httpClient: IHttpClient,
    options?: ISmsDriverOptions,
  ) {
    super(config, httpClient, options);
    this.smsIrConfig = config;
  }

  /**
   * Send a template-based SMS message (send/verify). One request, no retry.
   */
  async verify(
    message: ISmsMessage,
    options: ISmsCallOptions = {},
  ): Promise<ISmsResponse> {
    const startedAt = Date.now();
    try {
      this.validateMessage(message);
      this.requirePattern(message);

      const url = this.buildUrl("send/verify");
      const payload = {
        mobile: toIranNationalMobile(message.to),
        templateId: message.template!,
        parameters: buildNamedParameters(message.tokens, smsIrLegacyName),
      };

      const headers = this.authHeaders();

      this.logSubmit(message);
      const response = await this.handleHttpRequest(() =>
        this.httpClient.post<SmsIrApiResponse>(url, payload, {
          headers,
          signal: options.signal,
          timeout: options.timeout,
        }),
      );

      return this.logOutcome(
        message,
        this.processSmsIrResponse(response.data),
        startedAt,
      );
    } catch (error) {
      const envelope = this.envelopeFromHttpError(error);
      return this.logOutcome(
        message,
        envelope
          ? this.processSmsIrResponse(envelope)
          : this.createExceptionResponse(error),
        startedAt,
      );
    }
  }

  /**
   * Look up delivery status with `GET send/{messageId}`.
   *
   * The `deliveryState` values are not in the published spec; the mapping is
   * conservative and every result is flagged `unverified`.
   */
  async getStatus(
    messageId: string,
    options: ISmsCallOptions = {},
  ): Promise<ISmsStatusResult> {
    try {
      const id = this.requireMessageId(messageId);
      const body = await this.getJson(
        `send/${encodeURIComponent(id)}`,
        options,
      );
      this.debugPayload("status", body);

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
        );
      }

      return {
        ...this.createStatusResult(
          id,
          body.data.deliveryState,
          SMSIR_DELIVERY_STATUSES,
        ),
        unverified: true,
      };
    } catch (error) {
      return this.createStatusError(String(messageId), error);
    }
  }

  /** Remaining credit (`GET credit`), in SMS units. */
  async getCredit(options: ISmsCallOptions = {}): Promise<ISmsCreditResult> {
    try {
      const body = await this.getJson("credit", options);
      this.debugPayload("credit", body);

      if (!body || typeof body !== "object" || body.status !== 1) {
        return this.createCreditError("SMS.ir credit lookup failed");
      }
      return this.createCreditResult(
        typeof body.data === "object" ? undefined : body.data,
        "SMS",
      );
    } catch (error) {
      return this.createCreditError(error);
    }
  }

  private authHeaders(): Record<string, string> {
    this.requireCredentials({ apiKey: this.smsIrConfig.apiKey });
    return this.buildHeaders({ "X-API-KEY": this.smsIrConfig.apiKey });
  }

  private async getJson(
    endpoint: string,
    options: ISmsCallOptions,
  ): Promise<SmsIrApiResponse> {
    const headers = this.authHeaders();
    const response = await this.handleHttpRequest(() =>
      this.httpClient.get<SmsIrApiResponse>(this.buildUrl(endpoint), {
        headers,
        signal: options.signal,
        timeout: options.timeout,
      }),
    );
    return response.data;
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
      const messageId =
        response.data && typeof response.data === "object"
          ? response.data.messageId
          : undefined;
      return this.createSuccessResponse(
        response,
        messageId === undefined || messageId === null
          ? undefined
          : String(messageId),
      );
    }

    const code = String(response.status);
    const fault = SMSIR_REJECTIONS[code];
    if (!fault) {
      // No classification for this code: not a proven refusal.
      return this.createUnclassifiedResponse(
        response.message || "SMS.ir error",
        `SMSIR_${code}`,
        response,
        code,
      );
    }

    return this.createErrorResponse(
      response.message || "Unknown error",
      `SMSIR_${code}`,
      response,
      fault === "RECIPIENT" ? "recipient" : "provider_rejection",
      "rejected",
      // The whole SMS.ir table is unverified, so never fallback eligible.
      { fault, providerCode: code, unverified: true },
    );
  }
}
