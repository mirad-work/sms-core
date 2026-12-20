import { DriverType } from "../types/driver-types";
import { ISmsFallbackConfig } from "./sms-fallback.interface";
import {
  SmsDebugHook,
  SmsDeliveryStatus,
  SmsLogger,
} from "./sms-outcome.interface";

/**
 * Kavenegar provider configuration
 */
export interface IKavenegarConfig {
  url: string;
  apiKey: string;
  lineNumber?: string;
}

/**
 * SMS.ir provider configuration
 */
export interface ISmsIrConfig {
  url: string;
  apiKey: string;
  lineNumber?: string;
}

/**
 * Melipayamak provider configuration
 */
export interface IMelipayamakConfig {
  url: string;
  username: string;
  /** Panel password. Optional when `apiKey` is set. */
  password?: string;
  /**
   * Web-service ApiKey. When set it is sent in place of the password on the
   * same REST host; `username` is still required. The provider's error 110
   * ("use the ApiKey instead of the password") is the only documentation of
   * this, so the wire format is unverified until checked live.
   */
  apiKey?: string;
}

/**
 * IPPanel provider configuration
 */
export interface IIppanelConfig {
  url: string;
  apiKey: string;
  lineNumber: string;
}

/**
 * Faraz SMS provider configuration.
 * Authentication uses the web-service API key only.
 */
export interface IFarazSmsConfig {
  url: string;
  apiKey: string;
  lineNumber: string;
}

/**
 * Mock driver configuration (for testing)
 */
export interface IMockConfig {
  shouldFail?: boolean;
  delay?: number;
  failureMode?: "rejected" | "timeout" | "network" | "unexpected";
  /** Delivery status reported by `getStatus()` for sent messages. Default `DELIVERED`. */
  deliveryStatus?: SmsDeliveryStatus;
  /** Credit reported by `getCredit()`. Default 1000. */
  credit?: number;
}

/**
 * Main SMS service configuration
 */
export interface ISmsConfig {
  /** Default driver to use when none is specified */
  defaultDriver: DriverType;
  /** Global timeout for HTTP requests (in milliseconds) */
  timeout?: number;
  /** Explicit opt-in multi-provider submission fallback policy. */
  fallback?: ISmsFallbackConfig;
  /**
   * Receives safe log events (ids, normalised codes, masked destinations).
   * Omit for the built-in masked console logger; `false` silences logging.
   */
  logger?: SmsLogger | false;
  /** Opt-in hook receiving redacted provider response bodies. */
  debug?: SmsDebugHook;
  /** Provider-specific configurations */
  drivers: {
    kavenegar?: IKavenegarConfig;
    smsir?: ISmsIrConfig;
    melipayamak?: IMelipayamakConfig;
    ippanel?: IIppanelConfig;
    farazsms?: IFarazSmsConfig;
    mock?: IMockConfig;
  };
}
