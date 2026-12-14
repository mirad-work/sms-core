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
  resolveSubmissionState,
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

  // A fetch that never answers and rejects like node-fetch when aborted.
  const hangingFetch = () =>
    mockedFetch.mockImplementation(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }),
    );

  it("treats a timeout as possibly sent", async () => {
    hangingFetch();

    const error = await new HttpClient(20)
      .post("https://example.test/send", {})
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      kind: "timeout",
      requestSent: true,
      _code: "HTTP_TIMEOUT",
    });
  });

  it("honours a per-request timeout", async () => {
    hangingFetch();
    const startedAt = Date.now();

    const error = await new HttpClient(60_000)
      .get("https://example.test/send", { timeout: 20 })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ kind: "timeout" });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("never makes the request when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    const error = await new HttpClient(1000)
      .post("https://example.test/send", {}, { signal: controller.signal })
      .catch((caught: unknown) => caught);

    expect(mockedFetch).not.toHaveBeenCalled();
    expect(error).toMatchObject({
      kind: "aborted",
      requestSent: false,
      _code: "ABORTED_BEFORE_SEND",
    });
  });

  it("treats an abort while in flight as possibly sent", async () => {
    hangingFetch();
    const controller = new AbortController();

    const pending = new HttpClient(60_000)
      .post("https://example.test/send", {}, { signal: controller.signal })
      .catch((caught: unknown) => caught);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();

    expect(await pending).toMatchObject({
      kind: "aborted",
      requestSent: true,
      _code: "ABORTED",
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it("makes exactly one request per call: no implicit retries", async () => {
    const error = await fail(
      Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    );

    expect(error).toBeInstanceOf(SmsTransportException);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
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
      text: async () => '{"ok":true}',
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

describe("send outcome state", () => {
  it("reports ACCEPTED with the provider message id", async () => {
    const http = client();
    http.post.mockResolvedValue(
      response({ status: 1, message: "ok", data: { messageId: 42 } }),
    );

    await expect(smsir(http).verify(message)).resolves.toMatchObject({
      success: true,
      state: "ACCEPTED",
      messageId: "42",
    });
  });

  it("reports a connection that never opened as NOT_SUBMITTED", async () => {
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
      state: "NOT_SUBMITTED",
      submissionStatus: "rejected",
      fallbackEligible: true,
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
      state: "UNKNOWN",
      submissionStatus: "unknown",
    });
    expect(result.fault).toBeUndefined();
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
        state: "UNKNOWN",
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
      state: "UNKNOWN",
    });
    await expect(make(serverError).verify(message)).resolves.toMatchObject({
      state: "UNKNOWN",
      errorCode: "HTTP_500",
    });
    await expect(make(refused).verify(message)).resolves.toMatchObject({
      state: "REJECTED",
      fault: "PATTERN",
      unverified: true,
      fallbackEligible: false,
      errorCode: "IPPANEL_422",
      error: "IPPanel refused the pattern or its variables",
    });
    await expect(make(unauthorized).verify(message)).resolves.toMatchObject({
      state: "REJECTED",
      fault: "ACCOUNT",
    });
    const unclassified = client();
    unclassified.post.mockResolvedValue(
      response({ code: 400, errorMessage: "bad request" }),
    );
    await expect(make(unclassified).verify(message)).resolves.toMatchObject({
      state: "UNKNOWN",
      errorCode: "IPPANEL_400",
      providerCode: "400",
    });
  });

  it.each([
    [411, "RECIPIENT", "recipient"],
    [418, "CREDIT", "provider_rejection"],
    [424, "PATTERN", "provider_rejection"],
    [403, "ACCOUNT", "provider_rejection"],
  ])(
    "classifies Kavenegar status %d as %s",
    async (status, fault, failureKind) => {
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
          state: "REJECTED",
          fault,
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
        state: "UNKNOWN",
      },
    );
    await expect(kavenegar(inBody).verify(message)).resolves.toMatchObject({
      state: "UNKNOWN",
    });
  });

  it.each([
    [104, "RECIPIENT", true],
    [102, "CREDIT", true],
    [112, "PATTERN", true],
    [10, "ACCOUNT", true],
  ])("classifies SMS.ir status %d as %s", async (status, fault, unverified) => {
    const inBody = client();
    inBody.post.mockResolvedValue(response({ status, message: "m" }));
    const asHttpError = client();
    asHttpError.post.mockRejectedValue(
      new HttpException("HTTP 400", 400, { status, message: "m" }),
    );

    for (const http of [inBody, asHttpError]) {
      const result = await smsir(http).verify(message);
      expect(result).toMatchObject({
        state: "REJECTED",
        fault,
        providerCode: String(status),
      });
      expect(result.unverified).toBe(unverified);
    }
  });

  it.each([
    [401, "ACCOUNT"],
    [403, "ACCOUNT"],
    [402, "CREDIT"],
    [429, "PROVIDER"],
  ])("classifies a bare HTTP %d as REJECTED/%s", async (status, fault) => {
    const http = client();
    http.post.mockRejectedValue(
      new HttpException(`HTTP ${status}`, status, ""),
    );

    await expect(smsir(http).verify(message)).resolves.toMatchObject({
      state: "REJECTED",
      fault,
      providerCode: String(status),
    });
  });

  it("derives state for responses from custom drivers", () => {
    expect(resolveSubmissionState({ success: true })).toBe("ACCEPTED");
    expect(
      resolveSubmissionState({ success: false, submissionStatus: "rejected" }),
    ).toBe("REJECTED");
    expect(resolveSubmissionState({ success: false })).toBe("UNKNOWN");
    expect(resolveSubmissionState({ success: false, state: "REJECTED" })).toBe(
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
      state: "ACCEPTED",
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

describe("in-call fallback and state", () => {
  it.each<[string, ISmsResponse]>([
    ["state UNKNOWN", { success: false, state: "UNKNOWN" }],
    [
      "a legacy unknown submissionStatus",
      { success: false, submissionStatus: "unknown", failureKind: "timeout" },
    ],
    ["a response with no state at all", { success: false, error: "?" }],
    [
      "an UNKNOWN that also claims a rejected submissionStatus",
      { success: false, state: "UNKNOWN", submissionStatus: "rejected" },
    ],
  ])("never falls back after %s", async (_name, first) => {
    const { result, calls } = await run(first);

    expect(calls).toEqual([DriverType.KAVENEGAR]);
    expect(result).toMatchObject({
      success: false,
      state: "UNKNOWN",
      submissionStatus: "unknown",
      errorCode: "SUBMISSION_OUTCOME_UNKNOWN",
      driver: DriverType.KAVENEGAR,
    });
    expect(result.attempts).toHaveLength(1);
  });

  it("never falls back after a RECIPIENT fault", async () => {
    const { result, calls } = await run({
      success: false,
      state: "REJECTED",
      fault: "RECIPIENT",
      errorCode: "X_35",
    });

    expect(calls).toEqual([DriverType.KAVENEGAR]);
    expect(result).toMatchObject({
      state: "REJECTED",
      fault: "RECIPIENT",
      errorCode: "X_35",
    });
  });

  it.each(["PATTERN", "CREDIT", "ACCOUNT", "PROVIDER"] as const)(
    "falls back after a definite %s fault",
    async (fault) => {
      const { result, calls } = await run({
        success: false,
        state: "REJECTED",
        fault,
      });

      expect(calls).toEqual([DriverType.KAVENEGAR, DriverType.SMSIR]);
      expect(result).toMatchObject({
        success: true,
        state: "ACCEPTED",
        messageId: "second",
      });
      expect(result.attempts![0]).toMatchObject({
        outcome: "rejected",
        fault,
      });
    },
  );

  it("reports the last fault when every driver rejects", async () => {
    const factory = new StubFactory({
      [DriverType.KAVENEGAR]: stub({
        success: false,
        state: "REJECTED",
        fault: "CREDIT",
        providerCode: "418",
      }),
    });
    const result = await new SmsService(
      config({ enabled: true, order: [DriverType.SMSIR] }),
      factory as unknown as SmsDriverFactory,
    ).verify(message);

    expect(result).toMatchObject({
      success: false,
      state: "REJECTED",
      fault: "CREDIT",
      providerCode: "418",
      errorCode: "ALL_DRIVERS_FAILED",
    });
  });

  it("can be disabled entirely, even for a message that asks for it", async () => {
    const rejected: ISmsResponse = {
      success: false,
      state: "REJECTED",
      fault: "PROVIDER",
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
        state: "REJECTED",
        fault: "PROVIDER",
        errorCode: "X",
        driver: DriverType.KAVENEGAR,
      });
      expect(result.attempts).toBeUndefined();
    }
  });

  it("fills in state on the single-driver path", async () => {
    const { result } = await run(
      {
        success: false,
        submissionStatus: "rejected",
        failureKind: "recipient",
      },
      { enabled: false },
    );

    expect(result).toMatchObject({
      state: "REJECTED",
      fault: "RECIPIENT",
    });
  });
});
