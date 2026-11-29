import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Spinner, Trash } from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  queryKeys,
  useClearMemoryMutation,
  useMemoryQuery,
  useSetMemoryMutation,
} from "@/lib/api";
import { MemoryFindings } from "./MemoryFindings";
import { MemoryLearn, MemoryObservations } from "./MemoryItems";
import { MemoryRewind, MemorySnapshot } from "./MemoryReports";
import { Loading, Notice, Panel, SettingRow, StatStrip, Switch } from "./ui";

type Memory = NonNullable<ReturnType<typeof useMemoryQuery>["data"]>;

const errorText = (e: unknown, fallback: string) =>
  e instanceof Error && e.message ? e.message : fallback;

const day = (d: Date | string) =>
  new Date(d).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

/** "Since 28 Nov 2026", or the periods memory was on when it was paused. */
function coverageText(coverage: Memory["coverage"]): string {
  if (coverage.length === 0) return "Not started";
  const last = coverage.at(-1);
  if (coverage.length === 1 && last && !last.to)
    return `Since ${day(last.from)}`;
  return coverage
    .map((p) => `${day(p.from)} – ${p.to ? day(p.to) : "now"}`)
    .join(", ");
}

export function RepositoryMemory({
  repositoryId,
  fullName,
}: {
  repositoryId: string;
  fullName: string;
}) {
  const { data, isLoading } = useMemoryQuery(repositoryId);
  const toggle = useSetMemoryMutation(repositoryId);
  const clear = useClearMemoryMutation(repositoryId);
  const [confirming, setConfirming] = useState(false);
  const queryClient = useQueryClient();
  const importing = data?.importing ?? false;
  const wasImporting = useRef(false);
  // The import finished: observations and findings changed underneath.
  useEffect(() => {
    if (wasImporting.current && !importing) {
      queryClient.invalidateQueries({
        queryKey: queryKeys.memory(repositoryId),
      });
    }
    wasImporting.current = importing;
  }, [importing, queryClient, repositoryId]);

  if (isLoading || !data) return <Loading className="py-10" />;
  const hasData =
    data.reviews > 0 ||
    data.findings.open > 0 ||
    data.findings.resolved > 0 ||
    Object.values(data.items).some((n) => n > 0);

  return (
    <div className="space-y-6">
      <Panel>
        <SettingRow
          title="Keep a memory of this repository"
          description="Records what each review found, which findings a merged pull request fixed, and notes on how this codebase works. Memory is context for reviewers, never policy: it can't change scanner settings, severities or whether a check fails."
        >
          <span className="inline-flex items-center gap-2">
            {toggle.isPending && (
              <Spinner className="size-3.5 animate-spin text-muted-foreground" />
            )}
            <Switch
              checked={data.enabled}
              onChange={(enabled) =>
                toggle.mutate({ enabled, revision: data.revision })
              }
              label="Keep a memory of this repository"
            />
          </span>
        </SettingRow>
        {toggle.error && (
          <div className="px-5 pb-4">
            <Notice tone="danger">
              {errorText(toggle.error, "Failed to update")}
            </Notice>
          </div>
        )}
        <div className="border-t border-border px-5 py-3 text-[13px] text-muted-foreground">
          <span className="text-foreground">Coverage:</span>{" "}
          {coverageText(data.coverage)}.{" "}
          {data.importing
            ? "Importing reviews from the past year… "
            : data.imported
              ? `${data.imported.reviews} earlier review${data.imported.reviews === 1 ? "" : "s"} and ${data.imported.merges} merge${data.imported.merges === 1 ? "" : "s"} since ${day(data.imported.from)} were imported${data.imported.truncated ? " (the most recent ones)" : ""}. `
              : ""}
          {!data.enabled &&
            "While it's off, nothing is recorded. Turning it on imports the past year of reviews."}
        </div>
      </Panel>

      {(data.enabled || hasData) && (
        <StatStrip
          items={[
            {
              label: "Reviews recorded",
              value: data.reviews,
              hint: "Completed while memory was on",
            },
            {
              label: "Open findings",
              value: data.findings.open,
              hint: "Distinct, by fingerprint",
            },
            {
              label: "Fixed",
              value: data.findings.resolved,
              hint: "Fixed by a merged pull request",
            },
            {
              label: "Came back",
              value: data.findings.recurrences,
              tone: data.findings.recurrences > 0 ? "danger" : undefined,
              hint: "Reported again after a fix",
            },
          ]}
        />
      )}

      {(data.enabled || hasData) && (
        <>
          <MemoryObservations repositoryId={repositoryId} fullName={fullName} />
          {data.enabled && (
            <MemoryLearn
              repositoryId={repositoryId}
              fullName={fullName}
              autoLearn={data.autoLearn}
              revision={data.revision}
            />
          )}
          <MemoryFindings repositoryId={repositoryId} />
          <MemorySnapshot repositoryId={repositoryId} fullName={fullName} />
          <MemoryRewind repositoryId={repositoryId} fullName={fullName} />
        </>
      )}

      {hasData && (
        <Panel className="border-destructive/30">
          <SettingRow
            title="Delete memory"
            description="Removes everything recorded for this repository: findings, observations and your verdicts. The on/off history stays, so coverage still adds up. This can't be undone."
          >
            {confirming ? (
              <span className="flex gap-1.5">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setConfirming(false)}
                >
                  Cancel
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={clear.isPending}
                  onClick={() =>
                    clear.mutate(undefined, {
                      onSuccess: () => setConfirming(false),
                    })
                  }
                >
                  {clear.isPending ? (
                    <Spinner className="animate-spin" />
                  ) : (
                    <Trash />
                  )}
                  Delete
                </Button>
              </span>
            ) : (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setConfirming(true)}
              >
                Delete memory
              </Button>
            )}
          </SettingRow>
          {clear.error && (
            <div className="px-5 pb-4">
              <Notice tone="danger">
                {errorText(clear.error, "Failed to delete")}
              </Notice>
            </div>
          )}
        </Panel>
      )}
    </div>
  );
}
