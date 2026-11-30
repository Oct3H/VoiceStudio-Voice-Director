import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiJson } from '@/lib/api/client';
import type { EngineBackend } from '@/lib/api/types';
import { useDirectorCapabilities } from './use-director-capabilities';

vi.mock('@/lib/api/client', () => ({ apiJson: vi.fn() }));
const api = vi.mocked(apiJson);
const cosy: EngineBackend = {
  id: 'cosyvoice',
  display_name: 'CosyVoice',
  available: true,
  reason: null,
  instruct_vocabulary: 'freeform',
};
const index: EngineBackend = {
  id: 'indextts2',
  display_name: 'IndexTTS',
  available: true,
  reason: null,
  supports_emotion: true,
};
let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.mockReset();
});
afterEach(() => {
  cleanup();
  client.clear();
});

describe('director managed-model evidence', () => {
  it.each([cosy, index])(
    'enables only the supported controls for managed $id defaults',
    async (engine) => {
      api.mockResolvedValue({
        installed: true,
        managed: true,
        install_dir: '/models/indextts2/index-tts-2.5',
      });
      const { result } = renderHook(() => useDirectorCapabilities(engine, null), { wrapper });
      expect(result.current.caps.status).toBe('unverified');
      await waitFor(() => expect(result.current.caps.detail).toBe('managed_default'));
      expect(result.current.caps).toMatchObject({
        instruction: engine.id === 'cosyvoice',
        emotion: engine.id === 'indextts2',
        speed: false,
        status: 'limited',
      });
      expect(api).toHaveBeenCalledWith(`/engines/sidecar/${engine.id}/install/status`, {
        signal: expect.any(AbortSignal),
      });
    },
  );

  it.each([
    { installed: true, managed: false },
    { installed: false, managed: true },
    { installed: 'true', managed: 'true' },
    { installed: true },
  ])(
    'does not treat incomplete or external installation evidence as managed: %j',
    async (status) => {
      api.mockResolvedValue(status);
      const { result } = renderHook(() => useDirectorCapabilities(cosy, null), { wrapper });
      await waitFor(() =>
        expect(client.getQueryState(['engine-install', cosy.id])?.status).toBe('success'),
      );
      expect(result.current.evidence.managedDefault).toBe(false);
      expect(result.current.caps.status).toBe('unverified');
    },
  );

  it('does not probe explicitly identified models, unknown engines, or unavailable engines', () => {
    const { result, rerender } = renderHook(
      ({ engine, model }: { engine: EngineBackend; model: string | null }) =>
        useDirectorCapabilities(engine, model),
      { wrapper, initialProps: { engine: cosy, model: 'Fun-CosyVoice3-0.5B' as string | null } },
    );
    expect(result.current.caps.instruction).toBe(true);
    rerender({ engine: cosy, model: 'external/fine-tuned' });
    expect(result.current.caps.status).toBe('unverified');
    rerender({ engine: { ...cosy, id: 'unknown' }, model: null });
    expect(result.current.caps.status).toBe('unverified');
    rerender({ engine: { ...cosy, available: false }, model: null });
    expect(result.current.evidence.managedDefault).toBe(false);
    expect(api).not.toHaveBeenCalled();
  });

  it('keeps controls stable during a background refresh, then closes them if evidence changes', async () => {
    api.mockResolvedValueOnce({
      installed: true,
      managed: true,
      install_dir: '/models/indextts2/index-tts-2.5',
    });
    const { result } = renderHook(() => useDirectorCapabilities(index, null), { wrapper });
    await waitFor(() => expect(result.current.caps.emotion).toBe(true));
    let finish!: (status: { installed: boolean; managed: boolean }) => void;
    api.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    let refreshing!: Promise<void>;
    act(() => {
      refreshing = client.invalidateQueries({ queryKey: ['engine-install', index.id] });
    });
    await waitFor(() => expect(api).toHaveBeenCalledTimes(2));
    expect(client.isFetching()).toBe(1);
    expect(result.current.caps.emotion).toBe(true);
    await act(async () => {
      finish({ installed: true, managed: false });
      await refreshing;
    });
    await waitFor(() => expect(result.current.caps.emotion).toBe(false));
    expect(result.current.caps.status).toBe('unverified');
  });

  it('closes controls after a failed probe even when successful data remains cached', async () => {
    api.mockResolvedValueOnce({ installed: true, managed: true });
    const { result } = renderHook(() => useDirectorCapabilities(cosy, null), { wrapper });
    await waitFor(() => expect(result.current.caps.instruction).toBe(true));
    api.mockRejectedValueOnce(new Error('backend unavailable'));
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['engine-install', cosy.id] });
    });
    await waitFor(() => expect(result.current.caps.status).toBe('unverified'));
    expect(client.getQueryData(['engine-install', cosy.id])).toEqual({
      installed: true,
      managed: true,
    });
    expect(result.current.evidence.managedDefault).toBe(false);
  });

  it('does not carry one engine or default model evidence into another selection', async () => {
    api.mockResolvedValueOnce({ installed: true, managed: true });
    const { result, rerender } = renderHook(
      ({ engine, model }: { engine: EngineBackend; model: string | null }) =>
        useDirectorCapabilities(engine, model),
      { wrapper, initialProps: { engine: cosy, model: null as string | null } },
    );
    await waitFor(() => expect(result.current.caps.instruction).toBe(true));
    rerender({ engine: cosy, model: 'external/my-model' });
    expect(result.current.caps.status).toBe('unverified');
    expect(result.current.evidence.managedDefault).toBe(false);
    let finish!: (status: { installed: boolean; managed: boolean }) => void;
    api.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    rerender({ engine: index, model: null });
    expect(result.current.caps.status).toBe('unverified');
    await waitFor(() => expect(api).toHaveBeenCalledTimes(2));
    rerender({ engine: index, model: 'external/new-index' });
    await act(async () => {
      finish({ installed: true, managed: true });
    });
    expect(result.current.caps.status).toBe('unverified');
    expect(result.current.evidence.managedDefault).toBe(false);
  });
});
