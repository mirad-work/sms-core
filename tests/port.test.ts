import fetch from "node-fetch";
import {
  DriverType,
  HttpClient,
  HttpException,
  IHttpClient,
  IppanelDriver,
  ISmsCallOptions,
  ISmsDebugEvent,
  ISmsDriver,
  ISmsDriverOptions,
  ISmsLogEvent,
  ISmsMessage,
  ISmsResponse,
  KavenegarDriver,
  MelipayamakDriver,
  MockDriver,
  SmsDriverFactory,
  SmsIrDriver,
  SmsService,
  SmsTransportException,
  redactProviderPayload,
  toIranNationalMobile,
} from "../src";
import { captureConsole, client, REC_ID, response } from "./helpers";

jest.mock("node-fetch");
const mockedFetch = fetch as unknown as jest.Mock;

const E164 = "+989120000000";
const NATIONAL = "09120000000";
const SECRET = "s3cr3t-credential";
const TOKEN = "TOKENVALUE77";

let consoleOutput: () => string;

beforeEach(() => {
  consoleOutput = captureConsole().output;
});

afterEach(() => {
  jest.restoreAllMocks();
  mockedFetch.mockReset();
});

type Method = "request" | "get" | "post";

interface Spec {
  name: string;
  method: Method;
  make: (_http: IHttpClient, _options?: ISmsDriverOptions) => ISmsDriver;
  tokens: Record<string, unknown> | unknown[];
  accepted: unknown;
  credit?: { body: unknown; value: number; unit: string; verified?: boolean };
  sentNumber: (_http: jest.Mocked<IHttpClient>) => string | null;
}

const specs: Spec[] = [
  {
    name: "melipayamak",
    method: "request",
    make: (http, options) =>
      new MelipayamakDriver(
        {
          url: "https://rest.payamak-panel.com/api/SendSMS/",
          username: "user",
          apiKey: SECRET,
        },
        http,
        options,
      ),
    tokens: [TOKEN],
    accepted: { Value: REC_ID, RetStatus: 1, StrRetStatus: "Ok" },
    credit: {
      body: { Value: "1520.5", RetStatus: 1, StrRetStatus: "Ok" },
      value: 1520.5,
      unit: "SMS",
      verified: true,
    },
    sentNumber: (http) =>
      (http.request.mock.calls[0][0].data as URLSearchParams).get("to"),
  },
  {
    name: "kavenegar",
    method: "get",
    make: (http, options) =>
      new KavenegarDriver(
        { url: "https://api.kavenegar.com/v1/", apiKey: SECRET },
        http,
        options,
      ),
    tokens: { token: TOKEN },
    accepted: {
      return: { status: 200, message: "ok" },
      entries: [
        {
          messageid: 8792343,
          message: `Your code is ${TOKEN}`,
          receptor: NATIONAL,
          status: 5,
        },
      ],
    },
    credit: {
      body: { return: { status: 200 }, entries: { remaincredit: 250000 } },
      value: 250000,
      unit: "IRR",
    },
    sentNumber: (http) =>
      new URL(http.get.mock.calls[0][0]).searchParams.get("receptor"),
  },
  {
    name: "smsir",
    method: "post",
    make: (http, options) =>
      new SmsIrDriver(
        { url: "https://api.sms.ir/v1/", apiKey: SECRET },
        http,
        options,
      ),
    tokens: { CODE: TOKEN },
    accepted: { status: 1, message: "ok", data: { messageId: 89545112 } },
    credit: {
      body: { status: 1, message: "ok", data: 2001 },
      value: 2001,
      unit: "SMS",
    },
    sentNumber: (http) =>
      (http.post.mock.calls[0][1] as { mobile: string }).mobile,
  },
  {
    name: "ippanel",
    method: "post",
    make: (http, options) =>
      new IppanelDriver(
        {
          url: "https://api2.ippanel.com/",
          apiKey: SECRET,
          lineNumber: "+983000505",
        },
        http,
        options,
      ),
    tokens: { code: TOKEN },
    accepted: { status: "OK", code: 200, data: { messageId: 3 } },
    sentNumber: (http) =>
      (http.post.mock.calls[0][1] as { recipient: string }).recipient,
  },
];

