import { BaseSmsDriver } from "./base-driver";
import { ISmsMessage, ISmsResponse } from "../interfaces/sms-driver.interface";
import { IKavenegarConfig } from "../interfaces/sms-config.interface";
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
import { buildUrlWithParams } from "../utils/url-utils";
import { toIranNationalMobile } from "../utils/phone-format";
import { KAVENEGAR_DELIVERY_STATUSES } from "./delivery-status-maps";
import { buildKavenegarTokens } from "./pattern-tokens";

/**
 * Kavenegar SMS API response structures
 */
interface KavenegarApiResponse {
  return?: {
    status?: number;
    message?: string;
  };
  entries?: Array<{
    messageid?: number | string;
    status?: number;
    statustext?: string;
  }> | null;
}

/**
 * Kavenegar `return.status` codes with a known classification. A code that is
 * not listed here is reported as UNKNOWN, never as a rejection.
 *
 * `unverified` marks codes taken from the general error list from memory, not
 * from the fetched verify/lookup documentation; they are never fallback
 * eligible until confirmed.
 */
const KAVENEGAR_REJECTIONS: Readonly<
  Record<string, { fault: SmsFault; unverified?: true }>
> = {
  "400": { fault: "PROVIDER", unverified: true }, // incomplete parameters
  "401": { fault: "ACCOUNT", unverified: true }, // account disabled
  "403": { fault: "ACCOUNT", unverified: true }, // invalid API key
  "406": { fault: "PROVIDER", unverified: true }, // required parameter empty
  "407": { fault: "ACCOUNT", unverified: true }, // IP/access restriction
  "411": { fault: "RECIPIENT" }, // invalid receptor
  "418": { fault: "CREDIT" }, // insufficient credit
  "422": { fault: "PATTERN" }, // unsupported character in data
  "424": { fault: "PATTERN" }, // template not found or not approved
  "426": { fault: "ACCOUNT" }, // advanced service required
  "428": { fault: "PATTERN" }, // token not usable for a voice call
  "431": { fault: "PATTERN" }, // invalid token structure
  "432": { fault: "PATTERN" }, // token parameter not found in template
};

/**
 * Kavenegar SMS driver implementation
 * Implements the Iranian Kavenegar SMS API
 */
export class KavenegarDriver extends BaseSmsDriver {
  protected readonly driverType = DriverType.KAVENEGAR;
  private readonly kavenegarConfig: IKavenegarConfig;

  constructor(
    config: IKavenegarConfig,
    httpClient: IHttpClient,
    options?: ISmsDriverOptions,
  ) {
    super(config, httpClient, options);
    this.kavenegarConfig = config;
  }

  /**
   * Send a template-based SMS message (verify/lookup). One request, no retry.
   */
  async verify(
    message: ISmsMessage,
    options: ISmsCallOptions = {},
  ): Promise<ISmsResponse> {
    const startedAt = Date.now();
    try {
      this.validateMessage(message);
      this.requirePattern(message);
      this.requireApiKey();

      const url = buildUrlWithParams(
        this.buildUrl(`${this.kavenegarConfig.apiKey}/verify/lookup.json`),
        {
          receptor: toIranNationalMobile(message.to),
          template: message.template!,
          ...buildKavenegarTokens(message.tokens),
        },
      );

      this.logSubmit(message);
      const response = await this.handleHttpRequest(() =>
        this.httpClient.get<KavenegarApiResponse>(url, {
          headers: this.buildHeaders(),
          signal: options.signal,
          timeout: options.timeout,
        }),
      );

      return this.logOutcome(
        message,
        this.processKavenegarResponse(response.data),
        startedAt,
      );
    } catch (error) {
      // Kavenegar answers refusals with a non-2xx HTTP status and its usual
      // JSON envelope: that is a definite provider answer, not an HTTP failure.
      const envelope = this.envelopeFromHttpError(error);
      return this.logOutcome(
        message,
        envelope
          ? this.processKavenegarResponse(envelope)
          : this.createExceptionResponse(error),
        startedAt,
      );
    }
  }

  async getStatus(
    messageId: string,
    options?: ISmsCallOptions,
  ): Promise<ISmsStatusResult> {
    const [result] = await this.getStatuses([messageId], options);
    return result;
  }

  /**
   * Look up delivery status with `sms/status` (up to 500 ids per call; the
   * provider keeps statuses for 48 hours).
   */
  async getStatuses(
    messageIds: readonly string[],
    options: ISmsCallOptions = {},
  ): Promise<ISmsStatusResult[]> {
    const max = this.capabilities.maxStatusBatch || 500;
    const results: ISmsStatusResult[] = [];

    for (let start = 0; start < messageIds.length; start += max) {
      results.push(
        ...(await this.lookupStatuses(
          messageIds.slice(start, start + max),
          options,
        )),
      );
    }

    return results;
  }

