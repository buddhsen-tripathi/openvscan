import {
  MEMORY_ITEM_TYPE_INFO,
  MEMORY_LIMITS,
  type MemoryItemAction,
  type MemoryItemStatus,
} from "@openvscan/core";
import { useState } from "react";
import { GitPullRequest, Plus, Spinner } from "@/components/icons";
import { Pill } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import {
  useAddObservationMutation,
  useAutoLearnMutation,
  useLearnBacklogMutation,
  useLearnMutation,
  useMemoryItemMutation,
  useMemoryItemsQuery,
  useMemorySourcesQuery,
} from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  EmptyState,
  Loading,
  Notice,
  Panel,
  SettingRow,
  Switch,
  TabBar,
} from "./ui";

type Item = NonNullable<ReturnType<typeof useMemoryItemsQuery>["data"]>[number];
type Filter = "candidate" | "verified" | "stale" | "archived";

const FILTERS: { key: Filter; label: string; matches: MemoryItemStatus[] }[] = [
  { key: "verified", label: "In use", matches: ["verified"] },
  { key: "candidate", label: "To review", matches: ["candidate"] },
  { key: "stale", label: "Needs a look", matches: ["stale"] },
  { key: "archived", label: "Archived", matches: ["archived", "rejected"] },
];

const EMPTY: Record<Filter, string> = {
  verified:
    "Nothing in use yet. Fixes and recurring patterns appear here as reviews are recorded; add conventions yourself or learn them from a merged pull request.",
  candidate:
    "Nothing to review. Proposals from a merged pull request wait here until you confirm them.",
  stale:
    "Nothing needs a look. An entry lands here when a merge removes a file it cites, or a year after it was last confirmed.",
  archived: "Nothing archived.",
};

const ACTION_LABEL: Record<MemoryItemAction, string> = {
  confirm: "Confirm",
  revalidate: "Still true",
  correct: "Edit",
  reject: "Reject",
  archive: "Archive",
  restore: "Restore",
  delete: "Delete",
};

const errorText = (e: unknown, fallback: string) =>
  e instanceof Error && e.message ? e.message : fallback;

const splitPaths = (s: string) =>
  s
    .split(/[\n,]/)
    .map((p) => p.trim())
    .filter(Boolean);

const prUrl = (fullName: string, n: number) =>
  `https://github.com/${fullName}/pull/${n}`;

function producerText(item: Item): string {
  if (item.producer === "engine") return "Noted by OpenVScan";
  if (item.producer === "maintainer")
    return item.version > 1
      ? "Edited by a maintainer"
      : "Written by a maintainer";
  const pr = item.evidence.find((e) => e.kind === "pull_request")?.prNumber;
  return `Proposed by the agent${pr ? ` from #${pr}` : ""}`;
}

/* ------------------------------ Observations ----------------------------- */

export function MemoryObservations({
  repositoryId,
  fullName,
}: {
  repositoryId: string;
  fullName: string;
}) {
  const { data, isLoading } = useMemoryItemsQuery(repositoryId);
  const [filter, setFilter] = useState<Filter>("verified");
  const [adding, setAdding] = useState(false);

  const items = data ?? [];
  const count = (f: (typeof FILTERS)[number]) =>
    items.filter((i) => f.matches.includes(i.status)).length;
  const active = FILTERS.find((f) => f.key === filter) ?? FILTERS[0];
  const shown = items.filter((i) => active.matches.includes(i.status));

  return (
    <Panel
      title="Observations"
      description={`Notes the AI reviewer gets when they concern a change: up to ${MEMORY_LIMITS.reviewNotes} per review. Only entries in use are ever given.`}
      actions={
        !adding && (
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            <Plus />
            Add
          </Button>
        )
      }
    >
      {adding && (
        <AddObservation
          repositoryId={repositoryId}
          onDone={() => {
            setAdding(false);
            setFilter("verified");
          }}
        />
      )}
      <TabBar
        label="Observations"
        className="border-b border-border px-5 pt-3"
        value={filter}
        onChange={setFilter}
        tabs={FILTERS.map((f) => {
          const n = count(f);
          return {
            key: f.key,
            label: (
              <>
                {f.label}
                {n > 0 && (
                  <Pill
                    tone={
                      f.key === "candidate" || f.key === "stale"
                        ? "warning"
                        : "muted"
                    }
                  >
                    {n}
                  </Pill>
                )}
              </>
            ),
          };
        })}
      />
      {isLoading ? (
        <Loading className="py-10" />
      ) : shown.length === 0 ? (
        <p className="px-5 py-6 text-[13.5px] text-muted-foreground">
          {EMPTY[filter]}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {shown.map((item) => (
            <ItemRow
              key={item.id}
              item={item}
              repositoryId={repositoryId}
              fullName={fullName}
            />
          ))}
        </ul>
      )}
    </Panel>
  );
}

