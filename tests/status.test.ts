import {
  BaseSmsDriver,
  DriverType,
  HttpException,
  IppanelDriver,
  ISmsDriver,
  ISmsMessage,
  ISmsResponse,
  KavenegarDriver,
  MockDriver,
  SmsDriverFactory,
  SmsIrDriver,
  SmsService,
  SmsTransportException,
} from "../src";
import { captureConsole, client, FAKE_PHONE, response } from "./helpers";

beforeEach(() => {
  captureConsole();
});

afterEach(() => {
  jest.restoreAllMocks();
});

const kavenegar = (http = client()) =>
  new KavenegarDriver(
    { url: "https://api.kavenegar.com/v1/", apiKey: "key" },
    http,
  );

const smsir = (http = client()) =>
  new SmsIrDriver({ url: "https://api.sms.ir/v1/", apiKey: "key" }, http);

describe("Kavenegar delivery status", () => {
  it.each([
    [1, "PENDING"],
    [2, "PENDING"],
    [4, "PENDING"],
    [5, "PENDING"],
    [6, "UNDELIVERED"],
    [10, "DELIVERED"],
    [11, "UNDELIVERED"],
    [13, "UNDELIVERED"],
    [14, "BLOCKED"],
    [100, "UNKNOWN"],
  ])("maps status %d to %s", async (code, expected) => {
    const http = client();
    http.get.mockResolvedValue(
      response({
        return: { status: 200, message: "ok" },
        entries: [{ messageid: 85463238, status: code, statustext: "text" }],
      }),
    );

    const result = await kavenegar(http).getStatus("85463238");

    expect(result).toMatchObject({
      messageId: "85463238",
      status: expected,
      supported: true,
      providerCode: String(code),
      unverified: false,
    });
    expect(http.get.mock.calls[0][0]).toBe(
      "https://api.kavenegar.com/v1/key/sms/status.json?messageid=85463238",
    );
  });

  it("looks up a batch in one call and keeps the requested order", async () => {
    const http = client();
    http.get.mockResolvedValue(
      response({
        return: { status: 200 },
        entries: [
          { messageid: 2, status: 11 },
          { messageid: 1, status: 10 },
          { messageid: 4, status: 55 },
        ],
      }),
    );

    const results = await kavenegar(http).getStatuses(["1", "2", "3", "4"]);

    expect(http.get).toHaveBeenCalledTimes(1);
    expect(http.get.mock.calls[0][0]).toContain("messageid=1%2C2%2C3%2C4");
    expect(results.map((item) => item.status)).toEqual([
      "DELIVERED",
      "UNDELIVERED",
      "UNKNOWN",
      "UNKNOWN",
    ]);
    expect(results[2].error).toContain("did not return");
    expect(results[3]).toMatchObject({ providerCode: "55", unverified: true });
  });

  it("fails only the malformed ids of a batch", async () => {
    const http = client();
    http.get.mockResolvedValue(
      response({
        return: { status: 200 },
        entries: [
          { messageid: 1, status: 10 },
          { messageid: 3, status: 14 },
        ],
      }),
    );

    const results = await kavenegar(http).getStatuses(["1", "bad id", "3"]);

    expect(http.get.mock.calls[0][0]).toContain("messageid=1%2C3");
    expect(results).toMatchObject([
      { messageId: "1", status: "DELIVERED" },
      {
        messageId: "bad id",
        status: "UNKNOWN",
        errorCode: "INVALID_MESSAGE_ID",
      },
      { messageId: "3", status: "BLOCKED" },
    ]);
  });

  it("splits batches larger than 500 ids", async () => {
    const http = client();
    http.get.mockResolvedValue(
      response({ return: { status: 200 }, entries: [] }),
    );
    const ids = Array.from({ length: 501 }, (_, index) => String(index + 1));

    const results = await kavenegar(http).getStatuses(ids);

    expect(http.get).toHaveBeenCalledTimes(2);
    expect(results).toHaveLength(501);
  });

  it("reports provider, HTTP and transport failures as UNKNOWN", async () => {
    const refused = client();
    refused.get.mockResolvedValue(
      response({ return: { status: 403, message: "invalid key" } }),
    );
    const httpError = client();
    httpError.get.mockRejectedValue(
      new HttpException("HTTP 414", 414, {
        return: { status: 414, message: "too many" },
      }),
    );
    const plain = client();
    plain.get.mockRejectedValue(new HttpException("HTTP 500", 500, "x"));
    const network = client();
    network.get.mockRejectedValue(new SmsTransportException("down", "network"));

    await expect(kavenegar(refused).getStatus("1")).resolves.toMatchObject({
      status: "UNKNOWN",
      supported: true,
      error: "Kavenegar status lookup failed",
    });
    await expect(kavenegar(httpError).getStatus("1")).resolves.toMatchObject({
      status: "UNKNOWN",
      error: "Kavenegar status lookup failed (code 414)",
    });
    await expect(kavenegar(plain).getStatus("1")).resolves.toMatchObject({
      status: "UNKNOWN",
      errorCode: "HTTP_500",
    });
    await expect(kavenegar(network).getStatus("1")).resolves.toMatchObject({
      status: "UNKNOWN",
      errorCode: "NETWORK_ERROR",
    });
    await expect(kavenegar().getStatus("abc")).resolves.toMatchObject({
      status: "UNKNOWN",
      errorCode: "INVALID_MESSAGE_ID",
    });
  });
});

