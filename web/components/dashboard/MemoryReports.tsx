import {
  MEMORY_ITEM_TYPE_INFO,
  MEMORY_LIMITS,
  type MemoryItemType,
  SEVERITIES,
} from "@openvscan/core";
import { useState } from "react";
import { Pill, SeverityBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/Input";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { useMemoryRewindQuery, useMemorySnapshotQuery } from "@/lib/api";
import { Loading, Notice, Panel } from "./ui";

/**
 * Snapshot (what memory holds, now or at a past date) and Rewind (what
 * reviews saw over a period). Both are counted from memory's records, with
 * no model, and export as Markdown or JSON.
 */

type Snapshot = NonNullable<
  ReturnType<typeof useMemorySnapshotQuery>["data"]
>["snapshot"];

const errorText = (e: unknown, fallback: string) =>
  e instanceof Error && e.message ? e.message : fallback;

const DAY = 86_400_000;
const PREVIEW = 5;

/** YYYY-MM-DD in local time, for date inputs and file names. */
const dateInput = (d: Date) => {
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
};

/** Start (or end) of a local day given as YYYY-MM-DD. */
const dayBound = (value: string, end: boolean) =>
  new Date(`${value}T${end ? "23:59:59.999" : "00:00:00"}`);

const fileBase = (fullName: string) => fullName.replace(/[^\w.-]+/g, "-");

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function Exports({
  name,
  markdown,
  json,
}: {
  name: string;
  markdown?: string;
  json?: unknown;
}) {
  const ready = markdown !== undefined;
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={!ready}
        onClick={() =>
          markdown && download(`${name}.md`, markdown, "text/markdown")
        }
      >
        Markdown
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={!ready}
        onClick={() =>
          download(
            `${name}.json`,
            `${JSON.stringify(json, null, 2)}\n`,
            "application/json",
          )
        }
      >
        JSON
      </Button>
    </>
  );
}

const BASIS: Record<
  Snapshot["notes"]["convention"][number]["basis"],
  { label: string; tone: "success" | "muted" | "outline" }
> = {
  engine: { label: "OpenVScan", tone: "outline" },
  maintainer: { label: "Maintainer", tone: "success" },
  agent_confirmed: { label: "Confirmed", tone: "success" },
};

const SECTION_ORDER: MemoryItemType[] = [
  "convention",
  "architecture",
  "recurring_pattern",
  "remediation",
];

/* -------------------------------- Snapshot ------------------------------- */