function ItemRow({
  item,
  repositoryId,
  fullName,
}: {
  item: Item;
  repositoryId: string;
  fullName: string;
}) {
  const act = useMemoryItemMutation(repositoryId);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const run = (action: MemoryItemAction, correction?: ItemTextValue) =>
    act.mutate(
      {
        itemId: item.id,
        action,
        expectedVersion: item.version,
        expectedStatus: item.status,
        correction,
      },
      { onSuccess: () => setEditing(false) },
    );

  const supports = item.evidence.filter((e) => e.relation === "supports");
  const contradicts = item.evidence.filter((e) => e.relation === "contradicts");
  const prs = [
    ...new Set(
      supports
        .filter((e) => e.kind === "pull_request" && e.prNumber)
        .map((e) => e.prNumber as number),
    ),
  ];
  const files = supports.filter((e) => e.kind === "file" && e.path);

  return (
    <li className="px-5 py-4">
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted-foreground">
        <Pill tone={item.type === "recurring_pattern" ? "warning" : "muted"}>
          {MEMORY_ITEM_TYPE_INFO[item.type].label}
        </Pill>
        <span>{producerText(item)}</span>
        {item.status === "rejected" && <Pill tone="danger">rejected</Pill>}
        {item.status === "candidate" && item.confidence === "likely" && (
          <span>· not yet confirmed</span>
        )}
      </div>

      {editing ? (
        <ItemTextForm
          initial={{
            statement: item.statement,
            rationale: item.rationale ?? "",
            scopePaths: item.scopePaths,
          }}
          submitLabel="Save as a new version"
          pending={act.isPending}
          onCancel={() => setEditing(false)}
          onSubmit={(v) => run("correct", v)}
        />
      ) : (
        <>
          <p className="mt-2 text-[14px] leading-relaxed text-foreground">
            {item.statement}
          </p>
          {item.rationale && (
            <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
              {item.rationale}
            </p>
          )}
        </>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted-foreground">
        <span>
          Applies to{" "}
          {item.scopePaths.length ? (
            item.scopePaths.map((p) => (
              <code
                key={p}
                className="mr-1 font-mono text-[11.5px] text-foreground"
              >
                {p}
              </code>
            ))
          ) : (
            <span className="text-foreground">the whole repository</span>
          )}
        </span>
        {prs.length > 0 && (
          <span>
            From{" "}
            {prs.map((n, i) => (
              <span key={n}>
                {i > 0 && ", "}
                <a
                  href={prUrl(fullName, n)}
                  target="_blank"
                  rel="noreferrer"
                  className="text-foreground underline-offset-2 hover:underline"
                >
                  #{n}
                </a>
              </span>
            ))}
          </span>
        )}
        {files.slice(0, 3).map((e) => (
          <code
            key={`${e.path}:${e.startLine}`}
            className="font-mono text-[11.5px]"
          >
            {e.path}
            {e.startLine
              ? `:${e.startLine}${e.endLine && e.endLine !== e.startLine ? `-${e.endLine}` : ""}`
              : ""}
          </code>
        ))}
      </div>

      {(item.status === "stale" || item.status === "candidate") &&
        contradicts.length > 0 && (
          <Notice tone="warning" className="mt-3">
            {contradicts
              .map((e) =>
                e.note?.includes(`#${e.prNumber}`)
                  ? e.note
                  : `${e.note ?? "Changed"} in #${e.prNumber}`,
              )
              .join(". ")}
            .{" "}
            {item.status === "candidate"
              ? "Check it before confirming it, or reject it."
              : "Check it still holds, then mark it still true, edit or archive it."}
          </Notice>
        )}

      {!editing && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {deleting ? (
            <>
              <span className="mr-1 text-[13px] text-muted-foreground">
                Delete for good? Rejecting instead stops it being proposed
                again.
              </span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDeleting(false)}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={act.isPending}
                onClick={() => run("delete")}
              >
                Delete
              </Button>
            </>
          ) : (
            item.actions.map((a) => (
              <Button
                key={a}
                size="sm"
                variant={
                  a === "confirm" || a === "revalidate" ? "outline" : "ghost"
                }
                disabled={act.isPending}
                onClick={() =>
                  a === "correct"
                    ? setEditing(true)
                    : a === "delete"
                      ? setDeleting(true)
                      : run(a)
                }
              >
                {ACTION_LABEL[a]}
              </Button>
            ))
          )}
          {act.isPending && (
            <Spinner className="size-3.5 animate-spin text-muted-foreground" />
          )}
        </div>
      )}
      {act.error && (
        <Notice tone="danger" className="mt-3">
          {errorText(act.error, "Failed to update")}
        </Notice>
      )}
    </li>
  );
}

