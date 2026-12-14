import fetch from "node-fetch";
import {
  HttpClient,
  HttpException,
  IHttpClient,
  IppanelDriver,
  ISmsDriver,
  ISmsDriverOptions,
  ISmsLogEvent,
  KavenegarDriver,
  MelipayamakDriver,
  SmsIrDriver,
  parseJsonLossless,
} from "../src";
import { captureConsole, client, FAKE_PHONE, response } from "./helpers";

jest.mock("node-fetch");
const mockedFetch = fetch as unknown as jest.Mock;

const LONG_ID = "5123456789012345678";
const LEAK = "Dear Sara your code is 4821 call 09120000000";

let consoleOutput: () => string;

beforeEach(() => {
  consoleOutput = captureConsole().output;
});

afterEach(() => {
  jest.restoreAllMocks();
  mockedFetch.mockReset();
});

const fetchResponse = (
  body: string,
  status = 200,
  type = "application/json",
  extra: Record<string, string> = {},
) => {
  const all: Record<string, string> = { "content-type": type, ...extra };
  return {
    status,
    statusText: status === 200 ? "OK" : LEAK,
    headers: {
      get: (name: string) => all[name.toLowerCase()] ?? null,
      forEach: (callback: (_value: string, _key: string) => void) =>
        Object.entries(all).forEach(([key, value]) => callback(value, key)),
    },
    text: jest.fn(async () => body),
    json: jest.fn(async () => JSON.parse(body)),
  };
};

type Make = (_http: IHttpClient, _options?: ISmsDriverOptions) => ISmsDriver;

const melipayamak: Make = (http, options) =>
  new MelipayamakDriver(
    {
      url: "https://rest.payamak-panel.com/api/SendSMS/",
      username: "user",
      password: "pass",
    },
    http,
    options,
  );
const kavenegar: Make = (http, options) =>
  new KavenegarDriver(
    { url: "https://api.kavenegar.com/v1/", apiKey: "key" },
    http,
    options,
  );
const smsir: Make = (http, options) =>
  new SmsIrDriver(
    { url: "https://api.sms.ir/v1/", apiKey: "key", lineNumber: "3000" },
    http,
    options,
  );
const ippanel: Make = (http, options) =>
  new IppanelDriver(
    { url: "https://api2.ippanel.com/", apiKey: "key", lineNumber: "3000" },
    http,
    options,
  );

const messages: Record<string, Parameters<ISmsDriver["verify"]>[0]> = {
  melipayamak: { to: FAKE_PHONE, template: "496378", tokens: ["1234"] },
  kavenegar: { to: FAKE_PHONE, template: "otp", tokens: ["1234"] },
  smsir: { to: FAKE_PHONE, template: "100", tokens: { code: "1234" } },
  ippanel: { to: FAKE_PHONE, template: "p1", tokens: { code: "1234" } },
};

describe("parseJsonLossless", () => {
  it("keeps integers of 16 or more digits as exact strings", () => {
    expect(
      parseJsonLossless(
        `{"a":${LONG_ID},"b":[-${LONG_ID},1234567890123456],"c":123456789012345}`,
      ),
    ).toEqual({
      a: LONG_ID,
      b: [`-${LONG_ID}`, "1234567890123456"],
      c: 123456789012345,
    });
  });

  it("leaves strings, decimals, exponents and escapes alone", () => {
    const text = `{"s":"id ${LONG_ID} \\" ${LONG_ID}","d":1520.5,"e":1e21,"f":12345678901234567.5,"n":null,"t":true,"k\\\\":"\\\\"}`;
    expect(parseJsonLossless(text)).toEqual(JSON.parse(text));
    expect(parseJsonLossless(`"${LONG_ID}"`)).toBe(LONG_ID);
    expect(parseJsonLossless(LONG_ID)).toBe(LONG_ID);
    expect(parseJsonLossless("42")).toBe(42);
  });

  it("still rejects invalid JSON", () => {
    expect(() => parseJsonLossless('{"a":')).toThrow(SyntaxError);
    expect(() => parseJsonLossless('{"a":"unterminated')).toThrow(SyntaxError);
    expect(() => parseJsonLossless("<html>")).toThrow(SyntaxError);
  });
});

