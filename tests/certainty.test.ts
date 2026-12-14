import fetch from "node-fetch";
import {
  DriverType,
  HttpClient,
  HttpException,
  IppanelDriver,
  ISmsConfig,
  ISmsDriver,
  ISmsMessage,
  ISmsResponse,
  KavenegarDriver,
  SmsDriverFactory,
  SmsIrDriver,
  SmsService,
  SmsTransportException,
  resolveCertainty,
} from "../src";
import { captureConsole, client, FAKE_PHONE, response } from "./helpers";

jest.mock("node-fetch");
const mockedFetch = fetch as unknown as jest.Mock;

beforeEach(() => {
  captureConsole();
});

afterEach(() => {
  jest.restoreAllMocks();
  mockedFetch.mockReset();
});

const message: ISmsMessage = {
  to: FAKE_PHONE,
  template: "tpl",
  tokens: { token: "12345" },
};

const smsir = (http = client()) =>
  new SmsIrDriver({ url: "https://api.sms.ir/v1/", apiKey: "key" }, http);

const kavenegar = (http = client()) =>
  new KavenegarDriver(
    { url: "https://api.kavenegar.com/v1/", apiKey: "key" },
    http,
  );

describe("HttpClient transport classification", () => {
  const fail = (error: Error & { code?: string }) => {
    mockedFetch.mockRejectedValue(error);
    return new HttpClient(1000)
      .post("https://example.test/send", { a: 1 })
      .catch((caught: unknown) => caught as SmsTransportException);
  };

  it.each(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"])(
    "marks %s as definitely not sent",
    async (code) => {
      const error = await fail(Object.assign(new Error("connect"), { code }));

      expect(error).toBeInstanceOf(SmsTransportException);
      expect(error).toMatchObject({
        kind: "network",
        requestSent: false,
        _code: "NETWORK_NOT_SENT",
      });
    },
  );

  it("treats a reset connection as possibly sent", async () => {
    const error = await fail(
      Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    );

    expect(error).toMatchObject({
      kind: "network",
      requestSent: true,
      _code: "NETWORK_ERROR",
    });
  });

  it("treats a timeout as possibly sent", async () => {
    const error = await fail(
      Object.assign(new Error("aborted"), { name: "AbortError" }),
    );

    expect(error).toMatchObject({
      kind: "timeout",
      requestSent: true,
      _code: "HTTP_TIMEOUT",
    });
  });

  it("returns parsed JSON and text bodies", async () => {
    const headers = (type: string) => ({
      get: () => type,
      forEach: (callback: (_value: string, _key: string) => void) =>
        callback(type, "content-type"),
    });
    mockedFetch.mockResolvedValueOnce({
      status: 200,
      statusText: "OK",
      headers: headers("application/json"),
      json: async () => ({ ok: true }),
    });
    mockedFetch.mockResolvedValueOnce({
      status: 502,
      statusText: "Bad Gateway",
      headers: headers("text/html"),
      text: async () => "<html>",
    });
    const http = new HttpClient(1000);

    await expect(http.get("https://example.test/a")).resolves.toMatchObject({
      data: { ok: true },
      status: 200,
      headers: { "content-type": "application/json" },
    });
    await expect(
      http.request({
        method: "POST",
        url: "https://example.test/b",
        data: new URLSearchParams({ a: "1" }),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
    ).resolves.toMatchObject({ data: "<html>", status: 502 });
    expect(mockedFetch.mock.calls[1][1].body).toBe("a=1");
  });
});

describe("send outcome certainty", () => {
  it("reports ACCEPTED with the provider message id", async () => {
    const http = client();
    http.post.mockResolvedValue(
      response({ status: 1, message: "ok", data: { messageId: 42 } }),
    );

    await expect(smsir(http).verify(message)).resolves.toMatchObject({
      success: true,
      certainty: "ACCEPTED",
      messageId: "42",
    });
  });

  it("reports a connection that never opened as a definite rejection", async () => {
    const http = client();
    http.post.mockRejectedValue(
      new SmsTransportException(
        "Network request failed",
        "network",
        undefined,
        false,
      ),
    );

    await expect(smsir(http).verify(message)).resolves.toMatchObject({
      success: false,
      certainty: "REJECTED",
      rejection: "OTHER",
      failureKind: "network",
      errorCode: "NETWORK_NOT_SENT",
    });
  });

  it.each([
    ["a timeout", new SmsTransportException("slow", "timeout")],
    [
      "a network error after send",
      new SmsTransportException("reset", "network"),
    ],
    ["an HTTP 502", new HttpException("HTTP 502", 502, "<html>")],
    ["an HTTP 408", new HttpException("HTTP 408", 408, "")],
    ["an unexpected error", new Error("boom")],
  ])("reports %s as UNKNOWN", async (_name, error) => {
    const http = client();
    http.post.mockRejectedValue(error);

    const result = await smsir(http).verify(message);

    expect(result).toMatchObject({
      success: false,
      certainty: "UNKNOWN",
      submissionStatus: "unknown",
    });
    expect(result.rejection).toBeUndefined();
  });

  it.each([
    ["SMS.ir", () => smsir, "post", "<html>502</html>"],
    ["SMS.ir", () => smsir, "post", { message: "no status" }],
    ["Kavenegar", () => kavenegar, "get", "not json"],
    ["Kavenegar", () => kavenegar, "get", { entries: [] }],
  ] as const)(
    "reports an unparseable %s 2xx body as UNKNOWN",
    async (_name, make, method, body) => {
      const http = client();
      http[method].mockResolvedValue(response(body));

      await expect(make()(http).verify(message)).resolves.toMatchObject({
        certainty: "UNKNOWN",
        failureKind: "unparseable",
        errorCode: "UNPARSEABLE_RESPONSE",
      });
    },
  );

  it("reports an unparseable IPPanel body as UNKNOWN and a 5xx envelope as UNKNOWN", async () => {
    const make = (http = client()) =>
      new IppanelDriver(
        {
          url: "https://api2.ippanel.com/",
          apiKey: "key",
          lineNumber: "+983000505",
        },
        http,
      );
    const garbage = client();
    garbage.post.mockResolvedValue(response("oops"));
    const serverError = client();
    serverError.post.mockRejectedValue(
      new HttpException("HTTP 500", 500, { code: 500, status: "error" }),
    );
    const refused = client();
    refused.post.mockRejectedValue(
      new HttpException("HTTP 422", 422, {
        code: 422,
        errorMessage: { code: ["invalid"] },
      }),
    );
    const unauthorized = client();
    unauthorized.post.mockResolvedValue(
      response({ code: 401, errorMessage: "unauthorized" }),
    );

    await expect(make(garbage).verify(message)).resolves.toMatchObject({
      certainty: "UNKNOWN",
    });
    await expect(make(serverError).verify(message)).resolves.toMatchObject({
      certainty: "UNKNOWN",
      errorCode: "HTTP_500",
    });
    await expect(make(refused).verify(message)).resolves.toMatchObject({
      certainty: "REJECTED",
      rejection: "OTHER",
      errorCode: "IPPANEL_422",
      error: "code: invalid",
    });
    await expect(make(unauthorized).verify(message)).resolves.toMatchObject({
      certainty: "REJECTED",
      rejection: "ACCOUNT",
    });
  });

  it.each([
    [411, "RECIPIENT", "recipient"],
    [418, "CREDIT", "provider_rejection"],
    [424, "PATTERN", "provider_rejection"],
    [403, "ACCOUNT", "provider_rejection"],
    [409, "OTHER", "provider_rejection"],
  ])(
    "classifies Kavenegar status %d as %s",
    async (status, rejection, failureKind) => {
      const inBody = client();
      inBody.get.mockResolvedValue(
        response({ return: { status, message: "m" } }),
      );
      const asHttpError = client();
      asHttpError.get.mockRejectedValue(
        new HttpException(`HTTP ${status}`, status, {
          return: { status, message: "m" },
        }),
      );

      for (const http of [inBody, asHttpError]) {
        await expect(kavenegar(http).verify(message)).resolves.toMatchObject({
          certainty: "REJECTED",
          rejection,
          failureKind,
          providerCode: String(status),
          errorCode: `KAVENEGAR_${status}`,
        });
      }
    },
  );

  it("keeps a Kavenegar 5xx UNKNOWN whether it arrives as HTTP or in the body", async () => {
    const asHttpError = client();
    asHttpError.get.mockRejectedValue(
      new HttpException("HTTP 500", 500, { return: { status: 500 } }),
    );
    const inBody = client();
    inBody.get.mockResolvedValue(response({ return: { status: 500 } }));

    await expect(kavenegar(asHttpError).verify(message)).resolves.toMatchObject(
      {
        certainty: "UNKNOWN",
      },
    );
    await expect(kavenegar(inBody).verify(message)).resolves.toMatchObject({
      certainty: "UNKNOWN",
    });
  });

  it.each([
    [104, "RECIPIENT", true],
    [102, "CREDIT", true],
    [112, "PATTERN", true],
    [10, "ACCOUNT", true],
    [999, "OTHER", undefined],
  ])(
    "classifies SMS.ir status %d as %s",
    async (status, rejection, unverified) => {
      const inBody = client();
      inBody.post.mockResolvedValue(response({ status, message: "m" }));
      const asHttpError = client();
      asHttpError.post.mockRejectedValue(
        new HttpException("HTTP 400", 400, { status, message: "m" }),
      );

      for (const http of [inBody, asHttpError]) {
        const result = await smsir(http).verify(message);
        expect(result).toMatchObject({
          certainty: "REJECTED",
          rejection,
          providerCode: String(status),
        });
        expect(result.unverified).toBe(unverified);
      }
    },
  );

  it.each([
    [401, "ACCOUNT"],
    [403, "ACCOUNT"],
    [402, "CREDIT"],
    [429, "OTHER"],
  ])("classifies a bare HTTP %d as REJECTED/%s", async (status, rejection) => {
    const http = client();
    http.post.mockRejectedValue(
      new HttpException(`HTTP ${status}`, status, ""),
    );

    await expect(smsir(http).verify(message)).resolves.toMatchObject({
      certainty: "REJECTED",
      rejection,
      providerCode: String(status),
    });
  });

  it("derives certainty for responses from custom drivers", () => {
    expect(resolveCertainty({ success: true })).toBe("ACCEPTED");
    expect(
      resolveCertainty({ success: false, submissionStatus: "rejected" }),
    ).toBe("REJECTED");
    expect(resolveCertainty({ success: false })).toBe("UNKNOWN");
    expect(resolveCertainty({ success: false, certainty: "REJECTED" })).toBe(
      "REJECTED",
    );
  });
});

class StubFactory {
  readonly calls: DriverType[] = [];

  constructor(
    private readonly drivers: Partial<Record<DriverType, ISmsDriver>>,
  ) {}

  createDriver(driver: DriverType): ISmsDriver {
    this.calls.push(driver);
    return this.drivers[driver]!;
  }

  isDriverAvailable(driver: DriverType): boolean {
    return Boolean(this.drivers[driver]);
  }

  getAvailableDrivers(): DriverType[] {
    return Object.keys(this.drivers) as DriverType[];
  }
}

const stub = (result: ISmsResponse): ISmsDriver => ({
  verify: jest.fn(async () => result),
});

const config = (fallback: ISmsConfig["fallback"]): ISmsConfig => ({
  defaultDriver: DriverType.KAVENEGAR,
  drivers: { kavenegar: { url: "https://example.test", apiKey: "key" } },
  fallback,
});

const run = (
  first: ISmsResponse,
  fallback: ISmsConfig["fallback"] = {
    enabled: true,
    order: [DriverType.SMSIR],
  },
  overrides: Partial<ISmsMessage> = {},
) => {
  const factory = new StubFactory({
    [DriverType.KAVENEGAR]: stub(first),
    [DriverType.SMSIR]: stub({
      success: true,
      certainty: "ACCEPTED",
      messageId: "second",
    }),
  });
  const service = new SmsService(
    config(fallback),
    factory as unknown as SmsDriverFactory,
  );
  return service.verify({ ...message, ...overrides }).then((result) => ({
    result,
    calls: factory.calls,
  }));
};

describe("in-call fallback and certainty", () => {
  it.each<[string, ISmsResponse]>([
    ["certainty UNKNOWN", { success: false, certainty: "UNKNOWN" }],
    [
      "a legacy unknown submissionStatus",
      { success: false, submissionStatus: "unknown", failureKind: "timeout" },
    ],
    ["a response with no certainty at all", { success: false, error: "?" }],
    [
      "an UNKNOWN that also claims a rejected submissionStatus",
      { success: false, certainty: "UNKNOWN", submissionStatus: "rejected" },
    ],
  ])("never falls back after %s", async (_name, first) => {
    const { result, calls } = await run(first);

    expect(calls).toEqual([DriverType.KAVENEGAR]);
    expect(result).toMatchObject({
      success: false,
      certainty: "UNKNOWN",
      submissionStatus: "unknown",
      errorCode: "SUBMISSION_OUTCOME_UNKNOWN",
      driver: DriverType.KAVENEGAR,
    });
    expect(result.attempts).toHaveLength(1);
  });

  it("never falls back after a RECIPIENT rejection", async () => {
    const { result, calls } = await run({
      success: false,
      certainty: "REJECTED",
      rejection: "RECIPIENT",
      errorCode: "X_35",
    });

    expect(calls).toEqual([DriverType.KAVENEGAR]);
    expect(result).toMatchObject({
      certainty: "REJECTED",
      rejection: "RECIPIENT",
      errorCode: "X_35",
    });
  });

  it.each(["PATTERN", "CREDIT", "ACCOUNT", "OTHER"] as const)(
    "falls back after a definite %s rejection",
    async (rejection) => {
      const { result, calls } = await run({
        success: false,
        certainty: "REJECTED",
        rejection,
      });

      expect(calls).toEqual([DriverType.KAVENEGAR, DriverType.SMSIR]);
      expect(result).toMatchObject({
        success: true,
        certainty: "ACCEPTED",
        messageId: "second",
      });
      expect(result.attempts![0]).toMatchObject({
        outcome: "rejected",
        rejection,
      });
    },
  );

  it("reports the last rejection when every driver rejects", async () => {
    const factory = new StubFactory({
      [DriverType.KAVENEGAR]: stub({
        success: false,
        certainty: "REJECTED",
        rejection: "CREDIT",
        providerCode: "418",
      }),
    });
    const result = await new SmsService(
      config({ enabled: true, order: [DriverType.SMSIR] }),
      factory as unknown as SmsDriverFactory,
    ).verify(message);

    expect(result).toMatchObject({
      success: false,
      certainty: "REJECTED",
      rejection: "CREDIT",
      providerCode: "418",
      errorCode: "ALL_DRIVERS_FAILED",
    });
  });

  it("can be disabled entirely, even for a message that asks for it", async () => {
    const rejected: ISmsResponse = {
      success: false,
      certainty: "REJECTED",
      rejection: "OTHER",
      errorCode: "X",
    };

    const viaConfig = await run(rejected, {
      enabled: true,
      disabled: true,
      order: [DriverType.SMSIR],
    });
    const viaMessage = await run(
      rejected,
      { disabled: true, order: [DriverType.SMSIR] },
      { fallback: true },
    );

    for (const { result, calls } of [viaConfig, viaMessage]) {
      expect(calls).toEqual([DriverType.KAVENEGAR]);
      expect(result).toMatchObject({
        success: false,
        certainty: "REJECTED",
        rejection: "OTHER",
        errorCode: "X",
        driver: DriverType.KAVENEGAR,
      });
      expect(result.attempts).toBeUndefined();
    }
  });

  it("fills in certainty on the single-driver path", async () => {
    const { result } = await run(
      {
        success: false,
        submissionStatus: "rejected",
        failureKind: "recipient",
      },
      { enabled: false },
    );

    expect(result).toMatchObject({
      certainty: "REJECTED",
      rejection: "RECIPIENT",
    });
  });
});
