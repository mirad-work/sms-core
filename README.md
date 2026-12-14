# Mirad SMS Core

Framework-agnostic TypeScript OTP/template SMS submission for Kavenegar, SMS.ir, Melipayamak,
IPPanel, and a test-only mock driver.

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

Node.js 18 or newer is required. `success: true` (`certainty: "ACCEPTED"`) means the provider
accepted the submission. It does not prove handset delivery; poll
[delivery status](#delivery-status) for that.

## Providers

| Driver      | Pattern API                  | Required configuration                    | Pattern arguments (`tokens`)                            | Status |
| ----------- | ---------------------------- | ----------------------------------------- | ------------------------------------------------------- | ------ |
| Kavenegar   | `verify/lookup.json`         | `url`, `apiKey`                           | Slots `token`, `token2`, `token3`, `token10`, `token20` | yes    |
| SMS.ir      | `send/verify`                | `url`, `apiKey`                           | Named parameters, as defined in the template            | yes    |
| Melipayamak | `BaseServiceNumber`          | `url`, `username`, `password` or `apiKey` | Ordered array; position N fills pattern variable `{N}`  | yes    |
| IPPanel     | legacy API2 pattern endpoint | `url`, `apiKey`, `lineNumber`             | Named pattern variables                                 | no     |
| Mock        | no network request           | none                                      | Any; unit and integration testing                       | yes    |

Kavenegar and SMS.ir verification requests do not need a sender line. IPPanel does. The IPPanel
driver intentionally retains the existing API2 contract; IPPanel Edge requires a separate migration
because its URL, authentication, payload, and response differ.

Melipayamak accepts the panel password or a web-service ApiKey. The ApiKey is sent in place of the
password on the same REST host, and `username` is always required; when both are configured the
ApiKey is used. This follows the provider's error 110 ("use the ApiKey instead of the password"),
which is its only documentation: the ApiKey path is **not yet verified against the live API**, and no
separate console API base URL is implemented. `url` stays configurable.

## Pattern sends

`verify()` sends one pattern (template) message. Arguments are exact: nothing is dropped, reordered
or guessed. A missing, `null`, empty or whitespace-only value, a value that is not a string or a
number, or a value the provider cannot carry rejects the message **before** any request is made
(`certainty: "REJECTED"`, `rejection: "PATTERN"`).

```typescript
// Melipayamak: an ordered array. Values must not contain ';' (the wire separator).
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
```

| Driver      | Canonical form                          | Other accepted forms                                                                                                                |
| ----------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Melipayamak | ordered array                           | Deprecated: an object with contiguous keys `one`, `two`, ... or with a single key. Other objects are rejected (`AMBIGUOUS_TOKENS`). |
| Kavenegar   | object of slot names (`code` = `token`) | Array, filling `token`, `token2`, `token3`, `token10`, `token20` in order. Unknown keys are rejected.                               |
| SMS.ir      | object of template parameter names      | Deprecated: array, sent as `Parameter1`, `Parameter2`, ...                                                                          |
| IPPanel     | object of pattern variable names        | Deprecated: array, sent as `name`, `var2`, `var3`, ...                                                                              |

Check a stored mapping without sending:

```typescript
import { DriverType, validatePatternTokens } from "@mirad-work/sms-core";

validatePatternTokens(DriverType.KAVENEGAR, { token: "a b" });
// { valid: false, errorCode: "INVALID_TOKEN_VALUE", error: "Kavenegar 'token' must not contain whitespace" }
```

## Outcome certainty

Every send result states what is known about the submission:

| `certainty` | Meaning                                    | Also set                                 | May the caller send again?             |
| ----------- | ------------------------------------------ | ---------------------------------------- | -------------------------------------- |
| `ACCEPTED`  | The provider took the message.             | `messageId` (provider message id)        | No                                     |
| `REJECTED`  | The message was definitely **not** sent.   | `rejection`, `providerCode`, `errorCode` | Yes, unless `rejection` is `RECIPIENT` |
| `UNKNOWN`   | The message may or may not have been sent. | `failureKind`, `errorCode`               | **No.** Reconcile instead.             |

`rejection` is one of:

- `RECIPIENT`: invalid, missing or blacklisted number. Another provider cannot fix it.
- `PATTERN`: unknown or unapproved pattern, wrong or malformed arguments.
- `CREDIT`: no credit.
- `ACCOUNT`: credentials, access, allowed IP, account state.
- `OTHER`: anything else, including bare HTTP 4xx and a connection that was never opened.

What produces each certainty:

- `REJECTED`: local validation, a provider error code, HTTP 4xx (except 408), and a connection that
  never opened (DNS failure or connection refused: `errorCode: "NETWORK_NOT_SENT"`).
- `UNKNOWN`: a timeout, a network failure after the request left, HTTP 5xx and 408 (a gateway may
  already have forwarded the request), and a response the driver cannot interpret
  (`errorCode: "UNPARSEABLE_RESPONSE"`), including an "Ok" envelope without a message id on
  Melipayamak.

A Melipayamak send is `ACCEPTED` only when `Value` is a numeric recId longer than 15 digits.
`unverified: true` on a result means its `rejection` came from a provider code whose sign or meaning
has not yet been confirmed against live responses (see
[Provider code tables](#provider-code-tables)).

`success`, `submissionStatus` (`accepted`/`rejected`/`unknown`) and `failureKind` are still set.
`resolveCertainty(response)` derives the certainty of a response from a custom driver that only sets
the older fields.

### One driver per connection

A caller that keeps credentials per shop and does its own fallback can build a short-lived driver
per connection and skip `SmsService` altogether:

```typescript
import { HttpClient, MelipayamakDriver } from "@mirad-work/sms-core";

const driver = new MelipayamakDriver(
  { url: "https://rest.payamak-panel.com/api/SendSMS/", username, apiKey },
  new HttpClient(10_000),
);

const sent = await driver.verify({ to, template: patternCode, tokens: args });
if (sent.certainty === "ACCEPTED") {
  const status = await driver.getStatus(sent.messageId!);
}
```

Drivers never throw for a failed send or a failed status lookup; they return a result.

## Delivery status

```typescript
const status = await sms.getStatus(messageId); // default driver
const many = await sms.getStatuses([id1, id2], DriverType.KAVENEGAR);
// { messageId, status, supported, providerCode, providerStatusText, unverified?, error?, errorCode? }
```

`status` is `PENDING`, `DELIVERED`, `UNDELIVERED`, `BLOCKED` or `UNKNOWN`. `providerCode` is the raw
provider code. A lookup that fails (transport, HTTP, provider error) returns `UNKNOWN` with `error`
and `errorCode`; it does not throw. A driver without status support returns `supported: false` with
`errorCode: "STATUS_NOT_SUPPORTED"`; check `capabilities.status` first.

| Driver      | Lookup                                     | Mapping                                                                                                |
| ----------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Melipayamak | `GetDeliveries2` by recId, one per call    | 0, 8 `PENDING`; 1 `DELIVERED`; 2, 3, 16 `UNDELIVERED`; 5, 100 and anything else `UNKNOWN`. Unverified. |
| Kavenegar   | `sms/status`, up to 500 ids per call, 48 h | 1, 2, 4, 5 `PENDING`; 10 `DELIVERED`; 6, 11, 13 `UNDELIVERED`; 14 `BLOCKED`; 100 `UNKNOWN`.            |
| SMS.ir      | `GET send/{messageId}`                     | `deliveryState` 1 `DELIVERED`; 2, 4, 6 `UNDELIVERED`; 3, 5 `PENDING`; 7 `BLOCKED`. Unverified.         |
| IPPanel     | not supported                              | `supported: false`                                                                                     |
| Mock        | in memory                                  | `IMockConfig.deliveryStatus` (default `DELIVERED`) for ids it issued                                   |

Results from an unverified mapping carry `unverified: true`. Melipayamak recIds are longer than
JavaScript's safe integer range: keep message ids as strings.

## Capabilities

`SMS_DRIVER_CAPABILITIES` describes each driver as data, with no credentials or driver instance
needed. It is also available as `driver.capabilities` and `sms.getCapabilities(driver?)`.

```typescript
import { DriverType, SMS_DRIVER_CAPABILITIES } from "@mirad-work/sms-core";

SMS_DRIVER_CAPABILITIES[DriverType.KAVENEGAR];
// {
//   driver: "kavenegar", pattern: true, text: false,
//   status: true, batchStatus: true, maxStatusBatch: 500, statusMappingVerified: true,
//   clientReference: false, creditBalance: false,
//   tokens: {
//     style: "slots", preferredForm: "object", maxTokens: 5, maxLength: 100,
//     forbiddenSubstrings: [], allowEmpty: false,
//     slots: [{ name: "token", position: 0, required: true, maxSpaces: 0 }, ...],
//   },
// }
```

| Flag                    | Melipayamak  | Kavenegar | SMS.ir  | IPPanel | Mock    |
| ----------------------- | ------------ | --------- | ------- | ------- | ------- |
| `pattern`               | yes          | yes       | yes     | yes     | yes     |
| `text`                  | no           | no        | no      | no      | no      |
| `status`                | yes          | yes       | yes     | no      | yes     |
| `batchStatus`           | no           | yes (500) | no      | no      | no      |
| `statusMappingVerified` | no           | yes       | no      | no      | yes     |
| `clientReference`       | no           | no        | no      | no      | no      |
| `creditBalance`         | no           | no        | no      | no      | no      |
| `tokens.style`          | `positional` | `slots`   | `named` | `named` | `named` |
| `tokens.separator`      | `;`          |           |         |         |         |

### Provider code tables

The Melipayamak send error table lives in one place, `src/drivers/melipayamak-errors.ts`, and is
exported as `MELIPAYAMAK_SEND_ERRORS`. Each entry has a `category` and an `unverified` flag. The
provider's documentation and the pre-0.7.0 driver disagree about the sign of most codes, so every
entry except `0` is `unverified` until checked against recorded live responses. Recipient codes (16,
18, 35) are listed under both signs, so a recipient problem is classified `RECIPIENT` whichever sign
is real. The delivery-status tables are exported as `MELIPAYAMAK_DELIVERY_STATUSES`,
`KAVENEGAR_DELIVERY_STATUSES` and `SMSIR_DELIVERY_STATUSES`.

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
Missing/invalid configurations are recorded as `skipped`. Only a `REJECTED` outcome whose
`rejection` is not `RECIPIENT` advances to the next driver. An `UNKNOWN` outcome (timeout, network
loss after send, HTTP 5xx, unparseable response) stops immediately with
`SUBMISSION_OUTCOME_UNKNOWN`, because another submission could duplicate the SMS. A `RECIPIENT`
rejection is terminal too. When every candidate rejects or is skipped, the result uses
`ALL_DRIVERS_FAILED`.

To switch in-call fallback off entirely, for example when the caller does its own fallback across
connections, set `fallback: { disabled: true }` (or `SMS_FALLBACK_DISABLED=true`). Unlike
`enabled: false`, a message that sets `fallback: true` cannot override it.

Fallback responses include `requestId`, final `driver`, `certainty`, `submissionStatus`, and
sanitized `attempts`. Attempt records contain no recipient, content, tokens, credentials, or raw
provider response.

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
```

Activation requires the exact value `true`. Unknown order entries are ignored; duplicates are
removed.

## Testing and contract

```typescript
const ok = new SmsService(SmsConfigManager.createForTesting());
const rejected = new SmsService(SmsConfigManager.createForTesting({ failureMode: "rejected" }));
const ambiguous = new SmsService(SmsConfigManager.createForTesting({ failureMode: "timeout" }));
```

Mock failure modes are `rejected`, `timeout`, `network`, and `unexpected`; `deliveryStatus` sets
what `getStatus()` reports. Every driver implements `ISmsDriver.verify`; `getStatus`, `getStatuses`
and `capabilities` are optional on the interface and implemented by every built-in driver.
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

### Phone numbers in logs

The library never writes a full recipient number to its logs or into `error` strings: numbers are
masked as `0912***4567`. `maskPhone`, `redactPhones` and `redactLogData` are exported for callers.
The raw provider response in `data` is passed through unchanged and can contain the recipient
(Kavenegar echoes `receptor`): do not log `data`.

## License

MIT. See [LICENSE](LICENSE).
