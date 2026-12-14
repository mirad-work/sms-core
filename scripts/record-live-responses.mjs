#!/usr/bin/env node
/**
 * Record sanitized raw provider responses, to verify the entries marked
 * `unverified` in src/drivers/melipayamak-errors.ts and
 * src/drivers/delivery-status-maps.ts against what the providers really return.
 *
 * THIS SENDS REAL SMS AND SPENDS CREDIT. It does nothing without --send.
 *
 *   node scripts/record-live-responses.mjs            # print the plan only
 *   node scripts/record-live-responses.mjs --send     # run it
 *
 * Credentials and numbers come from environment variables only:
 *
 *   MELIPAYAMAK_USERNAME        required
 *   MELIPAYAMAK_PASSWORD        password, and/or
 *   MELIPAYAMAK_API_KEY         ApiKey (sent in the password field; wins if both are set)
 *   MELIPAYAMAK_TO              your own test mobile number
 *   MELIPAYAMAK_BODY_ID         an approved pattern code
 *   MELIPAYAMAK_ARGS            JSON array of the pattern's arguments, e.g. '["1234"]'
 *   MELIPAYAMAK_URL             default https://rest.payamak-panel.com/api/SendSMS/
 *   MELIPAYAMAK_BLACKLISTED_TO  optional: a number known to be on the telecom blacklist
 *   MELIPAYAMAK_STATUS_DELAY_MS optional: wait before the second status lookup (default 20000)
 *
 *   SMSIR_API_KEY, SMSIR_MESSAGE_ID   optional: read-only SMS.ir status and credit lookups
 *   SMSIR_URL                         default https://api.sms.ir/v1/
 *
 * Optional scenarios that carry extra cost or risk are opt-in:
 *   --include-e164             a second real SMS, sent with the number as +98... to see
 *                              whether BaseServiceNumber accepts E.164
 *   --include-link             send a link as the first argument ("variables contain a
 *                              link"); if the provider accepts it, a real SMS goes out
 *   --include-bad-credentials  one call with a wrong password (repeated failures can get
 *                              the IP blocked, code 108)
 *
 *   --no-delivery              only calls that cannot reach a phone: every send goes to
 *                              an invalid number, plus the credit and an unknown-recId
 *                              status lookup. Needs MELIPAYAMAK_USERNAME, the password
 *                              or ApiKey and MELIPAYAMAK_BODY_ID; MELIPAYAMAK_TO is not
 *                              used. MELIPAYAMAK_ARGS defaults to one dummy code.
 *
 * Output: live-responses/<provider>-<timestamp>.json (git-ignored). The file
 * holds no credentials, and every phone number is masked. Request URLs with
 * query strings are never stored.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = new Set(process.argv.slice(2));
const SEND = args.has("--send");
const env = process.env;
const OUT_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "live-responses",
);
const TIMEOUT_MS = 20000;

const maskPhone = (phone) => {
  const compact = String(phone).replace(/[\s\-()]/g, "");
  return compact.length < 9
    ? "***"
    : `${compact.slice(0, 4)}***${compact.slice(-4)}`;
};

const PHONE_KEYS = new Set([
  "to",
  "mobile",
  "mobiles",
  "phone",
  "recipient",
  "recipients",
  "receptor",
  "msisdn",
]);
const PHONE_PATTERN =
  /(?<![\d.])(?:\+\d{10,14}|00\d{10,13}|(?:98|0)?9\d{9})(?!\d)/g;

/** Everything that must never reach the output file, longest first. */
const secrets = () =>
  [
    [env.MELIPAYAMAK_PASSWORD, "[password]"],
    [env.MELIPAYAMAK_API_KEY, "[api-key]"],
    [env.MELIPAYAMAK_USERNAME, "[username]"],
    [env.SMSIR_API_KEY, "[api-key]"],
    [env.MELIPAYAMAK_TO, "[to]"],
    [env.MELIPAYAMAK_BLACKLISTED_TO, "[blacklisted-to]"],
  ]
    .filter(([value]) => typeof value === "string" && value.length >= 3)
    .sort((a, b) => b[0].length - a[0].length);

