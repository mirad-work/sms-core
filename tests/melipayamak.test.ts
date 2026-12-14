import {
  DriverType,
  HttpException,
  MELIPAYAMAK_SEND_ERRORS,
  MelipayamakDriver,
  SmsConfigManager,
  SmsDriverFactory,
  SmsTransportException,
  lookupMelipayamakSendError,
} from "../src";
import {
  captureConsole,
  client,
  FAKE_PHONE,
  REC_ID,
  response,
} from "./helpers";

const URL_BASE = "https://rest.payamak-panel.com/api/SendSMS/";

const driver = (
  http = client(),
  config: Partial<{ password: string; apiKey: string }> = { password: "pass" },
) =>
  new MelipayamakDriver({ url: URL_BASE, username: "user", ...config }, http);

const accepted = { Value: REC_ID, RetStatus: 1, StrRetStatus: "Ok" };

const send = async (
  tokens: Record<string, unknown> | readonly unknown[],
  body: unknown = accepted,
) => {
  const http = client();
  http.request.mockResolvedValue(response(body));
  const result = await driver(http).verify({
    to: FAKE_PHONE,
    template: "496378",
    tokens,
  });
  const form = http.request.mock.calls[0]?.[0].data as
    | URLSearchParams
    | undefined;
  return { result, http, form };
};

beforeEach(() => {
  captureConsole();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("Melipayamak pattern arguments", () => {
  it("sends an ordered array as exact positional arguments", async () => {
    const { result, form } = await send(["Sara", 1500, "HS-1001"]);

    expect(result.state).toBe("ACCEPTED");
    expect(form!.get("text")).toBe("Sara;1500;HS-1001");
    expect(form!.get("bodyId")).toBe("496378");
  });

  it("keeps the value 0 instead of dropping it", async () => {
    const { form } = await send([0, "x"]);
    expect(form!.get("text")).toBe("0;x");
  });

  it.each([
    ["an undefined value", ["a", undefined, "c"], "MISSING_TOKEN_VALUE"],
    ["a null value", ["a", null], "MISSING_TOKEN_VALUE"],
    // eslint-disable-next-line no-sparse-arrays
    ["a sparse array hole", ["a", , "c"], "MISSING_TOKEN_VALUE"],
    ["an empty string", ["a", ""], "EMPTY_TOKEN_VALUE"],
    ["a whitespace-only string", ["a", "   "], "EMPTY_TOKEN_VALUE"],
    ["the ';' separator", ["a", "b;c"], "INVALID_TOKEN_VALUE"],
    ["an object value", ["a", { b: 1 }], "INVALID_TOKEN_VALUE"],
    ["a boolean value", [true], "INVALID_TOKEN_VALUE"],
    ["a non-finite number", [NaN], "INVALID_TOKEN_VALUE"],
    ["no arguments", [], "MISSING_TOKENS"],
  ])("rejects %s before sending", async (_name, tokens, errorCode) => {
    const { result, http } = await send(tokens as unknown[]);

    expect(http.request).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: false,
      state: "NOT_SUBMITTED",
      submissionStatus: "rejected",
      fault: "PATTERN",
      failureKind: "validation",
      errorCode,
    });
  });

  it("accepts the deprecated object form only when contiguous from 'one'", async () => {
    const { form } = await send({ two: "b", one: "a", three: "c" });
    expect(form!.get("text")).toBe("a;b;c");
  });

  it("rejects a gap in the positional object form instead of shifting", async () => {
    const { result, http } = await send({ one: "a", three: "c" });

    expect(http.request).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "PATTERN",
      errorCode: "MISSING_TOKEN_VALUE",
    });
  });

  it("accepts a single-key object, which has only one possible order", async () => {
    const { form } = await send({ code: "12345" });
    expect(form!.get("text")).toBe("12345");
  });

  it("rejects a multi-key object that would rely on key order", async () => {
    const { result, http } = await send({ name: "Sara", code: "12345" });

    expect(http.request).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "PATTERN",
      errorCode: "AMBIGUOUS_TOKENS",
    });
  });
});

