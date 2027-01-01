/** Give Date.parse at most three fractional digits, regardless of timestamp precision. */
export function instantMillis(value: string) {
  return Date.parse(value.replace(/(\.\d{3})\d+/, "$1"));
}

/** Whole elapsed seconds from a validated timestamp to a millisecond clock. */
export function elapsedSeconds(value: string, now: Date) {
  // A positive fractional tail puts the start just past the millisecond.
  // Round that start up before flooring the difference, including at zero.
  const start = instantMillis(value) + (/\.\d{3}\d*[1-9]/.test(value) ? 1 : 0);
  return Math.floor((now.getTime() - start) / 1000);
}

/** Calendar day of a GitHub timestamp, including offsets that cross midnight. */
export function utcDay(value: string | undefined): string | undefined {
  const timestamp = /^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;
  if (typeof value !== "string" || !timestamp.test(value)) return undefined;
  const instant = instantMillis(value);
  if (!Number.isFinite(instant)) return undefined;
  // Validate the written calendar date before converting an offset across midnight.
  const day = value.slice(0, 10);
  if (new Date(day).toISOString().slice(0, 10) !== day) return undefined;
  // An offset can move the instant into a signed six-digit ISO year.
  const utc = new Date(instant).toISOString();
  return /^\d{4}-/.test(utc) ? utc.slice(0, 10) : undefined;
}

/** Order validated timestamps without losing digits below one millisecond. */
export function compareInstants(a: string, b: string): number {
  const delta = instantMillis(a) - instantMillis(b);
  if (delta !== 0) return Math.sign(delta);
  const left = /\.(\d+)/.exec(a)?.[1] ?? "";
  const right = /\.(\d+)/.exec(b)?.[1] ?? "";
  const width = Math.max(left.length, right.length);
  const x = left.padEnd(width, "0");
  const y = right.padEnd(width, "0");
  return x === y ? 0 : x < y ? -1 : 1;
}
