import { useQuery } from '@tanstack/react-query';
import { apiJson } from '@/lib/api/client';
import type { EngineBackend } from '@/lib/api/types';
import {
  capabilitiesFor,
  installedManagedDefault,
  managedModelFor,
  type CapabilityEvidence,
} from './capabilities';

/** Reuse the host installer probe; never load a model to discover its capabilities. */
export function useDirectorCapabilities(engine: EngineBackend | null, model: string | null) {
  const needsEvidence = !!engine && model == null && managedModelFor(engine.id) !== null;
  const status = useQuery({
    queryKey: ['engine-install', engine?.id],
    queryFn: ({ signal }) =>
      apiJson<{ installed: boolean; managed: boolean; install_dir?: string | null }>(
        `/engines/sidecar/${encodeURIComponent(engine!.id)}/install/status`,
        { signal },
      ),
    enabled: needsEvidence && engine?.available === true,
    staleTime: 10_000,
    refetchInterval: 10_000,
    retry: false,
  });
  const evidence: CapabilityEvidence = {
    managedDefault:
      needsEvidence &&
      engine?.available === true &&
      status.isSuccess &&
      installedManagedDefault(engine.id, status.data),
  };
  return { caps: capabilitiesFor(engine, model, evidence), evidence };
}
