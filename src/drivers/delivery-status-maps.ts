import { SmsDeliveryStatus } from "../interfaces/sms-outcome.interface";

export interface IProviderStatusEntry {
  status: SmsDeliveryStatus;
  meaning: string;
  /** True when this mapping has not been verified against a live response. */
  unverified: boolean;
}

type StatusMap = Readonly<Record<string, IProviderStatusEntry>>;

const s = (
  status: SmsDeliveryStatus,
  meaning: string,
  unverified = false,
): IProviderStatusEntry => ({ status, meaning, unverified });

/**
 * Melipayamak `GetDeliveries2` / `GetDelivery2` codes.
 *
 * unverified: the documented delivery codes are below, but the REST
 * `GetDeliveries2` page also lists return value 1 as "recId not found" and 10
 * as "internal error", which collides with 1 = delivered. Every entry stays
 * `unverified` until it is seen live. Negative, null and unlisted values map to
 * UNKNOWN.
 *
 * Live 2026-12-14, three real sends that reached the handset: `8` right after
 * the send, `1` about 30 s later, for the form body (`recId`) and the JSON body
 * (`recID`) alike. `8` and `1` are verified; the rest are not.
 *
 * Live 2026-12-14: an unknown recId returns `Value` "-2" with `RetStatus` 35
 * ("InvalidData"), for both the form body with `recId` and the JSON body with
 * `recID`; `getStatus` reports that as a failed lookup, not a status. So the
 * page's "1 = recId not found" does not collide with 1 = delivered in practice.
 */
export const MELIPAYAMAK_DELIVERY_STATUSES: StatusMap = Object.freeze({
  "0": s("PENDING", "Sent to the operator", true),
  "1": s("DELIVERED", "Delivered to the handset"),
  "2": s("UNDELIVERED", "Not delivered to the handset", true),
  "3": s("UNDELIVERED", "Operator error", true),
  "5": s("UNKNOWN", "Unknown delivery status", true),
  "8": s("PENDING", "Reached the operator"),
  "16": s("UNDELIVERED", "Did not reach the operator", true),
  "100": s("UNKNOWN", "Unknown error while processing the lookup", true),
});

/** Kavenegar `sms/status` codes, per the published REST documentation. */
export const KAVENEGAR_DELIVERY_STATUSES: StatusMap = Object.freeze({
  "1": s("PENDING", "Queued"),
  "2": s("PENDING", "Scheduled"),
  "4": s("PENDING", "Sent to the operator"),
  "5": s("PENDING", "Sent to the operator"),
  "6": s("UNDELIVERED", "Failed at the operator"),
  "10": s("DELIVERED", "Delivered"),
  "11": s("UNDELIVERED", "Undelivered"),
  "13": s("UNDELIVERED", "Cancelled or failed while sending; refunded"),
  "14": s("BLOCKED", "Blocked by the recipient (advertising opt-out)"),
  "100": s("UNKNOWN", "Invalid, archived or foreign message id"),
});

/**
 * SMS.ir `deliveryState` values from `GET /v1/send/{messageId}`.
 *
 * unverified: these values are NOT in the published spec. The mapping below is
 * a conservative reading and every entry is flagged; anything else is UNKNOWN.
 */
export const SMSIR_DELIVERY_STATUSES: StatusMap = Object.freeze({
  "1": s("DELIVERED", "Delivered to the handset", true),
  "2": s("UNDELIVERED", "Not delivered to the handset", true),
  "3": s("PENDING", "Reached the telecom centre", true),
  "4": s("UNDELIVERED", "Did not reach the telecom centre", true),
  "5": s("PENDING", "Reached the operator", true),
  "6": s("UNDELIVERED", "Failed", true),
  "7": s("BLOCKED", "Recipient is blacklisted", true),
});