describe("Melipayamak success test", () => {
  it("accepts only a numeric recId longer than 15 digits", async () => {
    const { result } = await send(["1"]);

    expect(result).toMatchObject({
      success: true,
      state: "ACCEPTED",
      submissionStatus: "accepted",
      messageId: REC_ID,
    });
  });

  it("accepts a recId even when RetStatus is not Ok", async () => {
    const { result } = await send(["1"], {
      Value: REC_ID,
      RetStatus: 0,
      StrRetStatus: "",
    });
    expect(result.state).toBe("ACCEPTED");
  });

  it("reports a precision-losing numeric recId as UNKNOWN, never ACCEPTED without an id", async () => {
    const { result } = await send(["1"], {
      Value: 4658293847561029384,
      RetStatus: 1,
      StrRetStatus: "Ok",
    });
    expect(result.state).toBe("UNKNOWN");
    expect(result.errorCode).toBe("MESSAGE_ID_UNREADABLE");
    expect(result.fallbackEligible).toBe(false);
    expect(result.messageId).toBeUndefined();
  });

  it.each([
    ["Ok with an empty value", { Value: "", RetStatus: 1, StrRetStatus: "Ok" }],
    [
      "Ok with a 15-digit value",
      { Value: "123456789012345", RetStatus: 1, StrRetStatus: "Ok" },
    ],
    ["Ok with no value", { RetStatus: 1, StrRetStatus: "Ok" }],
    ["an unlisted code", { Value: "-999", RetStatus: 0, StrRetStatus: "" }],
    ["a non-JSON body", "<html>Bad Gateway</html>"],
    ["an empty body", null],
  ])("treats %s as UNKNOWN, never as success", async (_name, body) => {
    const { result } = await send(["1"], body);

    expect(result).toMatchObject({
      success: false,
      state: "UNKNOWN",
      submissionStatus: "unknown",
      failureKind: "unparseable",
      errorCode: "UNPARSEABLE_RESPONSE",
    });
    expect(result.fault).toBeUndefined();
  });

  it("does not let RetStatus Ok override a listed error code", async () => {
    const { result } = await send(["1"], {
      Value: "18",
      RetStatus: 1,
      StrRetStatus: "Ok",
    });
    expect(result).toMatchObject({
      success: false,
      state: "REJECTED",
      fault: "RECIPIENT",
    });
  });
});

describe("Melipayamak error table", () => {
  it.each([
    ["18", "RECIPIENT"],
    ["35", "RECIPIENT"],
    ["-35", "RECIPIENT"],
    ["16", "RECIPIENT"],
    ["-4", "PATTERN"],
    ["-10", "PATTERN"],
    ["-2", "PROVIDER"],
    ["2", "CREDIT"],
    ["0", "ACCOUNT"],
    ["110", "ACCOUNT"],
    ["-110", "ACCOUNT"],
    ["11", "PROVIDER"],
  ])("classifies code %s as %s", async (code, category) => {
    const { result } = await send(["1"], {
      Value: code,
      RetStatus: 0,
      StrRetStatus: "",
    });

    expect(result).toMatchObject({
      success: false,
      state: "REJECTED",
      submissionStatus: "rejected",
      fault: category,
      providerCode: code,
      errorCode: `MELIPAYAMAK_${code}`,
      failureKind:
        category === "RECIPIENT" ? "recipient" : "provider_rejection",
    });
  });

  it("flags classifications that come from unverified entries", async () => {
    const unverified = await send(["1"], { Value: "35", RetStatus: 0 });
    const verified = await send(["1"], { Value: "0", RetStatus: 0 });

    expect(unverified.result.unverified).toBe(true);
    expect(verified.result.unverified).toBeUndefined();
  });

  it("keeps every entry consistent and flags all but the live-verified codes", () => {
    const verified = new Set(["0", "18", "-2", "-4", "-10"]);
    const entries = Object.entries(MELIPAYAMAK_SEND_ERRORS);
    expect(entries.length).toBeGreaterThan(30);

    entries.forEach(([key, value]) => {
      expect(value.code).toBe(key);
      expect(value.message).not.toBe("");
      expect([
        "RECIPIENT",
        "PATTERN",
        "CREDIT",
        "ACCOUNT",
        "PROVIDER",
      ]).toContain(value.category);
      expect(value.unverified).toBe(!verified.has(key));
    });
  });

  it("contains the blacklist and link-in-variables codes", () => {
    expect(lookupMelipayamakSendError("35")).toMatchObject({
      category: "RECIPIENT",
      unverified: true,
    });
    expect(lookupMelipayamakSendError("-10")).toMatchObject({
      category: "PATTERN",
      unverified: false,
    });
    expect(lookupMelipayamakSendError(REC_ID)).toBeUndefined();
    expect(lookupMelipayamakSendError("toString")).toBeUndefined();
  });
});

