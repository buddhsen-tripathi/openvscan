import { type FormEvent, useState } from "react";
import Link from "@/components/AppLink";
import { timeAgo } from "@/components/dashboard/RunList";
import {
  ArrowRight,
  ExternalLink,
  Key,
  Refresh,
  Spinner,
  Trash,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/Input";
import {
  useDeleteDaytonaKeyMutation,
  useRetrySandboxMutation,
  useSandboxQuery,
  useSaveDaytonaKeyMutation,
} from "@/lib/api";
import { cn } from "@/lib/utils";
import { Loading, Notice, Panel } from "./ui";

type Settings = NonNullable<ReturnType<typeof useSandboxQuery>["data"]>;
type Allowance = Settings["allowance"];

const DAYTONA_KEYS_URL = "https://app.daytona.io/dashboard/keys";

const errorText = (e: unknown, fallback: string) =>
  e instanceof Error && e.message ? e.message : fallback;

function formatWhen(d: Date | string) {
  return new Date(d).toLocaleString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "3 of 5 used" with a bar, for the hosted service's weekly limit. */
function UsageMeter({ allowance }: { allowance: Allowance }) {
  const limit = allowance.limit ?? 0;
  const used = Math.min(allowance.used, limit);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[13px]">
        <span className="text-foreground">
          <span className="font-semibold tabular-nums">
            {used} of {limit}
          </span>{" "}
          free reviews used in the last 7 days
        </span>
        {allowance.nextAt && allowance.limitReached && (
          <span className="text-muted-foreground">
            Next one frees up {formatWhen(allowance.nextAt)}
          </span>
        )}
      </div>
      <div className="flex gap-1">
        {Array.from({ length: limit }, (_, i) => (
          <span
            key={i}
            className={cn(
              "h-1.5 flex-1 rounded-full",
              i < used
                ? allowance.limitReached
                  ? "bg-destructive"
                  : "bg-accent-brand"
                : "bg-muted",
            )}
          />
        ))}
      </div>
    </div>
  );
}

function StateLabel({ state }: { state: string }) {
  const [label, dot, text] =
    state === "ready"
      ? ["Ready", "bg-status-completed", "text-status-completed"]
      : state === "preparing"
        ? ["Preparing", "bg-status-running", "text-status-running"]
        : ["Failed", "bg-destructive", "text-destructive"];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 text-[12px] font-medium",
        text,
      )}
    >
      <span className={cn("size-1.5 rounded-full", dot)} />
      {label}
    </span>
  );
}

