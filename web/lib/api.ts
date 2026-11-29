import { type CredentialKind, isActiveRun } from "@openvscan/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  deleteAccount,
  getAccount,
  revokeOtherSessions,
  revokeSession,
  unlinkGithubAccount,
  updateProfile,
} from "@/lib/account-server";
import {
  connectRepository,
  disconnectRepository,
  getGithubConnection,
  getRepository,
  listConnectableRepos,
  listRepositories,
  type RepositorySettingsInput,
  startManualRun,
  syncGithub,
  updateRepositorySettings,
} from "@/lib/github-server";
import {
  actOnMemoryFinding,
  actOnMemoryItem,
  addMemoryObservation,
  clearMemory,
  getMemory,
  getMemoryFindings,
  getMemoryItems,
  getMemoryRewind,
  getMemorySnapshot,
  getMemorySources,
  learnBacklog,
  learnFromPullRequest,
  setMemory,
  setMemoryAutoLearn,
} from "@/lib/memory-server";
import {
  deleteDaytonaKey,
  getSandboxSettings,
  retrySandbox,
  saveDaytonaKey,
} from "@/lib/sandbox-server";
import {
  cancelRun,
  deleteCredential,
  getOverview,
  getRun,
  listCredentials,
  listRuns,
  rerun,
  saveCredential,
} from "@/lib/server";
import {
  deleteSkill,
  getSkill,
  listSkills,
  previewSkillUrl,
  type SaveSkillInput,
  saveSkill,
} from "@/lib/skills-server";

export const queryKeys = {
  account: ["account"] as const,
  overview: ["overview"] as const,
  runs: ["runs"] as const,
  run: (id: string) => ["runs", id] as const,
  credentials: ["credentials"] as const,
  sandbox: ["sandbox"] as const,
  memory: (repositoryId: string) => ["memory", repositoryId] as const,
  memoryItems: (repositoryId: string) =>
    ["memory", repositoryId, "items"] as const,
  memoryFindings: (repositoryId: string) =>
    ["memory", repositoryId, "findings"] as const,
  memorySources: (repositoryId: string) =>
    ["memory", repositoryId, "sources"] as const,
  memorySnapshot: (repositoryId: string, asOf: string | null) =>
    ["memory", repositoryId, "snapshot", asOf] as const,
  memoryRewind: (repositoryId: string, from: string, to: string) =>
    ["memory", repositoryId, "rewind", from, to] as const,
  github: ["github"] as const,
  connectableRepos: ["github", "connectable"] as const,
  repositories: ["repositories"] as const,
  repository: (id: string) => ["repositories", id] as const,
  skills: ["skills"] as const,
  skill: (id: string) => ["skills", id] as const,
};

/* ------------------------------ Overview ------------------------------ */

export function useOverviewQuery() {
  return useQuery({
    queryKey: queryKeys.overview,
    queryFn: () => getOverview(),
    refetchInterval: (query) =>
      query.state.data?.recentRuns.some((r) => isActiveRun(r.status))
        ? 4000
        : 15_000,
  });
}

/* -------------------------------- Runs -------------------------------- */

export function useRunsQuery() {
  return useQuery({
    queryKey: queryKeys.runs,
    queryFn: () => listRuns(),
    // Webhooks start runs at any time; poll faster while one is in flight.
    refetchInterval: (query) =>
      query.state.data?.some((r) => isActiveRun(r.status)) ? 4000 : 15_000,
  });
}

export function useRunQuery(id: string) {
  return useQuery({
    queryKey: queryKeys.run(id),
    queryFn: () => getRun({ data: id }),
    enabled: Boolean(id),
    refetchInterval: (query) =>
      query.state.data && isActiveRun(query.state.data.status) ? 4000 : false,
  });
}

export function useRerunMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => rerun({ data: id }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.runs });
      queryClient.invalidateQueries({ queryKey: queryKeys.repositories });
      queryClient.invalidateQueries({ queryKey: queryKeys.overview });
      queryClient.invalidateQueries({ queryKey: queryKeys.sandbox });
    },
  });
}

export function useCancelRunMutation(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => cancelRun({ data: id }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.run(id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.runs });
      queryClient.invalidateQueries({ queryKey: queryKeys.sandbox });
    },
  });
}

/* ------------------------------ Credentials --------------------------- */

export function useCredentialsQuery() {
  return useQuery({
    queryKey: queryKeys.credentials,
    queryFn: () => listCredentials(),
  });
}

export function useSaveCredentialMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: { kind: CredentialKind; secret: string }) =>
      saveCredential({ data }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.credentials }),
  });
}

export function useDeleteCredentialMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deleteCredential({ data: id }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.credentials }),
  });
}

/* ------------------------- Own sandbox (Daytona) ---------------------- */