/* --------------------------------- Forms --------------------------------- */

type ItemTextValue = {
  statement: string;
  rationale: string;
  scopePaths: string[];
};

function ItemTextForm({
  initial,
  submitLabel,
  pending,
  onCancel,
  onSubmit,
  children,
}: {
  initial: ItemTextValue;
  submitLabel: string;
  pending: boolean;
  onCancel: () => void;
  onSubmit: (v: ItemTextValue) => void;
  children?: React.ReactNode;
}) {
  const [statement, setStatement] = useState(initial.statement);
  const [rationale, setRationale] = useState(initial.rationale);
  const [scope, setScope] = useState(initial.scopePaths.join(", "));
  const tooLong = statement.length > MEMORY_LIMITS.statement;

  return (
    <form
      className="mt-3 space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({ statement, rationale, scopePaths: splitPaths(scope) });
      }}
    >
      {children}
      <Field
        label="Observation"
        htmlFor="memory-statement"
        aside={
          <span
            className={cn(
              "text-[12px]",
              tooLong ? "text-status-failed" : "text-muted-foreground",
            )}
          >
            {statement.length}/{MEMORY_LIMITS.statement}
          </span>
        }
      >
        <Textarea
          id="memory-statement"
          rows={2}
          value={statement}
          onChange={(e) => setStatement(e.target.value)}
          placeholder="Every query in src/api is scoped by tenant through withTenant()."
        />
      </Field>
      <Field label="Why (optional)" htmlFor="memory-rationale">
        <Textarea
          id="memory-rationale"
          rows={2}
          value={rationale}
          onChange={(e) => setRationale(e.target.value)}
        />
      </Field>
      <Field label="Applies to (optional)" htmlFor="memory-scope">
        <Input
          id="memory-scope"
          value={scope}
          onChange={(e) => setScope(e.target.value)}
          placeholder="src/api/**, src/db/tenant.ts (empty = the whole repository)"
          className="font-mono text-[13px]"
        />
      </Field>
      <div className="flex justify-end gap-1.5">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={pending || !statement.trim() || tooLong}
        >
          {pending && <Spinner className="animate-spin" />}
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

function AddObservation({
  repositoryId,
  onDone,
}: {
  repositoryId: string;
  onDone: () => void;
}) {
  const add = useAddObservationMutation(repositoryId);
  const [type, setType] = useState<"convention" | "architecture">("convention");
  return (
    <div className="border-b border-border bg-muted/40 px-5 pb-4">
      <ItemTextForm
        initial={{ statement: "", rationale: "", scopePaths: [] }}
        submitLabel="Add"
        pending={add.isPending}
        onCancel={onDone}
        onSubmit={(v) => add.mutate({ type, ...v }, { onSuccess: onDone })}
      >
        <Field label="Kind" htmlFor="memory-type">
          <Select
            id="memory-type"
            value={type}
            onChange={setType}
            options={[
              {
                value: "convention",
                label: "Convention: how this codebase does something",
              },
              {
                value: "architecture",
                label: "Architecture: how parts fit together",
              },
            ]}
          />
        </Field>
      </ItemTextForm>
      {add.error && (
        <Notice tone="danger" className="mt-3">
          {errorText(add.error, "Failed to add")}
        </Notice>
      )}
    </div>
  );
}

/* ------------------------------- Extraction ------------------------------ */

