export type ReportRange = "14d" | "30d" | "90d" | "1y" | "all";
export type Bucket = "day" | "week" | "month";
const DAY = 86_400_000;

export function startOf(timestamp: number, bucket: Bucket): number {
  const d = new Date(timestamp);
  if (bucket === "month") d.setUTCDate(1);
  if (bucket === "week") d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.setUTCHours(0, 0, 0, 0);
}

export function next(timestamp: number, bucket: Bucket): number {
  if (bucket === "day") return timestamp + DAY;
  if (bucket === "week") return timestamp + 7 * DAY;
  const d = new Date(timestamp);
  return d.setUTCMonth(d.getUTCMonth() + 1);
}

/** Inclusive UTC calendar days. Week and month labels can precede the first included day. */
export function reportWindow(range: ReportRange, now: Date, first?: number) {
  const today = startOf(now.getTime(), "day");
  const from =
    range === "all"
      ? startOf(first ?? today, "day")
      : today - { "14d": 13, "30d": 29, "90d": 89, "1y": 364 }[range] * DAY;
  const days = (today - from) / DAY + 1;
  const bucket: Bucket = days <= 30 ? "day" : days <= 365 ? "week" : "month";
  return { today, from, bucket };
}