describe("lossless provider message ids", () => {
  const cases: Array<{
    name: string;
    make: Make;
    numberBody: string;
    stringBody: string;
  }> = [
    {
      name: "melipayamak",
      make: melipayamak,
      numberBody: `{"Value":${LONG_ID},"RetStatus":1,"StrRetStatus":"Ok"}`,
      stringBody: `{"Value":"${LONG_ID}","RetStatus":1,"StrRetStatus":"Ok"}`,
    },
    {
      name: "kavenegar",
      make: kavenegar,
      numberBody: `{"return":{"status":200,"message":"ok"},"entries":[{"messageid":${LONG_ID},"status":5}]}`,
      stringBody: `{"return":{"status":200,"message":"ok"},"entries":[{"messageid":"${LONG_ID}","status":5}]}`,
    },
    {
      name: "smsir",
      make: smsir,
      numberBody: `{"status":1,"message":"ok","data":{"messageId":${LONG_ID},"cost":1}}`,
      stringBody: `{"status":1,"message":"ok","data":{"messageId":"${LONG_ID}","cost":1}}`,
    },
    {
      name: "ippanel",
      make: ippanel,
      numberBody: `{"code":200,"status":"OK","data":{"messageId":${LONG_ID}}}`,
      stringBody: `{"code":200,"status":"OK","data":{"messageId":"${LONG_ID}"}}`,
    },
  ];

  it.each(cases)(
    "$name returns a 19-digit id exactly, as a JSON number or a string",
    async ({ name, make, numberBody, stringBody }) => {
      for (const body of [numberBody, stringBody]) {
        mockedFetch.mockResolvedValueOnce(fetchResponse(body));
        const result = await make(new HttpClient(1000)).verify(messages[name]);
        expect(result).toMatchObject({ state: "ACCEPTED", messageId: LONG_ID });
      }
    },
  );

  it.each(cases)(
    "$name reports UNKNOWN when another HTTP client already lost the digits",
    async ({ name, make, numberBody }) => {
      const http = client();
      const lossy = response(JSON.parse(numberBody));
      http.request.mockResolvedValue(lossy);
      http.get.mockResolvedValue(lossy);
      http.post.mockResolvedValue(lossy);

      const result = await make(http).verify(messages[name]);
      expect(result).toMatchObject({
        success: false,
        state: "UNKNOWN",
        errorCode: "MESSAGE_ID_UNREADABLE",
        fallbackEligible: false,
      });
      expect(result.messageId).toBeUndefined();
    },
  );

  it.each([
    ["kavenegar", kavenegar, { return: { status: 200 }, entries: [] }],
    ["kavenegar", kavenegar, { return: { status: 200 }, entries: [{}] }],
    ["smsir", smsir, { status: 1, data: {} }],
    ["smsir", smsir, { status: 1, data: { messageId: "two words" } }],
    ["ippanel", ippanel, { code: 200, data: {} }],
    ["ippanel", ippanel, { code: 200, data: { messageId: 1.5 } }],
  ] as Array<[string, Make, unknown]>)(
    "%s never reports ACCEPTED without a readable id",
    async (name, make, body) => {
      const http = client();
      http.get.mockResolvedValue(response(body));
      http.post.mockResolvedValue(response(body));
      const result = await make(http).verify(messages[name]);
      expect(result.state).toBe("UNKNOWN");
      expect(result.errorCode).toBe("MESSAGE_ID_UNREADABLE");
      expect(result.messageId).toBeUndefined();
    },
  );

  it("still accepts short numeric ids from any client", async () => {
    const http = client();
    http.get.mockResolvedValue(
      response({ return: { status: 200 }, entries: [{ messageid: 85463238 }] }),
    );
    await expect(
      kavenegar(http).verify(messages.kavenegar),
    ).resolves.toMatchObject({ state: "ACCEPTED", messageId: "85463238" });
  });

  it("matches Kavenegar status entries on a 19-digit numeric id", async () => {
    mockedFetch.mockResolvedValueOnce(
      fetchResponse(
        `{"return":{"status":200},"entries":[{"messageid":${LONG_ID},"status":10}]}`,
      ),
    );
    await expect(
      kavenegar(new HttpClient(1000)).getStatus!(LONG_ID),
    ).resolves.toMatchObject({ messageId: LONG_ID, status: "DELIVERED" });
  });
});

