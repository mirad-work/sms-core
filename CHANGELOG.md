# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added

- **Faraz SMS driver** (`farazsms`): official REST API at `https://api.iranpayamak.com` with
  `Api-Key` authentication. Pattern/OTP uses `POST /ws/v1/sms/pattern`; simple and bulk text uses
  `POST /ws/v1/sms/simple` through `send()`; credit uses `GET /ws/v1/account/balance`
  (`balanceCount`, SMS units, unverified). Docs: https://docs.farazsms.com

## [0.7.0] - 2026-12-16

See [MIGRATION.md](MIGRATION.md#migrating-from-06x-to-070) for the breaking changes.

### Added

- **Four send outcomes**: every send result carries `state`
  (`ACCEPTED | REJECTED | UNKNOWN | NOT_SUBMITTED`). A failure carries a normalised `fault`
  (`RECIPIENT | ACCOUNT | PATTERN | CREDIT | PROVIDER`), `providerCode` and `fallbackEligible`,
  which is true only for a definite, verified, non-recipient failure. `resolveSubmissionState()`
  derives the state for custom drivers.
- **Cancellable calls**: every network operation accepts `{ signal, timeout }`. Aborting before the
  request gives `NOT_SUBMITTED`, aborting in flight gives `UNKNOWN`. Sends are never retried.
- **Delivery status**: `getStatus(messageId)` and `getStatuses(messageIds)` on drivers and on
  `SmsService`, with a normalised `PENDING | DELIVERED | UNDELIVERED | BLOCKED | UNKNOWN` result
  plus the raw provider code. Implemented for Melipayamak (`GetDeliveries2`), Kavenegar
  (`sms/status`, batched up to 500 ids), SMS.ir (`GET send/{messageId}`) and the mock driver.
  IPPanel reports `supported: false`. Lookups never throw for provider or transport failures.
- **Credit**: `getCredit()` returning `{ value, unit, observedAt }` for Melipayamak (`GetCredit`),
  Kavenegar (`account/info`), SMS.ir (`credit`) and the mock driver. Melipayamak's value (a decimal
  SMS count) and its delivery codes `8` (reached the operator) and `1` (delivered) are verified
  against real sends; the other lookups are unverified.
- **Client references**: `inquireByClientReference(ref)`, which reports `supported: false` on every
  built-in driver because none of the provider operations used has a reliable client reference.
- **Capabilities**: `SMS_DRIVER_CAPABILITIES`, `getDriverCapabilities()`, `driver.capabilities` and
  `SmsService.getCapabilities()` describe pattern/text/status/batch support, status retention
  (`statusRetentionHours`, e.g. Kavenegar 48), client references per operation, credit, phone format
  and the token rules (style, slots, max tokens, no-space limits, separator) as data.
- `validatePatternTokens(driver, tokens)` checks pattern arguments without sending.
- **Logger hook**: `ISmsConfig.logger` / driver option `logger` receives safe events only (ids,
  normalised codes, masked destination). `logger: false` silences logging.
- **Debug hook**: opt-in `debug` receives a redacted copy of provider response bodies.
- **E.164 input**: Melipayamak, Kavenegar and SMS.ir convert `+98...` (and `0098`, `98`, `9...`) to
  the national `09...` form.
- **Melipayamak ApiKey**: `IMelipayamakConfig.apiKey`, sent in place of the password on the same
  REST host (unverified against the live API). Username and password keep working.
  `SMS_MELIPAYAMAK_API_KEY` now fills `apiKey`.
- **Melipayamak error table** in one place (`MELIPAYAMAK_SEND_ERRORS`), with a fault per code, the
  previously missing codes (35 blacklisted recipient, 16, 17, -10 "variables contain a link", -111)
  and an `unverified` flag on every entry whose sign or meaning is not confirmed live. Confirmed
  against live responses: `0`, `18`, `-2`, `-4`, `-10`; `RetStatus` is `1` ("Ok") even for `18`, so
  only `Value` decides the outcome.
- `fallback.disabled` (`SMS_FALLBACK_DISABLED=true`): a hard switch that a per-message
  `fallback: true` cannot override.
- `maskPhone`, `redactPhones`, `redactLogData`, `redactProviderPayload`, `toIranNationalMobile`.
- `scripts/record-live-responses.mjs` to record sanitized raw provider responses; `--no-delivery`
  runs only calls that cannot reach a phone (invalid number, unknown recId, credit).