function KeyForm({
  onDone,
  disabled,
  canCancel,
}: {
  onDone: () => void;
  disabled: boolean;
  canCancel: boolean;
}) {
  const [apiKey, setApiKey] = useState("");
  const save = useSaveDaytonaKeyMutation();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await save.mutateAsync(apiKey);
      setApiKey("");
      onDone();
    } catch {
      /* surfaced below */
    }
  };

  return (
    <form
      onSubmit={submit}
      className="space-y-4 border-t border-border px-5 py-4"
    >
      <div className="space-y-1.5">
        <Label htmlFor="daytona-key">Daytona API key</Label>
        <Input
          id="daytona-key"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="dtn_…"
          disabled={disabled}
          className="font-mono text-[13px]"
        />
        <p className="text-[12.5px] leading-relaxed text-muted-foreground">
          Create one in{" "}
          <a
            href={DAYTONA_KEYS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-0.5 text-foreground underline-offset-2 hover:underline"
          >
            Daytona's dashboard <ExternalLink size={11} />
          </a>{" "}
          with the <Code>write:snapshots</Code>, <Code>write:sandboxes</Code>{" "}
          and <Code>delete:sandboxes</Code> permissions.
        </p>
      </div>
      {save.error && (
        <Notice tone="danger">{errorText(save.error, "Failed to save")}</Notice>
      )}
      <div className="flex gap-2">
        <Button
          type="submit"
          disabled={disabled || save.isPending || !apiKey.trim()}
        >
          {save.isPending && <Spinner className="animate-spin" />}
          {save.isPending ? "Checking the key…" : "Save key"}
        </Button>
        {canCancel && (
          <Button type="button" variant="ghost" onClick={onDone}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

function Code({ children }: { children: string }) {
  return (
    <code className="rounded-[4px] bg-muted px-1 font-mono text-[12px] text-foreground">
      {children}
    </code>
  );
}

export function SandboxAccount() {
  const { data, isLoading } = useSandboxQuery();
  const [replacing, setReplacing] = useState(false);
  const retry = useRetrySandboxMutation();
  const remove = useDeleteDaytonaKeyMutation();

  if (isLoading || !data) return <Loading className="py-10" />;
  const { account, allowance } = data;
  const editing = !account || replacing;

  return (
    <div className="space-y-4">
      {!data.encryptionConfigured && (
        <Notice tone="warning">
          This deployment has no{" "}
          <code className="font-mono">CREDENTIALS_KEY</code> set, so keys can't
          be saved yet. Ask the operator to configure it.
        </Notice>
      )}

      {allowance.limit !== null && !allowance.ownSandbox && (
        <Panel>
          <div className="px-5 py-4">
            <UsageMeter allowance={allowance} />
          </div>
        </Panel>
      )}

      <Panel>
        <div className="flex items-start gap-4 px-5 py-4">
          <span className="grid size-10 shrink-0 place-items-center rounded-[8px] border border-transparent bg-background shadow-edge">
            <img
              src="/logos/daytona.png"
              alt=""
              width={20}
              height={20}
              className="size-5 dark:invert"
            />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[15px] font-semibold text-foreground">
                Daytona
              </span>
              {account && <StateLabel state={account.snapshotState} />}
            </div>
            <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
              Checkout and scanners run in your own Daytona organization, with
              no weekly limit. The AI step still runs in OpenVScan's sandbox,
              with your agent credential.
            </p>
          </div>
        </div>

        {account && !editing && (
          <>
            {account.snapshotState === "preparing" && (
              <div className="flex items-start gap-2.5 border-t border-border px-5 py-3 text-[13px] leading-relaxed text-muted-foreground">
                <Spinner className="mt-0.5 size-3.5 shrink-0 animate-spin" />
                <span>
                  Copying the review image into your Daytona organization. This
                  takes a few minutes the first time; reviews started now wait
                  for it.
                </span>
              </div>
            )}
            {account.snapshotState === "failed" && (
              <div className="space-y-3 border-t border-border px-5 py-3">
                <Notice tone="danger">
                  {account.snapshotError ??
                    "The review image couldn't be set up in your Daytona organization."}{" "}
                  Until this is fixed, reviews use the hosted sandboxes and
                  count toward the weekly limit.
                </Notice>
                {retry.error && (
                  <Notice tone="danger">
                    {errorText(retry.error, "Failed to retry")}
                  </Notice>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={retry.isPending}
                  onClick={() => retry.mutate()}
                >
                  {retry.isPending ? (
                    <Spinner className="animate-spin" />
                  ) : (
                    <Refresh />
                  )}
                  Try again
                </Button>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted/40 px-5 py-3">
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                <span className="inline-flex items-center gap-1.5 text-foreground">
                  <Key size={14} className="text-muted-foreground" />
                  API key
                </span>
                <span className="font-mono text-[12px] text-muted-foreground">
                  {account.hint}
                </span>
                <span className="text-[12px] text-muted-foreground">
                  {account.lastUsedAt
                    ? `Used ${timeAgo(account.lastUsedAt)}`
                    : "Not used yet"}
                </span>
              </div>
              <div className="flex gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setReplacing(true)}
                >
                  Replace
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="Remove Daytona key"
                  className="text-destructive hover:bg-destructive/[0.07] hover:text-destructive"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate()}
                >
                  <Trash />
                </Button>
              </div>
            </div>
          </>
        )}

        {editing && (
          <KeyForm
            disabled={!data.encryptionConfigured}
            canCancel={Boolean(account)}
            onDone={() => setReplacing(false)}
          />
        )}
      </Panel>

      <div className="rounded-[10px] border border-dashed border-border px-4 py-3.5 text-[13px] leading-relaxed text-muted-foreground">
        The key is encrypted at rest (AES-256-GCM) and only used to create the
        review image and the per-run sandboxes in your organization, which are
        deleted when the run ends. On Daytona's Tier 1 and 2, sandboxes can only
        reach an allowlist of hosts that leaves out <Code>api.osv.dev</Code>, so
        OSV-Scanner reports an error there. You can also{" "}
        <Link
          href="/docs/self-hosting"
          className="text-foreground underline-offset-2 hover:underline"
        >
          self-host OpenVScan
        </Link>{" "}
        on your own Cloudflare account, with no limit.
      </div>
    </div>
  );
}

/** A slim line on the overview while the weekly limit applies. */
export function ReviewAllowanceNotice() {
  const { data } = useSandboxQuery();
  if (!data || data.allowance.limit === null || data.allowance.ownSandbox) {
    return null;
  }
  return (
    <Panel>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-5 py-4">
        <div className="min-w-[240px] flex-1">
          <UsageMeter allowance={data.allowance} />
        </div>
        <Link
          href="/dashboard/settings#sandbox"
          className="inline-flex items-center gap-1 text-[13px] text-muted-foreground transition-colors hover:text-foreground"
        >
          Unlimited with your own Daytona key <ArrowRight size={13} />
        </Link>
      </div>
    </Panel>
  );
}