export function useSandboxQuery() {
  return useQuery({
    queryKey: queryKeys.sandbox,
    queryFn: () => getSandboxSettings(),
    // Each fetch moves a snapshot that's still being built along.
    refetchInterval: (q) =>
      q.state.data?.account?.snapshotState === "preparing" ? 10_000 : false,
  });
}

export function useSaveDaytonaKeyMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (apiKey: string) => saveDaytonaKey({ data: { apiKey } }),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.sandbox }),
  });
}

export function useRetrySandboxMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => retrySandbox(),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.sandbox }),
  });
}

export function useDeleteDaytonaKeyMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => deleteDaytonaKey(),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.sandbox }),
  });
}

/* -------------------------- Repository memory ------------------------- */

export function useMemoryQuery(repositoryId: string) {
  return useQuery({
    queryKey: queryKeys.memory(repositoryId),
    queryFn: () => getMemory({ data: repositoryId }),
    // Follow the import of past reviews after memory is turned on.
    refetchInterval: (q) => (q.state.data?.importing ? 4000 : false),
  });
}

export function useSetMemoryMutation(repositoryId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (d: { enabled: boolean; revision: number }) =>
      setMemory({ data: { repositoryId, ...d } }),
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.memory(repositoryId),
      }),
  });
}

export function useClearMemoryMutation(repositoryId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => clearMemory({ data: repositoryId }),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.memory(repositoryId),
      }),
  });
}

export function useMemoryItemsQuery(repositoryId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.memoryItems(repositoryId),
    queryFn: () => getMemoryItems({ data: repositoryId }),
    enabled,
  });
}

export function useMemoryFindingsQuery(repositoryId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.memoryFindings(repositoryId),
    queryFn: () => getMemoryFindings({ data: repositoryId }),
    enabled,
  });
}

/** `asOf`: a past date (ISO), or null for now. */
export function useMemorySnapshotQuery(
  repositoryId: string,
  asOf: string | null,
  enabled = true,
) {
  return useQuery({
    queryKey: queryKeys.memorySnapshot(repositoryId, asOf),
    queryFn: () =>
      getMemorySnapshot({ data: { repositoryId, asOf: asOf ?? undefined } }),
    enabled,
  });
}

export function useMemoryRewindQuery(
  repositoryId: string,
  range: { from: string; to: string } | null,
) {
  return useQuery({
    queryKey: queryKeys.memoryRewind(
      repositoryId,
      range?.from ?? "",
      range?.to ?? "",
    ),
    queryFn: () =>
      getMemoryRewind({
        data: {
          repositoryId,
          from: range?.from ?? "",
          to: range?.to ?? "",
        },
      }),
    enabled: Boolean(range),
    retry: false,
  });
}

export function useMemorySourcesQuery(repositoryId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.memorySources(repositoryId),
    queryFn: () => getMemorySources({ data: repositoryId }),
    enabled,
    // Follow extractions while one is queued or running.
    refetchInterval: (q) =>
      q.state.data?.pullRequests.some(
        (p) =>
          p.extraction?.status === "queued" ||
          p.extraction?.status === "running",
      )
        ? 5000
        : false,
  });
}

/** Everything under the repository's memory key: status, items, findings, sources. */
function useInvalidateMemory(repositoryId: string) {
  const queryClient = useQueryClient();
  return () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.memory(repositoryId) });
}

export function useMemoryItemMutation(repositoryId: string) {
  const invalidate = useInvalidateMemory(repositoryId);
  return useMutation({
    mutationFn: (
      d: Omit<Parameters<typeof actOnMemoryItem>[0]["data"], "repositoryId">,
    ) => actOnMemoryItem({ data: { repositoryId, ...d } }),
    onSettled: invalidate,
  });
}

export function useAddObservationMutation(repositoryId: string) {
  const invalidate = useInvalidateMemory(repositoryId);
  return useMutation({
    mutationFn: (
      d: Omit<
        Parameters<typeof addMemoryObservation>[0]["data"],
        "repositoryId"
      >,
    ) => addMemoryObservation({ data: { repositoryId, ...d } }),
    onSuccess: invalidate,
  });
}

export function useMemoryFindingMutation(repositoryId: string) {
  const invalidate = useInvalidateMemory(repositoryId);
  return useMutation({
    mutationFn: (
      d: Omit<Parameters<typeof actOnMemoryFinding>[0]["data"], "repositoryId">,
    ) => actOnMemoryFinding({ data: { repositoryId, ...d } }),
    onSettled: invalidate,
  });
}

export function useLearnMutation(repositoryId: string) {
  const invalidate = useInvalidateMemory(repositoryId);
  return useMutation({
    mutationFn: (pullRequestId: string) =>
      learnFromPullRequest({ data: { repositoryId, pullRequestId } }),
    onSettled: invalidate,
  });
}