const messageFor = (spec: Spec, to = E164): ISmsMessage => ({
  to,
  template: "tpl-1",
  tokens: spec.tokens,
  requestId: "req-1",
});

const lastConfig = (spec: Spec, http: jest.Mocked<IHttpClient>) => {
  const call = http[spec.method].mock.calls[0];
  return (
    spec.method === "request"
      ? call[0]
      : spec.method === "get"
        ? call[1]
        : call[2]
  ) as { signal?: AbortSignal; timeout?: number };
};

describe.each(specs)("$name driver as a port adapter", (spec) => {
  it("passes the AbortSignal and timeout to the single send request", async () => {
    const http = client();
    http[spec.method].mockResolvedValue(response(spec.accepted));
    const controller = new AbortController();

    const result = await spec
      .make(http)
      .verify(messageFor(spec), { signal: controller.signal, timeout: 3000 });

    expect(result.state).toBe("ACCEPTED");
    expect(http[spec.method]).toHaveBeenCalledTimes(1);
    expect(lastConfig(spec, http)).toMatchObject({
      signal: controller.signal,
      timeout: 3000,
    });
  });

  it("does not retry a failed send", async () => {
    const http = client();
    http[spec.method].mockRejectedValue(
      new SmsTransportException("reset", "network"),
    );

    const result = await spec.make(http).verify(messageFor(spec));

    expect(result.state).toBe("UNKNOWN");
    expect(http[spec.method]).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "aborted before the request",
      new SmsTransportException("aborted", "aborted", undefined, false),
      {
        state: "NOT_SUBMITTED",
        errorCode: "ABORTED_BEFORE_SEND",
        fallbackEligible: false,
      },
    ],
    [
      "aborted in flight",
      new SmsTransportException("aborted", "aborted"),
      { state: "UNKNOWN", errorCode: "ABORTED", fallbackEligible: false },
    ],
    [
      "connection never established",
      new SmsTransportException("refused", "network", undefined, false),
      {
        state: "NOT_SUBMITTED",
        errorCode: "NETWORK_NOT_SENT",
        fallbackEligible: true,
      },
    ],
    [
      "timeout",
      new SmsTransportException("slow", "timeout"),
      { state: "UNKNOWN", errorCode: "HTTP_TIMEOUT", fallbackEligible: false },
    ],
  ])("maps %s", async (_name, error, expected) => {
    const http = client();
    http[spec.method].mockRejectedValue(error);

    const result = await spec.make(http).verify(messageFor(spec));

    expect(result).toMatchObject({ success: false, ...expected });
  });

  it("reports local validation as NOT_SUBMITTED without any I/O", async () => {
    const http = client();
    const driver = spec.make(http);

    const badArgs = await driver.verify({ ...messageFor(spec), tokens: [""] });
    const badPhone = await driver.verify({ ...messageFor(spec), to: "abc" });

    expect(http[spec.method]).not.toHaveBeenCalled();
    expect(badArgs).toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "PATTERN",
      fallbackEligible: true,
    });
    expect(badPhone).toMatchObject({
      state: "NOT_SUBMITTED",
      fault: "RECIPIENT",
      fallbackEligible: false,
    });
  });

  it("carries no raw provider payload on any result", async () => {
    const http = client();
    http[spec.method].mockResolvedValue(response(spec.accepted));
    const failing = client();
    failing[spec.method].mockRejectedValue(
      new HttpException("HTTP 503", 503, { some: "body" }),
    );

    const accepted = await spec.make(http).verify(messageFor(spec));
    const unknown = await spec.make(failing).verify(messageFor(spec));

    expect(accepted).not.toHaveProperty("data");
    expect(unknown).not.toHaveProperty("data");
    expect(JSON.stringify([accepted, unknown])).not.toContain(TOKEN);
  });

  it("hands a redacted payload to the opt-in debug hook only", async () => {
    const http = client();
    http[spec.method].mockResolvedValue(response(spec.accepted));
    const events: ISmsDebugEvent[] = [];

    await spec
      .make(http, { debug: (event) => events.push(event), logger: false })
      .verify(messageFor(spec));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ driver: spec.name, operation: "submit" });
    const dumped = JSON.stringify(events);
    expect(dumped).not.toContain("9120000000");
    expect(dumped).not.toContain(TOKEN);
    expect(dumped).not.toContain(SECRET);
  });

  it("sends safe events to an injected logger and nothing to the console", async () => {
    const events: ISmsLogEvent[] = [];
    const logger = (event: ISmsLogEvent) => events.push(event);
    const ok = client();
    ok[spec.method].mockResolvedValue(response(spec.accepted));
    const failing = client();
    failing[spec.method].mockRejectedValue(
      new SmsTransportException(`timeout sending to ${NATIONAL}`, "timeout"),
    );

    const accepted = await spec.make(ok, { logger }).verify(messageFor(spec));
    await spec.make(failing, { logger }).verify(messageFor(spec));
    await spec
      .make(failing, { logger })
      .verify({ ...messageFor(spec), to: "" });

    expect(consoleOutput()).toBe("");
    expect(events.map((event) => event.event)).toEqual([
      "submit.start",
      "submit.result",
      "submit.start",
      "submit.result",
      "submit.result",
    ]);
    expect(events[0]).toEqual({
      level: "info",
      event: "submit.start",
      driver: spec.name,
      requestId: "req-1",
      to: "+989***0000",
      template: "tpl-1",
    });
    expect(events[1]).toMatchObject({
      level: "info",
      state: "ACCEPTED",
      messageId: accepted.messageId,
      to: "+989***0000",
    });
    expect(events[3]).toMatchObject({
      level: "error",
      state: "UNKNOWN",
      code: "HTTP_TIMEOUT",
    });
    expect(events[4]).toMatchObject({
      level: "warn",
      state: "NOT_SUBMITTED",
      fault: "RECIPIENT",
      code: "MISSING_RECIPIENT",
    });

    const allowed = new Set([
      "level",
      "event",
      "driver",
      "requestId",
      "messageId",
      "to",
      "template",
      "state",
      "fault",
      "code",
      "providerCode",
      "status",
      "durationMs",
    ]);
    events.forEach((event) => {
      Object.keys(event).forEach((key) => expect(allowed.has(key)).toBe(true));
    });
    const dumped = JSON.stringify(events);
    expect(dumped).not.toContain("9120000000");
    expect(dumped).not.toContain(TOKEN);
    expect(dumped).not.toContain(SECRET);
  });

  it("is silent with logger: false and survives a throwing logger", async () => {
    const http = client();
    http[spec.method].mockResolvedValue(response(spec.accepted));

    await spec.make(http, { logger: false }).verify(messageFor(spec));
    const result = await spec
      .make(http, {
        logger: () => {
          throw new Error("logger down");
        },
        debug: () => {
          throw new Error("hook down");
        },
      })
      .verify(messageFor(spec));

    expect(consoleOutput()).toBe("");
    expect(result.state).toBe("ACCEPTED");
  });

  it("reports that its send has no client reference", async () => {
    const http = client();
    const driver = spec.make(http);

    expect(driver.capabilities!.clientReference).toMatchObject({
      patternSend: false,
      textSend: false,
    });
    await expect(
      driver.inquireByClientReference!("attempt-1"),
    ).resolves.toEqual({
      supported: false,
      clientReference: "attempt-1",
      error: "This driver has no client reference for its send operation",
      errorCode: "CLIENT_REFERENCE_NOT_SUPPORTED",
    });
    expect(http[spec.method]).not.toHaveBeenCalled();
  });

  if (spec.credit) {
    const creditMethod: Method = spec.method === "post" ? "get" : spec.method;

    it("reads the credit balance", async () => {
      const http = client();
      http[creditMethod].mockResolvedValue(response(spec.credit!.body));
      const controller = new AbortController();
      const before = Date.now();

      const credit = await spec.make(http).getCredit!({
        signal: controller.signal,
      });

      expect(credit).toMatchObject({
        supported: true,
        value: spec.credit!.value,
        unit: spec.credit!.unit,
      });
      expect(credit.unverified).toBe(spec.credit!.verified ? undefined : true);
      expect(Date.parse(credit.observedAt)).toBeGreaterThanOrEqual(before);
      expect(spec.make(http).capabilities!.credit).toMatchObject({
        supported: true,
        unit: spec.credit!.unit,
        verified: spec.credit!.verified === true,
      });
      const call = http[creditMethod].mock.calls[0];
      const config = (creditMethod === "request" ? call[0] : call[1]) as {
        signal?: AbortSignal;
      };
      expect(config.signal).toBe(controller.signal);
    });

    it("reports a failed credit lookup without throwing", async () => {
      const garbage = client();
      garbage[creditMethod].mockResolvedValue(response("<html>"));
      const noValue = client();
      noValue[creditMethod].mockResolvedValue(
        response(
          spec.name === "kavenegar"
            ? { return: { status: 200 }, entries: {} }
            : spec.name === "smsir"
              ? { status: 1, data: null }
              : { RetStatus: 1, Value: "" },
        ),
      );
      const timeout = client();
      timeout[creditMethod].mockRejectedValue(
        new SmsTransportException("slow", "timeout"),
      );

      for (const [http, errorCode] of [
        [garbage, "CREDIT_LOOKUP_FAILED"],
        [noValue, "CREDIT_LOOKUP_FAILED"],
        [timeout, "HTTP_TIMEOUT"],
      ] as const) {
        const credit = await spec.make(http).getCredit!();
        expect(credit).toMatchObject({ supported: true, errorCode });
        expect(credit.value).toBeUndefined();
      }
    });
  }
});

