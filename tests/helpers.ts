import { IHttpClient } from "../src";

export const FAKE_PHONE = "09120000000";
export const FAKE_PHONE_INTL = "+989120000000";

export const response = <T>(data: T, status = 200) => ({
  data,
  status,
  statusText: status === 200 ? "OK" : "Error",
  headers: {},
});

export const client = (): jest.Mocked<IHttpClient> =>
  ({
    request: jest.fn(),
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
  }) as jest.Mocked<IHttpClient>;

export const REC_ID = "4658293847561029384";

/** Silence the drivers' console logger and collect everything it wrote. */
export const captureConsole = (): { output: () => string } => {
  const lines: string[] = [];
  (["info", "error", "warn", "debug", "log"] as const).forEach((level) => {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    });
  });
  return { output: () => lines.join("\n") };
};
