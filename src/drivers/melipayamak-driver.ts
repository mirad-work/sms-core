import { BaseSmsDriver } from "./base-driver";
import { ISmsMessage, ISmsResponse } from "../interfaces/sms-driver.interface";
import { IMelipayamakConfig } from "../interfaces/sms-config.interface";
import { IHttpClient } from "../interfaces/http-client.interface";
import {
  ISmsCallOptions,
  ISmsCreditResult,
  ISmsDriverOptions,
  ISmsStatusResult,
} from "../interfaces/sms-outcome.interface";
import { DriverType } from "../types/driver-types";
import { toIranNationalMobile } from "../utils/phone-format";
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
 * Uses the REST BaseServiceNumber API for shared-service pattern messages,
 * GetDeliveries2 for delivery status and GetCredit for the balance.
 */
export class MelipayamakDriver extends BaseSmsDriver {
  protected readonly driverType = DriverType.MELIPAYAMAK;
  private readonly melipayamakConfig: IMelipayamakConfig;

  constructor(
    config: IMelipayamakConfig,
    httpClient: IHttpClient,
    options?: ISmsDriverOptions,
  ) {
    super(config, httpClient, options);
    this.melipayamakConfig = config;
  }

  /**
   * Send a pattern (shared service line) SMS message. One request, no retry.
   */
  async verify(
    message: ISmsMessage,
    options: ISmsCallOptions = {},
  ): Promise<ISmsResponse> {
    const startedAt = Date.now();
    try {
      this.validateMessage(message);
      this.requirePattern(message);

      const payload = {
        ...this.credentials(),
        text: buildMelipayamakArgs(message.tokens).join(";"),
        to: toIranNationalMobile(message.to),
        bodyId: message.template!,
      };

      this.logSubmit(message);
      const response = await this.postForm(
        "BaseServiceNumber",
        payload,
        options,
      );
      return this.logOutcome(
        message,
        this.processSendResponse(response),
        startedAt,
      );
    } catch (error) {
      return this.logOutcome(
        message,
        this.createExceptionResponse(error),
        startedAt,
      );
    }
  }

  /**
   * Look up delivery status by recId (REST `GetDeliveries2`, one recId per call).
   */
  async getStatus(
    messageId: string,
    options: ISmsCallOptions = {},
  ): Promise<ISmsStatusResult> {
    try {
      // recIds exceed Number.MAX_SAFE_INTEGER: they stay strings end to end.
      const recId = this.requireMessageId(messageId, /^\d+$/);
      const response = await this.postForm(
        "GetDeliveries2",
        { ...this.credentials(), recId },
        options,
      );
      this.debugPayload("status", response);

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
        );
      }

      return this.createStatusResult(
        recId,
        response.Value,
        MELIPAYAMAK_DELIVERY_STATUSES,
      );
    } catch (error) {
      return this.createStatusError(String(messageId), error);
    }
  }

  /** Remaining credit (REST `GetCredit`), in SMS units. */
  async getCredit(options: ISmsCallOptions = {}): Promise<ISmsCreditResult> {
    try {
      const response = await this.postForm(
        "GetCredit",
        this.credentials(),
        options,
      );
      this.debugPayload("credit", response);

      if (
        !response ||
        typeof response !== "object" ||
        response.RetStatus !== 1
      ) {
        return this.createCreditError("Melipayamak credit lookup failed");
      }
      return this.createCreditResult(response.Value, "SMS");
    } catch (error) {
      return this.createCreditError(error);
    }
  }

  /**
   * `username` plus the ApiKey when configured, otherwise the password. The
   * ApiKey travels in the `password` field (provider error 110).
   */
  private credentials(): { username: string; password: string } {
    const credentials = {
      username: this.melipayamakConfig.username,
      password:
        this.melipayamakConfig.apiKey || this.melipayamakConfig.password || "",
    };
    this.requireCredentials({
      username: credentials.username,
      "password or apiKey": credentials.password,
    });
    return credentials;
  }

  private async postForm(
    endpoint: string,
    payload: Record<string, string>,
    options: ISmsCallOptions,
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
        signal: options.signal,
        timeout: options.timeout,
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

    // With no usable Value, RetStatus is the only code the provider gave. It
    // is kept only when it is a short integer; never as text.
    const retStatus = /^-?\d{1,6}$/.test(String(response.RetStatus).trim())
      ? `RetStatus:${String(response.RetStatus).trim()}`
      : undefined;

    const raw = response.Value;
    if (typeof raw !== "string" && typeof raw !== "number") {
      return this.createUnparseableResponse(response, retStatus);
    }

    const value = String(raw).trim();
    if (value === "") {
      return this.createUnparseableResponse(response, retStatus);
    }

    if (isMelipayamakRecId(value)) {
      // HttpClient hands long integers over as exact strings. A recId that is
      // still a JSON number (another HTTP client) has lost digits, and
      // createSuccessResponse then reports UNKNOWN instead of a wrong id.
      return this.createSuccessResponse(response, raw);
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
          fault: known.category,
          providerCode: value,
          unverified: known.unverified,
        },
      );
    }

    // `Value` can hold arbitrary provider text. Only an integer code is
    // passed on; text never reaches providerCode, logs or the error message.
    return this.createUnparseableResponse(
      response,
      /^-?\d{1,10}$/.test(value) ? value : "NON_NUMERIC_VALUE",
    );
  }
}