export function MemoryLearn({
  repositoryId,
  fullName,
  autoLearn,
  revision,
}: {
  repositoryId: string;
  fullName: string;
  autoLearn: boolean;
  revision: number;
}) {
  const { data, isLoading } = useMemorySourcesQuery(repositoryId);
  const learn = useLearnMutation(repositoryId);
  const backlog = useLearnBacklogMutation(repositoryId);
  const auto = useAutoLearnMutation(repositoryId);
  const pending =
    data?.pullRequests.filter(
      (p) =>
        p.reviewed &&
        (!p.extraction ||
          (p.extraction.status === "failed" &&
            p.extraction.attempt < MEMORY_LIMITS.extractionAttempts)),
    ).length ?? 0;
  const ready = Boolean(data?.agent && data.hasCredential);

  return (
    <Panel
      title="Learn from merged pull requests"
      description={`The repository's agent${data?.agentLabel ? ` (${data.agentLabel})` : ""} reads a merged pull request's diff, using your credential, and proposes up to ${MEMORY_LIMITS.candidatesPerExtraction} conventions or architecture notes. They wait under To review until you confirm them. One pull request is read at a time.`}
      actions={
        ready &&
        pending > 0 && (
          <Button
            size="sm"
            variant="outline"
            disabled={backlog.isPending}
            onClick={() => backlog.mutate(pending)}
          >
            {backlog.isPending && <Spinner className="animate-spin" />}
            Learn from the last {pending}
          </Button>
        )
      }
    >
      {ready && (
        <SettingRow
          title="Learn from every merged pull request"
          description="Reads each pull request as it merges, with your credential. Proposals still wait for you."
        >
          <span className="inline-flex items-center gap-2">
            {auto.isPending && (
              <Spinner className="size-3.5 animate-spin text-muted-foreground" />
            )}
            <Switch
              checked={autoLearn}
              onChange={(v) => auto.mutate({ autoLearn: v, revision })}
              label="Learn from every merged pull request"
            />
          </span>
        </SettingRow>
      )}
      {(auto.error || backlog.error) && (
        <div className="px-5 pb-4">
          <Notice tone="danger">
            {errorText(auto.error ?? backlog.error, "Failed to update")}
          </Notice>
        </div>
      )}
      {isLoading || !data ? (
        <Loading className="py-8" />
      ) : !data.agent ? (
        <div className="p-5">
          <Notice>
            Choose an AI agent for this repository in Settings first.
          </Notice>
        </div>
      ) : !data.hasCredential ? (
        <div className="p-5">
          <Notice>
            Add a {data.agentLabel} credential in Settings → AI agents first.
          </Notice>
        </div>
      ) : data.pullRequests.length === 0 ? (
        <EmptyState icon={GitPullRequest} title="No merged pull requests yet">
          Pull requests reviewed by OpenVScan show up here once they merge.
        </EmptyState>
      ) : (
        <ul className="divide-y divide-border">
          {data.pullRequests.map((pr) => {
            const x = pr.extraction;
            const busy = x?.status === "queued" || x?.status === "running";
            const starting = learn.isPending && learn.variables === pr.id;
            return (
              <li
                key={pr.id}
                className="flex flex-wrap items-center justify-between gap-3 px-5 py-3"
              >
                <div className="min-w-0">
                  <a
                    href={prUrl(fullName, pr.number)}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[13.5px] text-foreground underline-offset-2 hover:underline"
                  >
                    <span className="font-mono text-muted-foreground">
                      #{pr.number}
                    </span>{" "}
                    {pr.title}
                  </a>
                  {x?.status === "failed" && x.error && (
                    <p className="mt-0.5 text-[12.5px] text-status-failed">
                      {x.error}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2 text-[12.5px] text-muted-foreground">
                  {!pr.reviewed ? (
                    <span>No review of the merged commit</span>
                  ) : x?.status === "queued" ? (
                    <span>Waiting…</span>
                  ) : busy || starting ? (
                    <span className="inline-flex items-center gap-1.5">
                      <Spinner className="size-3.5 animate-spin" />
                      Reading the diff…
                    </span>
                  ) : x?.status === "completed" ? (
                    <span
                      title={
                        x.rejected?.length
                          ? `Dropped: ${x.rejected.join("; ")}`
                          : undefined
                      }
                    >
                      {x.candidates
                        ? `${x.candidates} proposed`
                        : "Nothing lasting found"}
                      {x.rejected?.length
                        ? `, ${x.rejected.length} dropped`
                        : ""}
                    </span>
                  ) : x?.status === "failed" &&
                    x.attempt >= MEMORY_LIMITS.extractionAttempts ? (
                    <span>Couldn't be read</span>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={learn.isPending}
                      onClick={() => learn.mutate(pr.id)}
                    >
                      {x?.status === "failed" ? "Retry" : "Learn"}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {learn.error && (
        <div className="px-5 pb-4">
          <Notice tone="danger">
            {errorText(learn.error, "Couldn't start")}
          </Notice>
        </div>
      )}
    </Panel>
  );
}