describe("E.164 input", () => {
  it.each(specs.filter((spec) => spec.name !== "ippanel"))(
    "$name converts +98 input to the national format",
    async (spec) => {
      for (const input of [
        E164,
        "00989120000000",
        "989120000000",
        "9120000000",
        "0912 000 0000",
      ]) {
        const http = client();
        http[spec.method].mockResolvedValue(response(spec.accepted));

        await spec.make(http).verify(messageFor(spec, input));

        expect(spec.sentNumber(http)).toBe(NATIONAL);
      }
    },
  );

  it("ippanel sends the number as given", async () => {
    const spec = specs[3];
    const http = client();
    http.post.mockResolvedValue(response(spec.accepted));

    await spec.make(http).verify(messageFor(spec));

    expect(spec.sentNumber(http)).toBe(E164);
    expect(spec.make(http).capabilities!.phoneFormat).toBe("as-given");
  });

  it("leaves numbers that are not Iranian mobiles alone", () => {
    expect(toIranNationalMobile("+989120000000")).toBe("09120000000");
    expect(toIranNationalMobile("+44 7700 900123")).toBe("+447700900123");
    expect(toIranNationalMobile("02188880000")).toBe("02188880000");
  });
});

describe("fallbackEligible", () => {
  const meli = (value: string) => {
    const http = client();
    http.request.mockResolvedValue(response({ Value: value, RetStatus: 0 }));
    return specs[0].make(http).verify(messageFor(specs[0]));
  };
  const kave = (status: number) => {
    const http = client();
    http.get.mockResolvedValue(response({ return: { status, message: "m" } }));
    return specs[1].make(http).verify(messageFor(specs[1]));
  };
  const smsir = (error: unknown) => {
    const http = client();
    http.post.mockRejectedValue(error);
    return specs[2].make(http).verify(messageFor(specs[2]));
  };

  it("is true only for definite, verified, non-recipient faults", async () => {
    // Melipayamak: 0, 18, -2, -4 and -10 are verified against live responses.
    await expect(meli("0")).resolves.toMatchObject({
      state: "REJECTED",
      fault: "ACCOUNT",
      fallbackEligible: true,
    });
    await expect(meli("-4")).resolves.toMatchObject({
      state: "REJECTED",
      fault: "PATTERN",
      fallbackEligible: true,
    });
    await expect(meli("-5")).resolves.toMatchObject({
      state: "REJECTED",
      fault: "PATTERN",
      unverified: true,
      fallbackEligible: false,
    });
    await expect(meli("2")).resolves.toMatchObject({
      fault: "CREDIT",
      fallbackEligible: false,
    });
    await expect(meli("18")).resolves.toMatchObject({
      fault: "RECIPIENT",
      fallbackEligible: false,
    });

    // Kavenegar: documented lookup codes are verified.
    await expect(kave(418)).resolves.toMatchObject({
      fault: "CREDIT",
      fallbackEligible: true,
    });
    await expect(kave(424)).resolves.toMatchObject({
      fault: "PATTERN",
      fallbackEligible: true,
    });
    await expect(kave(411)).resolves.toMatchObject({
      fault: "RECIPIENT",
      fallbackEligible: false,
    });
    await expect(kave(403)).resolves.toMatchObject({
      fault: "ACCOUNT",
      unverified: true,
      fallbackEligible: false,
    });

    // Bare HTTP statuses.
    await expect(
      smsir(new HttpException("HTTP 401", 401, "")),
    ).resolves.toMatchObject({
      state: "REJECTED",
      fault: "ACCOUNT",
      fallbackEligible: true,
    });
    await expect(
      smsir(new HttpException("HTTP 400", 400, "")),
    ).resolves.toMatchObject({
      state: "REJECTED",
      fault: "PROVIDER",
      fallbackEligible: false,
    });
    await expect(
      smsir(new HttpException("HTTP 502", 502, "")),
    ).resolves.toMatchObject({
      state: "UNKNOWN",
      fallbackEligible: false,
    });
  });

  it.each([
    ["Kavenegar 409 in the body", () => kave(409), "KAVENEGAR_409"],
    [
      "SMS.ir 999 with HTTP 400",
      () =>
        smsir(
          new HttpException("HTTP 400", 400, { status: 999, message: "m" }),
        ),
      "SMSIR_999",
    ],
    ["Melipayamak -999", () => meli("-999"), "UNPARSEABLE_RESPONSE"],
  ])(
    "treats the unclassified code of %s as UNKNOWN",
    async (_name, run, errorCode) => {
      const result = await run();

      expect(result).toMatchObject({
        success: false,
        state: "UNKNOWN",
        submissionStatus: "unknown",
        fallbackEligible: false,
        errorCode,
      });
      expect(result.fault).toBeUndefined();
      expect(result.providerCode).toBeDefined();
    },
  );

  it("is never true for an SMS.ir table hit, which is unverified", async () => {
    const http = client();
    http.post.mockResolvedValue(response({ status: 102, message: "m" }));

    await expect(
      specs[2].make(http).verify(messageFor(specs[2])),
    ).resolves.toMatchObject({
      state: "REJECTED",
      fault: "CREDIT",
      unverified: true,
      fallbackEligible: false,
    });
  });
});

