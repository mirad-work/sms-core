import {
  DriverType,
  IppanelDriver,
  KavenegarDriver,
  MockDriver,
  SMS_DRIVER_CAPABILITIES,
  SmsIrDriver,
  SmsService,
  getDriverCapabilities,
  validatePatternTokens,
} from "../src";
import { captureConsole, client, FAKE_PHONE, response } from "./helpers";

beforeEach(() => {
  captureConsole();
});

afterEach(() => {
  jest.restoreAllMocks();
});

const kavenegar = async (tokens: Record<string, unknown> | unknown[]) => {
  const http = client();
  http.get.mockResolvedValue(
    response({ return: { status: 200 }, entries: [{ messageid: 77 }] }),
  );
  const result = await new KavenegarDriver(
    { url: "https://api.kavenegar.com/v1/", apiKey: "key" },
    http,
  ).verify({ to: FAKE_PHONE, template: "tpl", tokens });
  const url = http.get.mock.calls[0]?.[0];
  return { result, http, query: url ? new URL(url).searchParams : undefined };
};

describe("Kavenegar token slots", () => {
  it("maps an array onto token, token2, token3, token10, token20", async () => {
    const { query } = await kavenegar(["a", "b", "c", "d e", "f g h"]);

    expect(query!.get("token")).toBe("a");
    expect(query!.get("token2")).toBe("b");
    expect(query!.get("token3")).toBe("c");
    expect(query!.get("token10")).toBe("d e");
    expect(query!.get("token20")).toBe("f g h");
  });

  it("supports sparse named slots and keeps a 0 value", async () => {
    const { query } = await kavenegar({ code: 0, token10: "Sara Ahmadi" });

    expect(query!.get("token")).toBe("0");
    expect(query!.get("token10")).toBe("Sara Ahmadi");
    expect(query!.has("token2")).toBe(false);
  });

  it.each([
    ["whitespace in token", { token: "a b" }, "INVALID_TOKEN_VALUE"],
    [
      "whitespace in token2",
      { token: "a", token2: "b c" },
      "INVALID_TOKEN_VALUE",
    ],
    [
      "more than 5 spaces in token10",
      { token: "a", token10: "1 2 3 4 5 6 7" },
      "INVALID_TOKEN_VALUE",
    ],
    [
      "more than 8 spaces in token20",
      { token: "a", token20: "1 2 3 4 5 6 7 8 9 10" },
      "INVALID_TOKEN_VALUE",
    ],
    [
      "a line break in token10",
      { token: "a", token10: "x\ny" },
      "INVALID_TOKEN_VALUE",
    ],
    [
      "a value over 100 characters",
      { token: "x".repeat(101) },
      "INVALID_TOKEN_VALUE",
    ],
    ["an unknown slot", { token: "a", name: "b" }, "UNKNOWN_TOKEN"],
    [
      "token and its alias together",
      { token: "a", code: "b" },
      "AMBIGUOUS_TOKENS",
    ],
    ["a missing required token", { token2: "b" }, "MISSING_TOKEN_VALUE"],
    ["an empty value", { token: "a", token2: "" }, "EMPTY_TOKEN_VALUE"],
    ["an undefined array item", ["a", undefined], "MISSING_TOKEN_VALUE"],
    ["more than five items", ["1", "2", "3", "4", "5", "6"], "TOO_MANY_TOKENS"],
  ])("rejects %s before sending", async (_name, tokens, errorCode) => {
    const { result, http } = await kavenegar(
      tokens as Record<string, unknown> | unknown[],
    );

    expect(http.get).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "PATTERN",
      errorCode,
    });
  });

  it("allows exactly 5 spaces in token10 and 8 in token20", async () => {
    const { result } = await kavenegar({
      token: "a",
      token10: "1 2 3 4 5 6",
      token20: "1 2 3 4 5 6 7 8 9",
    });
    expect(result.state).toBe("ACCEPTED");
  });
});

