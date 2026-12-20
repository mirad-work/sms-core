import { ISmsDriverCapabilities } from "../interfaces/sms-outcome.interface";
import { DriverType } from "../types/driver-types";

const freeze = <T>(value: T): T => {
  if (value && typeof value === "object") {
    Object.values(value as Record<string, unknown>).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};

/**
 * Per-driver capability flags, usable without credentials or a driver
 * instance. Callers validate event→pattern mappings and decide whether to poll
 * delivery status from this data.
 */
export const SMS_DRIVER_CAPABILITIES: Readonly<
  Record<DriverType, ISmsDriverCapabilities>
> = freeze({
  [DriverType.MELIPAYAMAK]: {
    driver: DriverType.MELIPAYAMAK,
    pattern: true,
    text: false,
    status: true,
    batchStatus: false,
    statusMappingVerified: false,
    statusRetentionHours: "unknown",
    clientReference: {
      patternSend: false,
      textSend: false,
      note: "BaseServiceNumber takes no client reference.",
    },
    // Live 2026-12-14: a decimal SMS count; one pattern message cost 0.99.
    credit: { supported: true, unit: "SMS", verified: true },
    phoneFormat: "national",
    tokens: {
      style: "positional",
      preferredForm: "array",
      separator: ";",
      forbiddenSubstrings: [";"],
      allowEmpty: false,
      notes: [
        "Pass an ordered array; position N fills pattern variable {N}.",
        "Deprecated object form: only contiguous keys one..ten, or a single key.",
        "The provider refuses a full link as a variable.",
      ],
    },
  },
  [DriverType.KAVENEGAR]: {
    driver: DriverType.KAVENEGAR,
    pattern: true,
    text: false,
    status: true,
    batchStatus: true,
    maxStatusBatch: 500,
    statusMappingVerified: true,
    statusRetentionHours: 48,
    clientReference: {
      patternSend: false,
      textSend: false,
      note: "verify/lookup takes no client reference; localid exists on sms/send only, which this driver does not use.",
    },
    credit: { supported: true, unit: "IRR", verified: false },
    phoneFormat: "national",
    tokens: {
      style: "slots",
      preferredForm: "object",
      maxTokens: 5,
      maxLength: 100,
      forbiddenSubstrings: [],
      allowEmpty: false,
      slots: [
        { name: "token", position: 0, required: true, maxSpaces: 0 },
        { name: "token2", position: 1, required: false, maxSpaces: 0 },
        { name: "token3", position: 2, required: false, maxSpaces: 0 },
        { name: "token10", position: 3, required: false, maxSpaces: 5 },
        { name: "token20", position: 4, required: false, maxSpaces: 8 },
      ],
      notes: [
        "Object keys are slot names; 'code' is an alias for 'token'.",
        "An array fills the slots in order: token, token2, token3, token10, token20.",
      ],
    },
  },
  [DriverType.SMSIR]: {
    driver: DriverType.SMSIR,
    pattern: true,
    text: false,
    status: true,
    batchStatus: false,
    statusMappingVerified: false,
    statusRetentionHours: "unknown",
    clientReference: {
      patternSend: false,
      textSend: false,
      note: "send/verify takes no client reference.",
    },
    credit: { supported: true, unit: "SMS", verified: false },
    phoneFormat: "national",
    tokens: {
      style: "named",
      preferredForm: "object",
      forbiddenSubstrings: [],
      allowEmpty: false,
      notes: [
        "Object keys are the parameter names defined in the SMS.ir template.",
        "Deprecated array form maps to Parameter1, Parameter2, ...",
      ],
    },
  },
  [DriverType.IPPANEL]: {
    driver: DriverType.IPPANEL,
    pattern: true,
    text: false,
    status: false,
    batchStatus: false,
    statusMappingVerified: false,
    statusRetentionHours: "unknown",
    clientReference: {
      patternSend: false,
      textSend: false,
      note: "No client reference on the pattern endpoint.",
    },
    credit: { supported: false, verified: false },
    phoneFormat: "as-given",
    tokens: {
      style: "named",
      preferredForm: "object",
      forbiddenSubstrings: [],
      allowEmpty: false,
      notes: [
        "Object keys are the variable names defined in the IPPanel pattern.",
        "Deprecated array form maps to name, var2, var3, ...",
      ],
    },
  },
  [DriverType.FARAZSMS]: {
    driver: DriverType.FARAZSMS,
    pattern: true,
    text: true,
    status: false,
    batchStatus: false,
    statusMappingVerified: false,
    statusRetentionHours: "unknown",
    clientReference: {
      patternSend: false,
      textSend: false,
      note: "Pattern and simple sends take no client reference.",
    },
    credit: { supported: true, unit: "SMS", verified: false },
    phoneFormat: "national",
    tokens: {
      style: "named",
      preferredForm: "object",
      forbiddenSubstrings: [],
      allowEmpty: false,
      notes: [
        "Object keys are the variable names defined in the Faraz SMS pattern.",
        "Deprecated array form maps to var1, var2, ...",
      ],
    },
  },
  [DriverType.MOCK]: {
    driver: DriverType.MOCK,
    pattern: true,
    text: false,
    status: true,
    batchStatus: false,
    statusMappingVerified: true,
    statusRetentionHours: "unknown",
    clientReference: {
      patternSend: false,
      textSend: false,
      note: "The mock has no client reference.",
    },
    credit: { supported: true, unit: "SMS", verified: true },
    phoneFormat: "as-given",
    tokens: {
      style: "named",
      preferredForm: "object",
      forbiddenSubstrings: [],
      allowEmpty: false,
    },
  },
} as Record<DriverType, ISmsDriverCapabilities>);

/** Capability flags for one driver type. */
export function getDriverCapabilities(
  driver: DriverType,
): ISmsDriverCapabilities {
  return SMS_DRIVER_CAPABILITIES[driver];
}
