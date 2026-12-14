import {
  HttpException,
  IHttpClient,
  IppanelDriver,
  ISmsDriver,
  KavenegarDriver,
  MelipayamakDriver,
  MockDriver,
  SmsIrDriver,
  SmsTransportException,
  maskPhone,
  redactLogData,
  redactPhones,
} from "../src";
import { client, REC_ID, response } from "./helpers";

// Fake numbers only. Each has a distinctive subscriber part to search for.
const PHONES = ["09120000000", "+989120000000", "989120000000", "9120000000"];
const SUBSCRIBER = "9120000000";

const capture = () => {
  const lines: string[] = [];
  (["info", "error", "warn", "debug", "log"] as const).forEach((level) => {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    });
  });
  return lines;
};

afterEach(() => {
  jest.restoreAllMocks();
});

type Method = "request" | "get" | "post";

const drivers: Array<{
  name: string;
  method: Method;
  make: (_http: IHttpClient) => ISmsDriver;
  accepted: unknown;
  rejected: (_phone: string) => unknown;
  tokens: Record<string, unknown> | unknown[];
}> = [
  {
    name: "melipayamak",
    method: "request",
    make: (http) =>
      new MelipayamakDriver(
        {
          url: "https://rest.payamak-panel.com/api/SendSMS/",
          username: "u",
          password: "p",
        },
        http,
      ),
    accepted: { Value: REC_ID, RetStatus: 1, StrRetStatus: "Ok" },
    rejected: () => ({ Value: "18", RetStatus: 0, StrRetStatus: "" }),
    tokens: ["12345"],
  },
  {
    name: "kavenegar",
    method: "get",
    make: (http) =>
      new KavenegarDriver(
        { url: "https://api.kavenegar.com/v1/", apiKey: "key" },
        http,
      ),
    accepted: { return: { status: 200 }, entries: [{ messageid: 1 }] },
    rejected: (phone) => ({
      return: { status: 411, message: `receptor ${phone} is invalid` },
    }),
    tokens: { token: "12345" },
  },
  {
    name: "smsir",
    method: "post",
    make: (http) =>
      new SmsIrDriver({ url: "https://api.sms.ir/v1/", apiKey: "key" }, http),
    accepted: { status: 1, message: "ok", data: { messageId: 2 } },
    rejected: (phone) => ({ status: 104, message: `mobile ${phone} invalid` }),
    tokens: { CODE: "12345" },
  },
  {
    name: "ippanel",
    method: "post",
    make: (http) =>
      new IppanelDriver(
        {
          url: "https://api2.ippanel.com/",
          apiKey: "key",
          lineNumber: "+983000505",
        },
        http,
      ),
    accepted: { status: "OK", code: 200, data: { messageId: 3 } },
    rejected: (phone) => ({
      code: 422,
      errorMessage: { recipient: [`${phone} is not valid`] },
    }),
    tokens: { code: "12345" },
  },
  {
    name: "mock",
    method: "post",
    make: (http) => new MockDriver({}, http),
    accepted: {},
    rejected: () => ({}),
    tokens: { code: "12345" },
  },
];

describe("no phone numbers in logs or error messages", () => {
  describe.each(drivers)("$name driver", (spec) => {
    it.each(PHONES)("masks %s on every send path", async (phone) => {
      const lines = capture();
      const message = { to: phone, template: "tpl", tokens: spec.tokens };
      const outcomes: Array<{ error?: string }> = [];

      const scenarios: Array<(_http: jest.Mocked<IHttpClient>) => void> = [
        (http) => http[spec.method].mockResolvedValue(response(spec.accepted)),
        (http) =>
          http[spec.method].mockResolvedValue(response(spec.rejected(phone))),
        (http) =>
          http[spec.method].mockRejectedValue(
            new HttpException(
              `HTTP 400: bad ${phone}`,
              400,
              spec.rejected(phone),
            ),
          ),
        (http) =>
          http[spec.method].mockRejectedValue(
            new SmsTransportException(`timeout sending to ${phone}`, "timeout"),
          ),
        (http) =>
          http[spec.method].mockRejectedValue(new Error(`boom ${phone}`)),
      ];

      for (const arrange of scenarios) {
        const http = client();
        arrange(http);
        outcomes.push(await spec.make(http).verify(message));
      }

      const logged = lines.join("\n");
      expect(logged).not.toContain(SUBSCRIBER);
      PHONES.forEach((full) => expect(logged).not.toContain(full));
      outcomes.forEach((outcome) => {
        expect(outcome.error || "").not.toContain(SUBSCRIBER);
      });
      // The drivers did log something, so the assertion above is meaningful.
      expect(logged).toContain("SMS-Driver");
    });
  });

  it("masks the recipient in status-lookup errors and logs", async () => {
    const lines = capture();
    const http = client();
    http.get.mockResolvedValue(
      response({ return: { status: 400, message: "bad 09120000000" } }),
    );
    const failing = client();
    failing.get.mockRejectedValue(
      new SmsTransportException("reset while calling 09120000000", "network"),
    );
    const make = (transport: IHttpClient) =>
      new KavenegarDriver(
        { url: "https://api.kavenegar.com/v1/", apiKey: "key" },
        transport,
      );

    const results = [
      await make(http).getStatus("1"),
      await make(failing).getStatus("1"),
    ];

    results.forEach((result) => {
      expect(result.error).toBeDefined();
      expect(result.error).not.toContain(SUBSCRIBER);
    });
    expect(lines.join("\n")).not.toContain(SUBSCRIBER);
  });
});

describe("phone masking helpers", () => {
  it("keeps the first four and last four characters", () => {
    expect(maskPhone("09121234567")).toBe("0912***4567");
    expect(maskPhone("+98 912 123 4567")).toBe("+989***4567");
    expect(maskPhone("0912-123-4567")).toBe("0912***4567");
    expect(maskPhone(9121234567)).toBe("9121***4567");
    expect(maskPhone("12345")).toBe("***");
    expect(maskPhone(undefined)).toBe("***");
  });

  it("redacts phone numbers inside text but leaves ids alone", () => {
    expect(redactPhones("to 09121234567 failed")).toBe("to 0912***4567 failed");
    expect(redactPhones("+989121234567, 989121234567")).toBe(
      "+989***4567, 9891***4567",
    );
    expect(redactPhones("00989121234567")).toBe("0098***4567");
    expect(redactPhones(`recId ${REC_ID}`)).toBe(`recId ${REC_ID}`);
    expect(redactPhones("mock-1765711111111-1")).toBe("mock-1765711111111-1");
    expect(redactPhones("HTTP 503: Service Unavailable")).toBe(
      "HTTP 503: Service Unavailable",
    );
  });

  it("redacts phone-like keys and nested strings in log data", () => {
    expect(
      redactLogData({
        to: "09121234567",
        receptor: 9121234567,
        template: "tpl",
        nested: { Mobile: "+989121234567", note: "call 09121234567" },
        recipients: ["09121234567", "09127654321"],
        count: 3,
        empty: null,
      }),
    ).toEqual({
      to: "0912***4567",
      receptor: "9121***4567",
      template: "tpl",
      nested: { Mobile: "+989***4567", note: "call 0912***4567" },
      recipients: ["0912***4567", "0912***4321"],
      count: 3,
      empty: null,
    });
  });
});