describe("named-parameter drivers", () => {
  const smsir = async (tokens: Record<string, unknown> | unknown[]) => {
    const http = client();
    http.post.mockResolvedValue(
      response({ status: 1, message: "ok", data: { messageId: 991 } }),
    );
    const result = await new SmsIrDriver(
      { url: "https://api.sms.ir/v1/", apiKey: "key" },
      http,
    ).verify({ to: FAKE_PHONE, template: "100", tokens });
    return { result, http };
  };

  it("sends SMS.ir named parameters and stringifies the message id", async () => {
    const { result, http } = await smsir({ NAME: "Sara", AMOUNT: 1500 });

    expect(result).toMatchObject({ state: "ACCEPTED", messageId: "991" });
    expect(http.post.mock.calls[0][1]).toMatchObject({
      parameters: [
        { name: "NAME", value: "Sara" },
        { name: "AMOUNT", value: "1500" },
      ],
    });
  });

  it("keeps the deprecated SMS.ir array form but never drops an item", async () => {
    const ok = await smsir(["a", "b"]);
    expect(ok.http.post.mock.calls[0][1]).toMatchObject({
      parameters: [
        { name: "Parameter1", value: "a" },
        { name: "Parameter2", value: "b" },
      ],
    });

    const bad = await smsir(["a", undefined, "c"]);
    expect(bad.http.post).not.toHaveBeenCalled();
    expect(bad.result).toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "PATTERN",
      errorCode: "MISSING_TOKEN_VALUE",
    });
  });

  it.each([
    [{ NAME: "" }, "EMPTY_TOKEN_VALUE"],
    [{ NAME: undefined }, "MISSING_TOKEN_VALUE"],
    [{ "": "x" }, "UNKNOWN_TOKEN"],
    [{}, "MISSING_TOKENS"],
  ])("rejects SMS.ir parameters %j", async (tokens, errorCode) => {
    const { result, http } = await smsir(tokens);
    expect(http.post).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: "NOT_SUBMITTED", errorCode });
  });

  it("applies the same rules to IPPanel", async () => {
    const http = client();
    http.post.mockResolvedValue(
      response({ status: "OK", code: 200, data: { messageId: 5 } }),
    );
    const ippanel = new IppanelDriver(
      {
        url: "https://api2.ippanel.com/",
        apiKey: "key",
        lineNumber: "+983000505",
      },
      http,
    );

    const ok = await ippanel.verify({
      to: FAKE_PHONE,
      template: "p",
      tokens: ["a", "b"],
    });
    const bad = await ippanel.verify({
      to: FAKE_PHONE,
      template: "p",
      tokens: { name: null },
    });

    expect(ok).toMatchObject({ state: "ACCEPTED", messageId: "5" });
    expect(http.post.mock.calls[0][1]).toMatchObject({
      variable: { name: "a", var2: "b" },
    });
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(bad).toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "PATTERN",
      errorCode: "MISSING_TOKEN_VALUE",
    });
  });

  it("applies the empty-value rule to the mock driver", async () => {
    const mock = new MockDriver({}, client());
    await expect(
      mock.verify({ to: FAKE_PHONE, template: "t", tokens: { code: "" } }),
    ).resolves.toMatchObject({ state: "NOT_SUBMITTED", fault: "PATTERN" });
  });
});

describe("local message validation", () => {
  it("returns a definite fault instead of throwing from a driver", async () => {
    const mock = new MockDriver({}, client());

    await expect(
      mock.verify({ to: "not-a-number", template: "t", tokens: ["1"] }),
    ).resolves.toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "RECIPIENT",
      errorCode: "INVALID_RECIPIENT",
      failureKind: "validation",
    });
    await expect(
      mock.verify({ to: FAKE_PHONE, content: "hi" }),
    ).resolves.toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "PATTERN",
      errorCode: "MISSING_TEMPLATE",
    });
    await expect(
      mock.verify({ to: "", template: "t", tokens: ["1"] }),
    ).resolves.toMatchObject({ fault: "RECIPIENT" });
    await expect(mock.verify(undefined as never)).resolves.toMatchObject({
      state: "NOT_SUBMITTED",
    });
  });
});