export function MemorySnapshot({
  repositoryId,
  fullName,
}: {
  repositoryId: string;
  fullName: string;
}) {
  const today = dateInput(new Date());
  const [day, setDay] = useState("");
  const asOf = day && day < today ? dayBound(day, true).toISOString() : null;
  const { data, isLoading, error } = useMemorySnapshotQuery(repositoryId, asOf);
  const s = data?.snapshot;

  return (
    <Panel
      title="Snapshot"
      description="What memory holds about this repository: confirmed observations, where findings are open, what got fixed. Export it for your team or a coding agent. It is context, not policy."
      actions={
        <>
          <Input
            type="date"
            aria-label="As of"
            title="As of a past date (empty: now)"
            value={day}
            max={today}
            onChange={(e) => setDay(e.target.value)}
            className="h-8 w-[150px] text-[13px]"
          />
          <Exports
            name={`${fileBase(fullName)}-memory-${day || today}`}
            markdown={data?.markdown}
            json={s}
          />
        </>
      }
    >
      {error ? (
        <div className="px-5 py-4">
          <Notice tone="danger">
            {errorText(error, "Couldn't build the snapshot")}
          </Notice>
        </div>
      ) : isLoading || !s ? (
        <Loading className="py-8" />
      ) : (
        <div className="space-y-5 px-5 py-4 text-[13.5px]">
          {s.historical && (
            <p className="text-[13px] text-muted-foreground">
              As of {new Date(s.asOf).toLocaleDateString()}: later observations,
              edits, evidence and findings are left out. Observation statuses
              are today's.
            </p>
          )}
          {SECTION_ORDER.map((type) => {
            const notes = s.notes[type];
            const more = notes.length - PREVIEW + s.omitted[type];
            return (
              <section key={type}>
                <h3 className="eyebrow mb-1.5 text-[10.5px] text-muted-foreground">
                  {MEMORY_ITEM_TYPE_INFO[type].plural} ·{" "}
                  {notes.length + s.omitted[type]}
                </h3>
                {notes.length === 0 ? (
                  <p className="text-muted-foreground">None.</p>
                ) : (
                  <ul className="space-y-1">
                    {notes.slice(0, PREVIEW).map((n) => (
                      <li key={n.id} className="flex items-start gap-2">
                        <Pill
                          tone={BASIS[n.basis].tone}
                          className="mt-0.5 shrink-0"
                        >
                          {BASIS[n.basis].label}
                        </Pill>
                        <span className="min-w-0 break-words">
                          {n.statement}
                        </span>
                      </li>
                    ))}
                    {more > 0 && (
                      <li className="text-[13px] text-muted-foreground">
                        and {more} more in the export
                        {type === "remediation" && s.omitted[type] > 0
                          ? ` (the export lists the ${MEMORY_LIMITS.snapshotFixes} most recent)`
                          : ""}
                      </li>
                    )}
                  </ul>
                )}
              </section>
            );
          })}
          <section>
            <h3 className="eyebrow mb-1.5 text-[10.5px] text-muted-foreground">
              Open findings · {s.findings.open}
            </h3>
            {s.findings.areas.length === 0 ? (
              <p className="text-muted-foreground">None.</p>
            ) : (
              <ul className="space-y-1">
                {s.findings.areas.map((a) => (
                  <li key={a.component} className="flex items-center gap-2">
                    <SeverityBadge severity={a.highest} />
                    <code className="font-mono text-[12.5px]">
                      {a.component}
                    </code>
                    <span className="text-muted-foreground">{a.open} open</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-[13px] text-muted-foreground">
              Fixed so far: {s.findings.fixedVerified} verified by a merged pull
              request, {s.findings.fixedByMaintainer} marked fixed by a
              maintainer. {s.findings.recurring} came back after a fix.
            </p>
          </section>
          {s.needsReview.length > 0 && (
            <Notice tone="warning">
              {s.needsReview.length} observation
              {s.needsReview.length === 1 ? "" : "s"} need a look: something
              they cite changed since they were confirmed.
            </Notice>
          )}
        </div>
      )}
    </Panel>
  );
}

/* --------------------------------- Rewind -------------------------------- */

type Preset = "30" | "90" | "365" | "custom";

function presetRange(days: number) {
  const to = new Date();
  return {
    from: new Date(to.getTime() - days * DAY).toISOString(),
    to: to.toISOString(),
  };
}

function Stat({
  label,
  value,
  hint,
}: {
  label: string;
  value: number;
  hint: string;
}) {
  return (
    <div className="min-w-0">
      <div className="eyebrow text-[10.5px] text-muted-foreground">{label}</div>
      <div className="tabular mt-1 font-display text-[26px] leading-none text-foreground">
        {value}
      </div>
      <div className="mt-1 text-[12.5px] text-muted-foreground">{hint}</div>
    </div>
  );
}

export function MemoryRewind({
  repositoryId,
  fullName,
}: {
  repositoryId: string;
  fullName: string;
}) {
  const [preset, setPreset] = useState<Preset>("30");
  const [range, setRange] = useState(() => presetRange(30));
  const [custom, setCustom] = useState(() => ({
    from: dateInput(new Date(Date.now() - 30 * DAY)),
    to: dateInput(new Date()),
  }));
  const { data, isLoading, error } = useMemoryRewindQuery(repositoryId, range);
  const r = data?.rewind;

  const applyCustom = (c: { from: string; to: string }) => {
    setCustom(c);
    if (c.from && c.to) {
      setRange({
        from: dayBound(c.from, false).toISOString(),
        to: dayBound(c.to, true).toISOString(),
      });
    }
  };
  const choose = (p: Preset) => {
    setPreset(p);
    if (p === "custom") applyCustom(custom);
    else setRange(presetRange(Number(p)));
  };

  return (
    <Panel
      title="Rewind"
      description="What reviews saw over a period, counted from memory's records: pull requests reviewed, new findings, fixes and what came back. Nothing is broken down by person."
      actions={
        <Exports
          name={`${fileBase(fullName)}-rewind-${range.from.slice(0, 10)}-${range.to.slice(0, 10)}`}
          markdown={data?.markdown}
          json={r}
        />
      }
    >
      <div className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3">
        <SegmentedControl<Preset>
          label="Period"
          value={preset}
          onChange={choose}
          options={[
            { value: "30", label: "30 days" },
            { value: "90", label: "90 days" },
            { value: "365", label: "A year" },
            { value: "custom", label: "Custom" },
          ]}
          className="w-full max-w-[380px]"
        />
        {preset === "custom" && (
          <span className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Input
              type="date"
              aria-label="From"
              value={custom.from}
              max={custom.to}
              onChange={(e) => applyCustom({ ...custom, from: e.target.value })}
              className="h-8 w-[150px] text-[13px]"
            />
            to
            <Input
              type="date"
              aria-label="To"
              value={custom.to}
              min={custom.from}
              max={dateInput(new Date())}
              onChange={(e) => applyCustom({ ...custom, to: e.target.value })}
              className="h-8 w-[150px] text-[13px]"
            />
          </span>
        )}
      </div>
      {error ? (
        <div className="px-5 py-4">
          <Notice tone="danger">
            {errorText(error, "Couldn't build the rewind")}
          </Notice>
        </div>
      ) : isLoading || !r ? (
        <Loading className="py-8" />
      ) : (
        <div className="space-y-5 px-5 py-4 text-[13.5px]">
          <div className="grid grid-cols-2 gap-5 lg:grid-cols-4">
            <Stat
              label="Pull requests reviewed"
              value={r.reviews.pullRequests}
              hint={`${r.reviews.runs} completed run${r.reviews.runs === 1 ? "" : "s"}`}
            />
            <Stat
              label="New findings"
              value={r.findings.new}
              hint={`Distinct; ${r.findings.stillOpen} still open`}
            />
            <Stat
              label="Fixed"
              value={r.fixes.verified + r.fixes.byMaintainer}
              hint={`${r.fixes.verified} verified by a merge, ${r.fixes.byMaintainer} marked by a maintainer`}
            />
            <Stat
              label="Came back"
              value={r.recurring}
              hint="Reported again after a fix"
            />
          </div>
          {r.findings.new > 0 && (
            <p>
              <span className="text-muted-foreground">By severity: </span>
              {SEVERITIES.filter((s) => r.findings.bySeverity[s])
                .map((s) => `${r.findings.bySeverity[s]} ${s}`)
                .join(", ")}
              .{" "}
              <span className="text-muted-foreground">
                {r.findings.introducedByPr} sat on lines a pull request changed.
              </span>
            </p>
          )}
          <p>
            <span className="text-muted-foreground">Verdicts: </span>a
            maintainer marked {r.verdicts.maintainerFalsePositive} as false
            positives and confirmed {r.verdicts.maintainerConfirmed}. The AI
            dismissed {r.verdicts.aiDismissedOnly} that no maintainer has ruled
            on.
          </p>
          {r.findings.areas.length > 0 && (
            <section>
              <h3 className="eyebrow mb-1.5 text-[10.5px] text-muted-foreground">
                Where new findings landed
              </h3>
              <ul className="space-y-1">
                {r.findings.areas.map((a) => (
                  <li key={a.component} className="flex items-center gap-2">
                    <SeverityBadge severity={a.highest} />
                    <code className="font-mono text-[12.5px]">
                      {a.component}
                    </code>
                    <span className="text-muted-foreground">
                      {a.findings} new
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {r.patterns.length > 0 && (
            <section>
              <h3 className="eyebrow mb-1.5 text-[10.5px] text-muted-foreground">
                Worth preventing
              </h3>
              <ul className="list-disc space-y-1 pl-5">
                {r.patterns.map((p) => (
                  <li key={p.id}>{p.statement}</li>
                ))}
              </ul>
            </section>
          )}
          <ul className="space-y-1 text-[13px] text-muted-foreground">
            {r.caveats.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}