describe("real HttpClient under a driver", () => {
  it("returns NOT_SUBMITTED when the signal is aborted before the call", async () => {
    const controller = new AbortController();
    controller.abort();
    const driver = specs[0].make(new HttpClient(1000), { logger: false });

    const result = await driver.verify(messageFor(specs[0]), {
      signal: controller.signal,
    });

    expect(mockedFetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: "NOT_SUBMITTED",
      errorCode: "ABORTED_BEFORE_SEND",
      failureKind: "aborted",
      fallbackEligible: false,
    });
  });
});

describe("mock driver", () => {
  const message: ISmsMessage = {
    to: E164,
    template: "t",
    tokens: { code: "1" },
  };

  it("honours an AbortSignal before and during the simulated send", async () => {
    const before = new AbortController();
    before.abort();
    const during = new AbortController();
    const slow = new MockDriver({ delay: 30 }, client(), { logger: false });

    const notSubmitted = await slow.verify(message, { signal: before.signal });
    const pending = slow.verify(message, { signal: during.signal });
    during.abort();

    expect(notSubmitted).toMatchObject({
      state: "NOT_SUBMITTED",
      errorCode: "ABORTED_BEFORE_SEND",
    });
    await expect(pending).resolves.toMatchObject({
      state: "UNKNOWN",
      errorCode: "ABORTED",
    });
  });

  it("reports a configurable credit", async () => {
    await expect(
      new MockDriver({}, client()).getCredit(),
    ).resolves.toMatchObject({
      supported: true,
      value: 1000,
      unit: "SMS",
    });
    await expect(
      new MockDriver({ credit: 0 }, client()).getCredit(),
    ).resolves.toMatchObject({ value: 0 });
  });
});