- Kavenegar, SMS.ir and IPPanel provider error codes are classified into faults; Kavenegar and
  SMS.ir error envelopes returned with an HTTP 4xx status are now read.

### Changed

- **Results carry no raw provider payload.** `ISmsResponse.data` is no longer set.
- **Pattern arguments are exact.** A missing, `null`, empty or non-scalar value stops the message
  before sending (`NOT_SUBMITTED`) instead of being dropped (which shifted later arguments).
  Melipayamak rejects values containing `;` and objects that would depend on key order; Kavenegar
  enforces its slot names and whitespace limits and no longer drops a `0` value.
- **Melipayamak success** requires a numeric recId longer than 15 digits. `RetStatus: 1` / `"Ok"`
  without a recId is no longer success.
- **HTTP 5xx and 408 are `unknown`**, not `rejected`. Unparseable responses and provider codes with
  no classification are `unknown` too.
- **In-call fallback is stricter**: it advances only on `fallbackEligible: true`, so it no longer
  fires after HTTP 5xx, after an unclassified or unverified provider code, or after a bare HTTP 4xx
  other than 401, 402, 403 and 429.
- A connection that never opened (DNS failure, connection refused) is `NOT_SUBMITTED`
  (`NETWORK_NOT_SENT`) instead of `unknown`.
- Drivers return a `NOT_SUBMITTED` result for an invalid message instead of throwing
  `MessageValidationException`.
- Several Melipayamak codes changed meaning to follow the provider documentation (`2`, `6`, `-5`,
  `-6`, `-7`, `-10`).
- Melipayamak `-18` and `4`, the pre-0.7.0 spellings of "invalid mobile number" and "invalid
  bodyId", are no longer recognised (they now give `UNKNOWN`): the provider returns `18` and `-4`.
- **`ACCEPTED` always carries the exact `messageId`.** `HttpClient` parses JSON with
  `parseJsonLossless` (exported), which keeps integers of 16 or more digits as strings, so a long
  numeric recId or message id survives digit for digit. A success answer without a readable id is
  `UNKNOWN` (`MESSAGE_ID_UNREADABLE`) on every driver, including a custom driver that calls
  `createSuccessResponse()` without an id.
- **Redirects are never followed** (`redirect: "manual"` on every request). On a send, HTTP 307/308
  is `REJECTED` (fault `PROVIDER`, not fallback eligible) and any other 3xx is `UNKNOWN`; a
  redirected status or credit lookup is an error.
- **`error` is always a message written by this library.** Kavenegar, SMS.ir and IPPanel error text
  and the HTTP reason phrase are no longer copied into `error`.
- Driver constructors take an optional third argument, `{ logger, debug }`. The console log lines
  changed to structured events.

### Security

- Recipient phone numbers no longer appear in driver logs or in `error` strings; they are masked as
  `0912***4567`. Logs no longer include any provider payload.
- `providerCode` holds only a numeric provider code or a local constant (`NON_NUMERIC_VALUE`,
  `UNRECOGNIZED_RESPONSE`, `MESSAGE_ID_UNREADABLE`). Provider free text never reaches
  `providerCode`, `error` or a log event.
- Credentials and message content are no longer replayed to another host through an HTTP redirect.

## [0.6.1] - 2026-09-25

### Fixed

- Release workflow is idempotent and can be re-run for an existing tag or GitHub release.
- 0.6.0 was tagged and released on GitHub but never published to npm; 0.6.1 is the first npm release
  of the fallback feature set and is otherwise identical to 0.6.0.

## [0.6.0] - 2026-09-14

### Added

- Opt-in ordered fallback across Kavenegar, SMS.ir, Melipayamak, IPPanel, and Mock.
- Submission certainty, sanitized attempts, provider overrides, correlation IDs, and policy hooks.
- Protocol and fallback-policy test suites.

### Changed

- Failures now distinguish HTTP rejection from ambiguous timeout/network outcomes.
- Ambiguous outcomes stop fallback to avoid duplicates; confirmed invalid recipients are terminal.
- Kavenegar and SMS.ir verification no longer require an unused line number.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.1] - 2026-07-16

### Fixed