describe("redirects are never followed", () => {
  const sendVia = async (make: Make, name: string, status: number) => {
    mockedFetch.mockResolvedValueOnce(
      fetchResponse("moved", status, "text/html", {
        location: "https://elsewhere.test/api",
      }),
    );
    return make(new HttpClient(1000)).verify(messages[name]);
  };

  it("asks fetch for manual redirects on every request and does not read the body", async () => {
    const redirect = fetchResponse("moved", 302, "text/html", {
      location: "https://elsewhere.test/",
    });
    mockedFetch.mockResolvedValueOnce(redirect);
    mockedFetch.mockResolvedValueOnce(fetchResponse('{"ok":true}'));
    const http = new HttpClient(1000);

    const first = await http.post("https://example.test/a", { a: 1 });
    await http.get("https://example.test/b");

    expect(first.status).toBe(302);
    expect(first.data).toBeUndefined();
    expect(redirect.text).not.toHaveBeenCalled();
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    mockedFetch.mock.calls.forEach(([, init]) =>
      expect(init.redirect).toBe("manual"),
    );
  });

  it.each([
    ["melipayamak", melipayamak],
    ["kavenegar", kavenegar],
    ["smsir", smsir],
    ["ippanel", ippanel],
  ] as Array<[string, Make]>)(
    "%s send: 307/308 is a definite refusal, any other 3xx is UNKNOWN, none falls back",
    async (name, make) => {
      for (const status of [307, 308]) {
        const result = await sendVia(make, name, status);
        expect(result).toMatchObject({
          state: "REJECTED",
          fault: "PROVIDER",
          fallbackEligible: false,
          errorCode: `HTTP_${status}`,
          providerCode: String(status),
          error: `HTTP ${status}: redirect not followed`,
        });
      }
      for (const status of [300, 301, 302, 303, 304]) {
        const result = await sendVia(make, name, status);
        expect(result).toMatchObject({
          state: "UNKNOWN",
          fallbackEligible: false,
          errorCode: `HTTP_${status}`,
        });
        expect(result.messageId).toBeUndefined();
      }
      // One request per send: the Location was never requested.
      expect(mockedFetch).toHaveBeenCalledTimes(7);
      mockedFetch.mock.calls.forEach(([url]) =>
        expect(String(url)).not.toContain("elsewhere.test"),
      );
    },
  );

  it("does not read a provider envelope out of a redirect body", async () => {
    const http = client();
    http.get.mockResolvedValue(
      response({ return: { status: 418, message: "x" } }, 302),
    );
    http.post.mockResolvedValue(response({ status: 102, message: "x" }, 302));

    for (const [name, make] of [
      ["kavenegar", kavenegar],
      ["smsir", smsir],
    ] as Array<[string, Make]>) {
      await expect(make(http).verify(messages[name])).resolves.toMatchObject({
        state: "UNKNOWN",
        errorCode: "HTTP_302",
      });
    }
  });

  it.each([
    ["melipayamak", melipayamak, LONG_ID],
    ["kavenegar", kavenegar, "85463238"],
    ["smsir", smsir, "22"],
  ] as Array<[string, Make, string]>)(
    "%s status and credit lookups treat a redirect as an error",
    async (_name, make, id) => {
      mockedFetch.mockImplementation(async () =>
        fetchResponse("moved", 301, "text/html", {
          location: "https://elsewhere.test/",
        }),
      );
      const driver = make(new HttpClient(1000));

      await expect(driver.getStatus!(id)).resolves.toMatchObject({
        status: "UNKNOWN",
        errorCode: "HTTP_301",
        error: "HTTP 301: redirect not followed",
      });
      const credit = await driver.getCredit!();
      expect(credit).toMatchObject({ errorCode: "HTTP_301" });
      expect(credit.value).toBeUndefined();
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    },
  );
});

