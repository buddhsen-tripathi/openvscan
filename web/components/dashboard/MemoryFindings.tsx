import type { MemoryFindingAction } from "@openvscan/core";
import { useState } from "react";
import { Spinner } from "@/components/icons";
import { Pill, SeverityBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useMemoryFindingMutation, useMemoryFindingsQuery } from "@/lib/api";
import { Loading, Notice, Panel } from "./ui";

type Finding = NonNullable<
  ReturnType<typeof useMemoryFindingsQuery>["data"]
>[number];

const PAGE = 25;

const day = (d: Date | string) =>
  new Date(d).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

function statusText(f: Finding): string {
  if (f.status === "open") return `Open since ${day(f.firstSeenAt)}`;
  if (f.resolution === "fixed_in_pr" && f.resolvedPrNumber)
    return `Fixed in #${f.resolvedPrNumber}`;
  return "Marked fixed";
}

const ACTIONS: {
  action: MemoryFindingAction;
  label: string;
  show: (f: Finding) => boolean;
}[] = [
  {
    action: "confirm",
    label: "Real issue",
    show: (f) => f.humanVerdict !== "confirmed",
  },
  {
    action: "false_positive",
    label: "False positive",
    show: (f) => f.humanVerdict !== "false_positive",
  },
  {
    action: "clear",
    label: "Clear verdict",
    show: (f) => f.humanVerdict != null,
  },
  {
    action: "accept_fix",
    label: "Mark fixed",
    show: (f) => f.status === "open",
  },
];

export function MemoryFindings({ repositoryId }: { repositoryId: string }) {
  const { data, isLoading } = useMemoryFindingsQuery(repositoryId);
  const act = useMemoryFindingMutation(repositoryId);
  const [all, setAll] = useState(false);
  const rows = data ?? [];
  const shown = all ? rows : rows.slice(0, PAGE);

  return (
    <Panel
      title="Finding history"
      description="Each distinct finding reviews reported while memory was on. Your verdicts are context for later triage: they never hide a finding or change whether a check fails."
    >
      {isLoading ? (
        <Loading className="py-8" />
      ) : rows.length === 0 ? (
        <p className="px-5 py-6 text-[13.5px] text-muted-foreground">
          Nothing recorded yet. Findings appear after the next completed review.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {shown.map((f) => {
            const pending = act.isPending && act.variables?.findingId === f.id;
            return (
              <li key={f.id} className="group px-5 py-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <SeverityBadge severity={f.severity} />
                  <span
                    className="min-w-0 flex-1 truncate text-[13.5px] text-foreground"
                    title={f.title}
                  >
                    {f.title}
                  </span>
                  <span className="text-[12px] text-muted-foreground">
                    {statusText(f)}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted-foreground">
                  {f.filePath && (
                    <code className="font-mono text-[11.5px]">
                      {f.filePath}
                    </code>
                  )}
                  <span>
                    {f.runCount} review{f.runCount === 1 ? "" : "s"}
                    {f.introducedPrNumber
                      ? ` · introduced in #${f.introducedPrNumber}`
                      : ""}
                  </span>
                  {f.recurrences > 0 && (
                    <Pill tone="danger">came back ×{f.recurrences}</Pill>
                  )}
                  {f.humanVerdict === "confirmed" && (
                    <Pill tone="warning">you: real issue</Pill>
                  )}
                  {f.humanVerdict === "false_positive" && (
                    <Pill>you: false positive</Pill>
                  )}
                  <span className="ml-auto flex items-center gap-1 opacity-100 transition-opacity md:opacity-0 md:group-focus-within:opacity-100 md:group-hover:opacity-100">
                    {pending && <Spinner className="size-3.5 animate-spin" />}
                    {ACTIONS.filter((a) => a.show(f)).map((a) => (
                      <Button
                        key={a.action}
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-[12px]"
                        disabled={act.isPending}
                        onClick={() =>
                          act.mutate({ findingId: f.id, action: a.action })
                        }
                      >
                        {a.label}
                      </Button>
                    ))}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {rows.length > PAGE && (
        <div className="border-t border-border px-5 py-2.5">
          <Button size="sm" variant="ghost" onClick={() => setAll((v) => !v)}>
            {all ? "Show fewer" : `Show all ${rows.length}`}
          </Button>
        </div>
      )}
      {act.error && (
        <div className="px-5 pb-4">
          <Notice tone="danger">
            {act.error instanceof Error
              ? act.error.message
              : "Failed to update"}
          </Notice>
        </div>
      )}
    </Panel>
  );
}
