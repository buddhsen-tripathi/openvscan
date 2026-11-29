/**
 * RPC contract of the engine Worker (`openvscan-engine`), exposed to the web
 * Worker through a service binding:
 *
 *   "services": [{ "binding": "ENGINE", "service": "openvscan-engine",
 *                  "entrypoint": "EngineApi" }]
 *
 * The web Worker owns run creation (it inserts the `run` row with status
 * `queued` and a policy snapshot), then hands the id to the engine, which
 * drives the durable ReviewWorkflow and owns every later write to the run.
 */
export interface EngineRpc {
  /** Start the review workflow for an already-inserted `queued` run. */
  startRun(runId: string): Promise<{ instanceId: string }>;
  /**
   * Stop a queued/running run (e.g. superseded by a new push, or cancelled
   * from the dashboard). Idempotent.
   */
  cancelRun(runId: string, reason?: string): Promise<void>;
  /**
   * Make sure the review image exists as a snapshot in the user's own
   * Daytona organization (creating or reactivating it), and report its state.
   * Saves the state on the user's `sandbox_account` row. `retry` replaces a
   * snapshot that failed.
   */
  prepareSandbox(userId: string, retry?: boolean): Promise<SandboxStatus>;
  /**
   * Start the repository's next queued memory extraction, if none is
   * running (see `requestExtraction` in `@openvscan/memory`). Each finished
   * extraction starts the next, so one call drains the queue.
   */
  runMemoryQueue(repositoryId: string): Promise<void>;
  /**
   * Replay the repository's stored reviews into memory (memory was just
   * turned on at settings `revision`). Idempotent per revision.
   */
  importMemory(repositoryId: string, revision: number): Promise<void>;
}

/** Where a user's own sandbox account stands, for the settings page. */
export interface SandboxStatus {
  state: SandboxState;
  /** Daytona's reason when the image couldn't be prepared. */
  error: string | null;
  /** Daytona refused the key itself (invalid, expired or missing a permission). */
  keyRejected: boolean;
}

/**
 * `preparing`: the image is being pulled into the user's Daytona
 * organization (a few minutes the first time and after an engine update).
 * `ready`: reviews can start right away. `failed`: see `error`.
 */
export const SANDBOX_STATES = ["preparing", "ready", "failed"] as const;
export type SandboxState = (typeof SANDBOX_STATES)[number];
