import { expect, it } from "vitest";
import { summarizeVolume } from "./volume";
it("fills empty UTC days across a year boundary and sums only visible channels", () => {
  const result = summarizeVolume(
    [
      { day: "2025-12-25", channel: "PORTAL", total: 12 },
      { day: "2025-12-26", channel: "EMAIL", total: 2 },
      { day: "2026-01-01", channel: "WEB_CHAT", total: 4 },
      { day: "2026-01-01", channel: "EMAIL", total: 1 },
    ],
    "2026-01-01",
    7,
  );
  expect(result.total).toBe(7);
  expect(result.daily.map((d) => d.count)).toEqual([2, 0, 0, 0, 0, 0, 5]);
  expect(result.channels).toEqual({ PORTAL: 0, IN_APP: 0, WEB_CHAT: 4, EMAIL: 3 });
});
it("includes leap day and handles empty data", () => {
  const result = summarizeVolume([], "2024-03-01", 30);
  expect(result.total).toBe(0);
  expect(result.daily).toHaveLength(30);
  expect(result.daily[28]).toEqual({ day: "2024-02-29", count: 0 });
});
