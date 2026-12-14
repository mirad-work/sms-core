import { BaseSmsDriver } from "./base-driver";
import { ISmsMessage, ISmsResponse } from "../interfaces/sms-driver.interface";
import { IKavenegarConfig } from "../interfaces/sms-config.interface";
import { IHttpClient } from "../interfaces/http-client.interface";
import {
  ISmsStatusResult,
  SmsRejectionCategory,
} from "../interfaces/sms-outcome.interface";
import { HttpException } from "../exceptions/sms-exceptions";
import { DriverType } from "../types/driver-types";
import { buildUrlWithParams } from "../utils/url-utils";
import { maskPhone } from "../utils/phone-mask";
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

/** Kavenegar `return.status` codes with a known rejection category. */
const KAVENEGAR_REJECTIONS: Readonly<Record<string, SmsRejectionCategory>> = {
  "401": "ACCOUNT", // account disabled
  "403": "ACCOUNT", // invalid API key
  "407": "ACCOUNT", // IP/access restriction
  "411": "RECIPIENT", // invalid receptor
  "418": "CREDIT", // insufficient credit
  "422": "PATTERN", // unsupported character in data
  "424": "PATTERN", // template not found or not approved
  "426": "ACCOUNT", // advanced service required
  "428": "PATTERN", // token not usable for a voice call
  "431": "PATTERN", // invalid token structure
  "432": "PATTERN", // token parameter not found in template
};

/**
 * Kavenegar SMS driver implementation
 * Implements the Iranian Kavenegar SMS API
 */
export class KavenegarDriver extends BaseSmsDriver {
  protected readonly driverType = DriverType.KAVENEGAR;
  private readonly kavenegarConfig: IKavenegarConfig;

  constructor(config: IKavenegarConfig, httpClient: IHttpClient) {
    super(config, httpClient);
    this.kavenegarConfig = config;
  }

  /**
   * Send a template-based SMS message (verify/lookup)
   */
  async verify(message: ISmsMessage): Promise<ISmsResponse> {
    try {
      this.validateMessage(message);
      this.requirePattern(message);

      const url = buildUrlWithParams(
        this.buildUrl(`${this.kavenegarConfig.apiKey}/verify/lookup.json`),
        {
          receptor: message.to,
          template: message.template!,
          ...buildKavenegarTokens(message.tokens),
        },
      );

      this.log("info", "Sending verification SMS via Kavenegar", {
        to: maskPhone(message.to),
        template: message.template,
      });

      const response = await this.handleHttpRequest(() =>
        this.httpClient.get<KavenegarApiResponse>(url, {
          headers: this.buildHeaders(),
        }),
      );

      return this.processKavenegarResponse(response.data);
    } catch (error) {
      // Kavenegar answers refusals with a non-2xx HTTP status and its usual
      // JSON envelope: that is a definite provider answer, not an HTTP failure.
      const envelope = this.envelopeFromHttpError(error);
      if (envelope) {
        return this.processKavenegarResponse(envelope);
      }

      this.log("error", "Kavenegar submission failed");
      return this.createExceptionResponse(error);
    }
  }

  async getStatus(messageId: string): Promise<ISmsStatusResult> {
    const [result] = await this.getStatuses([messageId]);
    return result;
  }

  /**
   * Look up delivery status with `sms/status` (up to 500 ids per call; the
   * provider keeps statuses for 48 hours).
   */
  async getStatuses(
    messageIds: readonly string[],
  ): Promise<ISmsStatusResult[]> {
    const max = this.capabilities.maxStatusBatch || 500;
    const results: ISmsStatusResult[] = [];

    for (let start = 0; start < messageIds.length; start += max) {
      results.push(
        ...(await this.lookupStatuses(messageIds.slice(start, start + max))),
      );
    }

    return results;
  }

  private async lookupStatuses(
    messageIds: readonly string[],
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

    const looked = ids.length ? await this.requestStatuses(ids) : [];
    let next = 0;
    return messageIds.map((_, index) => invalid.get(index) || looked[next++]);
  }

  private async requestStatuses(ids: string[]): Promise<ISmsStatusResult[]> {
    try {
      const url = buildUrlWithParams(
        this.buildUrl(`${this.kavenegarConfig.apiKey}/sms/status.json`),
        { messageid: ids.join(",") },
      );

      const response = await this.handleHttpRequest(() =>
        this.httpClient.get<KavenegarApiResponse>(url, {
          headers: this.buildHeaders(),
        }),
      );

      const data = response.data;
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
            data,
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
          item,
          item.statustext,
        );
      });
    } catch (error) {
      this.log("error", "Kavenegar status lookup failed");
      const envelope = this.envelopeFromHttpError(error);
      return ids.map((id) =>
        envelope
          ? this.createStatusError(
              id,
              envelope.return?.message || "Kavenegar status lookup failed",
              envelope,
            )
          : this.createStatusError(id, error),
      );
    }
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

    if (status >= 500) {
      return this.createErrorResponse(
        response.return?.message || "Kavenegar server error",
        `KAVENEGAR_${status}`,
        response,
        "provider_rejection",
        "unknown",
        { providerCode: String(status) },
      );
    }

    const rejection = KAVENEGAR_REJECTIONS[String(status)] || "OTHER";
    return this.createErrorResponse(
      response.return?.message || "Unknown error",
      `KAVENEGAR_${status}`,
      response,
      rejection === "RECIPIENT" ? "recipient" : "provider_rejection",
      "rejected",
      { rejection, providerCode: String(status) },
    );
  }
}
