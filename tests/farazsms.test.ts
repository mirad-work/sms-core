import {
  DriverType,
  FarazSmsDriver,
  HttpException,
  SmsConfigManager,
  SmsDriverFactory,
  SmsTransportException,
  createFarazSmsSmsService,
} from "../src";
import { captureConsole, client, FAKE_PHONE, response } from "./helpers";

const URL_BASE = "https://api.iranpayamak.com";
const LINE = "3000505";
const API_KEY = "faraz-secret-key";

const driver = (http = client()) =>
  new FarazSmsDriver(
    { url: URL_BASE, apiKey: API_KEY, lineNumber: LINE },
    http,
  );

const accepted = {
  status: "success",
  message: "",
  data: { id: 42, type: "pattern", status: "in-queue" },
};

const patternMessage = {
  to: FAKE_PHONE,
  template: "otp-pattern",
  tokens: { code: "12345" },
};

beforeEach(() => {
  captureConsole();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("Faraz SMS pattern / OTP", () => {
  it("posts the pattern payload with the Api-Key header", async () => {
    const http = client();
    http.post.mockResolvedValue(response(accepted, 201));

    const result = await driver(http).verify(patternMessage);

    expect(result).toMatchObject({
      success: true,
      state: "ACCEPTED",
      messageId: "42",
    });
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(http.post).toHaveBeenCalledWith(
      "https://api.iranpayamak.com/ws/v1/sms/pattern",
      {
        code: "otp-pattern",
        recipient: "09120000000",
        attributes: { code: "12345" },
        line_number: LINE,
        number_format: "english",
      },
      expect.objectContaining({
        headers: expect.objectContaining({
          "Api-Key": API_KEY,
          "Content-Type": "application/json",
          Accept: "application/json",
        }),
      }),
    );
    const headers = http.post.mock.calls[0][2]?.headers as Record<
      string,
      string
    >;
    expect(headers["Api-Key"]).toBe(API_KEY);
    expect(headers).not.toHaveProperty("Authorization");
    expect(JSON.stringify(http.post.mock.calls[0])).not.toMatch(
      /username|password/i,
    );
  });

  it("converts E.164 input to the national form", async () => {
    const http = client();
    http.post.mockResolvedValue(response(accepted));

    await driver(http).verify({ ...patternMessage, to: "+989120000000" });

    expect(http.post.mock.calls[0][1]).toMatchObject({
      recipient: "09120000000",
    });
  });

  it("maps a deprecated token array to var1, var2, ...", async () => {
    const http = client();
    http.post.mockResolvedValue(response(accepted));

    await driver(http).verify({
      ...patternMessage,
      tokens: ["Sara", "12345"],
    });

    expect(http.post.mock.calls[0][1]).toMatchObject({
      attributes: { var1: "Sara", var2: "12345" },
    });
  });

  it("uses message.from as the line number when given", async () => {
    const http = client();
    http.post.mockResolvedValue(response(accepted));

    await driver(http).verify({ ...patternMessage, from: "90008361" });

    expect(http.post.mock.calls[0][1]).toMatchObject({
      line_number: "90008361",
    });
  });

  it("rejects a missing pattern before any request", async () => {
    const http = client();
    const result = await driver(http).verify({
      to: FAKE_PHONE,
      tokens: { code: "12345" },
    });

    expect(http.post).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "PATTERN",
      errorCode: "MISSING_TEMPLATE",
    });
  });
});

describe("Faraz SMS simple and bulk send", () => {
  it("posts a simple SMS to one recipient", async () => {
    const http = client();
    http.post.mockResolvedValue(
      response({ status: "success", data: { id: 7 } }, 201),
    );

    const result = await driver(http).send({
      to: FAKE_PHONE,
      content: "Message text",
    });

    expect(result).toMatchObject({
      success: true,
      state: "ACCEPTED",
      messageId: "7",
    });
    expect(http.post).toHaveBeenCalledWith(
      "https://api.iranpayamak.com/ws/v1/sms/simple",
      {
        text: "Message text",
        recipients: ["09120000000"],
        line_number: LINE,
        number_format: "english",
      },
      expect.objectContaining({
        headers: expect.objectContaining({ "Api-Key": API_KEY }),
      }),
    );
  });

  it("posts a bulk SMS with every recipient in one request", async () => {
    const http = client();
    http.post.mockResolvedValue(
      response({ status: "success", data: { id: 9 } }),
    );

    const result = await driver(http).send({
      to: FAKE_PHONE,
      recipients: ["09120000000", "+989120000001"],
      content: "Bulk text",
    });

    expect(result.state).toBe("ACCEPTED");
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(http.post.mock.calls[0][1]).toEqual({
      text: "Bulk text",
      recipients: ["09120000000", "09120000001"],
      line_number: LINE,
      number_format: "english",
    });
  });

  it("rejects empty content before any request", async () => {
    const http = client();
    const result = await driver(http).send({ to: FAKE_PHONE, content: "  " });

    expect(http.post).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: "NOT_SUBMITTED",
      errorCode: "MISSING_CONTENT",
    });
  });

  it("rejects a missing recipient before any request", async () => {
    const http = client();
    const result = await driver(http).send({
      to: "",
      content: "Message text",
    });

    expect(http.post).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "RECIPIENT",
      errorCode: "MISSING_RECIPIENT",
    });
  });

  it("rejects a non-Iranian mobile before any request", async () => {
    const http = client();
    const result = await driver(http).send({
      to: "02188880000",
      content: "Message text",
    });

    expect(http.post).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "RECIPIENT",
      errorCode: "INVALID_RECIPIENT",
    });
  });

  it("rejects an invalid bulk recipient before any request", async () => {
    const http = client();
    const result = await driver(http).send({
      to: FAKE_PHONE,
      recipients: [FAKE_PHONE, "not-a-number"],
      content: "Bulk text",
    });

    expect(http.post).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "RECIPIENT",
      errorCode: "INVALID_RECIPIENT",
    });
  });
});

