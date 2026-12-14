# Migration Guide

- [Migrating from 0.6.x to 0.7.0](#migrating-from-06x-to-070)
- [Migrating from `mirad-sms-core` to `@mirad-work/sms-core`](#migration-guide-mirad-sms-core--mirad-worksms-core)

## Migrating from 0.6.x to 0.7.0

0.7.0 makes send outcomes precise and adds delivery status, credit and cancellation. `success`,
`submissionStatus`, `failureKind`, `messageId` and `errorCode` are still set, and every new method
is additive. The behaviour changes below can affect existing callers.

### 1. Results no longer carry the raw provider response

`ISmsResponse.data` is not set any more (the field stays in the type, deprecated, for custom
drivers). Read `messageId`, `state`, `fault`, `providerCode` and `errorCode` instead. For
troubleshooting, pass a `debug` hook; it receives a redacted copy of each provider body:

```typescript
new SmsService({ ...config, debug: (event) => console.debug(event.operation, event.payload) });
```

### 2. Pattern arguments are validated, not silently dropped

Before, an `undefined` value was skipped, which shifted every later argument. Now any missing,
`null`, empty, whitespace-only, boolean or object value stops the message before sending with
`state: "NOT_SUBMITTED"`, `fault: "PATTERN"` (`submissionStatus: "rejected"`).

| Driver      | Was accepted in 0.6.x                               | 0.7.0                                                                                              |
| ----------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Melipayamak | object with arbitrary keys, sent in key order       | Stopped (`AMBIGUOUS_TOKENS`) unless it has exactly one key. Pass an array.                         |
| Melipayamak | object `{ one, three }` (gap) sent as two arguments | Stopped (`MISSING_TOKEN_VALUE`).                                                                   |
| Melipayamak | a value containing `;`                              | Stopped (`INVALID_TOKEN_VALUE`).                                                                   |
| Kavenegar   | unknown keys, silently ignored                      | Stopped (`UNKNOWN_TOKEN`). Allowed: `token` (or `code`), `token2`, `token3`, `token10`, `token20`. |
| Kavenegar   | whitespace in `token`/`token2`/`token3`             | Stopped. `token10` allows 5 spaces, `token20` 8; 100 characters each.                              |
| Kavenegar   | more than five array items, silently ignored        | Stopped (`TOO_MANY_TOKENS`).                                                                       |
| Kavenegar   | no `token`                                          | Stopped (`MISSING_TOKEN_VALUE`).                                                                   |
| all         | an empty `tokens` object or array                   | Stopped (`MISSING_TOKENS`).                                                                        |

```typescript
// Before
tokens: { name: "Sara", code: "1234" } // Melipayamak relied on key order
// After
tokens: ["Sara", "1234"]
```

The Melipayamak object forms that remain (contiguous `one`, `two`, ... keys, or a single key) and
the array forms for SMS.ir (`Parameter1`, ...) and IPPanel (`name`, `var2`, ...) are deprecated.
With fallback across providers, give each provider its own arguments through `providerOverrides`.

Kavenegar no longer drops falsy values: `{ token: 0 }` now sends `token=0`.

### 3. Melipayamak success requires a recId

`RetStatus: 1` with `StrRetStatus: "Ok"` used to be success whatever `Value` held. Success is now
only a numeric `Value` longer than 15 digits. An "Ok" envelope without a recId, an unlisted code or
a non-JSON body is `state: "UNKNOWN"` (`UNPARSEABLE_RESPONSE`): do not resend.

### 4. Fewer failures count as a confirmed rejection

| Situation                                          | 0.6.x      | 0.7.0 `state` (`submissionStatus`) |
| -------------------------------------------------- | ---------- | ---------------------------------- |
| HTTP 5xx, HTTP 408                                 | `rejected` | `UNKNOWN` (`unknown`)              |
| Unparseable 2xx body                               | `rejected` | `UNKNOWN` (`unknown`)              |
| Provider code with no classification (any driver)  | `rejected` | `UNKNOWN` (`unknown`)              |
| DNS failure, connection refused                    | `unknown`  | `NOT_SUBMITTED` (`rejected`)       |
| Provider code with a classification, bare HTTP 4xx | `rejected` | `REJECTED` (`rejected`)            |
| Timeout, connection lost after the request left    | `unknown`  | `UNKNOWN` (`unknown`)              |

In-call fallback now advances only when the result has `fallbackEligible: true`. Compared with 0.6.x
it no longer continues after: HTTP 5xx; a provider code that is unclassified or still `unverified`
(which is every Melipayamak code except `0`, every SMS.ir and IPPanel code, and the Kavenegar codes
400, 401, 403, 406, 407); or a bare HTTP 4xx other than 401, 402, 403 and 429. It does continue
after a DNS failure or a refused connection.

`SmsTransportException` gained a fourth constructor argument, `requestSent` (default `true`), and
the kind `"aborted"`; a custom `IHttpClient` can pass `requestSent: false` for errors raised before
the request leaves. `HttpRequestConfig` gained `signal`; a custom `IHttpClient` should honour it.

### 5. Drivers return a result instead of throwing for an invalid message

Calling a driver's `verify()` directly with an invalid message (missing recipient, malformed phone
number, missing template or tokens) used to throw `MessageValidationException`. It now resolves with
`state: "NOT_SUBMITTED"` (`failureKind: "validation"`; `fault` is `RECIPIENT` or `PATTERN`).

`SmsService.verify()` still throws for a missing recipient, template or tokens. A malformed phone
number that passes that check (for example letters) used to throw from the driver through the
service and now comes back as a `NOT_SUBMITTED` result.

### 6. Melipayamak error codes

Codes are looked up in one table, `MELIPAYAMAK_SEND_ERRORS`. Six keys changed meaning to follow the
provider's documentation:

| `Value` | 0.6.x message                      | 0.7.0 message and fault                                |
| ------- | ---------------------------------- | ------------------------------------------------------ |
| `2`     | Only one mobile number per request | Insufficient credit (`CREDIT`)                         |
| `6`     | Internal error                     | System is being updated (`PROVIDER`)                   |
| `-5`    | Insufficient credit                | Pattern variables do not match the pattern (`PATTERN`) |
| `-6`    | System is being updated            | Internal error (`PROVIDER`)                            |
| `-7`    | Message contains filtered words    | Sender number error (`PROVIDER`)                       |
| `-10`   | User account is not active         | Pattern variables contain a link (`PATTERN`)           |

All other 0.6.x codes keep their meaning. Live responses confirmed the documented sign of `18`
(invalid number) and `-4` (unknown bodyId), so the 0.6.x spellings `-18` and `4` are no longer
recognised and now give `UNKNOWN`. The other codes are also recognised with the opposite sign until
their sign is confirmed: those entries have `unverified: true`, and a result classified from such an
entry carries `unverified: true` and `fallbackEligible: false`.

A code that is not in the table used to be `rejected` (`MELIPAYAMAK_<code>`); it is now `UNKNOWN`
(`UNPARSEABLE_RESPONSE`, with the code in `providerCode`).

### 7. Logging

The built-in console logger now writes structured events (`submit.start`, `submit.result`, ...) with
a masked destination instead of free-text lines with a payload. Pass `logger` to receive the events
yourself, or `logger: false` to silence them. A custom driver that calls the protected `log()` still
works; its `data` argument is no longer written.

### 8. `ACCEPTED` always has a `messageId`; redirects; provider text

- A success answer whose id is missing or cannot be read exactly is now `UNKNOWN` with
  `errorCode: "MESSAGE_ID_UNREADABLE"` instead of a success without `messageId`. With the built-in
  `HttpClient` long numeric ids are preserved, so this only happens when the provider really sent no
  id. If you inject your own `IHttpClient`, parse response bodies with the exported
  `parseJsonLossless(text)` instead of `JSON.parse`, or ids beyond 2^53 will be reported as
  `UNKNOWN`.
- As a side effect of the lossless parsing, any JSON integer of 16 or more digits in a response
  reaches a driver as a string.
- A custom driver must return a `messageId` with a success. `createSuccessResponse(data)` without an
  id, and any driver result with `success: true` and no `messageId` that passes through
  `SmsService`, becomes the `UNKNOWN` result above. (With fallback enabled, the top-level
  `errorCode` of any `UNKNOWN` outcome is still `SUBMISSION_OUTCOME_UNKNOWN`; the cause is in
  `attempts[].errorCode`.)
- HTTP redirects are no longer followed. If your configured `url` relied on one (for example an
  `http://` address that redirected to `https://`), set the final address. A redirected send is
  `REJECTED` (307/308) or `UNKNOWN` (other 3xx) with `errorCode: "HTTP_3xx"`.
- `error` no longer contains the provider's own message (Kavenegar `return.message`, SMS.ir
  `message`, IPPanel `errorMessage`, the HTTP reason phrase). Branch on `errorCode`, `providerCode`
  and `fault`; use the `debug` hook to see the provider's text. `HTTP 400: Bad Request` became
  `HTTP 400`.
