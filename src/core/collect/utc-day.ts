/** Calendar day of a GitHub timestamp, including offsets that cross midnight. */
export function utcDay(value: string | undefined): string | undefined {
  const timestamp = /^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;
  if (typeof value !== "string" || !timestamp.test(value)) return undefined;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return undefined;
  // Validate the written calendar date before converting an offset across midnight.
  const day = value.slice(0, 10);
  if (new Date(day).toISOString().slice(0, 10) !== day) return undefined;
  // An offset can move the instant into a signed six-digit ISO year.
  const utc = new Date(instant).toISOString();
  return /^\d{4}-/.test(utc) ? utc.slice(0, 10) : undefined;
}