describe("Melipayamak credentials", () => {
  const submitWith = async (config: { password?: string; apiKey?: string }) => {
    const http = client();
    http.request.mockResolvedValue(response(accepted));
    await driver(http, config).verify({
      to: FAKE_PHONE,
      template: "1",
      tokens: ["1"],
    });
    return http.request.mock.calls[0][0].data as URLSearchParams;
  };

  it("keeps username/password working", async () => {
    const form = await submitWith({ password: "pass" });
    expect(form.get("username")).toBe("user");
    expect(form.get("password")).toBe("pass");
  });

  it("sends the ApiKey in place of the password", async () => {
    const form = await submitWith({ apiKey: "api-key-value" });
    expect(form.get("username")).toBe("user");
    expect(form.get("password")).toBe("api-key-value");
  });

  it("prefers the ApiKey when both are configured", async () => {
    const form = await submitWith({
      password: "pass",
      apiKey: "api-key-value",
    });
    expect(form.get("password")).toBe("api-key-value");
  });

  it("validates that a password or an ApiKey is configured", () => {
    const factory = (melipayamak: Record<string, unknown>) =>
      new SmsDriverFactory({
        defaultDriver: DriverType.MELIPAYAMAK,
        drivers: { melipayamak: melipayamak as never },
      });

    expect(
      factory({ url: URL_BASE, username: "u", apiKey: "k" }).isDriverAvailable(
        DriverType.MELIPAYAMAK,
      ),
    ).toBe(true);
    expect(
      factory({ url: URL_BASE, username: "u", password: "p" }).createDriver(),
    ).toBeInstanceOf(MelipayamakDriver);
    expect(
      factory({ url: URL_BASE, username: "u" }).isDriverAvailable(
        DriverType.MELIPAYAMAK,
      ),
    ).toBe(false);
    expect(
      factory({ url: URL_BASE, username: "u", apiKey: 5 }).isDriverAvailable(
        DriverType.MELIPAYAMAK,
      ),
    ).toBe(false);
    expect(
      factory({ url: URL_BASE, password: "p" }).isDriverAvailable(
        DriverType.MELIPAYAMAK,
      ),
    ).toBe(false);
  });

  it("builds configuration with an ApiKey", () => {
    const config = SmsConfigManager.createMelipayamakConfig({
      username: "u",
      apiKey: "k",
    });
    expect(config.drivers.melipayamak).toEqual({
      url: URL_BASE,
      username: "u",
      apiKey: "k",
    });
    expect(() =>
      SmsConfigManager.create({
        defaultDriver: DriverType.MELIPAYAMAK,
        drivers: { melipayamak: { url: URL_BASE, username: "u" } },
      }),
    ).toThrow("password or apiKey");
  });

  it("reads the ApiKey from the environment", () => {
    const saved = { ...process.env };
    process.env.SMS_DEFAULT_DRIVER = "melipayamak";
    process.env.SMS_MELIPAYAMAK_USERNAME = "u";
    process.env.SMS_MELIPAYAMAK_API_KEY = "k";
    delete process.env.SMS_MELIPAYAMAK_PASSWORD;
    process.env.SMS_FALLBACK_DISABLED = "true";
    try {
      const config = SmsConfigManager.fromEnvironment();
      expect(config.drivers.melipayamak).toEqual({
        url: URL_BASE,
        username: "u",
        apiKey: "k",
      });
      expect(config.fallback?.disabled).toBe(true);
    } finally {
      process.env = saved;
    }
  });
});

