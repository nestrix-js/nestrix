import { Button } from "@/components/ui/button";
import { formatDuration } from "@/lib/format";
import type { RepeatedQuery } from "@/lib/trace-insights";
import { cn } from "@/lib/utils";

function Banner({
  testId,
  tone,
  title,
  children,
  action,
}: {
  testId: string;
  tone: string;
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div
      role="status"
      data-testid={testId}
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4",
        tone,
      )}
    >
      <div className="min-w-0 flex-1 basis-64 text-sm">
        <p className="font-semibold">{title}</p>
        {children}
      </div>
      {action}
    </div>
  );
}

/** The request failed: where it started and what the error said. */
export function FailedBanner({
  spanName,
  message,
  onShow,
}: {
  spanName: string | undefined;
  message: string | undefined;
  /** Selects the span in the waterfall; absent when no span carries the failure. */
  onShow: (() => void) | undefined;
}) {
  return (
    <Banner
      testId="failed-banner"
      tone="border-destructive/40 bg-[color-mix(in_oklab,var(--destructive)_7%,var(--background))]"
      title={
        spanName === undefined
          ? "This request failed"
          : `This request failed, first in ${spanName}`
      }
      action={
        onShow && (
          <Button variant="outline" size="sm" onClick={onShow}>
            Show the span
          </Button>
        )
      }
    >
      {message !== undefined && (
        <p className="break-words font-mono text-xs">{message}</p>
      )}
    </Banner>
  );
}

/** The statement that ran most expensively often. */
export function RepeatedBanner({
  query,
  durationMs,
  shown,
  onShow,
}: {
  query: RepeatedQuery;
  /** The request's duration. */
  durationMs: number;
  shown: boolean;
  onShow: () => void;
}) {
  // Parallel runs can add up to more than the request took; "of" would then be nonsense.
  const of =
    query.totalMs <= durationMs ? ` of ${formatDuration(durationMs)}` : "";
  return (
    <Banner
      testId="repeated-banner"
      tone="border-warning/50 bg-[color-mix(in_oklab,var(--warning)_12%,var(--background))]"
      title={`The same query ran ${query.count} times and took ${formatDuration(query.totalMs)}${of}`}
      action={
        <Button
          variant="outline"
          size="sm"
          aria-pressed={shown}
          onClick={onShow}
        >
          Show the {query.count} queries
        </Button>
      }
    >
      <p className="truncate font-mono text-xs" title={query.text}>
        {query.text}
      </p>
      {/^\s*select\b/i.test(query.text) && (
        <p>One query could fetch them all.</p>
      )}
    </Banner>
  );
}