describe("SmsService as a port adapter", () => {
  class StubFactory {
    readonly received: Array<ISmsCallOptions | undefined> = [];
    readonly calls: DriverType[] = [];

    constructor(
      private readonly results: Partial<Record<DriverType, ISmsResponse>>,
      private readonly onAttempt?: () => void,
    ) {}

    createDriver(driver: DriverType): ISmsDriver {
      return {
        verify: async (_message, options) => {
          this.calls.push(driver);
          this.received.push(options);
          this.onAttempt?.();
          return this.results[driver]!;
        },
      };
    }

    isDriverAvailable(driver: DriverType): boolean {
      return Boolean(this.results[driver]);
    }

    getAvailableDrivers(): DriverType[] {
      return Object.keys(this.results) as DriverType[];
    }
  }

  const config = {
    defaultDriver: DriverType.KAVENEGAR,
    drivers: { kavenegar: { url: "https://example.test", apiKey: "key" } },
    fallback: { enabled: true, order: [DriverType.SMSIR] },
  };
  const message: ISmsMessage = {
    to: E164,
    template: "t",
    tokens: { token: "1" },
  };
  const accepted: ISmsResponse = {
    success: true,
    state: "ACCEPTED",
    messageId: "2",
  };
  const run = (factory: StubFactory, options?: ISmsCallOptions) =>
    new SmsService(config, factory as unknown as SmsDriverFactory).verify(
      message,
      options,
    );

  it("passes call options to every attempt", async () => {
    const controller = new AbortController();
    const factory = new StubFactory({
      [DriverType.KAVENEGAR]: {
        success: false,
        state: "REJECTED",
        fault: "CREDIT",
        fallbackEligible: true,
      },
      [DriverType.SMSIR]: accepted,
    });

    await run(factory, { signal: controller.signal, timeout: 500 });

    expect(factory.received).toEqual([
      { signal: controller.signal, timeout: 500 },
      { signal: controller.signal, timeout: 500 },
    ]);
  });

  it.each<[string, ISmsResponse]>([
    [
      "a rejection resting on an unverified code",
      {
        success: false,
        state: "REJECTED",
        fault: "CREDIT",
        unverified: true,
        fallbackEligible: false,
      },
    ],
    [
      "a legacy rejection flagged unverified",
      { success: false, submissionStatus: "rejected", unverified: true },
    ],
    [
      "an aborted call",
      { success: false, state: "NOT_SUBMITTED", fallbackEligible: false },
    ],
  ])("does not fall back after %s", async (_name, first) => {
    const factory = new StubFactory({
      [DriverType.KAVENEGAR]: first,
      [DriverType.SMSIR]: accepted,
    });

    const result = await run(factory);

    expect(factory.calls).toEqual([DriverType.KAVENEGAR]);
    expect(result).toMatchObject({ success: false, fallbackEligible: false });
  });

  it("falls back after NOT_SUBMITTED when the connection never opened", async () => {
    const factory = new StubFactory({
      [DriverType.KAVENEGAR]: {
        success: false,
        state: "NOT_SUBMITTED",
        fallbackEligible: true,
        errorCode: "NETWORK_NOT_SENT",
      },
      [DriverType.SMSIR]: accepted,
    });

    const result = await run(factory);

    expect(factory.calls).toEqual([DriverType.KAVENEGAR, DriverType.SMSIR]);
    expect(result.attempts![0].outcome).toBe("not_submitted");
    expect(result.state).toBe("ACCEPTED");
  });

  it("does not start another attempt once the caller has aborted", async () => {
    const controller = new AbortController();
    const factory = new StubFactory(
      {
        [DriverType.KAVENEGAR]: {
          success: false,
          state: "REJECTED",
          fault: "CREDIT",
          fallbackEligible: true,
        },
        [DriverType.SMSIR]: accepted,
      },
      () => controller.abort(),
    );

    const result = await run(factory, { signal: controller.signal });

    expect(factory.calls).toEqual([DriverType.KAVENEGAR]);
    expect(result).toMatchObject({
      state: "REJECTED",
      fault: "CREDIT",
      fallbackEligible: false,
    });
  });

  it("reports NOT_SUBMITTED when no driver got as far as the provider", async () => {
    const factory = new StubFactory({
      [DriverType.KAVENEGAR]: {
        success: false,
        state: "NOT_SUBMITTED",
        fallbackEligible: true,
      },
    });

    await expect(run(factory)).resolves.toMatchObject({
      state: "NOT_SUBMITTED",
      submissionStatus: "rejected",
      fallbackEligible: false,
      errorCode: "ALL_DRIVERS_FAILED",
    });
  });

  it("exposes credit and client-reference inquiry, with injected logger and hook", async () => {
    const events: ISmsLogEvent[] = [];
    const service = new SmsService({
      defaultDriver: DriverType.MOCK,
      drivers: { mock: { credit: 42 } },
      logger: (event) => events.push(event),
    });

    await service.verify(message);

    expect(events.map((event) => event.event)).toContain("submit.result");
    expect(consoleOutput()).toBe("");
    await expect(service.getCredit()).resolves.toMatchObject({
      supported: true,
      value: 42,
      driver: DriverType.MOCK,
    });
    await expect(
      service.inquireByClientReference("a-1"),
    ).resolves.toMatchObject({
      supported: false,
      clientReference: "a-1",
      driver: DriverType.MOCK,
    });
    await expect(service.getCredit(DriverType.SMSIR)).rejects.toThrow(
      "not configured",
    );
  });

  it("answers for custom drivers without the optional methods", async () => {
    const factory = { createDriver: () => ({ verify: jest.fn() }) };
    const service = new SmsService(
      config,
      factory as unknown as SmsDriverFactory,
    );

    await expect(service.getCredit()).resolves.toMatchObject({
      supported: false,
      errorCode: "CREDIT_NOT_SUPPORTED",
    });
    await expect(service.inquireByClientReference("a")).resolves.toMatchObject({
      supported: false,
      errorCode: "CLIENT_REFERENCE_NOT_SUPPORTED",
    });
  });

  it("IPPanel reports no credit lookup", async () => {
    await expect(specs[3].make(client()).getCredit!()).resolves.toMatchObject({
      supported: false,
      errorCode: "CREDIT_NOT_SUPPORTED",
    });
  });
});

