# Migration Guide

- [Migrating from 0.6.x to 0.7.0](#migrating-from-06x-to-070)
- [Migrating from `mirad-sms-core` to `@mirad-work/sms-core`](#migration-guide-mirad-sms-core--mirad-worksms-core)

## Migrating from 0.6.x to 0.7.0

0.7.0 makes send outcomes precise and adds delivery status. Most code keeps working: `success`,
`submissionStatus`, `failureKind`, `messageId` and `errorCode` are still set, and every new field
and method is additive. The behaviour changes below can affect existing callers.

### 1. Pattern arguments are validated, not silently dropped

Before, an `undefined` value was skipped, which shifted every later argument. Now any missing,
`null`, empty, whitespace-only, boolean or object value rejects the message before sending with
`certainty: "REJECTED"`, `rejection: "PATTERN"`.

| Driver      | Was accepted in 0.6.x                               | 0.7.0                                                                                               |
| ----------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Melipayamak | object with arbitrary keys, sent in key order       | Rejected (`AMBIGUOUS_TOKENS`) unless it has exactly one key. Pass an array.                         |
| Melipayamak | object `{ one, three }` (gap) sent as two arguments | Rejected (`MISSING_TOKEN_VALUE`).                                                                   |
| Melipayamak | a value containing `;`                              | Rejected (`INVALID_TOKEN_VALUE`).                                                                   |
| Kavenegar   | unknown keys, silently ignored                      | Rejected (`UNKNOWN_TOKEN`). Allowed: `token` (or `code`), `token2`, `token3`, `token10`, `token20`. |
| Kavenegar   | whitespace in `token`/`token2`/`token3`             | Rejected. `token10` allows 5 spaces, `token20` 8; 100 characters each.                              |
| Kavenegar   | more than five array items, silently ignored        | Rejected (`TOO_MANY_TOKENS`).                                                                       |
| Kavenegar   | no `token`                                          | Rejected (`MISSING_TOKEN_VALUE`).                                                                   |
| all         | an empty `tokens` object or array                   | Rejected (`MISSING_TOKENS`).                                                                        |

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

### 2. Melipayamak success requires a recId

`RetStatus: 1` with `StrRetStatus: "Ok"` used to be success whatever `Value` held. Success is now
only a numeric `Value` longer than 15 digits. An "Ok" envelope without a recId, an unlisted code or
a non-JSON body is `certainty: "UNKNOWN"` (`UNPARSEABLE_RESPONSE`): do not resend.

### 3. HTTP 5xx is no longer a confirmed rejection

HTTP 5xx and 408 now give `submissionStatus: "unknown"` (`certainty: "UNKNOWN"`), because a gateway
can answer 502/504 after forwarding the request. In-call fallback therefore stops after a 5xx where
it used to continue. HTTP 4xx stays `rejected`. Provider envelopes that carry a 5xx code (IPPanel,
Kavenegar) are `unknown` as well.

The other direction changed too: a DNS failure or a refused connection was `unknown` and is now a
definite rejection (`failureKind: "network"`, `errorCode: "NETWORK_NOT_SENT"`), so fallback
continues after it. `SmsTransportException` gained a fourth constructor argument, `requestSent`
(default `true`); a custom `IHttpClient` can pass `false` for errors raised before the request
leaves.

### 4. Drivers return a result instead of throwing for an invalid message

Calling a driver's `verify()` directly with an invalid message (missing recipient, malformed phone
number, missing template or tokens) used to throw `MessageValidationException`. It now resolves with
`certainty: "REJECTED"` (`failureKind: "validation"`; `rejection` is `RECIPIENT` or `PATTERN`).

`SmsService.verify()` still throws for a missing recipient, template or tokens. A malformed phone
number that passes that check (for example letters) used to throw from the driver through the
service and now comes back as a rejected result.

### 5. Melipayamak error codes

Codes are looked up in one table, `MELIPAYAMAK_SEND_ERRORS`. Six keys changed meaning to follow the
provider's documentation:

| `Value` | 0.6.x message                      | 0.7.0 message and category                             |
| ------- | ---------------------------------- | ------------------------------------------------------ |
| `2`     | Only one mobile number per request | Insufficient credit (`CREDIT`)                         |
| `6`     | Internal error                     | System is being updated (`OTHER`)                      |
| `-5`    | Insufficient credit                | Pattern variables do not match the pattern (`PATTERN`) |
| `-6`    | System is being updated            | Internal error (`OTHER`)                               |
| `-7`    | Message contains filtered words    | Sender number error (`OTHER`)                          |
| `-10`   | User account is not active         | Pattern variables contain a link (`PATTERN`)           |

All other 0.6.x codes keep their meaning, and each is also recognised with the opposite sign. Which
sign the API really returns is not yet verified: every entry except `0` has `unverified: true`, and
a result classified from such an entry carries `unverified: true`.

A code that is not in the table used to be `rejected` (`MELIPAYAMAK_<code>`); it is now `unknown`
(`UNPARSEABLE_RESPONSE`, with the code in `providerCode`).

### 6. Smaller changes

- `SMS_MELIPAYAMAK_API_KEY` now fills `IMelipayamakConfig.apiKey` instead of `password`. The request
  is the same. `IMelipayamakConfig.password` became optional in the type (one of `password` or
  `apiKey` is required at runtime).
- `SmsFailureKind` gained `"unparseable"`. Update exhaustive `switch` statements.
- `ISmsMessage.tokens` is typed `Record<string, unknown> | readonly unknown[]`.
- SMS.ir and IPPanel `messageId` values are always strings (SMS.ir used to pass a number through).
- The mock driver's `data.recipient` is masked, and the mock rejects empty token values.
- Provider `error` strings have phone numbers masked.
- Kavenegar and SMS.ir refusals that arrive with an HTTP 4xx status now report the provider code
  (`KAVENEGAR_418`, `SMSIR_104`) and `failureKind: "provider_rejection"` or `"recipient"`, instead
  of `HTTP_4xx` and `failureKind: "http"`.

### New in 0.7.0 (no action needed)

`certainty`, `rejection`, `providerCode` and `unverified` on `ISmsResponse`; `getStatus()` and
`getStatuses()`; `SMS_DRIVER_CAPABILITIES`; `validatePatternTokens()`; `fallback.disabled`. Custom
`ISmsDriver` implementations do not need to change: the new members are optional.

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