- **Malformed timeout configuration no longer breaks every request**: a non-numeric `SMS_TIMEOUT`
  (e.g. `SMS_TIMEOUT=fast`) parsed to `NaN`, and because `setTimeout(fn, NaN)` fires immediately,
  every SMS request was aborted before it could be sent. `SmsConfigManager.fromEnvironment()` now
  falls back to the default (`10000` ms) for absent, empty, non-numeric, or non-positive values.
- `SMS_MOCK_DELAY` is parsed the same way, falling back to `0` instead of `NaN`.
- `HttpClient` now rejects non-finite timeouts. The previous `timeout <= 0` guard did not catch
  `NaN` (`NaN <= 0` is `false`), so an invalid timeout was accepted and silently aborted requests.
  Both the constructor and per-request `timeout` overrides are validated.

### Added

- `./package.json` subpath to the `exports` map, so tooling can read package metadata.

## [0.5.0] - 2026-06-13

### Changed

- **Melipayamak Driver**: migrated to the REST `BaseServiceNumber` API for shared-service template
  messages, replacing the previous SOAP-based integration
  - Uses `username`/`password` credentials against `https://rest.payamak-panel.com/api/SendSMS/`
  - Tokens are sent as semicolon-separated template variables
  - Provider status codes are mapped to descriptive error messages

## [0.4.0] - 2025-11-30

### Added

- **IPPanel Driver**: Added full support for IPPanel SMS provider
  - Pattern-based SMS sending via `/api/v1/sms/pattern/normal/send` endpoint
  - API key authentication via header
  - Support for dynamic variables in templates
  - Comprehensive error handling for IPPanel API responses
  - Environment variable configuration support (`SMS_IPPANEL_API_KEY`, `SMS_IPPANEL_LINE_NUMBER`,
    `SMS_IPPANEL_URL`)
  - Factory method `createIppanelSmsService()` for easy setup
  - Full TypeScript type definitions

### Changed

- Updated driver factory to support IPPanel driver type
- Extended configuration manager to handle IPPanel settings

## [0.2.0] - 2025-01-27

### Changed

- **BREAKING CHANGE**: Package name changed from `mirad-sms-core` to `@mirad-work/sms-core` to align
  with Mirad Work Organization's scoped package naming convention
  - Update your imports from `import { ... } from "mirad-sms-core"` to
    `import { ... } from "@mirad-work/sms-core"`
  - Update your package.json dependencies from `"mirad-sms-core"` to `"@mirad-work/sms-core"`
  - This change affects all existing installations and requires manual migration
  - See [Migration Guide](MIGRATION.md) for detailed instructions

## [Unreleased]

### Added

- Initial release of Mirad SMS Core
- Support for Kavenegar SMS provider
- Support for SMS.ir provider
- Support for Melipayamak provider
- Support for IPPanel SMS provider
- Mock driver for testing
- TypeScript-first architecture
- Comprehensive error handling
- Environment-based configuration
- HTTP client abstraction
- Verification SMS support
- Template-based messaging
- Production-ready logging
- Comprehensive test suite

### Features

- Framework-agnostic design
- Multiple SMS provider support
- Flexible configuration options
- Type-safe API
- Comprehensive documentation
- MIT License

## [0.1.1] - 2025-08-20

### Added

- Initial public release
- Core SMS service functionality
- Driver pattern implementation
- Configuration management
- Error handling and exceptions
- HTTP client utilities
- TypeScript interfaces and types
- Comprehensive documentation
- Example usage and integration guides
- Testing framework and examples

### Supported Providers

- Kavenegar (verification APIs)
- SMS.ir (template messaging)
- Melipayamak (pattern-based SMS)
- Mock driver (testing)

### Technical Features

- Node.js 18+ support
- TypeScript 5.9+ support
- Jest testing framework
- ESLint and Prettier configuration
- Husky pre-commit hooks
- GitHub Actions CI/CD
- NPM package publishing setup

---

## Version History

- **0.5.1** - Fixed malformed timeout configuration silently aborting every request
- **0.5.0** - Migrated Melipayamak driver to the REST BaseServiceNumber API
- **0.4.0** - Added IPPanel SMS provider support
- **0.2.0** - Package name change to scoped package (@mirad-work/sms-core) - **BREAKING CHANGE**
- **0.1.1** - Initial release with core functionality and multiple provider support

## Contributing

Please see [CONTRIBUTING.md](CONTRIBUTING.md) for details on our code of conduct and the process for
submitting pull requests.

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