describe("Faraz SMS balance", () => {
  it("reads balanceCount with the Api-Key header", async () => {
    const http = client();
    http.get.mockResolvedValue(
      response({
        status: "success",
        message: null,
        data: { balanceAmount: 5000, balanceCount: 25, details: [] },
      }),
    );

    const credit = await driver(http).getCredit();

    expect(credit).toMatchObject({
      supported: true,
      value: 25,
      unit: "SMS",
      unverified: true,
    });
    expect(http.get).toHaveBeenCalledWith(
      "https://api.iranpayamak.com/ws/v1/account/balance",
      expect.objectContaining({
        headers: expect.objectContaining({ "Api-Key": API_KEY }),
      }),
    );
  });

  it("reports a 401 balance lookup as an HTTP failure", async () => {
    const http = client();
    http.get.mockRejectedValue(new HttpException("HTTP 401", 401, {}));

    await expect(driver(http).getCredit()).resolves.toMatchObject({
      supported: true,
      errorCode: "HTTP_401",
    });
  });

  it("reports a failed balance lookup without throwing", async () => {
    const http = client();
    http.get.mockResolvedValue(response("<html>"));

    await expect(driver(http).getCredit()).resolves.toMatchObject({
      supported: true,
      errorCode: "CREDIT_LOOKUP_FAILED",
    });
  });
});

describe("Faraz SMS errors and credentials", () => {
  it("treats an HTTP 401 as an account fault", async () => {
    const http = client();
    http.post.mockRejectedValue(
      new HttpException("HTTP 401", 401, {
        status: "error",
        data: null,
        message: "Unauthorized",
      }),
    );

    await expect(driver(http).verify(patternMessage)).resolves.toMatchObject({
      success: false,
      state: "REJECTED",
      fault: "ACCOUNT",
      failureKind: "http",
      errorCode: "HTTP_401",
    });
  });

  it("reads a 4xx error envelope as a provider refusal", async () => {
    const http = client();
    http.post.mockRejectedValue(
      new HttpException("HTTP 422", 422, {
        status: "error",
        data: null,
        message: "validation failed",
      }),
    );

    await expect(driver(http).verify(patternMessage)).resolves.toMatchObject({
      success: false,
      state: "REJECTED",
      fault: "PROVIDER",
      errorCode: "FARAZSMS_ERROR",
      unverified: true,
    });
  });

  it("treats a 2xx error envelope as a provider refusal", async () => {
    const http = client();
    http.post.mockResolvedValue(
      response({ status: "error", data: null, message: "no" }),
    );

    await expect(driver(http).verify(patternMessage)).resolves.toMatchObject({
      state: "REJECTED",
      errorCode: "FARAZSMS_ERROR",
    });
  });

  it("treats an unrecognised 2xx body as UNKNOWN", async () => {
    const http = client();
    http.post.mockResolvedValue(response({ ok: true }));

    await expect(driver(http).verify(patternMessage)).resolves.toMatchObject({
      state: "UNKNOWN",
      errorCode: "UNPARSEABLE_RESPONSE",
    });
  });

  it("treats a resolved non-2xx status as an HTTP failure", async () => {
    const http = client();
    http.post.mockResolvedValue(response({ status: "error" }, 302));

    await expect(driver(http).verify(patternMessage)).resolves.toMatchObject({
      state: "UNKNOWN",
      errorCode: "HTTP_302",
    });
  });

  it("treats a bare HTTP 4xx as a confirmed fault", async () => {
    const http = client();
    http.post.mockRejectedValue(new HttpException("HTTP 400", 400, "nope"));

    await expect(driver(http).verify(patternMessage)).resolves.toMatchObject({
      success: false,
      state: "REJECTED",
      fault: "PROVIDER",
      failureKind: "http",
      errorCode: "HTTP_400",
    });
  });

  it("treats an HTTP 5xx as an unknown outcome", async () => {
    const http = client();
    http.post.mockRejectedValue(new HttpException("HTTP 503", 503, {}));

    await expect(driver(http).verify(patternMessage)).resolves.toMatchObject({
      success: false,
      state: "UNKNOWN",
      failureKind: "http",
      errorCode: "HTTP_503",
    });
  });

  it("reports a timeout as UNKNOWN", async () => {
    const http = client();
    http.post.mockRejectedValue(new SmsTransportException("slow", "timeout"));

    await expect(driver(http).verify(patternMessage)).resolves.toMatchObject({
      state: "UNKNOWN",
      errorCode: "HTTP_TIMEOUT",
    });
  });

  it("reports an unparseable success body as UNKNOWN", async () => {
    const http = client();
    http.post.mockResolvedValue(response({ status: "success", data: {} }));

    await expect(driver(http).verify(patternMessage)).resolves.toMatchObject({
      state: "UNKNOWN",
      errorCode: "MESSAGE_ID_UNREADABLE",
    });
  });

  it("never calls the provider without an API key", async () => {
    const http = client();
    const bare = new FarazSmsDriver(
      { url: URL_BASE, apiKey: "", lineNumber: LINE },
      http,
      { logger: false },
    );

    const sent = await bare.verify(patternMessage);
    const credit = await bare.getCredit();

    expect(http.post).not.toHaveBeenCalled();
    expect(http.get).not.toHaveBeenCalled();
    expect(sent).toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "ACCOUNT",
      errorCode: "MISSING_CREDENTIALS",
    });
    expect(credit).toMatchObject({ errorCode: "MISSING_CREDENTIALS" });
  });

  it("reports delivery status as unsupported", async () => {
    const http = client();
    await expect(driver(http).getStatus("42")).resolves.toMatchObject({
      supported: false,
      errorCode: "STATUS_NOT_SUPPORTED",
    });
    expect(http.get).not.toHaveBeenCalled();
  });
});

