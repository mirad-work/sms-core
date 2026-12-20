import { BaseSmsDriver } from "./base-driver";
import { ISmsMessage, ISmsResponse } from "../interfaces/sms-driver.interface";
import { IFarazSmsConfig } from "../interfaces/sms-config.interface";
import { IHttpClient } from "../interfaces/http-client.interface";
import {
  ISmsCallOptions,
  ISmsCreditResult,
  ISmsDriverOptions,
} from "../interfaces/sms-outcome.interface";
import {
  HttpException,
  MessageValidationException,
  SmsDriverException,
  SmsTransportException,
} from "../exceptions/sms-exceptions";
import { DriverType, HttpResponse } from "../types/driver-types";
import { toIranNationalMobile } from "../utils/phone-format";
import { buildNamedParameters, farazSmsLegacyName } from "./pattern-tokens";

/**
 * Faraz SMS API response envelope.
 */
interface FarazSmsApiResponse {
  status?: string;
  message?: unknown;
  data?:
    | {
        id?: string | number;
        balanceAmount?: unknown;
        balanceCount?: unknown;
        [key: string]: unknown;
      }
    | number
    | string
    | null;
}

const NATIONAL_MOBILE = /^09\d{9}$/;

/**
 * Faraz SMS driver implementation.
 * Uses the official REST API: pattern send, simple/bulk send, and account balance.
 * Authentication is the case-sensitive `Api-Key` header only.
 */
export class FarazSmsDriver extends BaseSmsDriver {
  protected readonly driverType = DriverType.FARAZSMS;
  private readonly farazSmsConfig: IFarazSmsConfig;

  constructor(
    config: IFarazSmsConfig,
    httpClient: IHttpClient,
    options?: ISmsDriverOptions,
  ) {
    super(config, httpClient, options);
    this.farazSmsConfig = config;
  }

  /**
   * Send a pattern (OTP) SMS. One request, no retry.
   */
  async verify(
    message: ISmsMessage,
    options: ISmsCallOptions = {},
  ): Promise<ISmsResponse> {
    const startedAt = Date.now();
    try {
      this.validateMessage(message);
      this.requirePattern(message);
      const lineNumber = this.requireLineNumber(message);
      const recipient = this.requireNationalMobile(message.to);

      const attributes: Record<string, string> = {};
      buildNamedParameters(message.tokens, farazSmsLegacyName).forEach(
        ({ name, value }) => {
          attributes[name] = value;
        },
      );

      const payload = {
        code: message.template!,
        recipient,
        attributes,
        line_number: lineNumber,
        number_format: "english",
      };

      this.logSubmit(message);
      const response = await this.postJson(
        "ws/v1/sms/pattern",
        payload,
        options,
      );
      return this.logOutcome(
        message,
        this.processSendResponse(response.data),
        startedAt,
      );
    } catch (error) {
      const envelope = this.envelopeFromHttpError(error);
      return this.logOutcome(
        message,
        envelope
          ? this.processSendResponse(envelope)
          : this.createExceptionResponse(error),
        startedAt,
      );
    }
  }

  /**
   * Send a simple text SMS to one recipient, or a bulk send when
   * `message.recipients` lists more than one number. One request, no retry.
   */
  async send(
    message: ISmsMessage,
    options: ISmsCallOptions = {},
  ): Promise<ISmsResponse> {
    const startedAt = Date.now();
    try {
      this.requireSimpleMessage(message);
      const lineNumber = this.requireLineNumber(message);
      const recipients = this.requireRecipients(message);

      const payload = {
        text: message.content!,
        recipients,
        line_number: lineNumber,
        number_format: "english",
      };

      this.logSubmit({ ...message, to: recipients[0] });
      const response = await this.postJson(
        "ws/v1/sms/simple",
        payload,
        options,
      );
      return this.logOutcome(
        { ...message, to: recipients[0] },
        this.processSendResponse(response.data),
        startedAt,
      );
    } catch (error) {
      const envelope = this.envelopeFromHttpError(error);
      return this.logOutcome(
        message,
        envelope
          ? this.processSendResponse(envelope)
          : this.createExceptionResponse(error),
        startedAt,
      );
    }
  }

  /** Remaining credit (`GET /ws/v1/account/balance`), in SMS units. */
  async getCredit(options: ISmsCallOptions = {}): Promise<ISmsCreditResult> {
    try {
      const response = await this.getJson("ws/v1/account/balance", options);
      const body = response.data;
      this.debugPayload("credit", body);

      if (
        !body ||
        typeof body !== "object" ||
        body.status !== "success" ||
        !body.data ||
        typeof body.data !== "object"
      ) {
        return this.createCreditError("Faraz SMS credit lookup failed");
      }
      return this.createCreditResult(body.data.balanceCount, "SMS");
    } catch (error) {
      return this.createCreditError(error);
    }
  }

  private authHeaders(): Record<string, string> {
    this.requireCredentials({
      apiKey: this.farazSmsConfig.apiKey,
      lineNumber: this.farazSmsConfig.lineNumber,
    });
    return this.buildHeaders({ "Api-Key": this.farazSmsConfig.apiKey });
  }