- `providerCode` is a numeric code or a local constant; unrecognised Melipayamak text in `Value`
  gives `NON_NUMERIC_VALUE` instead of the first 32 characters of that text.

### 9. Smaller changes

- `SMS_MELIPAYAMAK_API_KEY` now fills `IMelipayamakConfig.apiKey` instead of `password`. The request
  is the same. `IMelipayamakConfig.password` became optional in the type (one of `password` or
  `apiKey` is required at runtime).
- Destination numbers are converted to the national `09...` form for Melipayamak, Kavenegar and
  SMS.ir. A number that was already national is sent unchanged.
- `SmsFailureKind` gained `"unparseable"` and `"aborted"`; `SmsAttemptOutcome` gained
  `"not_submitted"`. Update exhaustive `switch` statements.
- `ISmsMessage.tokens` is typed `Record<string, unknown> | readonly unknown[]`.
- `messageId` values are always strings on every driver (SMS.ir used to pass a number through).
- The mock driver rejects empty token values.
- Kavenegar and SMS.ir refusals that arrive with an HTTP 4xx status now report the provider code
  (`KAVENEGAR_418`, `SMSIR_104`) and `failureKind: "provider_rejection"` or `"recipient"`, instead
  of `HTTP_4xx` and `failureKind: "http"`.