describe("redactProviderPayload", () => {
  it("masks phones and removes message text and pattern arguments", () => {
    expect(
      redactProviderPayload({
        return: { status: 200, message: "ok" },
        entries: [
          {
            messageid: 1,
            message: "Your code is 4821",
            receptor: "09121234567",
          },
        ],
        data: { messageText: "code 4821", mobile: "+989121234567", cost: 1.5 },
        parameters: [{ name: "CODE", value: "4821" }],
      }),
    ).toEqual({
      return: { status: 200, message: "ok" },
      entries: [
        { messageid: 1, message: "[redacted]", receptor: "0912***4567" },
      ],
      data: { messageText: "[redacted]", mobile: "+989***4567", cost: 1.5 },
      parameters: "[redacted]",
    });
  });
});

describe("drivers built without credentials", () => {
  const cases: Array<
    [string, Method, (_http: IHttpClient) => ISmsDriver, Spec]
  > = [
    [
      "melipayamak without a password or ApiKey",
      "request",
      (http) =>
        new MelipayamakDriver(
          {
            url: "https://rest.payamak-panel.com/api/SendSMS/",
            username: "user",
          },
          http,
          { logger: false },
        ),
      specs[0],
    ],
    [
      "kavenegar with an empty apiKey",
      "get",
      (http) =>
        new KavenegarDriver(
          { url: "https://api.kavenegar.com/v1/", apiKey: "" },
          http,
          { logger: false },
        ),
      specs[1],
    ],
    [
      "smsir with an empty apiKey",
      "post",
      (http) =>
        new SmsIrDriver({ url: "https://api.sms.ir/v1/", apiKey: " " }, http, {
          logger: false,
        }),
      specs[2],
    ],
    [
      "ippanel with an empty apiKey",
      "post",
      (http) =>
        new IppanelDriver(
          {
            url: "https://api2.ippanel.com/",
            apiKey: "",
            lineNumber: "+983000505",
          },
          http,
          { logger: false },
        ),
      specs[3],
    ],
  ];

  it.each(cases)(
    "%s never calls the provider",
    async (_name, _method, make, spec) => {
      const http = client();
      const driver = make(http);

      const sent = await driver.verify(messageFor(spec));
      const status = await driver.getStatus!("123");
      const credit = await driver.getCredit!();

      expect(http.request).not.toHaveBeenCalled();
      expect(http.get).not.toHaveBeenCalled();
      expect(http.post).not.toHaveBeenCalled();
      expect(sent).toMatchObject({
        state: "NOT_SUBMITTED",
        fault: "ACCOUNT",
        failureKind: "configuration",
        errorCode: "MISSING_CREDENTIALS",
      });
      expect(sent.error).not.toContain(SECRET);
      if (spec.name !== "ippanel") {
        expect(status).toMatchObject({
          status: "UNKNOWN",
          errorCode: "MISSING_CREDENTIALS",
        });
        expect(credit).toMatchObject({ errorCode: "MISSING_CREDENTIALS" });
        expect(credit.value).toBeUndefined();
      }
    },
  );
});