  private requireLineNumber(message: ISmsMessage): string {
    const lineNumber = message.from || this.farazSmsConfig.lineNumber;
    this.requireCredentials({
      apiKey: this.farazSmsConfig.apiKey,
      lineNumber,
    });
    return lineNumber;
  }

  private requireNationalMobile(phone: string): string {
    if (!phone) {
      throw new MessageValidationException(
        "Recipient phone number is required",
        "MISSING_RECIPIENT",
        "RECIPIENT",
      );
    }
    if (!/^[+\d][\d\s-()]*$/.test(phone)) {
      throw new MessageValidationException(
        "Invalid phone number format",
        "INVALID_RECIPIENT",
        "RECIPIENT",
      );
    }
    const national = toIranNationalMobile(phone);
    if (!NATIONAL_MOBILE.test(national)) {
      throw new MessageValidationException(
        "Invalid phone number format",
        "INVALID_RECIPIENT",
        "RECIPIENT",
      );
    }
    return national;
  }

  private requireSimpleMessage(message: ISmsMessage): void {
    if (!message) {
      throw new MessageValidationException("Message is required");
    }
    if (!message.content || message.content.trim() === "") {
      throw new MessageValidationException(
        "Content is required for simple SMS",
        "MISSING_CONTENT",
      );
    }
  }

  private requireRecipients(message: ISmsMessage): string[] {
    const raw =
      message.recipients && message.recipients.length > 0
        ? message.recipients
        : message.to
          ? [message.to]
          : [];
    if (raw.length === 0) {
      throw new MessageValidationException(
        "Recipient phone number is required",
        "MISSING_RECIPIENT",
        "RECIPIENT",
      );
    }
    return raw.map((phone) => this.requireNationalMobile(String(phone)));
  }

  private async postJson(
    endpoint: string,
    payload: unknown,
    options: ISmsCallOptions,
  ): Promise<HttpResponse<FarazSmsApiResponse>> {
    return this.requestJson("POST", endpoint, payload, options);
  }

  private async getJson(
    endpoint: string,
    options: ISmsCallOptions,
  ): Promise<HttpResponse<FarazSmsApiResponse>> {
    return this.requestJson("GET", endpoint, undefined, options);
  }

  /**
   * Faraz SMS answers a successful send with HTTP 200 or 201. Both are
   * accepted; every other status is raised as an HTTP error.
   */
  private async requestJson(
    method: "GET" | "POST",
    endpoint: string,
    data: unknown,
    options: ISmsCallOptions,
  ): Promise<HttpResponse<FarazSmsApiResponse>> {
    const headers = this.authHeaders();
    const url = this.buildUrl(endpoint);

    try {
      const response =
        method === "GET"
          ? await this.httpClient.get<FarazSmsApiResponse>(url, {
              headers,
              signal: options.signal,
              timeout: options.timeout,
            })
          : await this.httpClient.post<FarazSmsApiResponse>(url, data, {
              headers,
              signal: options.signal,
              timeout: options.timeout,
            });

      if (response.status < 200 || response.status >= 300) {
        throw new HttpException(
          response.status >= 300 && response.status < 400
            ? `HTTP ${response.status}: redirect not followed`
            : `HTTP ${response.status}`,
          response.status,
          response.data,
        );
      }

      return response;
    } catch (error) {
      if (
        error instanceof HttpException ||
        error instanceof SmsTransportException
      ) {
        throw error;
      }

      throw new SmsDriverException(
        `HTTP request failed: ${(error as Error).message}`,
        error,
        "HTTP_REQUEST_FAILED",
      );
    }
  }

  private envelopeFromHttpError(
    error: unknown,
  ): FarazSmsApiResponse | undefined {
    if (!(error instanceof HttpException)) return undefined;
    // A 5xx may come from a gateway after the request was forwarded.
    // A 3xx is a redirect that was not followed, not a provider answer.
    // 401 and 403 keep the HTTP classification (fault ACCOUNT).
    if (
      !error._status ||
      error._status < 400 ||
      error._status >= 500 ||
      error._status === 401 ||
      error._status === 403
    ) {
      return undefined;
    }
    const body = error._originalError as FarazSmsApiResponse | undefined;
    if (
      body &&
      typeof body === "object" &&
      (body.status === "error" || body.status === "success")
    ) {
      return body;
    }
    return undefined;
  }

  /**
   * Convert a Faraz SMS send response to the standard format.
   * Success is `status: "success"` plus a readable `data.id`.
   */
  private processSendResponse(response: FarazSmsApiResponse): ISmsResponse {
    if (!response || typeof response !== "object") {
      return this.createUnparseableResponse(response);
    }

    if (response.status === "success") {
      const messageId =
        response.data && typeof response.data === "object"
          ? response.data.id
          : undefined;
      return this.createSuccessResponse(response, messageId);
    }

    if (response.status === "error") {
      return this.createErrorResponse(
        "Faraz SMS refused the message",
        "FARAZSMS_ERROR",
        response,
        "provider_rejection",
        "rejected",
        { fault: "PROVIDER", unverified: true },
      );
    }

    return this.createUnparseableResponse(response);
  }
}
