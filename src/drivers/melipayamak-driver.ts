import { BaseSmsDriver } from "./base-driver";
import { ISmsMessage, ISmsResponse } from "../interfaces/sms-driver.interface";
import { IMelipayamakConfig } from "../interfaces/sms-config.interface";
import { IHttpClient } from "../interfaces/http-client.interface";
import { ISmsStatusResult } from "../interfaces/sms-outcome.interface";
import { DriverType } from "../types/driver-types";
import { maskPhone } from "../utils/phone-mask";
import { MELIPAYAMAK_DELIVERY_STATUSES } from "./delivery-status-maps";
import {
  isMelipayamakRecId,
  lookupMelipayamakSendError,
} from "./melipayamak-errors";
import { buildMelipayamakArgs } from "./pattern-tokens";

/**
 * Melipayamak REST API response envelope
 */
interface MelipayamakApiResponse {
  Value?: unknown;
  RetStatus?: unknown;
  StrRetStatus?: unknown;
}

/**
 * Melipayamak SMS driver implementation
 * Uses the REST BaseServiceNumber API for shared-service pattern messages and
 * GetDeliveries2 for delivery status.
 */
export class MelipayamakDriver extends BaseSmsDriver {
  protected readonly driverType = DriverType.MELIPAYAMAK;
  private readonly melipayamakConfig: IMelipayamakConfig;

  constructor(config: IMelipayamakConfig, httpClient: IHttpClient) {
    super(config, httpClient);
    this.melipayamakConfig = config;
  }

  /**
   * Send a pattern (shared service line) SMS message
   */
  async verify(message: ISmsMessage): Promise<ISmsResponse> {
    try {
      this.validateMessage(message);
      this.requirePattern(message);

      const payload = {
        ...this.credentials(),
        text: buildMelipayamakArgs(message.tokens).join(";"),
        to: message.to,
        bodyId: message.template!,
      };

      this.log("info", "Sending pattern SMS via Melipayamak", {
        to: maskPhone(message.to),
        template: message.template,
      });

      const response = await this.postForm("BaseServiceNumber", payload);
      return this.processSendResponse(response);
    } catch (error) {
      this.log("error", "Melipayamak submission failed");
      return this.createExceptionResponse(error);
    }
  }

  /**
   * Look up delivery status by recId (REST `GetDeliveries2`, one recId per call).
   */
  async getStatus(messageId: string): Promise<ISmsStatusResult> {
    try {
      // recIds exceed Number.MAX_SAFE_INTEGER: they stay strings end to end.
      const recId = this.requireMessageId(messageId, /^\d+$/);
      const response = await this.postForm("GetDeliveries2", {
        ...this.credentials(),
        recId,
      });

      if (
        !response ||
        typeof response !== "object" ||
        response.RetStatus !== 1 ||
        response.Value === undefined ||
        response.Value === null
      ) {
        return this.createStatusError(
          recId,
          "Melipayamak status lookup was not answered with a status",
          response,
        );
      }

      return this.createStatusResult(
        recId,
        response.Value,
        MELIPAYAMAK_DELIVERY_STATUSES,
        response,
      );
    } catch (error) {
      this.log("error", "Melipayamak status lookup failed");
      return this.createStatusError(String(messageId), error);
    }
  }

  /**
   * `username` plus the ApiKey when configured, otherwise the password. The
   * ApiKey travels in the `password` field (provider error 110).
   */
  private credentials(): { username: string; password: string } {
    return {
      username: this.melipayamakConfig.username,
      password:
        this.melipayamakConfig.apiKey || this.melipayamakConfig.password || "",
    };
  }

  private async postForm(
    endpoint: string,
    payload: Record<string, string>,
  ): Promise<MelipayamakApiResponse> {
    const response = await this.handleHttpRequest(() =>
      this.httpClient.request<MelipayamakApiResponse>({
        method: "POST",
        url: this.buildUrl(endpoint),
        data: new URLSearchParams(payload),
        headers: {
          ...this.buildHeaders(),
          "Content-Type": "application/x-www-form-urlencoded",
        },
      }),
    );
    return response.data;
  }

  /**
   * Convert a BaseServiceNumber response to the standard format.
   *
   * Success is ONLY a numeric recId longer than 15 digits in `Value`
   * (`RetStatus`/`StrRetStatus` alone prove nothing). A listed error code is a
   * definite rejection. Anything else is UNKNOWN: the message may have gone.
   */
  private processSendResponse(response: MelipayamakApiResponse): ISmsResponse {
    if (!response || typeof response !== "object") {
      return this.createUnparseableResponse(response);
    }

    const raw = response.Value;
    if (typeof raw !== "string" && typeof raw !== "number") {
      return this.createUnparseableResponse(response);
    }

    const value = String(raw).trim();

    if (isMelipayamakRecId(value)) {
      // A JSON number this large has already lost precision: accepted, but the
      // id cannot be trusted for status lookups.
      const messageId = typeof raw === "string" ? value : undefined;
      return this.createSuccessResponse(response, messageId);
    }

    const known = lookupMelipayamakSendError(value);
    if (known) {
      return this.createErrorResponse(
        known.message,
        `MELIPAYAMAK_${value}`,
        response,
        known.category === "RECIPIENT" ? "recipient" : "provider_rejection",
        "rejected",
        {
          rejection: known.category,
          providerCode: value,
          unverified: known.unverified,
        },
      );
    }

    return this.createErrorResponse(
      "Melipayamak returned neither a recId nor a known error code",
      "UNPARSEABLE_RESPONSE",
      response,
      "unparseable",
      "unknown",
      { providerCode: value.slice(0, 32) },
    );
  }
}
