"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import type { VolumeRow } from "@/server/repositories/dashboard";
import { summarizeVolume } from "./volume";

const channelStyles = [
  ["IN_APP", "In-app", "text-chart-1"],
  ["WEB_CHAT", "Web chat", "text-chart-3"],
  ["EMAIL", "Email", "text-chart-2"],
  ["PORTAL", "Portal", "text-chart-5"],
] as const;
const shortDate = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

export function ConversationVolume({ rows, today }: { rows: VolumeRow[]; today: string }) {
  const [days, setDays] = useState<7 | 30>(7);
  const { daily, channels, total } = summarizeVolume(rows, today, days);
  const max = Math.max(...daily.map((d) => d.count));
  const divisions = Math.min(4, Math.max(1, max));
  const step = Math.ceil(max / divisions) || 1;
  const scale = divisions * step;
  const slices = channelStyles.map(([channel, name, color]) => ({
    channel,
    name,
    color,
    count: channels[channel],
  }));
  return (
    <section
      aria-label="Conversation trends"
      className="grid gap-5 lg:grid-cols-[minmax(0,1.85fr)_minmax(19rem,1fr)]"
    >
      <div className="bg-card min-w-0 rounded-2xl border p-5 shadow-xs sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-semibold tracking-tight">New conversations</h2>
          <div
            role="group"
            aria-label="Chart period"
            className="bg-muted inline-flex rounded-lg p-1"
          >
            {([7, 30] as const).map((n) => (
              <button
                type="button"
                key={n}
                aria-pressed={n === days}
                onClick={() => setDays(n)}
                className="text-muted-foreground hover:text-foreground aria-pressed:bg-card aria-pressed:text-foreground cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium aria-pressed:shadow-sm"
              >
                {n} days
              </button>
            ))}
          </div>
        </div>
        <p className="text-muted-foreground mt-1 text-xs">
          {shortDate.format(new Date(daily[0].day))} – {shortDate.format(new Date(today))} · UTC
        </p>
        {total === 0 ? (
          <div className="text-muted-foreground grid h-52 place-items-center text-center text-sm">
            No conversations started in the last {days} days.
          </div>
        ) : (
          <div className="text-muted-foreground mt-10 mb-7 flex h-40 gap-3 text-[11px] tabular-nums">
            <div className="flex flex-col justify-between text-right leading-none">
              {Array.from({ length: divisions + 1 }, (_, i) => (
                <span
                  className={cn(
                    i === 0 ? "-translate-y-1/2" : i === divisions ? "translate-y-1/2" : "",
                  )}
                  key={i}
                >
                  {(divisions - i) * step}
                </span>
              ))}
            </div>
            <div className="relative flex min-w-0 flex-1">
              <div
                aria-hidden
                className="pointer-events-none absolute inset-0 flex flex-col justify-between"
              >
                {Array.from({ length: divisions + 1 }, (_, i) => (
                  <div key={i} className="border-t border-dashed last:border-solid" />
                ))}
              </div>
              {daily.map(({ day, count }, i) => {
                const date = shortDate.format(new Date(day));
                return (
                  <div
                    key={day}
                    tabIndex={0}
                    role="img"
                    aria-label={date + ", " + count + " new conversations"}
                    className="group relative flex min-w-0 flex-1 items-end justify-center rounded focus-visible:outline-2"
                  >
                    <div
                      className={cn(
                        "bg-chart-1 group-hover:bg-primary group-focus:bg-primary relative w-[62%] max-w-10 rounded-t-md transition-colors",
                        count === 0 && "bg-border rounded-full",
                      )}
                      style={{ height: count ? (count / scale) * 100 + "%" : "2px" }}
                    >
                      <span
                        className={cn(
                          "bg-foreground text-background pointer-events-none absolute bottom-full z-10 mb-2 hidden w-max rounded-md px-2 py-1 text-xs shadow-sm group-hover:block group-focus:block",
                          i < days * 0.2
                            ? "left-0"
                            : i >= days * 0.8
                              ? "right-0"
                              : "left-1/2 -translate-x-1/2",
                        )}
                      >
                        {date} · {count}
                      </span>
                    </div>
                    {(days === 7 || [1, 7, 13, 19, 25].includes(i)) && (
                      <span className="absolute top-full mt-3 whitespace-nowrap">
                        {days === 7 ? (
                          <>
                            <span className="sm:hidden">{Number(day.slice(-2))}</span>
                            <span className="hidden sm:inline">{date}</span>
                          </>
                        ) : (
                          date
                        )}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
      <div className="bg-card flex flex-col rounded-2xl border p-5 shadow-xs sm:p-6">
        <h2 className="font-semibold tracking-tight">Channels</h2>
        <p className="text-muted-foreground mt-1 text-xs">New conversations · Last {days} days</p>
        <div className="mt-5 flex flex-1 flex-wrap items-center justify-evenly gap-5">
          <div className="relative grid size-32 shrink-0 place-items-center">
            <svg
              className="absolute inset-0 size-full -rotate-90"
              aria-hidden
              viewBox="0 0 120 120"
              fill="none"
              stroke="currentColor"
              strokeWidth="14"
            >
              <circle className="text-muted" cx="60" cy="60" r="50" />
              {total > 0 &&
                slices.map(({ channel, color, count }, i) => {
                  const length = (100 * count) / total;
                  const offset =
                    (slices.slice(0, i).reduce((sum, s) => sum + s.count, 0) * 100) / total;
                  return (
                    count > 0 && (
                      <circle
                        key={channel}
                        className={color}
                        cx="60"
                        cy="60"
                        r="50"
                        pathLength="100"
                        strokeDasharray={length + " " + (100 - length)}
                        strokeDashoffset={-offset}
                      />
                    )
                  );
                })}
            </svg>
            <div aria-live="polite" className="text-center">
              <p className="text-2xl font-semibold tracking-tight tabular-nums">
                {total.toLocaleString("en-US")}
              </p>
              <p className="text-muted-foreground text-xs">Total</p>
            </div>
          </div>
          <ul className="min-w-32 flex-1 space-y-3 text-sm">
            {slices.map(({ name, color, count }) => (
              <li key={name} className="flex items-center gap-2">
                <span className={cn("size-2.5 rounded-full bg-current", color)} />
                <span>{name}</span>
                <span className="ml-auto font-semibold tabular-nums">{count}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