describe("capabilities", () => {
  it("exports flags for every driver without credentials", () => {
    Object.values(DriverType).forEach((type) => {
      const caps = getDriverCapabilities(type);
      expect(caps.driver).toBe(type);
      expect(caps.pattern).toBe(true);
      expect(caps.text).toBe(type === DriverType.FARAZSMS);
      expect(caps.tokens.allowEmpty).toBe(false);
    });
  });

  it("describes status, client reference and token rules as data", () => {
    const { melipayamak, kavenegar, smsir, ippanel, mock } =
      SMS_DRIVER_CAPABILITIES;

    expect(melipayamak).toMatchObject({
      status: true,
      batchStatus: false,
      statusMappingVerified: false,
      statusRetentionHours: "unknown",
      clientReference: { patternSend: false, textSend: false },
      credit: { supported: true, unit: "SMS", verified: true },
      phoneFormat: "national",
      tokens: { style: "positional", preferredForm: "array", separator: ";" },
    });
    expect(kavenegar).toMatchObject({
      status: true,
      batchStatus: true,
      maxStatusBatch: 500,
      statusMappingVerified: true,
      statusRetentionHours: 48,
      clientReference: { patternSend: false, textSend: false },
      credit: { supported: true, unit: "IRR" },
      tokens: { style: "slots", maxTokens: 5, maxLength: 100 },
    });
    expect(
      kavenegar.tokens.slots!.map((slot) => [slot.name, slot.maxSpaces]),
    ).toEqual([
      ["token", 0],
      ["token2", 0],
      ["token3", 0],
      ["token10", 5],
      ["token20", 8],
    ]);
    expect(smsir).toMatchObject({
      status: true,
      statusMappingVerified: false,
      tokens: { style: "named" },
    });
    expect(ippanel.status).toBe(false);
    expect(ippanel.credit.supported).toBe(false);
    expect(mock.status).toBe(true);
    expect(Object.isFrozen(kavenegar.tokens.slots)).toBe(true);
  });

  it("is reachable from a driver instance and from the service", () => {
    const driver = new KavenegarDriver(
      { url: "https://api.kavenegar.com/v1/", apiKey: "key" },
      client(),
    );
    const service = new SmsService({
      defaultDriver: DriverType.MOCK,
      drivers: { mock: {} },
    });

    expect(driver.capabilities).toBe(SMS_DRIVER_CAPABILITIES.kavenegar);
    expect(service.getCapabilities()).toBe(SMS_DRIVER_CAPABILITIES.mock);
    expect(service.getCapabilities(DriverType.SMSIR).status).toBe(true);
  });

  it("validates a stored mapping from data", () => {
    expect(validatePatternTokens(DriverType.MELIPAYAMAK, ["a", "b"])).toEqual({
      valid: true,
    });
    expect(
      validatePatternTokens(DriverType.MELIPAYAMAK, ["a;b"]),
    ).toMatchObject({ valid: false, errorCode: "INVALID_TOKEN_VALUE" });
    expect(
      validatePatternTokens(DriverType.KAVENEGAR, { token: "a b" }),
    ).toMatchObject({ valid: false, errorCode: "INVALID_TOKEN_VALUE" });
    expect(validatePatternTokens(DriverType.SMSIR, { CODE: "1" }).valid).toBe(
      true,
    );
    expect(validatePatternTokens(DriverType.IPPANEL, ["a"]).valid).toBe(true);
    expect(validatePatternTokens(DriverType.FARAZSMS, { code: "1" }).valid).toBe(
      true,
    );
    expect(validatePatternTokens(DriverType.MOCK, undefined)).toMatchObject({
      valid: false,
      errorCode: "MISSING_TOKENS",
    });
  });
});
