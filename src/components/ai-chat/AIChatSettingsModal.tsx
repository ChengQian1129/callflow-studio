import { useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import clsx from 'clsx';
import { Loader2 } from 'lucide-react';
import type { UpstreamProbeResult } from './upstreamProbeTypes';

type AllowedModelsResponse = {
  allowed_models?: string[];
  recommended_models?: string[];
  default_model?: string;
  default_url?: string;
};

export type ApiSettingsDraft = {
  url: string;
  model: string;
  key: string;
  stream: boolean;
};

interface AIChatSettingsModalProps {
  isOpen: boolean;
  dialogRef: RefObject<HTMLDivElement>;
  closeSettings: () => void;
  saveSettings: () => void;
  resetSettings: () => void;

  settingsDraft: ApiSettingsDraft;
  setSettingsDraft: Dispatch<SetStateAction<ApiSettingsDraft>>;
  serverHasKey: boolean | null;
  serverDefaultMode?: 'pool' | 'single' | null;

  runUpstreamProbe: () => void;
  upstreamProbeLoading: boolean;
  upstreamProbeResult: UpstreamProbeResult | null;
  upstreamProbeError: string | null;
}

export default function AIChatSettingsModal({
  isOpen,
  dialogRef,
  closeSettings,
  saveSettings,
  resetSettings,
  settingsDraft,
  setSettingsDraft,
  serverHasKey,
  serverDefaultMode,
  runUpstreamProbe,
  upstreamProbeLoading,
  upstreamProbeResult,
  upstreamProbeError,
}: AIChatSettingsModalProps) {
  const [allowedModels, setAllowedModels] = useState<string[] | null>(null);
  const [allowedModelsError, setAllowedModelsError] = useState<string | null>(null);
  const allowedModelsLoading = allowedModels === null && allowedModelsError === null;

  useEffect(() => {
    if (!isOpen) return;
    if (allowedModels !== null && !allowedModelsError) return;
    let alive = true;
    fetch('/api/ai/models')
      .then(async (res) => {
        const raw = await res.text();
        if (!res.ok) throw new Error(raw || `${res.status} ${res.statusText}`);
        return raw ? (JSON.parse(raw) as AllowedModelsResponse) : {};
      })
      .then((data) => {
        if (!alive) return;
        const allowed = Array.isArray(data.allowed_models) ? data.allowed_models.map((m) => String(m).trim()).filter(Boolean) : [];
        const recommended = Array.isArray(data.recommended_models)
          ? data.recommended_models.map((m) => String(m).trim()).filter(Boolean)
          : [];
        const normalizedAllowed = allowed.length ? allowed : [];
        const recommendedSet = new Set(recommended.map((m) => m.toLowerCase()));
        const merged = [
          ...recommended,
          ...normalizedAllowed.filter((m) => !recommendedSet.has(m.toLowerCase())),
        ];
        setAllowedModels(merged);
      })
      .catch((err) => {
        if (!alive) return;
        setAllowedModelsError(err instanceof Error ? err.message : String(err));
        setAllowedModels([]);
      });
    return () => {
      alive = false;
    };
  }, [allowedModels, allowedModelsError, isOpen]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 px-4 animate-modal-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          closeSettings();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ai-settings-title"
        tabIndex={-1}
        className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl animate-modal-content"
      >
        <h3 id="ai-settings-title" className="text-base font-semibold text-gray-900">Custom Upstream (Optional)</h3>
        <div className="mt-3 rounded-xl border border-blue-100 bg-blue-50 px-3 py-2 text-[11px] text-blue-900">
          <p className="font-semibold">Leave everything blank to use the server upstream pool + routing.</p>
          <p className="mt-0.5 text-blue-800/90">
            These fields apply only to your browser session and act as a custom upstream override.
            {serverDefaultMode === 'pool'
              ? ' This server runs an upstream pool; custom mode requires your own URL + key.'
              : ' Default mode may be rate-limited; custom mode uses your own key/endpoint.'}
          </p>
          <p className="mt-0.5 text-blue-800/90">Tip: click &quot;Test connectivity / SSE&quot; to verify reachability and streaming support.</p>
        </div>
        <div className="mt-4 space-y-3 text-sm text-gray-600">
          <label className="flex flex-col gap-1">
            <span>Custom API Endpoint</span>
            <span className="text-[11px] text-gray-400">Leave blank to use the server pool/routing.</span>
            <input
              type="text"
              value={settingsDraft.url}
              onChange={(e) => setSettingsDraft((prev) => ({ ...prev, url: e.target.value }))}
              placeholder="(use server pool)"
              className="rounded-lg border border-gray-200 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span>Model</span>
            <input
              type="text"
              list="ai-allowed-models"
              value={settingsDraft.model}
              onChange={(e) => setSettingsDraft((prev) => ({ ...prev, model: e.target.value }))}
              placeholder="(auto)"
              className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
            <datalist id="ai-allowed-models">
              {(allowedModels || []).map((model) => (
                <option key={model} value={model} />
              ))}
            </datalist>
            <span className="text-[11px] text-gray-400">
              {allowedModelsLoading
                ? 'Loading allowed models...'
                : allowedModelsError
                  ? `Failed to load allowed models: ${allowedModelsError}`
                  : allowedModels && allowedModels.length
                    ? `Allowed models: ${allowedModels.join(', ')}`
                    : 'Allowed models are configured on the server.'}
            </span>
          </label>
          <label className="flex flex-col gap-1">
            <span>API Key</span>
            <span className="text-[11px] text-gray-400">
              {serverHasKey === null
                ? 'Backend config not loaded; provide a key if needed.'
                : serverHasKey
                  ? 'The server pool has keys configured; only fill this if you need your own.'
                  : 'Backend is missing a key; provide one here.'}
            </span>
            <input
              type="text"
              value={settingsDraft.key}
              onChange={(e) => setSettingsDraft((prev) => ({ ...prev, key: e.target.value }))}
              className="rounded-lg border border-gray-200 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 accent-blue-500"
              checked={settingsDraft.stream}
              onChange={(e) => setSettingsDraft((prev) => ({ ...prev, stream: e.target.checked }))}
            />
            <span>Enable streaming (SSE) responses</span>
          </label>
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={runUpstreamProbe}
              disabled={upstreamProbeLoading}
              className={clsx(
                'inline-flex items-center gap-2 rounded-md border px-3 py-2 text-xs font-semibold transition-colors',
                upstreamProbeLoading ? 'cursor-not-allowed border-gray-200 bg-gray-100 text-gray-400' : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100',
              )}
              title="Test whether the configured upstream is reachable and supports SSE streaming"
            >
              {upstreamProbeLoading && <Loader2 className="h-4 w-4 animate-spin" />}
              Test connectivity / SSE
            </button>
            {upstreamProbeResult?.mode && (
              <span
                className={clsx(
                  'rounded-full border px-2 py-1 text-[10px] font-semibold',
                  upstreamProbeResult.mode === 'custom' ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-amber-200 bg-amber-50 text-amber-800',
                )}
                title="Backend categorizes requests as default (rate-limited) or custom (your key) mode"
              >
                Mode: {upstreamProbeResult.mode}
              </span>
            )}
          </div>
          {upstreamProbeError && <p className="text-xs text-red-600">Test failed: {upstreamProbeError}</p>}
          {upstreamProbeResult && (
            <div
              className={clsx(
                'rounded-xl border px-3 py-2 text-[11px]',
                upstreamProbeResult.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-amber-200 bg-amber-50 text-amber-900',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">{upstreamProbeResult.ok ? 'Reachable' : 'Unreachable'}</span>
                {typeof upstreamProbeResult.elapsed_ms === 'number' && (
                  <span className="text-emerald-900/70">{upstreamProbeResult.elapsed_ms}ms</span>
                )}
              </div>
              {upstreamProbeResult.used_url && <p className="mt-1 text-emerald-900/80">Used: {upstreamProbeResult.used_url}</p>}
              {upstreamProbeResult.error && <p className="mt-1 text-amber-900/80">Error: {upstreamProbeResult.error}</p>}
              {upstreamProbeResult.stream && (
                <p className="mt-1">
                  SSE:{' '}
                  <span className={upstreamProbeResult.stream.supports ? 'font-semibold text-emerald-800' : 'font-semibold text-amber-800'}>
                    {upstreamProbeResult.stream.supports ? 'supported' : 'not supported'}
                  </span>
                  {upstreamProbeResult.stream.content_type ? (
                    <span className="text-emerald-900/70"> · {upstreamProbeResult.stream.content_type}</span>
                  ) : null}
                </p>
              )}
              {upstreamProbeResult.stream && !upstreamProbeResult.stream.supports && settingsDraft.stream && (
                <p className="mt-1 text-amber-900/90">
                  Streaming is enabled, but the upstream does not appear to return <span className="font-semibold">text/event-stream</span>. Consider disabling streaming.
                </p>
              )}
            </div>
          )}
        </div>
        <div className="mt-5 flex items-center justify-between">
          <button type="button" className="text-xs font-medium text-gray-500 hover:text-gray-700" onClick={resetSettings}>
            Clear custom upstream
          </button>
          <div className="space-x-2">
            <button
              type="button"
              onClick={closeSettings}
              className="rounded-md border border-gray-200 px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={saveSettings}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700"
            >
              Save
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