describe("provider free text never reaches providerCode, logs or errors", () => {
  const run = async (
    make: Make,
    name: string,
    arrange: (_http: jest.Mocked<IHttpClient>) => void,
  ) => {
    const events: ISmsLogEvent[] = [];
    const http = client();
    arrange(http);
    const result = await make(http, {
      logger: (event) => events.push(event),
    }).verify(messages[name]);

    // Once more with the default console logger.
    const again = client();
    arrange(again);
    await make(again).verify(messages[name]);

    const seen = JSON.stringify([result, events]) + consoleOutput();
    return { result, seen };
  };

  const expectClean = (seen: string) => {
    expect(seen).not.toContain("Sara");
    expect(seen).not.toContain("4821");
    expect(seen).not.toContain("0000000");
  };

  it.each([
    ["text", LEAK, "NON_NUMERIC_VALUE"],
    ["text that starts like a code", `-5 ${LEAK}`, "NON_NUMERIC_VALUE"],
    ["a long digit run that is no recId", "123456789012", "NON_NUMERIC_VALUE"],
    ["a single upper-case token", "SARA4821", "NON_NUMERIC_VALUE"],
    [
      "the name of a local constant",
      "UNRECOGNIZED_RESPONSE",
      "NON_NUMERIC_VALUE",
    ],
    ["an unlisted numeric code", "-999", "-999"],
  ])("Melipayamak Value holding %s", async (_label, value, providerCode) => {
    const { result, seen } = await run(melipayamak, "melipayamak", (http) =>
      http.request.mockResolvedValue(
        response({ Value: value, RetStatus: LEAK, StrRetStatus: LEAK }),
      ),
    );
    expect(result).toMatchObject({
      state: "UNKNOWN",
      errorCode: "UNPARSEABLE_RESPONSE",
      providerCode,
    });
    expectClean(seen);
  });

  it("keeps a numeric Melipayamak RetStatus and drops a textual one", async () => {
    const numeric = await run(melipayamak, "melipayamak", (http) =>
      http.request.mockResolvedValue(response({ Value: "", RetStatus: 35 })),
    );
    expect(numeric.result.providerCode).toBe("RetStatus:35");

    const text = await run(melipayamak, "melipayamak", (http) =>
      http.request.mockResolvedValue(
        response({ Value: null, RetStatus: LEAK }),
      ),
    );
    expect(text.result.providerCode).toBeUndefined();
    expectClean(text.seen);
  });

  it.each([
    [
      "kavenegar",
      kavenegar,
      { return: { status: 418, message: LEAK } },
      "REJECTED",
      "418",
    ],
    [
      "kavenegar",
      kavenegar,
      { return: { status: 999, message: LEAK } },
      "UNKNOWN",
      "999",
    ],
    ["smsir", smsir, { status: 104, message: LEAK }, "REJECTED", "104"],
    ["smsir", smsir, { status: 999, message: LEAK }, "UNKNOWN", "999"],
    [
      "ippanel",
      ippanel,
      { code: 422, errorMessage: { recipient: [LEAK] } },
      "REJECTED",
      "422",
    ],
    ["ippanel", ippanel, { code: 400, errorMessage: LEAK }, "UNKNOWN", "400"],
    ["ippanel", ippanel, { code: 400, status: LEAK }, "UNKNOWN", "400"],
  ] as Array<[string, Make, unknown, string, string]>)(
    "%s error text is replaced by a local message (%#)",
    async (name, make, body, state, providerCode) => {
      const { result, seen } = await run(make, name, (http) => {
        http.get.mockResolvedValue(response(body));
        http.post.mockResolvedValue(response(body));
      });
      expect(result).toMatchObject({ state, providerCode });
      expect(result.error).toBeTruthy();
      expectClean(seen);
    },
  );

  it.each([
    ["kavenegar", kavenegar, { return: { status: 1e300, message: LEAK } }],
    ["kavenegar", kavenegar, { return: { status: 418.5, message: LEAK } }],
    ["smsir", smsir, { status: 1e300, message: LEAK }],
    ["ippanel", ippanel, { code: 1e300, errorMessage: LEAK }],
  ] as Array<[string, Make, unknown]>)(
    "%s does not turn a non-integer status into a code",
    async (name, make, body) => {
      const { result, seen } = await run(make, name, (http) => {
        http.get.mockResolvedValue(response(body));
        http.post.mockResolvedValue(response(body));
      });
      expect(result).toMatchObject({
        state: "UNKNOWN",
        errorCode: "UNPARSEABLE_RESPONSE",
      });
      expect(result.providerCode).toBeUndefined();
      expectClean(seen);
    },
  );

  it("drops the HTTP reason phrase and a custom client's exception text", async () => {
    mockedFetch.mockImplementation(async () =>
      fetchResponse("<html>", 400, "text/html"),
    );
    const viaFetch = await melipayamak(new HttpClient(1000)).verify(
      messages.melipayamak,
    );
    expect(viaFetch).toMatchObject({ state: "REJECTED", error: "HTTP 400" });

    const { result, seen } = await run(smsir, "smsir", (http) =>
      http.post.mockRejectedValue(new HttpException(LEAK, 503, LEAK)),
    );
    expect(result).toMatchObject({ state: "UNKNOWN", error: "HTTP 503" });
    expectClean(seen + JSON.stringify(viaFetch));
  });

  it.each([
    [
      "melipayamak",
      melipayamak,
      LONG_ID,
      { Value: LEAK, RetStatus: 1 },
      { Value: LEAK, RetStatus: 0, StrRetStatus: LEAK },
    ],
    [
      "kavenegar",
      kavenegar,
      "85463238",
      {
        return: { status: 200 },
        entries: [{ messageid: 85463238, status: LEAK, statustext: LEAK }],
      },
      { return: { status: 403, message: LEAK } },
    ],
    [
      "smsir",
      smsir,
      "22",
      { status: 1, data: { deliveryState: LEAK } },
      { status: 10, message: LEAK },
    ],
  ] as Array<[string, Make, string, unknown, unknown]>)(
    "%s status lookups keep provider text out of providerCode, errors and logs",
    async (_name, make, id, textStatus, refusal) => {
      const events: ISmsLogEvent[] = [];
      const results = [];
      // A single upper-case token looks like a constant but is provider text.
      const token = JSON.parse(
        JSON.stringify(textStatus)
          .split(JSON.stringify(LEAK))
          .join('"SARA4821"'),
      );
      for (const body of [textStatus, refusal, token]) {
        const http = client();
        http.request.mockResolvedValue(response(body));
        http.get.mockResolvedValue(response(body));
        results.push(
          await make(http, { logger: (event) => events.push(event) })
            .getStatus!(id),
          await make(http).getStatus!(id),
        );
      }

      expect(results[0]).toMatchObject({
        status: "UNKNOWN",
        providerCode: "UNRECOGNIZED_RESPONSE",
      });
      expect(results[2].status).toBe("UNKNOWN");
      expect(results[4]).toMatchObject({
        status: "UNKNOWN",
        providerCode: "UNRECOGNIZED_RESPONSE",
      });
      expectClean(JSON.stringify([results, events]) + consoleOutput());
    },
  );
});
