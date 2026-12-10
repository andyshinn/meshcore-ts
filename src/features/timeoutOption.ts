// Validation for the caller-supplied timeout options (`timeoutMs`,
// `replyTimeoutMs`). Internal: not re-exported from the package.

/** The longest delay a timer can hold. setTimeout fires at once for anything
 *  longer, as it does for NaN or a negative delay. */
export const MAX_TIMER_DELAY_MS = 0x7fffffff;

/** Throw RangeError unless `value` (the option called `name`) is unset or a
 *  number from 0 to {@link MAX_TIMER_DELAY_MS}. */
export function checkTimeoutMs(name: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !(value >= 0 && value <= MAX_TIMER_DELAY_MS)) {
    throw new RangeError(
      `${name} must be a number from 0 to ${MAX_TIMER_DELAY_MS}, got ${typeof value === 'number' ? value : typeof value}`,
    );
  }
}