describe("SMS.ir delivery status", () => {
  it.each([
    [1, "DELIVERED"],
    [2, "UNDELIVERED"],
    [3, "PENDING"],
    [4, "UNDELIVERED"],
    [5, "PENDING"],
    [6, "UNDELIVERED"],
    [7, "BLOCKED"],
    [0, "UNKNOWN"],
    [null, "UNKNOWN"],
  ])(
    "maps deliveryState %s to %s and flags it unverified",
    async (state, expected) => {
      const http = client();
      http.get.mockResolvedValue(
        response({ status: 1, message: "ok", data: { deliveryState: state } }),
      );

      const result = await smsir(http).getStatus("876240022");

      expect(result).toMatchObject({
        messageId: "876240022",
        status: expected,
        supported: true,
        unverified: true,
      });
      expect(http.get).toHaveBeenCalledWith(
        "https://api.sms.ir/v1/send/876240022",
        expect.objectContaining({
          headers: expect.objectContaining({ "X-API-KEY": "key" }),
        }),
      );
    },
  );

  it("reports failures as UNKNOWN without throwing", async () => {
    const refused = client();
    refused.get.mockResolvedValue(response({ status: 10, message: "bad key" }));
    const broken = client();
    broken.get.mockResolvedValue(response("<html>"));
    const timeout = client();
    timeout.get.mockRejectedValue(new SmsTransportException("slow", "timeout"));

    await expect(smsir(refused).getStatus("1")).resolves.toMatchObject({
      status: "UNKNOWN",
      error: "SMS.ir status lookup failed",
    });
    await expect(smsir(broken).getStatus("1")).resolves.toMatchObject({
      status: "UNKNOWN",
      errorCode: "STATUS_LOOKUP_FAILED",
    });
    await expect(smsir(timeout).getStatus("1")).resolves.toMatchObject({
      status: "UNKNOWN",
      errorCode: "HTTP_TIMEOUT",
    });
    await expect(smsir().getStatus("../account")).resolves.toMatchObject({
      errorCode: "INVALID_MESSAGE_ID",
    });
  });
});