describe("remaining outcome details", () => {
  it("keeps RetStatus as the provider code when Melipayamak returns no usable Value", async () => {
    const run = async (body: unknown) => {
      const http = client();
      http.request.mockResolvedValue(response(body));
      return specs[0]
        .make(http, { logger: false })
        .verify(messageFor(specs[0]));
    };

    await expect(
      run({ Value: "", RetStatus: 35, StrRetStatus: "x" }),
    ).resolves.toMatchObject({
      state: "UNKNOWN",
      errorCode: "UNPARSEABLE_RESPONSE",
      providerCode: "RetStatus:35",
    });
    await expect(run({ RetStatus: 0 })).resolves.toMatchObject({
      state: "UNKNOWN",
      providerCode: "RetStatus:0",
    });
  });

  it("reports NOT_SUBMITTED, with no invented fault, when every driver was skipped", async () => {
    const service = new SmsService({
      defaultDriver: DriverType.KAVENEGAR,
      drivers: { kavenegar: { url: "https://example.test", apiKey: "" } },
      fallback: { enabled: true, order: [DriverType.SMSIR] },
      logger: false,
    });

    const result = await service.verify({
      to: E164,
      template: "t",
      tokens: { token: "1" },
    });

    expect(result).toMatchObject({
      success: false,
      state: "NOT_SUBMITTED",
      submissionStatus: "rejected",
      fallbackEligible: false,
      errorCode: "ALL_DRIVERS_FAILED",
    });
    expect(result.fault).toBeUndefined();
    expect(
      result.attempts!.every((attempt) => attempt.outcome === "skipped"),
    ).toBe(true);
  });
});
