# Mirad SMS Core

Framework-agnostic TypeScript OTP/template SMS submission for Kavenegar, SMS.ir, Melipayamak,
IPPanel, and a test-only mock driver.

Faraz SMS (`farazsms`) is also supported as a built-in driver.

## Install and quick start

```bash
npm install @mirad-work/sms-core
```

```typescript
import { SmsConfigManager, SmsService } from "@mirad-work/sms-core";

const sms = new SmsService(
  SmsConfigManager.createKavenegarConfig({
    apiKey: process.env.SMS_KAVENEGAR_API_KEY!,
  }),
);

const result = await sms.verify({
  to: "09360000000",
  template: "otp-template",
  tokens: { token: "12345" },
});
```

Node.js 18 or newer is required. `success: true` (`state: "ACCEPTED"`) means the provider accepted
the submission. It does not prove handset delivery; poll [delivery status](#delivery-status) for
that.

## Providers

| Driver      | Pattern API                  | Required configuration                    | Pattern arguments (`tokens`)                            | Status |
| ----------- | ---------------------------- | ----------------------------------------- | ------------------------------------------------------- | ------ |
| Kavenegar   | `verify/lookup.json`         | `url`, `apiKey`                           | Slots `token`, `token2`, `token3`, `token10`, `token20` | yes    |
| SMS.ir      | `send/verify`                | `url`, `apiKey`                           | Named parameters, as defined in the template            | yes    |
| Melipayamak | `BaseServiceNumber`          | `url`, `username`, `password` or `apiKey` | Ordered array; position N fills pattern variable `{N}`  | yes    |
| IPPanel     | legacy API2 pattern endpoint | `url`, `apiKey`, `lineNumber`             | Named pattern variables                                 | no     |
| Faraz SMS   | `POST /ws/v1/sms/pattern`    | `url`, `apiKey`, `lineNumber`             | Named pattern variables                                 | no     |
| Mock        | no network request           | none                                      | Any; unit and integration testing                       | yes    |

Kavenegar and SMS.ir verification requests do not need a sender line. IPPanel does. The IPPanel
driver intentionally retains the existing API2 contract; IPPanel Edge requires a separate migration
because its URL, authentication, payload, and response differ.

Faraz SMS authenticates with the case-sensitive `Api-Key` header against
`https://api.iranpayamak.com` (override with `url`). Pattern/OTP uses `POST /ws/v1/sms/pattern`.
Simple and bulk text uses `POST /ws/v1/sms/simple` through the driver's `send()` method; pass
`recipients` for more than one number. Official docs: https://docs.farazsms.com

Melipayamak accepts the panel password or a web-service ApiKey. The ApiKey is sent in place of the
password on the same REST host, and `username` is always required; when both are configured the
ApiKey is used. This follows the provider's error 110 ("use the ApiKey instead of the password"),
which is its only documentation: the ApiKey path is **not yet verified against the live API**, and
no separate console API base URL is implemented. `url` stays configurable.

## Pattern sends

`verify()` sends one pattern (template) message. Arguments are exact: nothing is dropped, reordered
or guessed. A missing, `null`, empty or whitespace-only value, a value that is not a string or a
number, or a value the provider cannot carry rejects the message **before** any request is made
(`state: "NOT_SUBMITTED"`, `fault: "PATTERN"`).

```typescript
// Melipayamak: an ordered array. Values must not contain ';' (the wire separator).
// The provider accepts extra values and sends the message anyway, so send exactly as many as
// the approved pattern has variables: the library cannot know that number.
await sms.verify({ to: "09120000000", template: "496378", tokens: ["Sara", 1500, "HS-1001"] });

// Kavenegar: named slots. token/token2/token3 allow no whitespace,
// token10 up to 5 spaces, token20 up to 8; at most 100 characters each.
await sms.verify({
  to: "09120000000",
  template: "order-shipped",
  tokens: { token: "HS-1001", token10: "Sara Ahmadi" },
});

// SMS.ir and IPPanel: the parameter names defined in the provider template.
await sms.verify({ to: "09120000000", template: "100000", tokens: { NAME: "Sara", CODE: "1234" } });

// Faraz SMS: the variable names defined in the approved pattern.
await sms.verify({
  to: "09120000000",
  template: "otp-pattern",
  tokens: { code: "12345" },
});
```

| Driver      | Canonical form                          | Other accepted forms                                                                                                                |
| ----------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Melipayamak | ordered array                           | Deprecated: an object with contiguous keys `one`, `two`, ... or with a single key. Other objects are rejected (`AMBIGUOUS_TOKENS`). |
| Kavenegar   | object of slot names (`code` = `token`) | Array, filling `token`, `token2`, `token3`, `token10`, `token20` in order. Unknown keys are rejected.                               |
| SMS.ir      | object of template parameter names      | Deprecated: array, sent as `Parameter1`, `Parameter2`, ...                                                                          |
| IPPanel     | object of pattern variable names        | Deprecated: array, sent as `name`, `var2`, `var3`, ...                                                                              |
| Faraz SMS   | object of pattern variable names        | Deprecated: array, sent as `var1`, `var2`, ...                                                                                      |

Check a stored mapping without sending:

```typescript
import { DriverType, validatePatternTokens } from "@mirad-work/sms-core";

validatePatternTokens(DriverType.KAVENEGAR, { token: "a b" });
// { valid: false, errorCode: "INVALID_TOKEN_VALUE", error: "Kavenegar 'token' must not contain whitespace" }
```

## Send outcomes

Every send result states what is known about the submission in `state`:

| `state`         | Meaning                                                      | Also set                                                 |
| --------------- | ------------------------------------------------------------ | -------------------------------------------------------- |
| `ACCEPTED`      | The provider took the message.                               | `messageId` (always, the exact provider id as a string)  |
| `REJECTED`      | The provider answered and refused it.                        | `fault`, `fallbackEligible`, `providerCode`, `errorCode` |
| `NOT_SUBMITTED` | The request provably never left.                             | `fallbackEligible`, `errorCode`, sometimes `fault`       |
| `UNKNOWN`       | The message may or may not have been sent. **Never resend.** | `errorCode`, `failureKind`                               |

What produces each state:

- `NOT_SUBMITTED`: validation that fails before any I/O (`fault` is `PATTERN` or `RECIPIENT`), a
  call whose `AbortSignal` was already aborted (`ABORTED_BEFORE_SEND`), and a connection that was
  never established (DNS failure or connection refused: `NETWORK_NOT_SENT`).
- `REJECTED`: a provider error code the driver has a classification for, a bare HTTP 4xx (except
  408), and an HTTP 307 or 308 redirect.
- `UNKNOWN`: everything ambiguous. A timeout, a connection lost or a call aborted after the request
  left (`ABORTED`), HTTP 5xx and 408 (a gateway may already have forwarded the request), a response
  the driver cannot interpret (`UNPARSEABLE_RESPONSE`, including a Melipayamak "Ok" envelope without
  a recId), a provider code the driver has no classification for, a success answer whose message id
  cannot be read exactly (`MESSAGE_ID_UNREADABLE`), and any redirect other than 307 and 308.

**Redirects are never followed**, for any request: following one would replay the credentials and
the message to a host you did not configure. For a send, 307 and 308 mean "repeat this request
elsewhere", so this host did not process it: `REJECTED`, fault `PROVIDER`, never fallback eligible.
Every other 3xx is `UNKNOWN`, because 303 (and, in practice, 301 and 302) can also answer a request
that was processed. A status or credit lookup that is redirected fails with `HTTP_3xx`. A redirect
usually means the configured `url` is wrong (for example `http://` instead of `https://`).

`fault` is one of `RECIPIENT` (invalid, missing or blacklisted number), `PATTERN` (unknown or
unapproved pattern, wrong or malformed arguments), `CREDIT`, `ACCOUNT` (credentials, access, allowed
IP, account state) or `PROVIDER` (anything else on the provider's side).

`fallbackEligible` is `true` only when trying another provider is safe **and** justified: a
`REJECTED` or `NOT_SUBMITTED` outcome that is not the recipient's fault and does not rest on a
provider code that is still unverified. It is always `false` for `UNKNOWN`, for `RECIPIENT`, for a
call the caller aborted, for a bare HTTP 4xx other than 401, 402, 403 and 429, and for any result
with `unverified: true`. In the Melipayamak table, the codes verified live so far (`0`, `18`, `-2`,
`-4`, `-10`) are the only ones that can be fallback-eligible (`18` never is: it is a recipient
fault).

A Melipayamak send is `ACCEPTED` only when `Value` is a numeric recId longer than 15 digits.

`ACCEPTED` always carries `messageId`, the provider's id as an exact string. Provider ids can be
JSON numbers beyond `Number.MAX_SAFE_INTEGER` (a 19-digit Melipayamak recId), so the built-in
`HttpClient` parses responses with `parseJsonLossless`, which returns every integer of 16 or more
digits as a string. If a success answer has no id, or the id cannot be read exactly (a custom
`IHttpClient` that already rounded it with `JSON.parse`), the result is `UNKNOWN` with
`MESSAGE_ID_UNREADABLE`: the message was probably sent, so it must not be resent, but it cannot be
tracked. `SmsService` applies the same rule to custom drivers. (With fallback enabled, the service
reports every `UNKNOWN` outcome with the top-level `errorCode` `SUBMISSION_OUTCOME_UNKNOWN`, as
before; the cause is in `attempts[].errorCode`.)

`providerCode` is only ever a numeric provider code (`"418"`, `"-5"`, `"RetStatus:35"`) or a
constant of this library (`NON_NUMERIC_VALUE`, `UNRECOGNIZED_RESPONSE`, `MESSAGE_ID_UNREADABLE`).
Text a provider puts in a code or message field can contain message content or personal data, so it
never reaches `providerCode`, `error`, or a log event: `error` is always a message written by this
library. The provider's own text is available only through the opt-in `debug` hook.

A driver built without its credentials returns `NOT_SUBMITTED` (`MISSING_CREDENTIALS`, fault
`ACCOUNT`) instead of making a request that the provider would count as a failed login.

Results carry **no raw provider payload**. `success`, `submissionStatus` and `failureKind` are still
set; in the three-value `submissionStatus`, `NOT_SUBMITTED` appears as `rejected`.
`resolveSubmissionState(response)` derives the state of a response from a custom driver that only
sets the older fields.

### Cancellation, timeouts and retries

Every network call takes an optional `{ signal, timeout }`:

```typescript
const controller = new AbortController();
const sent = await driver.verify(message, { signal: controller.signal, timeout: 8_000 });
await driver.getStatus(sent.messageId!, { signal: controller.signal });
```

Each call is bounded by `timeout` (default: the `HttpClient` timeout, 10 s). A send makes exactly
one request: the library never retries a submission, and it does not retry status or credit lookups
either. Aborting before the request is made gives `NOT_SUBMITTED`; aborting a send in flight gives
`UNKNOWN`.

### One driver per connection

A caller that keeps credentials per shop and does its own fallback can build a short-lived driver
per connection and skip `SmsService` altogether:

```typescript
import { HttpClient, MelipayamakDriver } from "@mirad-work/sms-core";

const driver = new MelipayamakDriver(
  { url: "https://rest.payamak-panel.com/api/SendSMS/", username, apiKey },
  new HttpClient(10_000),
  { logger: (event) => log.info(event) },
);

const sent = await driver.verify(
  { to: "+989120000000", template: patternCode, tokens: args, requestId: attemptId },
  { signal },
);
// sent.state:
//   "ACCEPTED"      → sent.messageId
//   "REJECTED"      → sent.fault, sent.fallbackEligible, sent.errorCode
//   "NOT_SUBMITTED" → sent.errorCode, sent.fallbackEligible
//   "UNKNOWN"       → sent.errorCode; do not resend
```

Drivers never throw for a failed send, status lookup or credit lookup; they return a result.

### Destination numbers

Pass E.164 (`+989120000000`). Each driver converts to what its provider expects
(`capabilities.phoneFormat`): Melipayamak, Kavenegar and SMS.ir receive the national form
`09120000000` (`+98`, `0098`, `98`, `0` and bare `9...` inputs are all accepted); IPPanel receives
the number as given. A number that is not an Iranian mobile is passed through unchanged. Faraz SMS
also converts to the national `09120000000` form.

### Logging and debugging

Drivers report through a logger that receives **safe events only**: ids, normalised codes and a
masked destination. An event never contains a full phone number, a credential, pattern arguments or
a message body.

```typescript
new SmsService({ ...config, logger: (event) => log.info(event) });
// { level: "info", event: "submit.start", driver: "melipayamak", requestId, to: "+989***0000", template }
// { level: "warn", event: "submit.result", driver, requestId, to, template, state: "REJECTED",
//   fault: "CREDIT", code: "KAVENEGAR_418", providerCode: "418", durationMs: 212 }
```

Without a `logger` the events go to the console in the same masked form; `logger: false` silences
them. Events are `submit.start`, `submit.result`, `status.result`, `status.failed`, `credit.result`
and `credit.failed`.

`debug` is an opt-in hook for troubleshooting. It receives a **redacted** copy of each provider
response body (`{ driver, operation, payload }`): phone numbers are masked, and message text and
pattern arguments are removed.

## Delivery status

```typescript
const status = await sms.getStatus(messageId); // default driver
const many = await sms.getStatuses([id1, id2], DriverType.KAVENEGAR, { signal });
// { messageId, status, supported, providerCode, observedAt, unverified?, error?, errorCode? }
```

`status` is `PENDING`, `DELIVERED`, `UNDELIVERED`, `BLOCKED` or `UNKNOWN`. `providerCode` is the raw
provider code. A lookup that fails (transport, HTTP, provider error) returns `UNKNOWN` with `error`
and `errorCode`; it does not throw. A driver without status support returns `supported: false` with
`errorCode: "STATUS_NOT_SUPPORTED"`; check `capabilities.status` first.
`capabilities.statusRetentionHours` says how long a provider keeps a status queryable.

| Driver      | Lookup                                  | Retention | Mapping                                                                                                |
| ----------- | --------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------ |
| Melipayamak | `GetDeliveries2` by recId, one per call | unknown   | 0, 8 `PENDING`; 1 `DELIVERED`; 2, 3, 16 `UNDELIVERED`; 5, 100 and anything else `UNKNOWN`. Unverified. |
| Kavenegar   | `sms/status`, up to 500 ids per call    | 48 h      | 1, 2, 4, 5 `PENDING`; 10 `DELIVERED`; 6, 11, 13 `UNDELIVERED`; 14 `BLOCKED`; 100 `UNKNOWN`.            |
| SMS.ir      | `GET send/{messageId}`                  | unknown   | `deliveryState` 1 `DELIVERED`; 2, 4, 6 `UNDELIVERED`; 3, 5 `PENDING`; 7 `BLOCKED`. Unverified.         |
| IPPanel     | not supported                           |           | `supported: false`                                                                                     |
| Faraz SMS   | not supported                           |           | `supported: false`                                                                                     |
| Mock        | any `mock-...` id                       | unknown   | `IMockConfig.deliveryStatus` (default `DELIVERED`)                                                     |

Results from an unverified mapping carry `unverified: true`. Melipayamak recIds are longer than
JavaScript's safe integer range: keep message ids as strings.

## Credit and client references

```typescript
const credit = await sms.getCredit(); // or driver.getCredit({ signal })
// { supported: true, value: 1520.5, unit: "SMS", observedAt: "2026-...", unverified: true }
```

| Driver      | Lookup               | Unit  |
| ----------- | -------------------- | ----- |
| Melipayamak | `GetCredit`          | `SMS` |
| Kavenegar   | `account/info`       | `IRR` |
| SMS.ir      | `GET credit`         | `SMS` |
| IPPanel     | not supported        |       |
| Faraz SMS   | account balance      | `SMS` |
| Mock        | `IMockConfig.credit` | `SMS` |

The Kavenegar and SMS.ir lookups are implemented from the providers' documentation and are flagged
`unverified` until checked live. The Melipayamak value is verified: a decimal count of SMS, from
which one pattern message took 0.99. A failed lookup returns `supported: true` with `error` and no
`value`. Faraz SMS reports `data.balanceCount` from `GET /ws/v1/account/balance` (SMS units,
unverified).

`inquireByClientReference(ref)` exists on every driver, but no provider operation used by this
library has a reliable client reference, so it always returns `supported: false`
(`CLIENT_REFERENCE_NOT_SUPPORTED`). `capabilities.clientReference` declares this per operation:
Melipayamak `BaseServiceNumber` has none; Kavenegar has `localid` on `sms/send` only, not on
`verify/lookup`; SMS.ir `send/verify` has none.

## Capabilities

`SMS_DRIVER_CAPABILITIES` describes each driver as data, with no credentials or driver instance
needed. It is also available as `driver.capabilities` and `sms.getCapabilities(driver?)`.

```typescript
import { DriverType, SMS_DRIVER_CAPABILITIES } from "@mirad-work/sms-core";

SMS_DRIVER_CAPABILITIES[DriverType.KAVENEGAR];
// {
//   driver: "kavenegar", pattern: true, text: false,
//   status: true, batchStatus: true, maxStatusBatch: 500, statusMappingVerified: true,
//   statusRetentionHours: 48,
//   clientReference: { patternSend: false, textSend: false, note: "..." },
//   credit: { supported: true, unit: "IRR", verified: false },
//   phoneFormat: "national",
//   tokens: {
//     style: "slots", preferredForm: "object", maxTokens: 5, maxLength: 100,
//     forbiddenSubstrings: [], allowEmpty: false,
//     slots: [{ name: "token", position: 0, required: true, maxSpaces: 0 }, ...],
//   },
// }
```

| Flag                          | Melipayamak  | Kavenegar   | SMS.ir      | IPPanel     | Mock        |
| ----------------------------- | ------------ | ----------- | ----------- | ----------- | ----------- |
| `pattern`                     | yes          | yes         | yes         | yes         | yes         |
| `text`                        | no           | no          | no          | no          | no          |
| `status`                      | yes          | yes         | yes         | no          | yes         |
| `batchStatus`                 | no           | yes (500)   | no          | no          | no          |
| `statusMappingVerified`       | no           | yes         | no          | no          | yes         |
| `statusRetentionHours`        | `"unknown"`  | 48          | `"unknown"` | `"unknown"` | `"unknown"` |
| `clientReference.patternSend` | no           | no          | no          | no          | no          |
| `credit.supported` (unit)     | yes (`SMS`)  | yes (`IRR`) | yes (`SMS`) | no          | yes (`SMS`) |
| `credit.verified`             | yes          | no          | no          | no          | yes         |
| `phoneFormat`                 | `national`   | `national`  | `national`  | `as-given`  | `as-given`  |
| `tokens.style`                | `positional` | `slots`     | `named`     | `named`     | `named`     |
| `tokens.separator`            | `;`          |             |             |             |             |

Faraz SMS: `pattern` yes, `text` yes, `status` no, `credit.supported` yes (`SMS`, unverified),
`phoneFormat` `national`, `tokens.style` `named`.

### Provider code tables

The Melipayamak send error table lives in one place, `src/drivers/melipayamak-errors.ts`, and is
exported as `MELIPAYAMAK_SEND_ERRORS`. Each entry has a `category` (a `fault`) and an `unverified`
flag. The provider's documentation and the pre-0.7.0 driver disagree about the sign of most codes.
Live responses have confirmed `0`, `18`, `-2`, `-4` and `-10`, each with the sign the documentation
prints; every other entry stays `unverified` until it is seen live: such a result is still
`REJECTED` with its `fault`, but carries `unverified: true` and is never fallback-eligible. The
unconfirmed recipient codes (16, 35) are listed under both signs, so a recipient problem is
classified `RECIPIENT` whichever sign is real. The delivery-status tables are exported as
`MELIPAYAMAK_DELIVERY_STATUSES`, `KAVENEGAR_DELIVERY_STATUSES` and `SMSIR_DELIVERY_STATUSES`.

`scripts/record-live-responses.mjs` records sanitized raw responses (credentials removed, phone
numbers masked) into `live-responses/` for that check. It sends real SMS, so it does nothing without
`--send`; see the header of the script for its environment variables.

## Safe multi-driver fallback

Fallback is disabled by default. Enable it explicitly:

```typescript
import { DriverType, SmsService } from "@mirad-work/sms-core";

const sms = new SmsService({
  defaultDriver: DriverType.KAVENEGAR,
  timeout: 10_000,
  fallback: {
    enabled: true,
    order: [DriverType.SMSIR, DriverType.MELIPAYAMAK, DriverType.IPPANEL],
  },
  drivers: {
    kavenegar: { url: "https://api.kavenegar.com/v1/", apiKey: "..." },
    smsir: { url: "https://api.sms.ir/v1/", apiKey: "..." },
    melipayamak: {
      url: "https://rest.payamak-panel.com/api/SendSMS/",
      username: "...",
      password: "...",
    },
    ippanel: {
      url: "https://api2.ippanel.com/",
      apiKey: "...",
      lineNumber: "+9830000000",
    },
  },
});
```

The explicit message driver is first; otherwise the default is first. Names are de-duplicated.
Missing/invalid configurations are recorded as `skipped`. Only an outcome with
`fallbackEligible: true` advances to the next driver: a definite, verified, non-recipient
`REJECTED`, or a `NOT_SUBMITTED` that the caller did not cause by aborting. An `UNKNOWN` outcome
stops immediately with `SUBMISSION_OUTCOME_UNKNOWN`, because another submission could duplicate the
SMS. A `RECIPIENT` fault and a rejection resting on an unverified provider code are terminal too.
When the caller aborts between attempts no further attempt is started. When every candidate fails or
is skipped, the result uses `ALL_DRIVERS_FAILED`.

To switch in-call fallback off entirely, for example when the caller does its own fallback across
connections, set `fallback: { disabled: true }` (or `SMS_FALLBACK_DISABLED=true`). Unlike
`enabled: false`, a message that sets `fallback: true` cannot override it.

Fallback responses include `requestId`, final `driver`, `state`, `submissionStatus`, and sanitized
`attempts`. Attempt records contain no recipient, content, tokens, credentials, or raw provider
response.

### Provider-specific templates

```typescript
await sms.verify({
  to: "09360000000",
  template: "otp-default",
  tokens: { token: "12345" },
  providerOverrides: {
    [DriverType.KAVENEGAR]: {
      template: "otp-payehsho",
      tokens: { token: "12345" },
    },
    [DriverType.MELIPAYAMAK]: {
      template: "496378",
      tokens: ["12345"],
    },
  },
});
```

Set `fallback` on one message to override the service default.

### Database-driven policy and audit

Core stays stateless. Integrate your own database with hooks:

```typescript
fallback: {
  enabled: true,
  order: [DriverType.SMSIR],
  resolver: async context => policyRepository.orderFor(context.availableDrivers),
  observer: async attempt => attemptRepository.insert(attempt),
}
```

Resolver failure uses the static order. Observer failure never alters submission behavior. Hooks
receive no message or credential data.

## Environment configuration

```env
SMS_DEFAULT_DRIVER=kavenegar
SMS_TIMEOUT=10000
SMS_FALLBACK_ENABLED=true
SMS_FALLBACK_ORDER=smsir,melipayamak,ippanel
# SMS_FALLBACK_DISABLED=true   # hard switch: never fall back inside one call

SMS_KAVENEGAR_URL=https://api.kavenegar.com/v1/
SMS_KAVENEGAR_API_KEY=...
SMS_SMSIR_URL=https://api.sms.ir/v1/
SMS_SMSIR_API_KEY=...
SMS_MELIPAYAMAK_URL=https://rest.payamak-panel.com/api/SendSMS/
SMS_MELIPAYAMAK_USERNAME=...
SMS_MELIPAYAMAK_PASSWORD=...   # or:
SMS_MELIPAYAMAK_API_KEY=...
SMS_IPPANEL_URL=https://api2.ippanel.com/
SMS_IPPANEL_API_KEY=...
SMS_IPPANEL_LINE_NUMBER=...
SMS_FARAZSMS_URL=https://api.iranpayamak.com
SMS_FARAZSMS_API_KEY=...
SMS_FARAZSMS_LINE_NUMBER=...
```

Activation requires the exact value `true`. Unknown order entries are ignored; duplicates are
removed.

## Testing and contract

```typescript
const ok = new SmsService(SmsConfigManager.createForTesting());
const rejected = new SmsService(SmsConfigManager.createForTesting({ failureMode: "rejected" }));
const ambiguous = new SmsService(SmsConfigManager.createForTesting({ failureMode: "timeout" }));
```

Mock failure modes are `rejected`, `timeout`, `network`, and `unexpected`; `deliveryStatus` and
`credit` set what `getStatus()` and `getCredit()` report. Every driver implements
`ISmsDriver.verify`; `getStatus`, `getStatuses`, `getCredit`, `inquireByClientReference` and
`capabilities` are optional on the interface and implemented by every built-in driver.
`SmsDriverFactory` accepts an optional `IHttpClient` for deterministic protocol tests.

```bash
npm test
npm run typecheck
npm run lint:check
npm run build
```

Real-provider checks must be opt-in and take credentials from environment variables. Never commit
keys, passwords, recipients, or production OTPs. Treat `SUBMISSION_OUTCOME_UNKNOWN` as a
reconciliation case; do not immediately resubmit the same OTP. Raw Kavenegar URLs must not be logged
because the API key and the recipient are part of the URL.

### Phone numbers and payloads

The library never writes a full recipient number to its logs or into `error` strings: numbers are
masked as `0912***4567`. Results carry no raw provider response. `maskPhone`, `redactPhones`,
`redactLogData` and `redactProviderPayload` are exported for callers.

## License

MIT. See [LICENSE](LICENSE).