describe("drivers without status support", () => {
  it("IPPanel reports the missing capability instead of throwing", async () => {
    const http = client();
    const ippanel = new IppanelDriver(
      {
        url: "https://api2.ippanel.com/",
        apiKey: "key",
        lineNumber: "+983000505",
      },
      http,
    );

    expect(ippanel.capabilities.status).toBe(false);
    await expect(ippanel.getStatus("33")).resolves.toEqual({
      messageId: "33",
      status: "UNKNOWN",
      supported: false,
      error: "This driver does not support delivery status lookups",
      errorCode: "STATUS_NOT_SUPPORTED",
    });
    await expect(ippanel.getStatuses(["1", "2"])).resolves.toHaveLength(2);
    expect(http.get).not.toHaveBeenCalled();
  });

  it("a custom driver gets conservative default capabilities", () => {
    class CustomDriver extends BaseSmsDriver {
      async verify(_message: ISmsMessage): Promise<ISmsResponse> {
        return this.createSuccessResponse({}, "1");
      }
    }
    const custom = new CustomDriver({ url: "https://example.test" }, client());

    expect(custom.capabilities).toMatchObject({ pattern: true, status: false });
  });
});

describe("mock delivery status", () => {
  it("reports the configured status for messages it sent", async () => {
    const delivered = new MockDriver({}, client());
    const blocked = new MockDriver({ deliveryStatus: "BLOCKED" }, client());
    const message = { to: FAKE_PHONE, template: "t", tokens: { code: "1" } };

    const first = await delivered.verify(message);
    const second = await blocked.verify(message);

    await expect(delivered.getStatus(first.messageId!)).resolves.toMatchObject({
      status: "DELIVERED",
      supported: true,
    });
    await expect(blocked.getStatus(second.messageId!)).resolves.toMatchObject({
      status: "BLOCKED",
    });
    await expect(delivered.getStatus("nope")).resolves.toMatchObject({
      status: "UNKNOWN",
      providerCode: "NOT_FOUND",
    });
    // A short-lived driver per connection: send on one, poll on another.
    await expect(
      new MockDriver({ deliveryStatus: "PENDING" }, client()).getStatus(
        first.messageId!,
      ),
    ).resolves.toMatchObject({ status: "PENDING", supported: true });
  });
});

describe("SmsService.getStatus", () => {
  it("delegates to the driver and names it in the result", async () => {
    const service = new SmsService({
      defaultDriver: DriverType.MOCK,
      drivers: { mock: {} },
    });
    const sent = await service.verify({
      to: FAKE_PHONE,
      template: "t",
      tokens: { code: "1" },
    });

    await expect(service.getStatus(sent.messageId!)).resolves.toMatchObject({
      status: "DELIVERED",
      driver: DriverType.MOCK,
    });
    await expect(
      service.getStatuses([sent.messageId!, "x"], DriverType.MOCK),
    ).resolves.toHaveLength(2);
  });

  it("handles custom drivers that implement only part of the interface", async () => {
    const factoryFor = (driver: ISmsDriver) =>
      ({ createDriver: () => driver }) as unknown as SmsDriverFactory;
    const config = { defaultDriver: DriverType.MOCK, drivers: { mock: {} } };
    const verify = jest.fn();

    const none = new SmsService(config, factoryFor({ verify }));
    const single = new SmsService(
      config,
      factoryFor({
        verify,
        getStatus: async (messageId) => ({
          messageId,
          status: "PENDING",
          supported: true,
        }),
      }),
    );

    await expect(none.getStatus("1")).resolves.toMatchObject({
      status: "UNKNOWN",
      supported: false,
      errorCode: "STATUS_NOT_SUPPORTED",
    });
    await expect(single.getStatuses(["1", "2"])).resolves.toMatchObject([
      { messageId: "1", status: "PENDING" },
      { messageId: "2", status: "PENDING" },
    ]);
  });

  it("throws a configuration error for a driver that is not configured", async () => {
    const service = new SmsService({
      defaultDriver: DriverType.MOCK,
      drivers: { mock: {} },
    });

    await expect(service.getStatus("1", DriverType.SMSIR)).rejects.toThrow(
      "not configured",
    );
  });
});
