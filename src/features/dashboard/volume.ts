import type { VolumeRow } from "@/server/repositories/dashboard";

export function summarizeVolume(rows: VolumeRow[], today: string, days: 7 | 30) {
  const channels = { IN_APP: 0, WEB_CHAT: 0, EMAIL: 0, PORTAL: 0 };
  const daily = new Map<string, number>();
  const day = new Date(today + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() - days + 1);
  for (let i = 0; i < days; i++) {
    daily.set(day.toISOString().slice(0, 10), 0);
    day.setUTCDate(day.getUTCDate() + 1);
  }
  let total = 0;
  for (const row of rows) {
    if (!daily.has(row.day)) continue;
    daily.set(row.day, (daily.get(row.day) ?? 0) + row.total);
    channels[row.channel] += row.total;
    total += row.total;
  }
  return { daily: Array.from(daily, ([day, count]) => ({ day, count })), channels, total };
}
