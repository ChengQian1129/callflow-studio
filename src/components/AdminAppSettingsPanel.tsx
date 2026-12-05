import { useCallback, useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { useAuth } from '../contexts/useAuth';

type AppSettingsResponse = {
  path: string;
  schema_version: number;
  settings: Record<string, unknown>;
  secrets_present?: Record<string, boolean>;
  sources?: Record<string, string>;
  effective?: Record<string, unknown>;
  restart_required?: boolean;
  restart_required_keys?: string[];
  restart_needed?: boolean;
  restart_reasons?: string[];
  changed_keys?: string[];
  runtime_apply?: {
    applied?: string[];
    warnings?: string[];
    restart_required_keys?: string[];
    applied_at_epoch?: number;
  };
  validation_warnings?: string[];
};

const SENSITIVE_KEYS = ['DATABASE_URL', 'SECRET_KEY', 'SMTP_PASSWORD', 'BOOTSTRAP_ADMIN_PASSWORD'] as const;
type SensitiveKey = (typeof SENSITIVE_KEYS)[number];

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const jsonPretty = (value: unknown) => {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return '';
  }
};

const redactMarkers = new Set(['***redacted***', '<redacted>', 'redacted']);

export default function AdminAppSettingsPanel({ variant = 'page' }: { variant?: 'page' | 'modal' }) {
  const { token, user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const canAccess = Boolean(token && isAdmin);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [data, setData] = useState<AppSettingsResponse | null>(null);
  const [settingsText, setSettingsText] = useState<string>('{}');

  const [sensitiveDraft, setSensitiveDraft] = useState<Partial<Record<SensitiveKey, string>>>({});
  const [sensitiveClear, setSensitiveClear] = useState<Partial<Record<SensitiveKey, boolean>>>({});

  const secretsPresent = data?.secrets_present ?? {};
  const runtimeApply = data?.runtime_apply ?? null;
  const sources = data?.sources ?? {};
  const restartNeeded = Boolean(data?.restart_needed);
  const restartReasons = data?.restart_reasons ?? [];
  const validationWarnings = data?.validation_warnings ?? [];

  const load = useCallback(async () => {
    if (!canAccess) return;
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/admin/app-settings', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json()) as AppSettingsResponse;
      setData(payload);
      setSettingsText(jsonPretty(payload.settings ?? {}));
      setSensitiveDraft({});
      setSensitiveClear({});
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load app settings.');
    } finally {
      setLoading(false);
    }
  }, [canAccess, token]);

  const applyRuntime = useCallback(async () => {
    if (!canAccess) return;
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/admin/app-settings/reload', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json()) as AppSettingsResponse;
      setData(payload);
      setNotice(
        (payload.runtime_apply?.applied?.length ?? 0) > 0
          ? `Applied at runtime: ${(payload.runtime_apply?.applied ?? []).join(', ')}`
          : 'Reloaded. No runtime-applicable changes detected.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply runtime settings.');
    } finally {
      setLoading(false);
    }
  }, [canAccess, token]);

  useEffect(() => {
    load();
  }, [load]);

  const effectiveSummary = useMemo(() => {
    if (!data?.effective || !isObjectRecord(data.effective)) return null;
    return data.effective;
  }, [data?.effective]);

  const buildPatch = useCallback((): Record<string, unknown> | null => {
    const trimmed = settingsText.trim();
    if (!trimmed) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('Invalid JSON in Settings.');
    }
    if (!isObjectRecord(parsed)) {
      throw new Error('Settings JSON must be an object.');
    }

    const patch: Record<string, unknown> = { ...parsed };
    for (const key of SENSITIVE_KEYS) {
      const value = patch[key];
      if (typeof value === 'string' && redactMarkers.has(value.trim().toLowerCase())) {
        delete patch[key];
      }
    }

    for (const key of SENSITIVE_KEYS) {
      if (sensitiveClear[key]) {
        patch[key] = null;
        continue;
      }
      const draft = (sensitiveDraft[key] ?? '').trim();
      if (draft) {
        patch[key] = draft;
      }
    }
    return patch;
  }, [sensitiveClear, sensitiveDraft, settingsText]);

  const save = useCallback(async () => {
    if (!canAccess) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const patch = buildPatch();
      const res = await fetch('/api/admin/app-settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ settings: patch }),
      });
      if (!res.ok) {
        let details: unknown = null;
        try {
          details = await res.json();
        } catch {
          details = null;
        }
        if (details && typeof details === 'object' && 'message' in details) {
          const msg = String((details as Record<string, unknown>).message || `HTTP ${res.status}`);
          const errs = (details as Record<string, unknown>).errors;
          if (Array.isArray(errs) && errs.length) {
            const lines = errs
              .map((e) =>
                e && typeof e === 'object' && 'key' in e && 'error' in e
                  ? `${String((e as Record<string, unknown>).key)}: ${String((e as Record<string, unknown>).error)}`
                  : null,
              )
              .filter(Boolean);
            throw new Error(`${msg}\n${lines.join('\n')}`);
          }
          throw new Error(msg);
        }
        throw new Error(`HTTP ${res.status}`);
      }
      const payload = (await res.json()) as AppSettingsResponse;
      setData(payload);
      setSettingsText(jsonPretty(payload.settings ?? {}));
      setSensitiveDraft({});
      setSensitiveClear({});
      const restartKeys = payload.restart_required_keys ?? [];
      const appliedKeys = payload.runtime_apply?.applied ?? [];
      if (payload.restart_required) {
        setNotice(
          `Saved. Restart required to apply: ${restartKeys.length ? restartKeys.join(', ') : '(see restart_required_keys)'}`,
        );
      } else if (appliedKeys.length) {
        setNotice(`Saved. Applied at runtime: ${appliedKeys.join(', ')}`);
      } else {
        setNotice('Saved.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save app settings.');
    } finally {
      setSaving(false);
    }
  }, [buildPatch, canAccess, token]);

  if (!canAccess) {
    return (
      <div className={clsx(variant === 'modal' ? '' : 'rounded-2xl border border-gray-200 bg-white p-6')}>
        <div className="text-sm font-semibold text-gray-900">App Settings</div>
        <div className="mt-2 text-sm text-gray-600">Admin access is required.</div>
      </div>
    );
  }

  return (
    <div className={clsx(variant === 'modal' ? '' : 'space-y-6')}>
      <div className="rounded-2xl border border-gray-200 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="text-sm font-semibold text-gray-900">App Settings</div>
            <div className="mt-1 text-xs text-gray-500">
              Source: <span className="font-mono">{data?.path || 'data/app_settings.json'}</span>
            </div>
            <div className="mt-1 text-xs text-amber-600">
              {restartNeeded
                ? `Restart needed now: ${restartReasons.join(', ') || '(unknown reason)'}`
                : 'Running config matches file for restart-required keys.'}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={load}
              disabled={loading || saving}
              className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-60"
            >
              Refresh
            </button>
            <button
              type="button"
              onClick={applyRuntime}
              disabled={loading || saving}
              className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-60"
            >
              Apply Runtime
            </button>
            <button
              type="button"
              onClick={save}
              disabled={loading || saving}
              className="rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>

        {error && <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}
        {notice && (
          <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700">
            {notice}
          </div>
        )}

        {effectiveSummary && (
          <div className="mt-5 grid gap-3 md:grid-cols-2">
            <div className="rounded-xl border border-gray-100 bg-gray-50 p-3">
              <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Effective</div>
              <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words text-xs text-gray-800">
                {jsonPretty(effectiveSummary)}
              </pre>
            </div>
            <div className="rounded-xl border border-gray-100 bg-gray-50 p-3">
              <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Secrets</div>
              <div className="mt-2 space-y-2 text-xs text-gray-700">
                {SENSITIVE_KEYS.map((key) => (
                  <div key={key} className="flex items-center justify-between gap-3">
                    <span className="font-mono">{key}</span>
                    <span className={clsx(secretsPresent[key] ? 'text-emerald-700' : 'text-gray-500')}>
                      {secretsPresent[key] ? 'configured' : 'empty'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {sources && Object.keys(sources).length > 0 && (
          <div className="mt-4 rounded-xl border border-gray-100 bg-gray-50 p-3">
            <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Sources</div>
            <div className="mt-2 grid gap-2 text-xs text-gray-700 md:grid-cols-2">
              {Object.entries(sources).map(([key, value]) => (
                <div key={key} className="flex items-center justify-between gap-3">
                  <span className="font-mono">{key}</span>
                  <span className="text-gray-600">{value}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {runtimeApply && (
          <div className="mt-4 rounded-xl border border-gray-100 bg-gray-50 p-3">
            <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Runtime Apply</div>
            <div className="mt-2 text-xs text-gray-700">
              <div>
                Applied: {(runtimeApply.applied ?? []).length ? (runtimeApply.applied ?? []).join(', ') : '(none)'}
              </div>
              {(runtimeApply.warnings ?? []).length > 0 && (
                <div className="mt-1 text-amber-700">Warnings: {(runtimeApply.warnings ?? []).join('; ')}</div>
              )}
            </div>
          </div>
        )}

        {validationWarnings.length > 0 && (
          <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3">
            <div className="text-xs font-semibold uppercase tracking-wide text-amber-700">Validation Warnings</div>
            <div className="mt-2 space-y-1 text-xs text-amber-800">
              {validationWarnings.map((w) => (
                <div key={w}>{w}</div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-gray-200 bg-white p-6">
        <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Sensitive Overrides</div>
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          {SENSITIVE_KEYS.map((key) => {
            const isPassword = key.toLowerCase().includes('password') || key === 'SECRET_KEY';
            const clearChecked = Boolean(sensitiveClear[key]);
            const disabled = clearChecked;
            return (
              <div key={key} className="rounded-xl border border-gray-100 bg-gray-50 p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-gray-800">
                    <span className="font-mono">{key}</span>
                  </div>
                  <label className="flex items-center gap-2 text-xs text-gray-600">
                    <input
                      type="checkbox"
                      checked={clearChecked}
                      onChange={(e) => setSensitiveClear((prev) => ({ ...prev, [key]: e.target.checked }))}
                    />
                    Clear
                  </label>
                </div>
                <input
                  className={clsx(
                    'mt-2 w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs text-gray-900 placeholder:text-gray-400',
                    disabled ? 'opacity-60' : '',
                  )}
                  type={isPassword ? 'password' : 'text'}
                  autoComplete="off"
                  placeholder={secretsPresent[key] ? '(leave blank to keep current)' : '(set value to enable)'}
                  disabled={disabled}
                  value={sensitiveDraft[key] ?? ''}
                  onChange={(e) => setSensitiveDraft((prev) => ({ ...prev, [key]: e.target.value }))}
                />
                <div className="mt-1 text-[11px] text-gray-500">Applied only when you click Save.</div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="rounded-2xl border border-gray-200 bg-white p-6">
        <div className="text-xs font-semibold uppercase tracking-wide text-gray-500">Settings JSON</div>
        <div className="mt-2 text-xs text-gray-600">
          Edit non-sensitive settings here. For secrets, use the section above (or set them explicitly in JSON).
        </div>
        <textarea
          className="mt-4 h-[480px] w-full resize-y rounded-xl border border-gray-200 bg-white p-3 font-mono text-xs text-gray-900"
          value={settingsText}
          onChange={(e) => setSettingsText(e.target.value)}
          spellCheck={false}
        />
      </div>
    </div>
  );
}