const sanitizeText = (text) => {
  let result = String(text);
  for (const [value, label] of secrets()) {
    result = result.split(value).join(label);
  }
  return result.replace(PHONE_PATTERN, (match) => maskPhone(match));
};

const sanitize = (value, key) => {
  if (key !== undefined && PHONE_KEYS.has(String(key).toLowerCase())) {
    return Array.isArray(value)
      ? value.map((item) => maskPhone(item))
      : maskPhone(value);
  }
  if (typeof value === "string") return sanitizeText(value);
  if (Array.isArray(value)) return value.map((item) => sanitize(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, child]) => [
        childKey,
        sanitize(child, childKey),
      ]),
    );
  }
  return value;
};

const call = async ({ url, method = "POST", form, json, headers = {} }) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(form
          ? { "Content-Type": "application/x-www-form-urlencoded" }
          : {}),
        ...headers,
      },
      body: form
        ? new URLSearchParams(form).toString()
        : json
          ? JSON.stringify(json)
          : undefined,
      signal: controller.signal,
      // Like the library: never replay credentials to a redirect target.
      redirect: "manual",
    });
    const text = await response.text();
    // Not named `json`: that would shadow the parameter used in the request above.
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    return {
      httpStatus: response.status,
      contentType: response.headers.get("content-type"),
      // Kept as text so a recId longer than 2^53 is not rounded by JSON parsing.
      rawBody: sanitizeText(text.slice(0, 4000)),
      json: parsed === undefined ? undefined : sanitize(parsed),
      rawValue: parsed && typeof parsed === "object" ? parsed.Value : undefined,
    };
  } catch (error) {
    return { transportError: sanitizeText(`${error.name}: ${error.message}`) };
  } finally {
    clearTimeout(timer);
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Not a mobile number by any reading, so no scenario that uses it can reach a phone. */
const UNDELIVERABLE_TO = "0912";

/**
 * --no-delivery: only calls that cannot reach a handset. Every send goes to an
 * invalid number, so a test number is not needed and no message can go out.
 * Pairs of faults (invalid number plus an unknown pattern, and so on) show
 * which check the provider applies first.
 */
const melipayamakNoDeliveryPlan = () => {
  const missing = ["MELIPAYAMAK_USERNAME", "MELIPAYAMAK_BODY_ID"].filter(
    (name) => !env[name],
  );
  if (!env.MELIPAYAMAK_PASSWORD && !env.MELIPAYAMAK_API_KEY) {
    missing.push("MELIPAYAMAK_PASSWORD or MELIPAYAMAK_API_KEY");
  }
  if (missing.length) return { missing };
  let patternArgs = ["4821"];
  if (env.MELIPAYAMAK_ARGS) {
    try {
      patternArgs = JSON.parse(env.MELIPAYAMAK_ARGS).map(String);
    } catch {
      return { missing: ["MELIPAYAMAK_ARGS must be a non-empty JSON array"] };
    }
  }
  const bodyId = env.MELIPAYAMAK_BODY_ID;
  const scenarios = [
    {
      name: "status-bogus-recid",
      expect: "what GetDeliveries2 returns for an unknown recId (docs: 1? -1?)",
      status: "1000000000000000001",
      statusJson: true,
    },
    {
      name: "send-invalid-number",
      expect: "invalid mobile number (docs 18, old driver -18)",
      send: { to: UNDELIVERABLE_TO, bodyId, args: patternArgs },
    },
    {
      name: "send-invalid-number-unknown-body-id",
      expect: "which check comes first: number (18) or pattern (-4)",
      send: { to: UNDELIVERABLE_TO, bodyId: "1", args: patternArgs },
    },
    {
      name: "send-invalid-number-wrong-arg-count",
      expect: "which check comes first: number (18) or variables (-5)",
      send: {
        to: UNDELIVERABLE_TO,
        bodyId,
        args: [...patternArgs, "extra", "extra"],
      },
    },
    {
      name: "send-invalid-number-two-recipients",
      expect: "one mobile number per request (docs -2) or invalid number",
      send: {
        to: `${UNDELIVERABLE_TO},${UNDELIVERABLE_TO}`,
        bodyId,
        args: patternArgs,
      },
    },
    {
      name: "send-invalid-number-empty-args",
      expect:
        "empty text with a pattern (variables mismatch?) or invalid number",
      send: { to: UNDELIVERABLE_TO, bodyId, args: [""] },
    },
  ];
  if (args.has("--include-link")) {
    scenarios.push({
      name: "send-invalid-number-link-in-variable",
      expect: "which check comes first: number (18) or link (-10)",
      send: {
        to: UNDELIVERABLE_TO,
        bodyId,
        args: ["https://example.com/a", ...patternArgs.slice(1)],
      },
    });
  }
  if (args.has("--include-bad-credentials")) {
    scenarios.push({
      name: "send-wrong-password",
      expect: "invalid username or password (0)",
      send: { to: UNDELIVERABLE_TO, bodyId, args: patternArgs },
      password: "wrong-password-for-recording",
    });
  }
  return { scenarios };
};

const melipayamakPlan = () => {
  if (args.has("--no-delivery")) return melipayamakNoDeliveryPlan();
  const missing = [
    "MELIPAYAMAK_USERNAME",
    "MELIPAYAMAK_TO",
    "MELIPAYAMAK_BODY_ID",
    "MELIPAYAMAK_ARGS",
  ].filter((name) => !env[name]);
  if (!env.MELIPAYAMAK_PASSWORD && !env.MELIPAYAMAK_API_KEY) {
    missing.push("MELIPAYAMAK_PASSWORD or MELIPAYAMAK_API_KEY");
  }
  if (missing.length) return { missing };

  let patternArgs;
  try {
    patternArgs = JSON.parse(env.MELIPAYAMAK_ARGS);
  } catch {
    patternArgs = undefined;
  }
  if (!Array.isArray(patternArgs) || patternArgs.length === 0) {
    return { missing: ["MELIPAYAMAK_ARGS must be a non-empty JSON array"] };
  }
  patternArgs = patternArgs.map(String);

  const scenarios = [
    {
      name: "send-valid",
      expect: "recId (more than 15 digits)",
      send: {
        to: env.MELIPAYAMAK_TO,
        bodyId: env.MELIPAYAMAK_BODY_ID,
        args: patternArgs,
      },
      thenStatus: true,
    },
    {
      name: "status-bogus-recid",
      expect: "what GetDeliveries2 returns for an unknown recId (docs: 1? -1?)",
      status: "1000000000000000001",
    },
    {
      name: "send-invalid-number",
      expect: "invalid mobile number (docs 18, old driver -18)",
      send: { to: "0912", bodyId: env.MELIPAYAMAK_BODY_ID, args: patternArgs },
    },
    {
      name: "send-unknown-body-id",
      expect: "invalid/unapproved bodyId (docs -4, old driver 4)",
      send: { to: env.MELIPAYAMAK_TO, bodyId: "1", args: patternArgs },
    },
    {
      name: "send-wrong-arg-count",
      expect: "variables do not match the pattern (docs -5, old driver 5)",
      send: {
        to: env.MELIPAYAMAK_TO,
        bodyId: env.MELIPAYAMAK_BODY_ID,
        args: [...patternArgs, "extra", "extra"],
      },
    },
    {
      name: "send-two-recipients",
      expect: "one mobile number per request (docs -2, old driver 2)",
      send: {
        to: `${env.MELIPAYAMAK_TO},${env.MELIPAYAMAK_TO}`,
        bodyId: env.MELIPAYAMAK_BODY_ID,
        args: patternArgs,
      },
    },
  ];

  if (env.MELIPAYAMAK_BLACKLISTED_TO) {
    scenarios.push({
      name: "send-blacklisted-recipient",
      expect:
        "blacklisted recipient (docs 35), or a recId if the service line reaches it",
      send: {
        to: env.MELIPAYAMAK_BLACKLISTED_TO,
        bodyId: env.MELIPAYAMAK_BODY_ID,
        args: patternArgs,
      },
      thenStatus: true,
    });
  }

  if (args.has("--include-e164")) {
    scenarios.push({
      name: "send-valid-e164",
      expect:
        "whether BaseServiceNumber also accepts +98... (the driver sends 09...)",
      send: {
        to: env.MELIPAYAMAK_TO.replace(
          /^(?:\+98|0098|98|0)?(9\d{9})$/,
          "+98$1",
        ),
        bodyId: env.MELIPAYAMAK_BODY_ID,
        args: patternArgs,
      },
    });
  }

  if (args.has("--include-link")) {
    scenarios.push({
      name: "send-link-in-variable",
      expect: "variables contain a link (docs -10)",
      send: {
        to: env.MELIPAYAMAK_TO,
        bodyId: env.MELIPAYAMAK_BODY_ID,
        args: ["https://example.com/a", ...patternArgs.slice(1)],
      },
    });
  }

  if (args.has("--include-bad-credentials")) {
    scenarios.push({
      name: "send-wrong-password",
      expect: "invalid username or password (0)",
      send: {
        to: env.MELIPAYAMAK_TO,
        bodyId: env.MELIPAYAMAK_BODY_ID,
        args: patternArgs,
      },
      password: "wrong-password-for-recording",
    });
  }

  return { scenarios };
};

const runMelipayamak = async (scenarios) => {
  const base = (
    env.MELIPAYAMAK_URL || "https://rest.payamak-panel.com/api/SendSMS/"
  ).replace(/\/$/, "");
  const auth = env.MELIPAYAMAK_API_KEY ? "apiKey" : "password";
  const secret = env.MELIPAYAMAK_API_KEY || env.MELIPAYAMAK_PASSWORD;
  const records = [];

  const lookup = async (recId) =>
    call({
      url: `${base}/GetDeliveries2`,
      form: { username: env.MELIPAYAMAK_USERNAME, password: secret, recId },
    });

  // The docs show GetDeliveries2 as a JSON POST with `recID`; the driver sends a
  // form with `recId`. Record both so the right one can be confirmed.
  const lookupJson = async (recId) =>
    call({
      url: `${base}/GetDeliveries2`,
      headers: { "Content-Type": "application/json; charset=utf-8" },
      json: {
        username: env.MELIPAYAMAK_USERNAME,
        password: secret,
        recID: recId,
      },
    });

  for (const scenario of scenarios) {
    const record = {
      scenario: scenario.name,
      expect: scenario.expect,
      auth: scenario.password ? "wrong password" : auth,
      at: new Date().toISOString(),
    };

    if (scenario.send) {
      record.endpoint = "BaseServiceNumber";
      record.request = {
        to: scenario.send.to.split(",").map(maskPhone).join(","),
        bodyId: scenario.send.bodyId,
        argCount: scenario.send.args.length,
      };
      const result = await call({
        url: `${base}/BaseServiceNumber`,
        form: {
          username: env.MELIPAYAMAK_USERNAME,
          password: scenario.password || secret,
          text: scenario.send.args.join(";"),
          to: scenario.send.to,
          bodyId: scenario.send.bodyId,
        },
      });
      const { rawValue, ...response } = result;
      record.response = response;

      const recId =
        typeof rawValue === "string" && /^\d{16,}$/.test(rawValue)
          ? rawValue
          : undefined;
      if (scenario.thenStatus && recId) {
        const delay = Number(env.MELIPAYAMAK_STATUS_DELAY_MS) || 20000;
        const first = await lookup(recId);
        await sleep(delay);
        const second = await lookup(recId);
        const asJson = await lookupJson(recId);
        record.statusLookupJsonRecID = {
          endpoint: "GetDeliveries2 (JSON body, recID)",
          response: { ...asJson, rawValue: undefined },
        };
        record.statusLookups = [
          {
            endpoint: "GetDeliveries2",
            afterMs: 0,
            response: { ...first, rawValue: undefined },
          },
          {
            endpoint: "GetDeliveries2",
            afterMs: delay,
            response: { ...second, rawValue: undefined },
          },
        ];
      }
    } else if (scenario.status) {
      record.endpoint = "GetDeliveries2";
      record.request = { recId: scenario.status };
      const { rawValue: _ignored, ...response } = await lookup(scenario.status);
      record.response = response;
      if (scenario.statusJson) {
        const { rawValue: _alsoIgnored, ...asJson } = await lookupJson(
          scenario.status,
        );
        record.statusLookupJsonRecID = {
          endpoint: "GetDeliveries2 (JSON body, recID)",
          response: asJson,
        };
      }
    }

    records.push(record);
    console.log(`melipayamak ${scenario.name}: recorded`);
    await sleep(1500);
  }

  // Read-only: the credit balance (value and unit are unverified in the driver).
  const { rawValue: _credit, ...credit } = await call({
    url: `${base}/GetCredit`,
    form: { username: env.MELIPAYAMAK_USERNAME, password: secret },
  });
  records.push({
    scenario: "get-credit",
    expect: "Value = remaining credit (unit to confirm: SMS count or rial)",
    endpoint: "GetCredit",
    auth,
    at: new Date().toISOString(),
    response: credit,
  });
  console.log("melipayamak get-credit: recorded");

  return records;
};

const runSmsIr = async () => {
  const base = (env.SMSIR_URL || "https://api.sms.ir/v1/").replace(/\/$/, "");
  const { rawValue: _ignored, ...response } = await call({
    url: `${base}/send/${encodeURIComponent(env.SMSIR_MESSAGE_ID)}`,
    method: "GET",
    headers: { "X-API-KEY": env.SMSIR_API_KEY },
  });
  console.log("smsir status-lookup: recorded");
  const { rawValue: _credit, ...credit } = await call({
    url: `${base}/credit`,
    method: "GET",
    headers: { "X-API-KEY": env.SMSIR_API_KEY },
  });
  console.log("smsir get-credit: recorded");
  return [
    {
      scenario: "get-credit",
      expect: "data = remaining credit (unit to confirm)",
      endpoint: "credit",
      at: new Date().toISOString(),
      response: credit,
    },
    {
      scenario: "status-lookup",
      expect: "data.deliveryState for a known message (mapping is unverified)",
      endpoint: "send/{messageId}",
      at: new Date().toISOString(),
      response,
    },
  ];
};

const write = async (provider, records) => {
  await mkdir(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(OUT_DIR, `${provider}-${stamp}.json`);
  // Final pass over the whole document, in case anything slipped through.
  const body = sanitizeText(JSON.stringify({ provider, records }, null, 2));
  await writeFile(file, `${body}\n`, { mode: 0o600 });
  console.log(`wrote ${file}`);
};

const main = async () => {
  const plan = melipayamakPlan();
  const smsir = Boolean(env.SMSIR_API_KEY && env.SMSIR_MESSAGE_ID);

  if (plan.missing) {
    console.log(`Melipayamak: skipped, missing ${plan.missing.join(", ")}`);
  } else {
    console.log("Melipayamak scenarios:");
    plan.scenarios.forEach((scenario) =>
      console.log(`  - ${scenario.name}: expects ${scenario.expect}`),
    );
  }
  console.log(
    `SMS.ir status lookup: ${smsir ? "planned" : "skipped (SMSIR_API_KEY, SMSIR_MESSAGE_ID)"}`,
  );

  if (!SEND) {
    console.log(
      "\nDry run: nothing was sent. Re-run with --send to send REAL SMS and record responses.",
    );
    return;
  }

  if (plan.scenarios)
    await write("melipayamak", await runMelipayamak(plan.scenarios));
  if (smsir) await write("smsir", await runSmsIr());
};

main().catch((error) => {
  console.error(sanitizeText(`${error.name}: ${error.message}`));
  process.exitCode = 1;
});
