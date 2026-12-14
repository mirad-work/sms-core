import fetch, { RequestInit } from "node-fetch";
import { IHttpClient } from "../interfaces/http-client.interface";
import { HttpRequestConfig, HttpResponse } from "../types/driver-types";
import { SmsTransportException } from "../exceptions/sms-exceptions";
import { parseJsonLossless } from "./lossless-json";

const NOT_SENT_ERROR_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
]);

/**
 * Framework-agnostic HTTP client implementation using node-fetch
 * This can be easily replaced with any other HTTP library
 */
export class HttpClient implements IHttpClient {
  private readonly defaultTimeout: number;

  constructor(timeout = 10000) {
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new Error("Timeout must be a positive number");
    }
    this.defaultTimeout = timeout;
  }

  async request<T = unknown>(
    config: HttpRequestConfig,
  ): Promise<HttpResponse<T>> {
    const {
      method,
      url,
      headers = {},
      data,
      timeout = this.defaultTimeout,
    } = config;

    this.validateRequestConfig(config);

    const requestOptions: RequestInit = {
      method,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...headers,
      },
      body: this.serializeRequestBody(data, headers),
      // Never follow a redirect: it would replay credentials and the message
      // to a host the caller did not configure. The 3xx is returned as is.
      redirect: "manual",
    };

    // One controller serves both the timeout and the caller's AbortSignal.
    const { signal } = config;
    if (signal?.aborted) {
      throw new SmsTransportException(
        "Request aborted before it was sent",
        "aborted",
        undefined,
        false,
      );
    }

    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeout);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    requestOptions.signal = controller.signal;

    try {
      const response = await fetch(url, requestOptions);
      const redirected = response.status >= 300 && response.status < 400;
      const responseData = redirected
        ? (undefined as unknown as T)
        : await this.parseResponse<T>(response);

      // Convert node-fetch headers to plain object
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value: string, key: string) => {
        responseHeaders[key] = value;
      });

      return {
        data: responseData,
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      };
    } catch (error) {
      const err = error as Error;
      if (err.name === "AbortError" || controller.signal.aborted) {
        if (timedOut) {
          throw new SmsTransportException(
            `Request timed out after ${timeout}ms`,
            "timeout",
            error,
          );
        }
        // Cancelled by the caller mid-flight: the request may have arrived.
        throw new SmsTransportException("Request aborted", "aborted", error);
      }

      // DNS failures and refused connections happen before any byte of the
      // request leaves, so the provider cannot have accepted the message.
      const code = (error as { code?: unknown }).code;
      const requestSent = !(
        typeof code === "string" && NOT_SENT_ERROR_CODES.has(code)
      );

      throw new SmsTransportException(
        "Network request failed",
        "network",
        error,
        requestSent,
      );
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async get<T = unknown>(
    url: string,
    config: Partial<HttpRequestConfig> = {},
  ): Promise<HttpResponse<T>> {
    return this.request<T>({
      method: "GET",
      url,
      ...config,
    });
  }

  async post<T = unknown>(
    url: string,
    data?: unknown,
    config: Partial<HttpRequestConfig> = {},
  ): Promise<HttpResponse<T>> {
    return this.request<T>({
      method: "POST",
      url,
      data,
      ...config,
    });
  }

  async put<T = unknown>(
    url: string,
    data?: unknown,
    config: Partial<HttpRequestConfig> = {},
  ): Promise<HttpResponse<T>> {
    return this.request<T>({
      method: "PUT",
      url,
      data,
      ...config,
    });
  }

  async delete<T = unknown>(
    url: string,
    config: Partial<HttpRequestConfig> = {},
  ): Promise<HttpResponse<T>> {
    return this.request<T>({
      method: "DELETE",
      url,
      ...config,
    });
  }

  /**
   * Serialize request body based on content type
   */
  private serializeRequestBody(
    data: unknown,
    headers: Record<string, string>,
  ): string | undefined {
    if (data === undefined || data === null) {
      return undefined;
    }

    const contentType = headers["Content-Type"] || "";

    if (data instanceof URLSearchParams) {
      return data.toString();
    }

    if (contentType.includes("application/x-www-form-urlencoded")) {
      if (typeof data === "string") {
        return data;
      }

      if (typeof data === "object") {
        return new URLSearchParams(data as Record<string, string>).toString();
      }
    }

    if (typeof data === "string") {
      return data;
    }

    return JSON.stringify(data);
  }

  /**
   * Validate request configuration
   */
  private validateRequestConfig(config: HttpRequestConfig): void {
    if (!config.url) {
      throw new Error("URL is required");
    }

    if (!config.method) {
      throw new Error("HTTP method is required");
    }

    if (
      config.timeout !== undefined &&
      (!Number.isFinite(config.timeout) || config.timeout <= 0)
    ) {
      throw new Error("Timeout must be a positive number");
    }

    try {
      new URL(config.url);
    } catch {
      throw new Error("Invalid URL format");
    }
  }

  /**
   * Parse response data based on content type
   */
  private async parseResponse<T>(response: fetch.Response): Promise<T> {
    const contentType = response.headers.get("content-type");

    if (contentType && contentType.includes("application/json")) {
      // Long integer ids must survive parsing digit for digit.
      return parseJsonLossless(await response.text()) as T;
    } else {
      return (await response.text()) as unknown as T;
    }
  }
}
