/**
 * Destination-number conversion. Callers may pass E.164 (`+98912...`); each
 * driver converts to the format its provider expects.
 */

const strip = (phone: string): string => phone.replace(/[\s\-()]/g, "");

/**
 * Iranian mobile number in national form (`09xxxxxxxxx`) from any of
 * `+989...`, `00989...`, `989...`, `09...` or `9...`. A number that is not an
 * Iranian mobile is returned compacted but otherwise unchanged.
 */
export function toIranNationalMobile(phone: string): string {
  const compact = strip(String(phone));
  const match = /^(?:\+98|0098|98|0)?(9\d{9})$/.exec(compact);
  return match ? `0${match[1]}` : compact;
}
