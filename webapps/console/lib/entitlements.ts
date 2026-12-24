import { useApi } from "./useApi";
import { useWorkspace } from "./context";

/** `true` entitled, `false` denied, `null` not determined. */
export type Entitlement = boolean | null;

export type WorkspaceEntitlementsResult = {
  loading: boolean;
  failed: boolean;
  retry: () => void;
  customDomains: Entitlement;
  identityStitching: Entitlement;
  functions: Entitlement;
  syncs: Entitlement;
  /** Missing means manual only. Zero allows any interval. */
  minimumSyncIntervalMinutes?: number;
  disabledBySettings: ("Functions" | "Syncs")[];
};

/**
 * EE access is independent of the browser's Firebase-backed billing UI.
 * Show upgrade messaging only for false, enable new gated actions only for
 * true, and offer loading/retry feedback for null. Existing configurations
 * remain editable. When billing is unreachable the server returns null for
 * the entitlements, never an upgrade-required verdict.
 */
export function useEntitlements(enabled = true): WorkspaceEntitlementsResult {
  const workspace = useWorkspace();
  const { data, isLoading, isFetching, isError, refetch } = useApi(`/api/${workspace.id}/entitlements`, { enabled });
  const retry = () => {
    void refetch();
  };
  // On reopening an editor or the catalog, wait for the new decision
  // before using a previous grant or showing a cached denial.
  if (!enabled || isLoading || isFetching || isError || !data) {
    return {
      loading: enabled && (isLoading || isFetching),
      failed: isError,
      retry,
      customDomains: null,
      identityStitching: null,
      functions: null,
      syncs: null,
      disabledBySettings: [],
    };
  }
  return {
    loading: isFetching,
    failed: false,
    retry,
    customDomains: data.customDomains ?? null,
    functions: data.functions ?? null,
    syncs: data.syncs ?? null,
    minimumSyncIntervalMinutes: data.minimumSyncIntervalMinutes,
    disabledBySettings: data.disabledBySettings ?? [],
    identityStitching: data.identityStitching ?? null,
  };
}