  /** Remaining credit (`account/info`), in rials. */
  async getCredit(options: ISmsCallOptions = {}): Promise<ISmsCreditResult> {
    try {
      this.requireApiKey();
      const response = await this.handleHttpRequest(() =>
        this.httpClient.get<{
          return?: { status?: number; message?: string };
          entries?: { remaincredit?: unknown } | null;
        }>(this.buildUrl(`${this.kavenegarConfig.apiKey}/account/info.json`), {
          headers: this.buildHeaders(),
          signal: options.signal,
          timeout: options.timeout,
        }),
      );
      const data = response.data;
      this.debugPayload("credit", data);

      if (!data || typeof data !== "object" || data.return?.status !== 200) {
        return this.createCreditError("Kavenegar credit lookup failed");
      }
      return this.createCreditResult(data.entries?.remaincredit, "IRR");
    } catch (error) {
      return this.createCreditError(error);
    }
  }

  private async lookupStatuses(
    messageIds: readonly string[],
    options: ISmsCallOptions,
  ): Promise<ISmsStatusResult[]> {
    // Validate each id on its own: one malformed id must not fail the batch.
    const invalid = new Map<number, ISmsStatusResult>();
    const ids: string[] = [];
    messageIds.forEach((messageId, index) => {
      try {
        ids.push(this.requireMessageId(messageId, /^\d+$/));
      } catch (error) {
        invalid.set(index, this.createStatusError(String(messageId), error));
      }
    });

    const looked = ids.length ? await this.requestStatuses(ids, options) : [];
    let next = 0;
    return messageIds.map((_, index) => invalid.get(index) || looked[next++]);
  }

  private async requestStatuses(
    ids: string[],
    options: ISmsCallOptions,
  ): Promise<ISmsStatusResult[]> {
    try {
      this.requireApiKey();
      const url = buildUrlWithParams(
        this.buildUrl(`${this.kavenegarConfig.apiKey}/sms/status.json`),
        { messageid: ids.join(",") },
      );

      const response = await this.handleHttpRequest(() =>
        this.httpClient.get<KavenegarApiResponse>(url, {
          headers: this.buildHeaders(),
          signal: options.signal,
          timeout: options.timeout,
        }),
      );

      const data = response.data;
      this.debugPayload("status", data);
      if (
        !data ||
        typeof data !== "object" ||
        data.return?.status !== 200 ||
        !Array.isArray(data.entries)
      ) {
        return ids.map((id) =>
          this.createStatusError(
            id,
            data?.return?.message || "Kavenegar status lookup failed",
          ),
        );
      }

      return ids.map((id) => {
        const item = data.entries!.find(
          (candidate) => String(candidate?.messageid) === id,
        );
        if (!item) {
          return this.createStatusError(
            id,
            "Kavenegar did not return a status for this message id",
          );
        }
        return this.createStatusResult(
          id,
          item.status,
          KAVENEGAR_DELIVERY_STATUSES,
        );
      });
    } catch (error) {
      const envelope = this.envelopeFromHttpError(error);
      return ids.map((id) =>
        envelope
          ? this.createStatusError(
              id,
              envelope.return?.message || "Kavenegar status lookup failed",
            )
          : this.createStatusError(id, error),
      );
    }
  }

  private requireApiKey(): void {
    this.requireCredentials({ apiKey: this.kavenegarConfig.apiKey });
  }

  private envelopeFromHttpError(
    error: unknown,
  ): KavenegarApiResponse | undefined {
    if (!(error instanceof HttpException)) return undefined;
    // A 5xx may come from a gateway after the request was forwarded.
    if (!error._status || error._status >= 500) return undefined;
    const body = error._originalError as KavenegarApiResponse | undefined;
    if (
      body &&
      typeof body === "object" &&
      body.return &&
      typeof body.return === "object" &&
      typeof body.return.status === "number" &&
      body.return.status !== 200
    ) {
      return body;
    }
    return undefined;
  }

  /**
   * Process Kavenegar API response and convert to standard format
   */
  private processKavenegarResponse(
    response: KavenegarApiResponse,
  ): ISmsResponse {
    const status = response?.return?.status;
    if (
      !response ||
      typeof response !== "object" ||
      typeof status !== "number"
    ) {
      return this.createUnparseableResponse(response);
    }

    if (status === 200) {
      const messageId = response.entries?.[0]?.messageid;
      return this.createSuccessResponse(
        response,
        messageId === undefined || messageId === null
          ? undefined
          : String(messageId),
      );
    }

    const code = String(status);
    const known = status < 500 ? KAVENEGAR_REJECTIONS[code] : undefined;
    if (!known) {
      // A 5xx, or a code with no classification: not a proven refusal.
      return this.createUnclassifiedResponse(
        response.return?.message || "Kavenegar error",
        `KAVENEGAR_${code}`,
        response,
        code,
      );
    }

    return this.createErrorResponse(
      response.return?.message || "Unknown error",
      `KAVENEGAR_${code}`,
      response,
      known.fault === "RECIPIENT" ? "recipient" : "provider_rejection",
      "rejected",
      { fault: known.fault, providerCode: code, unverified: known.unverified },
    );
  }
}