describe("Melipayamak delivery status", () => {
  const status = async (body: unknown, recId = REC_ID) => {
    const http = client();
    http.request.mockResolvedValue(response(body));
    const result = await driver(http).getStatus(recId);
    return { result, http };
  };

  it("posts the recId to GetDeliveries2 as a string", async () => {
    const { http } = await status({ Value: "1", RetStatus: 1 });

    const request = http.request.mock.calls[0][0];
    expect(request.url).toBe(`${URL_BASE}GetDeliveries2`);
    expect((request.data as URLSearchParams).toString()).toBe(
      `username=user&password=pass&recId=${REC_ID}`,
    );
  });

  it.each([
    ["0", "PENDING"],
    ["1", "DELIVERED"],
    ["2", "UNDELIVERED"],
    ["3", "UNDELIVERED"],
    ["8", "PENDING"],
    ["16", "UNDELIVERED"],
    ["5", "UNKNOWN"],
    ["100", "UNKNOWN"],
    ["-1", "UNKNOWN"],
    ["77", "UNKNOWN"],
  ])("maps code %s to %s", async (code, expected) => {
    const { result } = await status({ Value: code, RetStatus: 1 });

    expect(result).toMatchObject({
      messageId: REC_ID,
      status: expected,
      supported: true,
      providerCode: code,
      // 1 and 8 were seen live on real sends that reached the handset.
      unverified: code !== "1" && code !== "8",
    });
    expect(result.error).toBeUndefined();
  });

  it("accepts a numeric status value", async () => {
    const { result } = await status({ Value: 8, RetStatus: 1 });
    expect(result).toMatchObject({ status: "PENDING", providerCode: "8" });
  });

  it.each([
    ["a failed envelope", { Value: "0", RetStatus: 0, StrRetStatus: "Error" }],
    ["a null value", { Value: null, RetStatus: 1 }],
    ["a non-JSON body", "oops"],
  ])("reports %s as UNKNOWN with an error", async (_name, body) => {
    const { result } = await status(body);

    expect(result).toMatchObject({
      status: "UNKNOWN",
      supported: true,
      errorCode: "STATUS_LOOKUP_FAILED",
    });
    expect(result.providerCode).toBeUndefined();
  });

  it("rejects a non-numeric recId without calling the provider", async () => {
    const { result, http } = await status({}, "abc; drop");

    expect(http.request).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "UNKNOWN",
      errorCode: "INVALID_MESSAGE_ID",
    });
  });

  it("reports transport and HTTP failures without throwing", async () => {
    const timeout = client();
    timeout.request.mockRejectedValue(
      new SmsTransportException("Request timed out after 10ms", "timeout"),
    );
    const http = client();
    http.request.mockRejectedValue(new HttpException("HTTP 500: x", 500, "x"));

    await expect(driver(timeout).getStatus(REC_ID)).resolves.toMatchObject({
      status: "UNKNOWN",
      errorCode: "HTTP_TIMEOUT",
    });
    await expect(driver(http).getStatus(REC_ID)).resolves.toMatchObject({
      status: "UNKNOWN",
      errorCode: "HTTP_500",
    });
  });

  it("answers a batch one recId at a time, in order", async () => {
    const http = client();
    http.request
      .mockResolvedValueOnce(response({ Value: "1", RetStatus: 1 }))
      .mockResolvedValueOnce(response({ Value: "2", RetStatus: 1 }));
    const second = "4658293847561029385";

    const results = await driver(http).getStatuses([REC_ID, second]);

    expect(results.map((item) => [item.messageId, item.status])).toEqual([
      [REC_ID, "DELIVERED"],
      [second, "UNDELIVERED"],
    ]);
    expect(http.request).toHaveBeenCalledTimes(2);
  });
});
