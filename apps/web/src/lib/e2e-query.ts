import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { StartE2eRunInputRaw, VerifyCaptureConfig, VerifyCaptureMode } from "@sdlc-ai/shared";
import { useApi } from "./api-context";
import { e2eRunLogsQueryKey, e2eRunQueryKey, projectE2eRunsQueryKey } from "./query-keys";

const ACTIVE_STATUSES = new Set(["QUEUED", "RUNNING"]);

export const E2E_RUNS_LIST_LIMIT = 50;
export const E2E_LOG_LINES_LIMIT = 500;

const CAPTURE_MODE_LABELS: Record<VerifyCaptureMode, string> = {
  "retain-on-failure": "On failure",
  on: "Always",
  off: "Off",
};

export function formatCaptureMode(mode: VerifyCaptureMode): string {
  return CAPTURE_MODE_LABELS[mode];
}

export function formatCaptureSummary(capture: VerifyCaptureConfig): string {
  const parts = [`Video: ${formatCaptureMode(capture.video)}`, `Trace: ${formatCaptureMode(capture.trace)}`];
  if (capture.htmlReport) {
    parts.push("HTML Report");
  }
  return parts.join(" · ");
}

export function useProjectE2eRuns(projectId: string) {
  const { client } = useApi();
  return useQuery({
    queryKey: projectE2eRunsQueryKey(projectId),
    queryFn: () => client.listProjectE2eRuns(projectId, E2E_RUNS_LIST_LIMIT),
    enabled: Boolean(projectId),
    refetchInterval: (query) => {
      const runs = query.state.data;
      if (runs?.some((r) => ACTIVE_STATUSES.has(r.status))) return 3_000;
      return false;
    },
  });
}

export function useE2eRun(runId: string) {
  const { client } = useApi();
  return useQuery({
    queryKey: e2eRunQueryKey(runId),
    queryFn: () => client.getE2eRun(runId),
    enabled: Boolean(runId),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status && ACTIVE_STATUSES.has(status) ? 2_500 : false;
    },
  });
}

export function useE2eRunLogs(runId: string, isActive: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: e2eRunLogsQueryKey(runId),
    queryFn: () => client.getE2eRunLogs(runId, E2E_LOG_LINES_LIMIT),
    enabled: Boolean(runId),
    refetchInterval: isActive ? 2_500 : false,
  });
}

export function useStartE2eRunMutation(projectId: string, slug?: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: StartE2eRunInputRaw) => client.startProjectE2eRun(projectId, input),
    onSuccess: (created) => {
      queryClient.setQueryData(e2eRunQueryKey(created.id), created);
      void queryClient.invalidateQueries({ queryKey: projectE2eRunsQueryKey(projectId) });
      if (slug && slug !== projectId) {
        void queryClient.invalidateQueries({ queryKey: projectE2eRunsQueryKey(slug) });
      }
    },
  });
}

export function useCancelE2eRunMutation(runId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.cancelE2eRun(runId),
    onSuccess: (updated) => {
      queryClient.setQueryData(e2eRunQueryKey(runId), updated);
      void queryClient.invalidateQueries({ queryKey: projectE2eRunsQueryKey(updated.projectId) });
    },
  });
}