describe("Faraz SMS factory and config", () => {
  it("creates a Faraz SMS driver from the factory", () => {
    const factory = new SmsDriverFactory({
      defaultDriver: DriverType.FARAZSMS,
      drivers: {
        farazsms: { url: URL_BASE, apiKey: API_KEY, lineNumber: LINE },
      },
    });

    const created = factory.createDriver(DriverType.FARAZSMS);
    expect(created).toBeInstanceOf(FarazSmsDriver);
    expect(factory.isDriverAvailable(DriverType.FARAZSMS)).toBe(true);
    expect(created.capabilities).toMatchObject({
      driver: DriverType.FARAZSMS,
      pattern: true,
      text: true,
      credit: { supported: true, unit: "SMS" },
    });
  });

  it("rejects a factory config without a line number", () => {
    expect(
      () =>
        new SmsDriverFactory({
          defaultDriver: DriverType.FARAZSMS,
          drivers: {
            farazsms: {
              url: URL_BASE,
              apiKey: API_KEY,
              lineNumber: "",
            },
          },
        }),
    ).not.toThrow();

    const factory = new SmsDriverFactory({
      defaultDriver: DriverType.FARAZSMS,
      drivers: {
        farazsms: { url: URL_BASE, apiKey: API_KEY, lineNumber: "" },
      },
    });
    expect(factory.isDriverAvailable(DriverType.FARAZSMS)).toBe(false);
    expect(() => factory.createDriver(DriverType.FARAZSMS)).toThrow(
      /lineNumber/,
    );
  });

  it("builds a service from SmsConfigManager and environment variables", () => {
    const config = SmsConfigManager.createFarazSmsConfig({
      apiKey: API_KEY,
      lineNumber: LINE,
    });
    expect(config.defaultDriver).toBe(DriverType.FARAZSMS);
    expect(config.drivers.farazsms).toEqual({
      url: URL_BASE,
      apiKey: API_KEY,
      lineNumber: LINE,
    });

    const service = createFarazSmsSmsService({
      apiKey: API_KEY,
      lineNumber: LINE,
    });
    expect(service.getDefaultDriver()).toBe(DriverType.FARAZSMS);

    process.env.SMS_DEFAULT_DRIVER = "farazsms";
    process.env.SMS_FARAZSMS_API_KEY = API_KEY;
    process.env.SMS_FARAZSMS_LINE_NUMBER = LINE;
    const fromEnv = SmsConfigManager.fromEnvironment();
    expect(fromEnv.drivers.farazsms).toEqual({
      url: URL_BASE,
      apiKey: API_KEY,
      lineNumber: LINE,
    });
    delete process.env.SMS_DEFAULT_DRIVER;
    delete process.env.SMS_FARAZSMS_API_KEY;
    delete process.env.SMS_FARAZSMS_LINE_NUMBER;
  });
});