export function useLearnBacklogMutation(repositoryId: string) {
  const invalidate = useInvalidateMemory(repositoryId);
  return useMutation({
    mutationFn: (limit: number) =>
      learnBacklog({ data: { repositoryId, limit } }),
    onSettled: invalidate,
  });
}

export function useAutoLearnMutation(repositoryId: string) {
  const invalidate = useInvalidateMemory(repositoryId);
  return useMutation({
    mutationFn: (d: { autoLearn: boolean; revision: number }) =>
      setMemoryAutoLearn({ data: { repositoryId, ...d } }),
    onSettled: invalidate,
  });
}

/* ---------------------------- Review skills --------------------------- */

export function useSkillsQuery() {
  return useQuery({
    queryKey: queryKeys.skills,
    queryFn: () => listSkills(),
  });
}

export function useSkillQuery(id: string | null) {
  return useQuery({
    queryKey: queryKeys.skill(id ?? ""),
    queryFn: () => getSkill({ data: id as string }),
    enabled: Boolean(id),
  });
}

export function usePreviewSkillUrlMutation() {
  return useMutation({
    mutationFn: (url: string) => previewSkillUrl({ data: url }),
  });
}

export function useSaveSkillMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: SaveSkillInput) => saveSkill({ data }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.skills }),
  });
}

export function useDeleteSkillMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deleteSkill({ data: id }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills });
      // Deleting a skill takes it off repositories.
      queryClient.invalidateQueries({ queryKey: queryKeys.repositories });
    },
  });
}

/* ------------------------------ Account ------------------------------ */

export function useAccountQuery() {
  return useQuery({
    queryKey: queryKeys.account,
    queryFn: () => getAccount(),
  });
}

/** Mutations that change the account refetch it on success. */
function useAccountMutation<TVars, TResult>(
  fn: (vars: TVars) => Promise<TResult>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.account }),
  });
}

export const useUpdateProfileMutation = () =>
  useAccountMutation((data: { name: string }) => updateProfile({ data }));

export const useUnlinkGithubMutation = () =>
  useAccountMutation((_?: undefined) => unlinkGithubAccount());

export const useRevokeSessionMutation = () =>
  useAccountMutation((id: string) => revokeSession({ data: id }));

export const useRevokeOtherSessionsMutation = () =>
  useAccountMutation((_?: undefined) => revokeOtherSessions());

export function useDeleteAccountMutation() {
  return useMutation({
    mutationFn: (confirmEmail: string) =>
      deleteAccount({ data: { confirmEmail } }),
  });
}

/* ------------------------------- GitHub ------------------------------- */

export function useGithubConnectionQuery() {
  return useQuery({
    queryKey: queryKeys.github,
    queryFn: () => getGithubConnection(),
  });
}

/** Reconcile with GitHub, then refresh everything that shows GitHub data. */
export function useSyncGithubMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => syncGithub(),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

export function useConnectableReposQuery(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.connectableRepos,
    queryFn: () => listConnectableRepos(),
    enabled,
  });
}

export function useRepositoriesQuery() {
  return useQuery({
    queryKey: queryKeys.repositories,
    queryFn: () => listRepositories(),
    refetchInterval: (query) =>
      query.state.data?.some((r) => r.runs[0] && isActiveRun(r.runs[0].status))
        ? 5000
        : 30_000,
  });
}

export function useRepositoryQuery(id: string) {
  return useQuery({
    queryKey: queryKeys.repository(id),
    queryFn: () => getRepository({ data: id }),
    enabled: Boolean(id),
    refetchInterval: (query) =>
      query.state.data?.runs.some((r) => isActiveRun(r.status)) ? 4000 : 15_000,
  });
}

export function useConnectRepositoryMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (githubRepoId: string) =>
      connectRepository({ data: githubRepoId }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.repositories });
      queryClient.invalidateQueries({ queryKey: queryKeys.connectableRepos });
    },
  });
}

export function useDisconnectRepositoryMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => disconnectRepository({ data: id }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.repositories });
      queryClient.invalidateQueries({ queryKey: queryKeys.connectableRepos });
    },
  });
}

export function useUpdateRepositorySettingsMutation(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: Omit<RepositorySettingsInput, "id">) =>
      updateRepositorySettings({ data: { id, ...data } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.repository(id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.repositories });
    },
  });
}

export function useStartManualRunMutation(repositoryId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (branch?: string) =>
      startManualRun({ data: { repositoryId, branch } }),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.repository(repositoryId),
      });
      queryClient.invalidateQueries({ queryKey: queryKeys.runs });
      queryClient.invalidateQueries({ queryKey: queryKeys.sandbox });
    },
  });
}