- `BaseSmsDriver.verify`, `getStatus` and the `ISmsDriver` methods take an optional
  `{ signal, timeout }` second argument; driver constructors take an optional `{ logger, debug }`
  third argument.

### New in 0.7.0 (no action needed)

`state`, `fault`, `fallbackEligible`, `providerCode` and `unverified` on `ISmsResponse`;
`getStatus()`, `getStatuses()`, `getCredit()` and `inquireByClientReference()`;
`SMS_DRIVER_CAPABILITIES`; `validatePatternTokens()`; `fallback.disabled`; the `logger` and `debug`
hooks. Custom `ISmsDriver` implementations do not need to change: the new members are optional.

---

## Migration Guide: mirad-sms-core → @mirad-work/sms-core

### Overview

The package name has been changed from `mirad-sms-core` to `@mirad-work/sms-core` to align with
Mirad Work Organization's scoped package naming convention. This is a **breaking change** that
requires manual migration for all existing installations.

### What Changed

- **Package Name**: `mirad-sms-core` → `@mirad-work/sms-core`
- **Import Statements**: All import statements need to be updated
- **Package.json Dependencies**: Dependencies need to be updated
- **Installation Commands**: npm install commands need to be updated

### Migration Steps

#### 1. Update package.json Dependencies

**Before:**

```json
{
  "dependencies": {
    "mirad-sms-core": "^0.1.6"
  }
}
```

**After:**

```json
{
  "dependencies": {
    "@mirad-work/sms-core": "^0.1.6"
  }
}
```

#### 2. Update Import Statements

**Before:**

```typescript
import { SmsService, SmsConfigManager } from "mirad-sms-core";
import { createKavenegarSmsService } from "mirad-sms-core";
import { DriverType } from "mirad-sms-core";
```

**After:**

```typescript
import { SmsService, SmsConfigManager } from "@mirad-work/sms-core";
import { createKavenegarSmsService } from "@mirad-work/sms-core";
import { DriverType } from "@mirad-work/sms-core";
```

#### 3. Update Installation Commands

**Before:**

```bash
npm install mirad-sms-core
yarn add mirad-sms-core
pnpm add mirad-sms-core
```

**After:**

```bash
npm install @mirad-work/sms-core
yarn add @mirad-work/sms-core
pnpm add @mirad-work/sms-core
```

#### 4. Update CI/CD Pipelines

If you have CI/CD pipelines that install this package, update them:

**Before:**

```yaml
- name: Install dependencies
  run: npm install mirad-sms-core
```

**After:**

```yaml
- name: Install dependencies
  run: npm install @mirad-work/sms-core
```

### Automated Migration Script

You can use this script to automatically update your codebase:

```bash
#!/bin/bash

# Update package.json
sed -i 's/"mirad-sms-core"/"@mirad-work\/sms-core"/g' package.json

# Update TypeScript/JavaScript files
find . -name "*.ts" -o -name "*.js" -o -name "*.tsx" -o -name "*.jsx" | xargs sed -i 's/from "mirad-sms-core"/from "@mirad-work\/sms-core"/g'
find . -name "*.ts" -o -name "*.js" -o -name "*.tsx" -o -name "*.jsx" | xargs sed -i 's/require("mirad-sms-core")/require("@mirad-work\/sms-core")/g'

# Update documentation files
find . -name "*.md" | xargs sed -i 's/mirad-sms-core/@mirad-work\/sms-core/g'

echo "Migration completed! Please review the changes and test your application."
```

### Verification Steps

After migration, verify that:

1. **Package Installation**: `npm install` completes without errors
2. **Import Statements**: All imports resolve correctly
3. **TypeScript Compilation**: `npm run build` or `tsc` completes successfully
4. **Tests Pass**: `npm test` runs without import-related errors
5. **Runtime**: Your application starts and functions correctly

### Rollback Plan

If you encounter issues after migration, you can temporarily rollback:

1. Revert the package.json changes
2. Revert the import statement changes
3. Continue using the old package name until issues are resolved

**Note**: The old package will continue to work, but it's recommended to migrate to the new scoped
package name.

### Support

If you encounter any issues during migration:

1. Check the [documentation](https://github.com/mirad-work/sms-core#readme)
2. Search [existing issues](https://github.com/mirad-work/sms-core/issues)
3. Create a [new issue](https://github.com/mirad-work/sms-core/issues/new) with the `migration`
   label

### Timeline

- **Immediate**: New package `@mirad-work/sms-core` is available
- **Ongoing**: Old package `mirad-sms-core` will continue to work
- **Future**: Old package may be deprecated in a future major version

### Breaking Changes Summary

| Change            | Impact | Migration Required |
| ----------------- | ------ | ------------------ |
| Package name      | High   | ✅ Yes             |
| Import statements | High   | ✅ Yes             |
| API functionality | None   | ❌ No              |
| Configuration     | None   | ❌ No              |

---

**Important**: This is a breaking change that affects all existing installations. Please plan your
migration accordingly and test thoroughly in your development environment before deploying to
production.
