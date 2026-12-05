import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type Ref } from 'react';
import { Activity, Cpu, Download, Loader2, MoreHorizontal, Pencil, Plus, RefreshCw, Search, Trash2, Upload } from 'lucide-react';
import clsx from 'clsx';
import { useAuth } from '../contexts/useAuth';
import { useConfirm } from '../contexts/useConfirm';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock';

type AIPerfStat = {
  upstreamName: string;
  upstreamHost?: string | null;
  model: string;
  mode?: string | null;
  totalCalls: number;
  successCalls: number;
  failureCalls: number;
  lastStatus?: number | null;
  lastError?: string | null;
  lastElapsedMs?: number | null;
  lastAt?: string | null;
  updatedAt?: string | null;
};

type AIPerfError = {
  id: number;
  upstreamName?: string | null;
  upstreamHost?: string | null;
  model?: string | null;
  mode?: string | null;
  url?: string | null;
  stage: string;
  status?: number | null;
  elapsedMs?: number | null;
  message?: string | null;
  requestId?: string | null;
  createdAt?: string | null;
};

type AIPerfCatalog = {
  upstreamName: string;
  upstreamHost?: string | null;
  mode?: string | null;
  models: string[];
  updatedAt?: string | null;
};

type AIPerfMinuteStat = {
  upstreamName: string;
  upstreamHost?: string | null;
  model: string;
  mode?: string | null;
  bucketStart?: string | null;
  totalCalls: number;
  successCalls: number;
  failureCalls: number;
  updatedAt?: string | null;
};

type AIPerfRateRow = {
  upstreamName: string;
  upstreamHost?: string | null;
  model: string;
  mode?: string | null;
  calls1m: number;
  success1m: number;
  failure1m: number;
  elapsedSum1m?: number;
  elapsedCount1m?: number;
  avgLatencyMs1m?: number | null;
  calls5m: number;
  success5m: number;
  failure5m: number;
  avgPerMin5m: number;
  elapsedSum5m?: number;
  elapsedCount5m?: number;
  avgLatencyMs5m?: number | null;
  calls15m: number;
  success15m: number;
  failure15m: number;
  avgPerMin15m: number;
  elapsedSum15m?: number;
  elapsedCount15m?: number;
  avgLatencyMs15m?: number | null;
  latestBucket?: string | null;
  updatedAt?: string | null;
};

type AIPerfResponse = {
  stats: AIPerfStat[];
  recent_errors: AIPerfError[];
  minute_stats: AIPerfMinuteStat[];
  rates: AIPerfRateRow[];
  catalogs: AIPerfCatalog[];
};

type AIAdminLogEntry = Record<string, unknown> & {
  timestamp?: string;
  stage?: string;
  label?: string;
  request_id?: string;
  requestId?: string;
  _source_file?: string;
};

type AIAdminLogsResponse = {
  kind: string;
  request_id?: string | null;
  limit: number;
  max_bytes_per_file: number;
  stages?: string[] | null;
  files: string[];
  entries: AIAdminLogEntry[];
};

type PreflightResultRow = {
  upstreamName: string;
  upstreamHost?: string | null;
  mode?: string | null;
  ok: boolean;
  elapsedMs: number;
  count: number;
  has: Record<string, boolean>;
  resolved?: Record<string, string | null | undefined>;
  probe?: {
    enabled?: boolean;
    ok?: boolean;
    model?: string | null;
    url?: string | null;
    status?: number | null;
    elapsedMs?: number | null;
    message?: string | null;
  } | null;
};

type PreflightResponse = {
  models: string[];
  results: PreflightResultRow[];
};

type AIRoutingResponse = {
  stream: boolean;
  has_key: boolean;
  strategy?: string;
  upstream_name?: string;
  model_priority?: boolean;
  exploration_rate?: number;
  exploration_min_calls?: number;
  connect_timeout_secs?: number;
  upstream_timeout_secs?: number;
  upstream_allowlist?: string[];
  upstream_denylist?: string[];
  model_allowlist?: string[];
  model_denylist?: string[];
  server_rate_limit_window_secs?: number;
  server_rate_limit_max_requests?: number;
  server_rate_limit_scale_by_available_upstreams?: boolean;
  server_rate_limit_scale_cap?: number;
  server_rate_limit_effective_max_requests?: number;
  server_rate_limit_available_upstreams?: number;
  overrides?: Record<string, boolean>;
};

type AIHealthResponse = {
  enabled: boolean;
  penalty_weight: number;
  window_mins: number;
  min_calls: number;
  overrides?: Record<string, boolean>;
};

type AIModelHealthResponse = {
  enabled: boolean;
  window_mins: number;
  min_calls: number;
  latency_weight: number;
  profile?: string;
  overrides?: Record<string, boolean>;
};

type AICatalogFilterResponse = {
  enabled: boolean;
  max_age_mins: number;
  strict_on_explicit: boolean;
  strict_on_default: boolean;
  fail_open_on_missing: boolean;
  overrides?: Record<string, boolean>;
};

type AIPreflightStatus = {
  running: boolean;
  last_run_at?: string | null;
  last_success_at?: string | null;
  last_error?: string | null;
  last_duration_ms?: number | null;
  upstream_count?: number | null;
  ok_count?: number | null;
  models_count?: number | null;
  last_source?: string | null;
};

type AIPreflightSettingsResponse = {
  enabled: boolean;
  interval_secs: number;
  models: string[];
  probe_enabled?: boolean;
  probe_prompt?: string;
  probe_timeout_secs?: number;
  probe_max_tokens?: number;
  probe_max_models?: number;
  overrides?: Record<string, boolean>;
  status?: AIPreflightStatus;
};

type AIModelCooldownRow = {
  model: string;
  cooldown_until_epoch: number;
  remaining_secs: number;
};

type AIModelCooldownResponse = {
  upstreams: Array<{
    upstreamName: string;
    models: AIModelCooldownRow[];
  }>;
};

type AIRuntimeStateHealthRow = {
  cooldown_until_epoch?: number;
  quarantine_until_epoch?: number;
  consecutive_failures?: number;
  disabled?: boolean;
  last_status?: number | null;
  last_error?: string | null;
  last_success_epoch?: number | null;
  last_success_model?: string | null;
  updated_at?: string | null;
};

type AIRuntimeState = {
  version?: number;
  updated_at?: string | null;
  health?: Record<string, AIRuntimeStateHealthRow>;
  models?: Record<string, Record<string, number>>;
};

type AIModelMapResponse = {
  canonical_models: string[];
  mappings: Record<string, Record<string, string>>;
  updated_at?: string | null;
};

type AIRoutingPreviewRow = {
  name: string;
  url: string;
  mode: string;
  stream?: boolean | null;
  preferred_model?: string | null;
  model_fallbacks_raw?: string | null;
  model_scores?: Record<
    string,
    {
      successRate5m: number | null;
      avgLatencyMs5m: number | null;
      calls5m: number;
      score?: number | null;
      eligible?: boolean;
    }
  >;
  model_health_window_mins?: number | null;
  model_health_profile?: string | null;
  model_health_min_calls?: number | null;
  model_health_latency_weight?: number | null;
  model_health_enabled?: boolean | null;
  rate_limit_window_secs?: number | null;
  rate_limit_max_requests?: number | null;
  primary: boolean;
  disabled: boolean;
  cooldown_until_epoch: number;
  quarantine_until_epoch: number;
  consecutive_failures: number;
  last_status?: number | null;
  last_error?: string | null;
  model_candidates: string[];
  catalog_filter_applied?: boolean | null;
  catalog_filter_allowed?: boolean | null;
  catalog_filter_reason?: string | null;
  catalog_updated_at?: string | null;
  catalog_is_fresh?: boolean | null;
  catalog_models_count?: number | null;
  auto_upstream?: {
    score: number;
    reward: number;
    ucb_bonus: number;
    eligible: boolean;
    total_calls: number;
    success_rate: number | null;
    avg_latency_ms: number | null;
    consecutive_failures: number;
    last_success_age_secs: number | null;
    window_mins: number;
    min_calls: number;
    latency_weight: number;
    profile: string;
  } | null;
  policy_allowed?: boolean | null;
  policy_reasons?: string[] | null;
  excluded_reasons?: string[] | null;
  attempted?: boolean | null;
  attempt_index?: number | null;
};

type AIRoutingPreviewResponse = {
  effective: {
    strategy: string;
    upstream_name: string;
    model_priority: boolean;
    exploration_rate?: number;
    exploration_min_calls?: number;
    upstream_allowlist?: string[];
    upstream_denylist?: string[];
    model_allowlist?: string[];
    model_denylist?: string[];
    stream: boolean;
    default_model: string;
  };
  request: {
    requested_model: string;
    explicit_model: boolean;
    mode: string;
  };
  result: {
    strategy: string;
    model_priority_enabled: boolean;
    upstream_attempts: AIRoutingPreviewRow[];
  };
};

type AdminAIUpstream = {
  name: string;
  url: string;
  stream?: boolean | null;
  priority?: number | null;
  rate_limit_window_secs?: number | null;
  rate_limit_max_requests?: number | null;
  preferred_model?: string | null;
  model_fallbacks_raw?: string | null;
  mode?: string | null;
  has_key: boolean;
  source: 'file' | 'runtime' | string;
  no_responses_until_epoch?: number | null;
  no_chat_until_epoch?: number | null;
  disabled: boolean;
  cooldown_until_epoch: number;
  consecutive_failures: number;
  last_status?: number | null;
  last_error?: string | null;
  last_success_epoch?: number | null;
  window_mins?: number | null;
  window_total_calls?: number | null;
  window_success_calls?: number | null;
  window_failure_calls?: number | null;
  window_success_rate?: number | null;
  window_failure_rate?: number | null;
  window_avg_latency_ms?: number | null;
  health_penalty?: number | null;
  health_score?: number | null;
  health_updated_at?: string | null;
};

interface AIPerformanceModalProps {
  isOpen: boolean;
  onClose: () => void;
}

type AIPerformanceMonitorVariant = 'modal' | 'page';

interface AIPerformanceMonitorProps {
  variant?: AIPerformanceMonitorVariant;
  containerRef?: Ref<HTMLDivElement>;
  onClose?: () => void;
}

const EMPTY_STATS: AIPerfStat[] = [];
const EMPTY_ERRORS: AIPerfError[] = [];
const EMPTY_CATALOGS: AIPerfCatalog[] = [];
const EMPTY_MINUTE_STATS: AIPerfMinuteStat[] = [];
const EMPTY_RATES: AIPerfRateRow[] = [];
const CATALOG_EXPANDED_STORAGE_KEY = 'aiRoutingPreviewCatalogExpanded';

function loadCatalogExpandedState(): Record<string, boolean> {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(CATALOG_EXPANDED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function persistCatalogExpandedState(state: Record<string, boolean>) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(CATALOG_EXPANDED_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage failures (private mode, quota, etc).
  }
}

function formatRate(success: number, total: number) {
  if (!Number.isFinite(success) || !Number.isFinite(total) || total <= 0) return '—';
  return `${Math.round((success / total) * 100)}%`;
}

function formatCooldownRemaining(value: number) {
  const seconds = Math.max(0, Math.round(value));
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function formatEpochAge(epoch?: number | null): string {
  if (typeof epoch !== 'number' || !Number.isFinite(epoch) || epoch <= 0) return '';
  const nowEpoch = Date.now() / 1000;
  const age = nowEpoch - epoch;
  if (!Number.isFinite(age) || age < 0) return '';
  return `${formatCooldownRemaining(age)} ago`;
}

function safeDateLabel(value?: string | null) {
  if (!value) return '';
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return value;
  try {
    return new Date(t).toLocaleString();
  } catch {
    return value;
  }
}

function formatCatalogFilterReason(reason?: string | null): string {
  const key = String(reason || '').trim();
  if (!key) return '';
  switch (key) {
    case 'catalog_missing':
      return 'catalog missing';
    case 'catalog_missing_fail_open':
      return 'catalog missing (fail-open)';
    case 'catalog_stale':
      return 'catalog stale';
    case 'catalog_stale_fail_open':
      return 'catalog stale (fail-open)';
    case 'model_not_supported':
      return 'model not in catalog';
    case 'catalog_match':
      return 'catalog match';
    case 'no_candidates':
      return 'no candidates';
    case 'no_candidates_fail_open':
      return 'no candidates (fail-open)';
    case 'not_applied':
      return 'filter not applied';
    case 'not_applicable':
      return 'not applicable';
    default:
      return key;
  }
}

function getCatalogAgeMins(updatedAt?: string | null): number | null {
  if (!updatedAt) return null;
  const t = Date.parse(updatedAt);
  if (!Number.isFinite(t)) return null;
  const mins = (Date.now() - t) / 60000;
  if (!Number.isFinite(mins) || mins < 0) return null;
  return mins;
}

type ParsedApiResponse = {
  isJson: boolean;
  data: unknown;
  text: string;
};

async function parseApiResponse(res: Response): Promise<ParsedApiResponse> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const expectsJson = contentType.includes('application/json');
  if (expectsJson) {
    const clone = res.clone();
    try {
      const data: unknown = await res.json();
      return { isJson: true, data, text: '' };
    } catch {
      const text = await clone.text().catch(() => '');
      return { isJson: false, data: null, text };
    }
  }
  const text = await res.text().catch(() => '');
  return { isJson: false, data: null, text };
}

function extractApiMessage(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  if (!('message' in data)) return null;
  const message = (data as { message?: unknown }).message;
  return typeof message === 'string' && message.trim() ? message : null;
}

function nonJsonErrorLabel(endpoint: string, res: Response, bodyText: string): string {
  const contentType = res.headers.get('content-type') || 'unknown';
  const snippet = String(bodyText || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
  const suffix = snippet ? ` Body: ${snippet}` : '';
  return `${endpoint} returned non-JSON response (${contentType}, HTTP ${res.status}). Check that /api is proxied to the backend.${suffix}`;
}

function parsePriorityInput(raw: string): { value: number | null; ok: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, ok: true };
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return { value: null, ok: false };
  return { value: parsed, ok: true };
}

function parseModelList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    const trimmed = String(entry || '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function parseOptionalPositiveInt(raw: string): { value: number | null; ok: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, ok: true };
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return { value: null, ok: false };
  return { value: parsed, ok: true };
}

function formatRoutingReason(raw: string): string {
  const code = String(raw || '').trim();
  if (!code) return '';
  return (
    {
      upstream_denylist: 'denylisted',
      upstream_not_in_allowlist: 'not in allowlist',
      disabled: 'disabled',
      quarantine: 'quarantine',
      cooldown: 'cooldown',
      catalog_blocked: 'catalog blocked',
      policy: 'policy',
    } as Record<string, string>
  )[code] || code;
}

function parseAIRouting(data: unknown): AIRoutingResponse {
  const obj: Record<string, unknown> = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const overridesRaw = obj.overrides;
  const overrides = overridesRaw && typeof overridesRaw === 'object' ? (overridesRaw as Record<string, boolean>) : {};
  const stream = Object.prototype.hasOwnProperty.call(obj, 'stream') ? Boolean(obj.stream) : true;
  let strategy = typeof obj.strategy === 'string' ? obj.strategy : '';
  if (!strategy) strategy = 'ucb';
  const upstream_name = typeof obj.upstream_name === 'string' ? obj.upstream_name : '';
  const model_priority = Object.prototype.hasOwnProperty.call(obj, 'model_priority') ? Boolean(obj.model_priority) : true;
  const exploration_rate = typeof obj.exploration_rate === 'number' ? obj.exploration_rate : 0;
  const exploration_min_calls = typeof obj.exploration_min_calls === 'number' ? obj.exploration_min_calls : 0;
  const connect_timeout_secs = typeof obj.connect_timeout_secs === 'number' ? obj.connect_timeout_secs : 0;
  const upstream_timeout_secs = typeof obj.upstream_timeout_secs === 'number' ? obj.upstream_timeout_secs : 0;
  const upstream_allowlist = asStringArray(obj.upstream_allowlist);
  const upstream_denylist = asStringArray(obj.upstream_denylist);
  const model_allowlist = asStringArray(obj.model_allowlist);
  const model_denylist = asStringArray(obj.model_denylist);
  return {
    stream,
    has_key: Boolean(obj.has_key),
    strategy,
    upstream_name,
    model_priority,
    exploration_rate,
    exploration_min_calls,
    connect_timeout_secs,
    upstream_timeout_secs,
    upstream_allowlist,
    upstream_denylist,
    model_allowlist,
    model_denylist,
    server_rate_limit_window_secs: typeof obj.server_rate_limit_window_secs === 'number' ? obj.server_rate_limit_window_secs : undefined,
    server_rate_limit_max_requests: typeof obj.server_rate_limit_max_requests === 'number' ? obj.server_rate_limit_max_requests : undefined,
    server_rate_limit_scale_by_available_upstreams:
      typeof obj.server_rate_limit_scale_by_available_upstreams === 'boolean' ? obj.server_rate_limit_scale_by_available_upstreams : undefined,
    server_rate_limit_scale_cap: typeof obj.server_rate_limit_scale_cap === 'number' ? obj.server_rate_limit_scale_cap : undefined,
    server_rate_limit_effective_max_requests:
      typeof obj.server_rate_limit_effective_max_requests === 'number' ? obj.server_rate_limit_effective_max_requests : undefined,
    server_rate_limit_available_upstreams:
      typeof obj.server_rate_limit_available_upstreams === 'number' ? obj.server_rate_limit_available_upstreams : undefined,
    overrides,
  };
}

function parseAIHealth(data: unknown): AIHealthResponse {
  const obj: Record<string, unknown> = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const overridesRaw = obj.overrides;
  const overrides = overridesRaw && typeof overridesRaw === 'object' ? (overridesRaw as Record<string, boolean>) : {};
  return {
    enabled: Object.prototype.hasOwnProperty.call(obj, 'enabled') ? Boolean(obj.enabled) : false,
    penalty_weight: typeof obj.penalty_weight === 'number' ? obj.penalty_weight : 0,
    window_mins: typeof obj.window_mins === 'number' ? obj.window_mins : 30,
    min_calls: typeof obj.min_calls === 'number' ? obj.min_calls : 0,
    overrides,
  };
}

function parseAIModelHealth(data: unknown): AIModelHealthResponse {
  const obj: Record<string, unknown> = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const overridesRaw = obj.overrides;
  const overrides = overridesRaw && typeof overridesRaw === 'object' ? (overridesRaw as Record<string, boolean>) : {};
  return {
    enabled: Object.prototype.hasOwnProperty.call(obj, 'enabled') ? Boolean(obj.enabled) : false,
    window_mins: typeof obj.window_mins === 'number' ? obj.window_mins : 30,
    min_calls: typeof obj.min_calls === 'number' ? obj.min_calls : 0,
    latency_weight: typeof obj.latency_weight === 'number' ? obj.latency_weight : 0,
    overrides,
  };
}

function parseAICatalogFilter(data: unknown): AICatalogFilterResponse {
  const obj: Record<string, unknown> = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const overridesRaw = obj.overrides;
  const overrides = overridesRaw && typeof overridesRaw === 'object' ? (overridesRaw as Record<string, boolean>) : {};
  return {
    enabled: Object.prototype.hasOwnProperty.call(obj, 'enabled') ? Boolean(obj.enabled) : false,
    max_age_mins: typeof obj.max_age_mins === 'number' ? obj.max_age_mins : 60,
    strict_on_explicit: Object.prototype.hasOwnProperty.call(obj, 'strict_on_explicit') ? Boolean(obj.strict_on_explicit) : true,
    strict_on_default: Object.prototype.hasOwnProperty.call(obj, 'strict_on_default') ? Boolean(obj.strict_on_default) : false,
    fail_open_on_missing: Object.prototype.hasOwnProperty.call(obj, 'fail_open_on_missing') ? Boolean(obj.fail_open_on_missing) : true,
    overrides,
  };
}

function parseAIRuntimeState(data: unknown): AIRuntimeState {
  const wrapper: Record<string, unknown> = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const stateRaw = wrapper.state && typeof wrapper.state === 'object' ? (wrapper.state as Record<string, unknown>) : wrapper;
  const version = typeof stateRaw.version === 'number' ? stateRaw.version : undefined;
  const updated_at = typeof stateRaw.updated_at === 'string' ? stateRaw.updated_at : null;

  const healthOut: Record<string, AIRuntimeStateHealthRow> = {};
  const healthRaw = stateRaw.health && typeof stateRaw.health === 'object' ? (stateRaw.health as Record<string, unknown>) : null;
  if (healthRaw) {
    for (const [nameRaw, recRaw] of Object.entries(healthRaw)) {
      const name = String(nameRaw || '').trim();
      if (!name) continue;
      const rec: Record<string, unknown> = recRaw && typeof recRaw === 'object' ? (recRaw as Record<string, unknown>) : {};
      healthOut[name] = {
        cooldown_until_epoch: typeof rec.cooldown_until_epoch === 'number' ? rec.cooldown_until_epoch : undefined,
        quarantine_until_epoch: typeof rec.quarantine_until_epoch === 'number' ? rec.quarantine_until_epoch : undefined,
        consecutive_failures: typeof rec.consecutive_failures === 'number' ? rec.consecutive_failures : undefined,
        disabled: typeof rec.disabled === 'boolean' ? rec.disabled : undefined,
        last_status: typeof rec.last_status === 'number' ? rec.last_status : null,
        last_error: typeof rec.last_error === 'string' ? rec.last_error : null,
        last_success_epoch: typeof rec.last_success_epoch === 'number' ? rec.last_success_epoch : null,
        last_success_model: typeof rec.last_success_model === 'string' ? rec.last_success_model : null,
        updated_at: typeof rec.updated_at === 'string' ? rec.updated_at : null,
      };
    }
  }

  const modelsOut: Record<string, Record<string, number>> = {};
  const modelsRaw = stateRaw.models && typeof stateRaw.models === 'object' ? (stateRaw.models as Record<string, unknown>) : null;
  if (modelsRaw) {
    for (const [upstreamRaw, entriesRaw] of Object.entries(modelsRaw)) {
      const upstreamName = String(upstreamRaw || '').trim();
      if (!upstreamName) continue;
      const entries = entriesRaw && typeof entriesRaw === 'object' ? (entriesRaw as Record<string, unknown>) : null;
      if (!entries) continue;
      const bucket: Record<string, number> = {};
      for (const [modelKeyRaw, untilRaw] of Object.entries(entries)) {
        const modelKey = String(modelKeyRaw || '').trim().toLowerCase();
        if (!modelKey) continue;
        if (typeof untilRaw !== 'number' || !Number.isFinite(untilRaw)) continue;
        bucket[modelKey] = untilRaw;
      }
      if (Object.keys(bucket).length) {
        modelsOut[upstreamName] = bucket;
      }
    }
  }

  return {
    version,
    updated_at,
    health: healthOut,
    models: modelsOut,
  };
}

function parseAIPreflightSettings(data: unknown): AIPreflightSettingsResponse {
  const obj: Record<string, unknown> = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const overridesRaw = obj.overrides;
  const overrides = overridesRaw && typeof overridesRaw === 'object' ? (overridesRaw as Record<string, boolean>) : {};
  const modelsRaw = obj.models;
  const models = Array.isArray(modelsRaw)
    ? modelsRaw.map((entry) => String(entry || '').trim()).filter((entry) => entry)
    : [];
  const statusRaw = obj.status && typeof obj.status === 'object' ? (obj.status as Record<string, unknown>) : null;
  const status: AIPreflightStatus | undefined = statusRaw
    ? {
        running: Boolean(statusRaw.running),
        last_run_at: typeof statusRaw.last_run_at === 'string' ? statusRaw.last_run_at : null,
        last_success_at: typeof statusRaw.last_success_at === 'string' ? statusRaw.last_success_at : null,
        last_error: typeof statusRaw.last_error === 'string' ? statusRaw.last_error : null,
        last_duration_ms: typeof statusRaw.last_duration_ms === 'number' ? statusRaw.last_duration_ms : null,
        upstream_count: typeof statusRaw.upstream_count === 'number' ? statusRaw.upstream_count : null,
        ok_count: typeof statusRaw.ok_count === 'number' ? statusRaw.ok_count : null,
        models_count: typeof statusRaw.models_count === 'number' ? statusRaw.models_count : null,
        last_source: typeof statusRaw.last_source === 'string' ? statusRaw.last_source : null,
      }
    : undefined;
  return {
    enabled: Object.prototype.hasOwnProperty.call(obj, 'enabled') ? Boolean(obj.enabled) : false,
    interval_secs: typeof obj.interval_secs === 'number' ? obj.interval_secs : 0,
    models,
    probe_enabled: Object.prototype.hasOwnProperty.call(obj, 'probe_enabled') ? Boolean(obj.probe_enabled) : undefined,
    probe_prompt: typeof obj.probe_prompt === 'string' ? obj.probe_prompt : undefined,
    probe_timeout_secs: typeof obj.probe_timeout_secs === 'number' ? obj.probe_timeout_secs : undefined,
    probe_max_tokens: typeof obj.probe_max_tokens === 'number' ? obj.probe_max_tokens : undefined,
    probe_max_models: typeof obj.probe_max_models === 'number' ? obj.probe_max_models : undefined,
    overrides,
    status,
  };
}

function parseAIModelMap(data: unknown): AIModelMapResponse {
  const obj: Record<string, unknown> = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const canonicalModelsRaw = obj.canonical_models;
  const mappingsRaw = obj.mappings;
  const canonical_models = Array.isArray(canonicalModelsRaw)
    ? canonicalModelsRaw.map((entry) => String(entry || '').trim()).filter((entry) => entry)
    : [];
  const mappings: Record<string, Record<string, string>> = {};
  if (mappingsRaw && typeof mappingsRaw === 'object') {
    for (const [upName, mapRaw] of Object.entries(mappingsRaw as Record<string, unknown>)) {
      if (!mapRaw || typeof mapRaw !== 'object') continue;
      const row: Record<string, string> = {};
      for (const [canon, actual] of Object.entries(mapRaw as Record<string, unknown>)) {
        const key = String(canon || '').trim();
        const value = String(actual || '').trim();
        if (key && value) {
          row[key] = value;
        }
      }
      if (Object.keys(row).length) {
        mappings[String(upName || '').toLowerCase()] = row;
      }
    }
  }
  return {
    canonical_models,
    mappings,
    updated_at: typeof obj.updated_at === 'string' ? obj.updated_at : null,
  };
}

export function AIPerformanceMonitor({ variant = 'page', containerRef, onClose }: AIPerformanceMonitorProps) {
  const { token, user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const { confirm } = useConfirm();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [payload, setPayload] = useState<AIPerfResponse | null>(null);

  const [defaultsLoading, setDefaultsLoading] = useState(false);
  const [defaultsError, setDefaultsError] = useState('');
  const [defaults, setDefaults] = useState<AIRoutingResponse | null>(null);
  const [defaultStreamMode, setDefaultStreamMode] = useState<'default' | 'true' | 'false'>('default');
  const [defaultStrategy, setDefaultStrategy] = useState('');
  const [defaultUpstreamName, setDefaultUpstreamName] = useState('');
  const [defaultModelPriorityMode, setDefaultModelPriorityMode] = useState<'default' | 'true' | 'false'>('default');
  const [defaultExplorationRate, setDefaultExplorationRate] = useState('');
  const [defaultExplorationMinCalls, setDefaultExplorationMinCalls] = useState('');
  const [defaultConnectTimeoutSecs, setDefaultConnectTimeoutSecs] = useState('');
  const [defaultUpstreamTimeoutSecs, setDefaultUpstreamTimeoutSecs] = useState('');
  const [defaultUpstreamAllowlist, setDefaultUpstreamAllowlist] = useState('');
  const [defaultUpstreamDenylist, setDefaultUpstreamDenylist] = useState('');
  const [defaultModelAllowlist, setDefaultModelAllowlist] = useState('');
  const [defaultModelDenylist, setDefaultModelDenylist] = useState('');
  const [defaultServerRateLimitWindow, setDefaultServerRateLimitWindow] = useState('');
  const [defaultServerRateLimitMax, setDefaultServerRateLimitMax] = useState('');
  const [defaultServerRateLimitScaleMode, setDefaultServerRateLimitScaleMode] = useState<'default' | 'true' | 'false'>('default');
  const [defaultServerRateLimitScaleCap, setDefaultServerRateLimitScaleCap] = useState('');
  const [defaultsBusy, setDefaultsBusy] = useState(false);
  const [healthLoading, setHealthLoading] = useState(false);
  const [healthError, setHealthError] = useState('');
  const [health, setHealth] = useState<AIHealthResponse | null>(null);
  const [healthEnabledMode, setHealthEnabledMode] = useState<'default' | 'true' | 'false'>('default');
  const [healthPenaltyWeight, setHealthPenaltyWeight] = useState('');
  const [healthWindowMins, setHealthWindowMins] = useState('');
  const [healthMinCalls, setHealthMinCalls] = useState('');
  const [healthBusy, setHealthBusy] = useState(false);
  const [modelHealthLoading, setModelHealthLoading] = useState(false);
  const [modelHealthError, setModelHealthError] = useState('');
  const [modelHealth, setModelHealth] = useState<AIModelHealthResponse | null>(null);
  const [modelHealthEnabledMode, setModelHealthEnabledMode] = useState<'default' | 'true' | 'false'>('default');
  const [modelHealthWindowMins, setModelHealthWindowMins] = useState('');
  const [modelHealthMinCalls, setModelHealthMinCalls] = useState('');
  const [modelHealthLatencyWeight, setModelHealthLatencyWeight] = useState('');
  const [modelHealthProfile, setModelHealthProfile] = useState<'balanced' | 'conservative' | 'aggressive'>('balanced');
  const [modelHealthBusy, setModelHealthBusy] = useState(false);
  const [preflightSettingsLoading, setPreflightSettingsLoading] = useState(false);
  const [preflightSettingsError, setPreflightSettingsError] = useState('');
  const [preflightSettings, setPreflightSettings] = useState<AIPreflightSettingsResponse | null>(null);
  const [preflightSettingsEnabledMode, setPreflightSettingsEnabledMode] = useState<'default' | 'true' | 'false'>('default');
  const [preflightSettingsIntervalSecs, setPreflightSettingsIntervalSecs] = useState('');
  const [preflightSettingsModels, setPreflightSettingsModels] = useState('');
  const [preflightSettingsProbeEnabledMode, setPreflightSettingsProbeEnabledMode] = useState<'default' | 'true' | 'false'>('default');
  const [preflightSettingsProbeTimeoutSecs, setPreflightSettingsProbeTimeoutSecs] = useState('');
  const [preflightSettingsProbeMaxTokens, setPreflightSettingsProbeMaxTokens] = useState('');
  const [preflightSettingsProbeMaxModels, setPreflightSettingsProbeMaxModels] = useState('');
  const [preflightSettingsProbePrompt, setPreflightSettingsProbePrompt] = useState('');
  const [preflightSettingsBusy, setPreflightSettingsBusy] = useState(false);
  const [catalogFilterLoading, setCatalogFilterLoading] = useState(false);
  const [catalogFilterError, setCatalogFilterError] = useState('');
  const [catalogFilter, setCatalogFilter] = useState<AICatalogFilterResponse | null>(null);
  const [catalogFilterEnabledMode, setCatalogFilterEnabledMode] = useState<'default' | 'true' | 'false'>('default');
  const [catalogFilterMaxAgeMins, setCatalogFilterMaxAgeMins] = useState('');
  const [catalogFilterStrictExplicitMode, setCatalogFilterStrictExplicitMode] = useState<'default' | 'true' | 'false'>('default');
  const [catalogFilterStrictDefaultMode, setCatalogFilterStrictDefaultMode] = useState<'default' | 'true' | 'false'>('default');
  const [catalogFilterFailOpenMode, setCatalogFilterFailOpenMode] = useState<'default' | 'true' | 'false'>('default');
  const [catalogFilterBusy, setCatalogFilterBusy] = useState(false);
  const [modelCooldownsLoading, setModelCooldownsLoading] = useState(false);
  const [modelCooldownsError, setModelCooldownsError] = useState('');
  const [modelCooldowns, setModelCooldowns] = useState<Record<string, AIModelCooldownRow[]>>({});
  const [runtimeStateLoading, setRuntimeStateLoading] = useState(false);
  const [runtimeStateError, setRuntimeStateError] = useState('');
  const [runtimeStateBusy, setRuntimeStateBusy] = useState(false);
  const [runtimeState, setRuntimeState] = useState<AIRuntimeState | null>(null);
  const [aiLogsLoading, setAiLogsLoading] = useState(false);
  const [aiLogsError, setAiLogsError] = useState('');
  const [aiLogs, setAiLogs] = useState<AIAdminLogsResponse | null>(null);
  const [aiLogsRequestId, setAiLogsRequestId] = useState('');
  const [aiLogsLimit, setAiLogsLimit] = useState('120');
  const [aiLogsIncludeAll, setAiLogsIncludeAll] = useState(false);
  const [modelMapLoading, setModelMapLoading] = useState(false);
  const [modelMapError, setModelMapError] = useState('');
  const [modelMap, setModelMap] = useState<AIModelMapResponse | null>(null);
  const [modelMapBusy, setModelMapBusy] = useState(false);
  const [editUpstreamModelMap, setEditUpstreamModelMap] = useState<Record<string, string>>({});
  const [canonicalModelsDraft, setCanonicalModelsDraft] = useState('');
  const [canonicalModelsTouched, setCanonicalModelsTouched] = useState(false);
  const canonicalModelsTouchedRef = useRef(false);

  const canonicalExamples = (modelMap?.canonical_models || []).map((m) => String(m).trim()).filter(Boolean);
  const canonicalModelsPlaceholder = canonicalExamples.slice(0, 2).join('\n') || 'model-id-1\nmodel-id-2';

  const [routingPreviewBusy, setRoutingPreviewBusy] = useState(false);
  const [routingPreviewError, setRoutingPreviewError] = useState('');
  const [routingPreview, setRoutingPreview] = useState<AIRoutingPreviewResponse | null>(null);
  const [expandedCatalogBlocked, setExpandedCatalogBlocked] = useState<Record<string, boolean>>(() => loadCatalogExpandedState());
  const [previewRequestedModel, setPreviewRequestedModel] = useState('');
  const [previewExplicitModel, setPreviewExplicitModel] = useState(false);
  const [previewModelHealthOverride, setPreviewModelHealthOverride] = useState<'default' | 'true' | 'false'>('default');
  const [previewModelHealthProfile, setPreviewModelHealthProfile] = useState<'default' | 'balanced' | 'conservative' | 'aggressive'>('default');
  const [previewMode, setPreviewMode] = useState<'auto' | 'chat_only' | 'responses_only'>('auto');

  const [preflightBusy, setPreflightBusy] = useState(false);
  const [preflightError, setPreflightError] = useState('');
  const [preflightModelsRaw, setPreflightModelsRaw] = useState('');
  const [preflight, setPreflight] = useState<PreflightResponse | null>(null);
  const preflightModelsTouchedRef = useRef(false);

  const [upstreamsLoading, setUpstreamsLoading] = useState(false);
  const [upstreamsError, setUpstreamsError] = useState('');
  const [upstreamsNotice, setUpstreamsNotice] = useState('');
  const [upstreams, setUpstreams] = useState<AdminAIUpstream[]>([]);
  const [upstreamsBusy, setUpstreamsBusy] = useState(false);
  const [upstreamsQuery, setUpstreamsQuery] = useState('');
  const [upstreamsShowDisabled, setUpstreamsShowDisabled] = useState(true);
  const [upstreamsSortKey, setUpstreamsSortKey] = useState<'health_score' | 'success_rate' | 'latency' | 'priority' | 'name'>(
    'health_score',
  );
  const [configImportMode, setConfigImportMode] = useState<'merge' | 'replace'>('merge');
  const configImportInputRef = useRef<HTMLInputElement>(null);

  const [activeTab, setActiveTab] = useState<'upstreams' | 'routing' | 'state' | 'monitoring' | 'preflight'>('upstreams');

  const [newUpstreamOpen, setNewUpstreamOpen] = useState(false);
  const [newUpstreamName, setNewUpstreamName] = useState('');
  const [newUpstreamUrl, setNewUpstreamUrl] = useState('');
  const [newUpstreamKey, setNewUpstreamKey] = useState('');
  const [newUpstreamMode, setNewUpstreamMode] = useState<'auto' | 'chat_only' | 'responses_only'>('auto');
  const [newUpstreamStream, setNewUpstreamStream] = useState<boolean | null>(null);
  const [newUpstreamPriority, setNewUpstreamPriority] = useState('');
  const [newUpstreamRateLimitWindow, setNewUpstreamRateLimitWindow] = useState('');
  const [newUpstreamRateLimitMax, setNewUpstreamRateLimitMax] = useState('');
  const [newUpstreamPreferredModel, setNewUpstreamPreferredModel] = useState('');
  const [newUpstreamModelFallbacks, setNewUpstreamModelFallbacks] = useState('');

  const [editingUpstreamName, setEditingUpstreamName] = useState<string | null>(null);
  const [editUpstreamUrl, setEditUpstreamUrl] = useState('');
  const [editUpstreamKey, setEditUpstreamKey] = useState('');
  const [editUpstreamKeyTouched, setEditUpstreamKeyTouched] = useState(false);
  const [editUpstreamMode, setEditUpstreamMode] = useState<'auto' | 'chat_only' | 'responses_only'>('auto');
  const [editUpstreamStream, setEditUpstreamStream] = useState<boolean | null>(null);
  const [editUpstreamPriority, setEditUpstreamPriority] = useState('');
  const [editUpstreamRateLimitWindow, setEditUpstreamRateLimitWindow] = useState('');
  const [editUpstreamRateLimitMax, setEditUpstreamRateLimitMax] = useState('');
  const [editUpstreamPreferredModel, setEditUpstreamPreferredModel] = useState('');
  const [editUpstreamModelFallbacks, setEditUpstreamModelFallbacks] = useState('');
  const [editUpstreamFallbackToAdd, setEditUpstreamFallbackToAdd] = useState('');

  const fetchPerf = useCallback(async () => {
    if (!token || !isAdmin) return;
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/ai/perf?limit=400&errorsLimit=200&includeMinuteStats=0', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI perf', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to fetch AI performance data';
        throw new Error(message);
      }
      const normalized: AIPerfResponse = {
        stats: data && typeof data === 'object' && 'stats' in data && Array.isArray((data as { stats: unknown }).stats) ? ((data as { stats: unknown[] }).stats as AIPerfStat[]) : [],
        recent_errors:
          data && typeof data === 'object' && 'recent_errors' in data && Array.isArray((data as { recent_errors: unknown }).recent_errors)
            ? ((data as { recent_errors: unknown[] }).recent_errors as AIPerfError[])
            : [],
        minute_stats:
          data && typeof data === 'object' && 'minute_stats' in data && Array.isArray((data as { minute_stats: unknown }).minute_stats)
            ? ((data as { minute_stats: unknown[] }).minute_stats as AIPerfMinuteStat[])
            : [],
        rates: data && typeof data === 'object' && 'rates' in data && Array.isArray((data as { rates: unknown }).rates) ? ((data as { rates: unknown[] }).rates as AIPerfRateRow[]) : [],
        catalogs:
          data && typeof data === 'object' && 'catalogs' in data && Array.isArray((data as { catalogs: unknown }).catalogs)
            ? ((data as { catalogs: unknown[] }).catalogs as AIPerfCatalog[])
            : [],
      };
      setPayload(normalized);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      setPayload(null);
    } finally {
      setLoading(false);
    }
  }, [isAdmin, token]);

  const fetchUpstreams = useCallback(async () => {
    if (!token || !isAdmin) return;
    setUpstreamsLoading(true);
    setUpstreamsError('');
    try {
      const res = await fetch('/api/admin/ai/upstreams', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI upstreams', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to fetch upstreams';
        throw new Error(message);
      }
      const rowsRaw = data && typeof data === 'object' && 'upstreams' in data && Array.isArray((data as { upstreams: unknown }).upstreams) ? (data as { upstreams: unknown[] }).upstreams : [];
      const normalized = rowsRaw
        .map((row) => (row && typeof row === 'object' ? (row as Record<string, unknown>) : {}))
        .map(
          (row): AdminAIUpstream => ({
            name: typeof row.name === 'string' ? row.name : '',
            url: typeof row.url === 'string' ? row.url : '',
            stream: typeof row.stream === 'boolean' ? row.stream : null,
            priority: typeof row.priority === 'number' ? row.priority : null,
            rate_limit_window_secs: typeof row.rate_limit_window_secs === 'number' ? row.rate_limit_window_secs : null,
            rate_limit_max_requests: typeof row.rate_limit_max_requests === 'number' ? row.rate_limit_max_requests : null,
            preferred_model: typeof row.preferred_model === 'string' ? row.preferred_model : null,
            model_fallbacks_raw: typeof row.model_fallbacks_raw === 'string' ? row.model_fallbacks_raw : null,
            mode: typeof row.mode === 'string' ? row.mode : null,
            has_key: Boolean(row.has_key),
            source: typeof row.source === 'string' ? row.source : 'runtime',
            no_responses_until_epoch: typeof row.no_responses_until_epoch === 'number' ? row.no_responses_until_epoch : null,
            no_chat_until_epoch: typeof row.no_chat_until_epoch === 'number' ? row.no_chat_until_epoch : null,
            disabled: Boolean(row.disabled),
            cooldown_until_epoch: typeof row.cooldown_until_epoch === 'number' ? row.cooldown_until_epoch : 0,
            consecutive_failures: typeof row.consecutive_failures === 'number' ? row.consecutive_failures : 0,
            last_status: typeof row.last_status === 'number' ? row.last_status : null,
            last_error: typeof row.last_error === 'string' ? row.last_error : null,
            last_success_epoch: typeof row.last_success_epoch === 'number' ? row.last_success_epoch : null,
            window_mins: typeof row.window_mins === 'number' ? row.window_mins : null,
            window_total_calls: typeof row.window_total_calls === 'number' ? row.window_total_calls : null,
            window_success_calls: typeof row.window_success_calls === 'number' ? row.window_success_calls : null,
            window_failure_calls: typeof row.window_failure_calls === 'number' ? row.window_failure_calls : null,
            window_success_rate: typeof row.window_success_rate === 'number' ? row.window_success_rate : null,
            window_failure_rate: typeof row.window_failure_rate === 'number' ? row.window_failure_rate : null,
            window_avg_latency_ms: typeof row.window_avg_latency_ms === 'number' ? row.window_avg_latency_ms : null,
            health_penalty: typeof row.health_penalty === 'number' ? row.health_penalty : null,
            health_score: typeof row.health_score === 'number' ? row.health_score : null,
            health_updated_at: typeof row.health_updated_at === 'string' ? row.health_updated_at : null,
          }),
        )
        .filter((row) => Boolean(row.name));
      setUpstreams(normalized);
    } catch (err: unknown) {
      setUpstreamsError(err instanceof Error ? err.message : String(err));
      setUpstreams([]);
    } finally {
      setUpstreamsLoading(false);
    }
  }, [isAdmin, token]);

  const filteredUpstreams = useMemo(() => {
    const query = upstreamsQuery.trim().toLowerCase();
    const filtered = (upstreams || []).filter((row) => {
      if (!upstreamsShowDisabled && row.disabled) return false;
      if (!query) return true;
      const name = String(row.name || '').toLowerCase();
      const url = String(row.url || '').toLowerCase();
      return name.includes(query) || url.includes(query);
    });

    const numeric = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    const byName = (a: AdminAIUpstream, b: AdminAIUpstream) =>
      String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' });

    const sorted = [...filtered].sort((a, b) => {
      if (upstreamsSortKey === 'name') return byName(a, b);
      if (upstreamsSortKey === 'priority') {
        const av = numeric(a.priority) ?? -Infinity;
        const bv = numeric(b.priority) ?? -Infinity;
        if (av !== bv) return bv - av;
        return byName(a, b);
      }
      if (upstreamsSortKey === 'health_score') {
        const av = numeric(a.health_score) ?? -Infinity;
        const bv = numeric(b.health_score) ?? -Infinity;
        if (av !== bv) return bv - av;
        return byName(a, b);
      }
      if (upstreamsSortKey === 'success_rate') {
        const av = numeric(a.window_success_rate) ?? -Infinity;
        const bv = numeric(b.window_success_rate) ?? -Infinity;
        if (av !== bv) return bv - av;
        return byName(a, b);
      }
      if (upstreamsSortKey === 'latency') {
        const av = numeric(a.window_avg_latency_ms) ?? Infinity;
        const bv = numeric(b.window_avg_latency_ms) ?? Infinity;
        if (av !== bv) return av - bv;
        return byName(a, b);
      }
      return byName(a, b);
    });

    return sorted;
  }, [upstreams, upstreamsQuery, upstreamsShowDisabled, upstreamsSortKey]);

  const fetchPreflightSettings = useCallback(async () => {
    if (!token || !isAdmin) return;
    setPreflightSettingsLoading(true);
    setPreflightSettingsError('');
    try {
      const res = await fetch('/api/admin/ai/preflight', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI preflight settings', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to fetch AI preflight settings';
        throw new Error(message);
      }
      const normalized = parseAIPreflightSettings(data);
      setPreflightSettings(normalized);
      setPreflightSettingsEnabledMode(normalized.overrides?.enabled ? (normalized.enabled ? 'true' : 'false') : 'default');
      setPreflightSettingsIntervalSecs(normalized.overrides?.interval_secs ? String(normalized.interval_secs || '') : '');
      setPreflightSettingsModels(normalized.overrides?.models ? normalized.models.join('\n') : '');
      setPreflightSettingsProbeEnabledMode(
        normalized.overrides?.probe_enabled ? (normalized.probe_enabled ? 'true' : 'false') : 'default',
      );
      setPreflightSettingsProbeTimeoutSecs(normalized.overrides?.probe_timeout_secs ? String(normalized.probe_timeout_secs || '') : '');
      setPreflightSettingsProbeMaxTokens(normalized.overrides?.probe_max_tokens ? String(normalized.probe_max_tokens || '') : '');
      setPreflightSettingsProbeMaxModels(normalized.overrides?.probe_max_models ? String(normalized.probe_max_models || '') : '');
      setPreflightSettingsProbePrompt(normalized.overrides?.probe_prompt ? String(normalized.probe_prompt || '') : '');
    } catch (err: unknown) {
      setPreflightSettingsError(err instanceof Error ? err.message : String(err));
      setPreflightSettings(null);
    } finally {
      setPreflightSettingsLoading(false);
    }
  }, [isAdmin, token]);

  const fetchCatalogFilter = useCallback(async () => {
    if (!token || !isAdmin) return;
    setCatalogFilterLoading(true);
    setCatalogFilterError('');
    try {
      const res = await fetch('/api/admin/ai/catalog-filter', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI catalog filter', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to fetch catalog filter settings';
        throw new Error(message);
      }
      const normalized = parseAICatalogFilter(data);
      setCatalogFilter(normalized);
      setCatalogFilterEnabledMode(normalized.overrides?.enabled ? (normalized.enabled ? 'true' : 'false') : 'default');
      setCatalogFilterMaxAgeMins(normalized.overrides?.max_age_mins ? String(normalized.max_age_mins || '') : '');
      setCatalogFilterStrictExplicitMode(normalized.overrides?.strict_on_explicit ? (normalized.strict_on_explicit ? 'true' : 'false') : 'default');
      setCatalogFilterStrictDefaultMode(normalized.overrides?.strict_on_default ? (normalized.strict_on_default ? 'true' : 'false') : 'default');
      setCatalogFilterFailOpenMode(normalized.overrides?.fail_open_on_missing ? (normalized.fail_open_on_missing ? 'true' : 'false') : 'default');
    } catch (err: unknown) {
      setCatalogFilterError(err instanceof Error ? err.message : String(err));
      setCatalogFilter(null);
    } finally {
      setCatalogFilterLoading(false);
    }
  }, [isAdmin, token]);

  const fetchModelCooldowns = useCallback(async () => {
    if (!token || !isAdmin) return;
    setModelCooldownsLoading(true);
    setModelCooldownsError('');
    try {
      const res = await fetch('/api/admin/ai/model-cooldowns', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI model cooldowns', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to fetch model cooldowns';
        throw new Error(message);
      }
      const payload: AIModelCooldownResponse = data && typeof data === 'object' ? (data as AIModelCooldownResponse) : { upstreams: [] };
      const map: Record<string, AIModelCooldownRow[]> = {};
      if (Array.isArray(payload.upstreams)) {
        for (const row of payload.upstreams) {
          const upstreamName = String(row?.upstreamName || '').toLowerCase();
          if (!upstreamName) continue;
          const rows = Array.isArray(row.models)
            ? row.models
                .map((item) => ({
                  model: String(item?.model || ''),
                  cooldown_until_epoch: typeof item?.cooldown_until_epoch === 'number' ? item.cooldown_until_epoch : 0,
                  remaining_secs: typeof item?.remaining_secs === 'number' ? item.remaining_secs : 0,
                }))
                .filter((item) => item.model)
            : [];
          if (rows.length) {
            map[upstreamName] = rows;
          }
        }
      }
      setModelCooldowns(map);
    } catch (err: unknown) {
      setModelCooldownsError(err instanceof Error ? err.message : String(err));
      setModelCooldowns({});
    } finally {
      setModelCooldownsLoading(false);
    }
  }, [isAdmin, token]);

  const fetchRuntimeState = useCallback(async () => {
    if (!token || !isAdmin) return;
    setRuntimeStateLoading(true);
    setRuntimeStateError('');
    try {
      const res = await fetch('/api/admin/ai/state', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI runtime state', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to fetch runtime state';
        throw new Error(message);
      }
      setRuntimeState(parseAIRuntimeState(data));
    } catch (err: unknown) {
      setRuntimeStateError(err instanceof Error ? err.message : String(err));
      setRuntimeState(null);
    } finally {
      setRuntimeStateLoading(false);
    }
  }, [isAdmin, token]);

  const fetchAiLogs = useCallback(async () => {
    if (!token || !isAdmin) return;
    setAiLogsLoading(true);
    setAiLogsError('');
    try {
      const params = new URLSearchParams();
      params.set('limit', String(Math.max(1, Number.parseInt(aiLogsLimit || '120', 10) || 120)));
      if (aiLogsIncludeAll) params.set('include_all', '1');
      if (aiLogsRequestId.trim()) params.set('request_id', aiLogsRequestId.trim());
      const res = await fetch(`/api/admin/ai/logs?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI logs', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to fetch AI logs';
        throw new Error(message);
      }
      setAiLogs(data as AIAdminLogsResponse);
    } catch (err: unknown) {
      setAiLogsError(err instanceof Error ? err.message : String(err));
      setAiLogs(null);
    } finally {
      setAiLogsLoading(false);
    }
  }, [aiLogsIncludeAll, aiLogsLimit, aiLogsRequestId, isAdmin, token]);

  useEffect(() => {
    if (activeTab !== 'state') return;
    if (aiLogsLoading) return;
    if (aiLogs) return;
    void fetchAiLogs();
  }, [activeTab, aiLogs, aiLogsLoading, fetchAiLogs]);

  const clearRuntimeState = useCallback(
    async (payload: Record<string, unknown>) => {
      if (!token || !isAdmin) return;
      setRuntimeStateBusy(true);
      setRuntimeStateError('');
      try {
        const res = await fetch('/api/admin/ai/state/clear', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload || {}),
        });
        const parsed = await parseApiResponse(res);
        if (!parsed.isJson) {
          throw new Error(nonJsonErrorLabel('AI runtime state clear', res, parsed.text));
        }
        const data: unknown = parsed.data;
        if (!res.ok) {
          const message = extractApiMessage(data) || 'Failed to clear runtime state';
          throw new Error(message);
        }
        await fetchRuntimeState();
        await fetchModelCooldowns();
        await fetchUpstreams();
      } catch (err: unknown) {
        setRuntimeStateError(err instanceof Error ? err.message : String(err));
      } finally {
        setRuntimeStateBusy(false);
      }
    },
    [fetchModelCooldowns, fetchRuntimeState, fetchUpstreams, isAdmin, token],
  );

  const fetchDefaults = useCallback(async () => {
    if (!token || !isAdmin) return;
    setDefaultsLoading(true);
    setDefaultsError('');
    try {
      const res = await fetch('/api/admin/ai/routing', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI routing', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to fetch AI routing settings';
        throw new Error(message);
      }
      const normalized = parseAIRouting(data);
      setDefaults(normalized);
      setDefaultStreamMode(
        normalized.overrides?.stream ? (normalized.stream ? 'true' : 'false') : 'default',
      );
      setDefaultStrategy(normalized.overrides?.strategy ? normalized.strategy || 'ucb' : '');
      setDefaultUpstreamName(normalized.overrides?.upstream_name ? normalized.upstream_name || '' : '');
      setDefaultModelPriorityMode(
        normalized.overrides?.model_priority ? ((normalized.model_priority ?? true) ? 'true' : 'false') : 'default',
      );
      setDefaultExplorationRate(normalized.overrides?.exploration_rate ? String(normalized.exploration_rate ?? '') : '');
      setDefaultExplorationMinCalls(
        normalized.overrides?.exploration_min_calls ? String(normalized.exploration_min_calls ?? '') : '',
      );
      setDefaultConnectTimeoutSecs(normalized.overrides?.connect_timeout_secs ? String(normalized.connect_timeout_secs ?? '') : '');
      setDefaultUpstreamTimeoutSecs(normalized.overrides?.upstream_timeout_secs ? String(normalized.upstream_timeout_secs ?? '') : '');
      setDefaultUpstreamAllowlist(
        normalized.overrides?.upstream_allowlist ? (normalized.upstream_allowlist || []).join('\n') : '',
      );
      setDefaultUpstreamDenylist(
        normalized.overrides?.upstream_denylist ? (normalized.upstream_denylist || []).join('\n') : '',
      );
      setDefaultModelAllowlist(normalized.overrides?.model_allowlist ? (normalized.model_allowlist || []).join('\n') : '');
      setDefaultModelDenylist(normalized.overrides?.model_denylist ? (normalized.model_denylist || []).join('\n') : '');
      setDefaultServerRateLimitWindow(
        normalized.overrides?.server_rate_limit_window_secs ? String(normalized.server_rate_limit_window_secs ?? '') : '',
      );
      setDefaultServerRateLimitMax(
        normalized.overrides?.server_rate_limit_max_requests ? String(normalized.server_rate_limit_max_requests ?? '') : '',
      );
      setDefaultServerRateLimitScaleMode(
        normalized.overrides?.server_rate_limit_scale_by_available_upstreams
          ? normalized.server_rate_limit_scale_by_available_upstreams
            ? 'true'
            : 'false'
          : 'default',
      );
      setDefaultServerRateLimitScaleCap(
        normalized.overrides?.server_rate_limit_scale_cap ? String(normalized.server_rate_limit_scale_cap ?? '') : '',
      );
    } catch (err: unknown) {
      setDefaultsError(err instanceof Error ? err.message : String(err));
      setDefaults(null);
    } finally {
      setDefaultsLoading(false);
    }
  }, [isAdmin, token]);

  const fetchHealth = useCallback(async () => {
    if (!token || !isAdmin) return;
    setHealthLoading(true);
    setHealthError('');
    try {
      const res = await fetch('/api/admin/ai/health', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI health', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to fetch AI health settings';
        throw new Error(message);
      }
      const normalized = parseAIHealth(data);
      setHealth(normalized);
      setHealthEnabledMode(normalized.overrides?.enabled ? (normalized.enabled ? 'true' : 'false') : 'default');
      setHealthPenaltyWeight(Number.isFinite(normalized.penalty_weight) ? String(normalized.penalty_weight) : '');
      setHealthWindowMins(Number.isFinite(normalized.window_mins) ? String(normalized.window_mins) : '');
      setHealthMinCalls(Number.isFinite(normalized.min_calls) ? String(normalized.min_calls) : '');
    } catch (err: unknown) {
      setHealthError(err instanceof Error ? err.message : String(err));
      setHealth(null);
    } finally {
      setHealthLoading(false);
    }
  }, [isAdmin, token]);

  const fetchModelHealth = useCallback(async () => {
    if (!token || !isAdmin) return;
    setModelHealthLoading(true);
    setModelHealthError('');
    try {
      const res = await fetch('/api/admin/ai/model-health', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI model health', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to fetch model health settings';
        throw new Error(message);
      }
      const normalized = parseAIModelHealth(data);
      setModelHealth(normalized);
      setModelHealthEnabledMode(normalized.overrides?.enabled ? (normalized.enabled ? 'true' : 'false') : 'default');
      setModelHealthWindowMins(normalized.overrides?.window_mins ? String(normalized.window_mins) : '');
      setModelHealthMinCalls(normalized.overrides?.min_calls ? String(normalized.min_calls) : '');
      setModelHealthLatencyWeight(normalized.overrides?.latency_weight ? String(normalized.latency_weight) : '');
      if (normalized.profile === 'conservative' || normalized.profile === 'aggressive' || normalized.profile === 'balanced') {
        setModelHealthProfile(normalized.profile);
      } else {
        setModelHealthProfile('balanced');
      }
    } catch (err: unknown) {
      setModelHealthError(err instanceof Error ? err.message : String(err));
      setModelHealth(null);
    } finally {
      setModelHealthLoading(false);
    }
  }, [isAdmin, token]);

  const fetchModelMap = useCallback(async () => {
    if (!token || !isAdmin) return;
    setModelMapLoading(true);
    setModelMapError('');
    try {
      const res = await fetch('/api/admin/ai/model-map', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI model map', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to fetch AI model map';
        throw new Error(message);
      }
      const normalized = parseAIModelMap(data);
      setModelMap(normalized);
      if (!canonicalModelsTouchedRef.current) {
        setCanonicalModelsDraft(normalized.canonical_models.join('\n'));
      }
      if (!preflightModelsTouchedRef.current && !String(preflightModelsRaw || '').trim() && normalized.canonical_models.length) {
        setPreflightModelsRaw(normalized.canonical_models.join(','));
      }
    } catch (err: unknown) {
      setModelMapError(err instanceof Error ? err.message : String(err));
      setModelMap(null);
    } finally {
      setModelMapLoading(false);
    }
  }, [isAdmin, preflightModelsRaw, token]);

  const runPreflight = useCallback(async () => {
    if (!token || !isAdmin) return;
    setPreflightBusy(true);
    setPreflightError('');
    setPreflight(null);
    const models = preflightModelsRaw
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);
    try {
      const res = await fetch('/api/ai/upstreams/preflight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ models }),
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI upstream preflight', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to run upstream preflight';
        throw new Error(message);
      }
      const normalized: PreflightResponse = {
        models: data && typeof data === 'object' && 'models' in data && Array.isArray((data as { models: unknown }).models) ? ((data as { models: unknown[] }).models as string[]) : [],
        results:
          data && typeof data === 'object' && 'results' in data && Array.isArray((data as { results: unknown }).results)
            ? ((data as { results: unknown[] }).results as PreflightResultRow[])
            : [],
      };
      setPreflight(normalized);
      await fetchPreflightSettings();
      await fetchModelCooldowns();
      await fetchModelMap();
    } catch (err: unknown) {
      setPreflightError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreflightBusy(false);
    }
  }, [fetchModelCooldowns, fetchModelMap, fetchPreflightSettings, isAdmin, preflightModelsRaw, token]);

  const exportConfig = useCallback(async () => {
    if (!token || !isAdmin) return;
    setUpstreamsBusy(true);
    setUpstreamsError('');
    try {
      const res = await fetch('/api/admin/ai/config/export', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('Export AI config', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to export AI config';
        throw new Error(message);
      }
      const payloadText = JSON.stringify(data, null, 2);
      const blob = new Blob([payloadText], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const link = document.createElement('a');
      link.href = url;
      link.download = `ai-config-${stamp}.json`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err: unknown) {
      setUpstreamsError(err instanceof Error ? err.message : String(err));
    } finally {
      setUpstreamsBusy(false);
    }
  }, [isAdmin, token]);

  const beginImportConfig = useCallback(() => {
    configImportInputRef.current?.click();
  }, []);

  const handleImportConfigFile = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      if (!token || !isAdmin) return;
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      if (configImportMode === 'replace') {
        const ok = await confirm({
          title: 'Replace AI config?',
          description: 'This will overwrite upstreams and model mappings with the uploaded file.',
          confirmText: 'Replace',
          cancelText: 'Cancel',
          tone: 'danger',
        });
        if (!ok) return;
      }
      setUpstreamsBusy(true);
      setUpstreamsError('');
      try {
        const text = await file.text();
        let payload: unknown = null;
        try {
          payload = JSON.parse(text);
        } catch (_parseErr) {
          throw new Error('Invalid JSON file.');
        }
        const res = await fetch('/api/admin/ai/config/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ mode: configImportMode, payload }),
        });
        const parsed = await parseApiResponse(res);
        if (!parsed.isJson) {
          throw new Error(nonJsonErrorLabel('Import AI config', res, parsed.text));
        }
        const data: unknown = parsed.data;
        if (!res.ok) {
          const message = extractApiMessage(data) || 'Failed to import AI config';
          throw new Error(message);
        }
        await Promise.all([
          fetchUpstreams(),
          fetchDefaults(),
          fetchHealth(),
          fetchModelHealth(),
          fetchModelMap(),
          fetchPreflightSettings(),
          fetchCatalogFilter(),
          fetchRuntimeState(),
          fetchPerf(),
        ]);
      } catch (err: unknown) {
        setUpstreamsError(err instanceof Error ? err.message : String(err));
      } finally {
        setUpstreamsBusy(false);
      }
    },
    [
      configImportMode,
      confirm,
      fetchDefaults,
      fetchHealth,
      fetchCatalogFilter,
      fetchModelHealth,
      fetchModelMap,
      fetchPerf,
      fetchPreflightSettings,
      fetchRuntimeState,
      fetchUpstreams,
      isAdmin,
      token,
    ],
  );

  const runRoutingPreview = useCallback(async () => {
    if (!token || !isAdmin) return;
    setRoutingPreviewBusy(true);
    setRoutingPreviewError('');
    try {
      const res = await fetch('/api/admin/ai/routing/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          requested_model: previewRequestedModel.trim(),
          explicit_model: previewExplicitModel,
          model_health: previewModelHealthOverride === 'default' ? null : previewModelHealthOverride === 'true',
          model_health_profile: previewModelHealthProfile === 'default' ? null : previewModelHealthProfile,
          mode: previewMode,
        }),
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('AI routing preview', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to preview routing';
        throw new Error(message);
      }
      setRoutingPreview(data as AIRoutingPreviewResponse);
    } catch (err: unknown) {
      setRoutingPreviewError(err instanceof Error ? err.message : String(err));
      setRoutingPreview(null);
    } finally {
      setRoutingPreviewBusy(false);
    }
  }, [isAdmin, previewExplicitModel, previewMode, previewModelHealthOverride, previewModelHealthProfile, previewRequestedModel, token]);

  const createUpstream = useCallback(async () => {
    if (!token || !isAdmin) return;
    if (!newUpstreamName.trim() || !newUpstreamUrl.trim() || !newUpstreamKey.trim()) {
      setUpstreamsError('Name, URL, and Key are required.');
      return;
    }
    const { value: priorityValue, ok: priorityOk } = parsePriorityInput(newUpstreamPriority);
    if (!priorityOk) {
      setUpstreamsError('Priority must be a number.');
      return;
    }
    const { value: windowValue, ok: windowOk } = parseOptionalPositiveInt(newUpstreamRateLimitWindow);
    if (!windowOk) {
      setUpstreamsError('Rate limit window must be a positive number.');
      return;
    }
    const { value: maxValue, ok: maxOk } = parseOptionalPositiveInt(newUpstreamRateLimitMax);
    if (!maxOk) {
      setUpstreamsError('Rate limit max requests must be a positive number.');
      return;
    }
    setUpstreamsBusy(true);
    setUpstreamsError('');
    try {
      const res = await fetch('/api/admin/ai/upstreams', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          name: newUpstreamName.trim(),
          url: newUpstreamUrl.trim(),
          key: newUpstreamKey,
          mode: newUpstreamMode,
          stream: newUpstreamStream,
          priority: priorityValue ?? undefined,
          rate_limit_window_secs: windowValue ?? undefined,
          rate_limit_max_requests: maxValue ?? undefined,
        }),
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('Create AI upstream', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to create upstream';
        throw new Error(message);
      }
      setNewUpstreamName('');
      setNewUpstreamUrl('');
      setNewUpstreamKey('');
      setNewUpstreamMode('auto');
      setNewUpstreamStream(null);
      setNewUpstreamPriority('');
      setNewUpstreamRateLimitWindow('');
      setNewUpstreamRateLimitMax('');
      setNewUpstreamPreferredModel('');
      setNewUpstreamModelFallbacks('');
      setNewUpstreamOpen(false);
      await fetchUpstreams();
      await fetchPerf();
    } catch (err: unknown) {
      setUpstreamsError(err instanceof Error ? err.message : String(err));
    } finally {
      setUpstreamsBusy(false);
    }
  }, [
    fetchPerf,
    fetchUpstreams,
    isAdmin,
    newUpstreamKey,
    newUpstreamMode,
    newUpstreamName,
    newUpstreamPriority,
    newUpstreamRateLimitMax,
    newUpstreamRateLimitWindow,
    newUpstreamStream,
    newUpstreamUrl,
    token,
  ]);

  const beginEditUpstream = useCallback((row: AdminAIUpstream) => {
    setEditingUpstreamName(row.name);
    setEditUpstreamUrl(row.url);
    setEditUpstreamKey('');
    setEditUpstreamKeyTouched(false);
    setEditUpstreamMode((row.mode === 'chat_only' || row.mode === 'responses_only' || row.mode === 'auto' ? row.mode : 'auto') as 'auto' | 'chat_only' | 'responses_only');
    setEditUpstreamStream(typeof row.stream === 'boolean' ? row.stream : null);
    setEditUpstreamPriority(typeof row.priority === 'number' ? String(row.priority) : '');
    setEditUpstreamRateLimitWindow(typeof row.rate_limit_window_secs === 'number' ? String(row.rate_limit_window_secs) : '');
    setEditUpstreamRateLimitMax(typeof row.rate_limit_max_requests === 'number' ? String(row.rate_limit_max_requests) : '');
    setEditUpstreamPreferredModel(typeof row.preferred_model === 'string' ? row.preferred_model : '');
    setEditUpstreamModelFallbacks(typeof row.model_fallbacks_raw === 'string' ? row.model_fallbacks_raw : '');
    setEditUpstreamFallbackToAdd('');
    const canonical = modelMap?.canonical_models ?? [];
    const mapping = modelMap?.mappings?.[String(row.name || '').toLowerCase()] ?? {};
    const draft: Record<string, string> = {};
    for (const canon of canonical) {
      draft[canon] = mapping[canon] || '';
    }
    setEditUpstreamModelMap(draft);
  }, [modelMap]);

  const closeEditUpstream = useCallback(() => {
    setEditingUpstreamName(null);
    setEditUpstreamUrl('');
    setEditUpstreamKey('');
    setEditUpstreamKeyTouched(false);
    setEditUpstreamMode('auto');
    setEditUpstreamStream(null);
    setEditUpstreamPriority('');
    setEditUpstreamRateLimitWindow('');
    setEditUpstreamRateLimitMax('');
    setEditUpstreamPreferredModel('');
    setEditUpstreamModelFallbacks('');
    setEditUpstreamFallbackToAdd('');
    setEditUpstreamModelMap({});
  }, []);

  const saveUpstreamEdit = useCallback(async () => {
    if (!token || !isAdmin) return;
    if (!editingUpstreamName) return;
    if (!editUpstreamUrl.trim()) {
      setUpstreamsError('URL is required.');
      return;
    }
    const { value: priorityValue, ok: priorityOk } = parsePriorityInput(editUpstreamPriority);
    if (!priorityOk) {
      setUpstreamsError('Priority must be a number.');
      return;
    }
    const { value: windowValue, ok: windowOk } = parseOptionalPositiveInt(editUpstreamRateLimitWindow);
    if (!windowOk) {
      setUpstreamsError('Rate limit window must be a positive number.');
      return;
    }
    const { value: maxValue, ok: maxOk } = parseOptionalPositiveInt(editUpstreamRateLimitMax);
    if (!maxOk) {
      setUpstreamsError('Rate limit max requests must be a positive number.');
      return;
    }
    const preferredValue = editUpstreamPreferredModel.trim();
    const fallbacksValue = editUpstreamModelFallbacks.trim();
    setUpstreamsBusy(true);
    setUpstreamsError('');
    try {
      const body: Record<string, unknown> = {
        url: editUpstreamUrl.trim(),
        mode: editUpstreamMode,
        stream: editUpstreamStream,
        priority: priorityValue,
        rate_limit_window_secs: windowValue,
        rate_limit_max_requests: maxValue,
        preferred_model: preferredValue || null,
        model_fallbacks_raw: fallbacksValue || null,
      };
      if (editUpstreamKeyTouched) {
        body.key = editUpstreamKey;
      }
      const res = await fetch(`/api/admin/ai/upstreams/${encodeURIComponent(editingUpstreamName)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('Update AI upstream', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to update upstream';
        throw new Error(message);
      }
      closeEditUpstream();
      await fetchUpstreams();
      await fetchPerf();
    } catch (err: unknown) {
      setUpstreamsError(err instanceof Error ? err.message : String(err));
    } finally {
      setUpstreamsBusy(false);
    }
  }, [
    closeEditUpstream,
    editUpstreamKey,
    editUpstreamKeyTouched,
    editUpstreamMode,
    editUpstreamModelFallbacks,
    editUpstreamPreferredModel,
    editUpstreamPriority,
    editUpstreamRateLimitMax,
    editUpstreamRateLimitWindow,
    editUpstreamStream,
    editUpstreamUrl,
    editingUpstreamName,
    fetchPerf,
    fetchUpstreams,
    isAdmin,
    token,
  ]);

  const toggleUpstreamDisabled = useCallback(
    async (name: string, disabled: boolean) => {
      if (!token || !isAdmin) return;
      setUpstreamsBusy(true);
      setUpstreamsError('');
      setUpstreamsNotice('');
      try {
        const res = await fetch(`/api/admin/ai/upstreams/${encodeURIComponent(name)}/disabled`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ disabled }),
        });
        const parsed = await parseApiResponse(res);
        if (!parsed.isJson) {
          throw new Error(nonJsonErrorLabel('Toggle AI upstream', res, parsed.text));
        }
        const data: unknown = parsed.data;
        if (!res.ok) {
          const message = extractApiMessage(data) || 'Failed to update upstream state';
          throw new Error(message);
        }
        await fetchUpstreams();
        await fetchPerf();
      } catch (err: unknown) {
        setUpstreamsError(err instanceof Error ? err.message : String(err));
      } finally {
        setUpstreamsBusy(false);
      }
    },
    [fetchPerf, fetchUpstreams, isAdmin, token],
  );

  const setUpstreamCooldown = useCallback(
    async (name: string, cooldownSecs: number | null) => {
      if (!token || !isAdmin) return;
      setUpstreamsBusy(true);
      setUpstreamsError('');
      setUpstreamsNotice('');
      try {
        const payload = cooldownSecs === null ? { clear: true } : { cooldown_secs: cooldownSecs };
        const res = await fetch(`/api/admin/ai/upstreams/${encodeURIComponent(name)}/cooldown`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(payload),
        });
        const parsed = await parseApiResponse(res);
        if (!parsed.isJson) {
          throw new Error(nonJsonErrorLabel('Update AI cooldown', res, parsed.text));
        }
        const data: unknown = parsed.data;
        if (!res.ok) {
          const message = extractApiMessage(data) || 'Failed to update upstream cooldown';
          throw new Error(message);
        }
        await fetchUpstreams();
        await fetchPerf();
      } catch (err: unknown) {
        setUpstreamsError(err instanceof Error ? err.message : String(err));
      } finally {
        setUpstreamsBusy(false);
      }
    },
    [fetchPerf, fetchUpstreams, isAdmin, token],
  );

  const refreshUpstreamCatalog = useCallback(
    async (name: string) => {
      if (!token || !isAdmin) return;
      setUpstreamsBusy(true);
      setUpstreamsError('');
      setUpstreamsNotice('');
      try {
        const res = await fetch(`/api/admin/ai/upstreams/${encodeURIComponent(name)}/catalog/refresh`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        });
        const parsed = await parseApiResponse(res);
        if (!parsed.isJson) {
          throw new Error(nonJsonErrorLabel('Refresh AI upstream catalog', res, parsed.text));
        }
        const data: unknown = parsed.data;
        if (!res.ok) {
          const message = extractApiMessage(data) || 'Failed to refresh upstream catalog';
          throw new Error(message);
        }
        const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
        const count = typeof obj.count === 'number' ? obj.count : null;
        await fetchPerf();
        await fetchModelMap();
        setUpstreamsNotice(`Catalog refreshed: ${name}${count != null ? ` (${count} models)` : ''}. Model map auto-fill (if any) is ready.`);
      } catch (err: unknown) {
        setUpstreamsError(err instanceof Error ? err.message : String(err));
      } finally {
        setUpstreamsBusy(false);
      }
    },
    [fetchModelMap, fetchPerf, isAdmin, token],
  );

  const probeUpstream = useCallback(
    async (name: string) => {
      if (!token || !isAdmin) return;
      setUpstreamsBusy(true);
      setUpstreamsError('');
      setUpstreamsNotice('');
      try {
        const res = await fetch(`/api/admin/ai/upstreams/${encodeURIComponent(name)}/probe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({}),
        });
        const parsed = await parseApiResponse(res);
        if (!parsed.isJson) {
          throw new Error(nonJsonErrorLabel('Probe AI upstream', res, parsed.text));
        }
        const data: unknown = parsed.data;
        if (!res.ok) {
          const message = extractApiMessage(data) || 'Failed to probe upstream';
          throw new Error(message);
        }
        const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
        const elapsed = typeof obj.elapsed_ms === 'number' ? obj.elapsed_ms : null;
        const url = typeof obj.url === 'string' ? obj.url : '';
        const usedModel = typeof obj.used_model === 'string' ? obj.used_model : '';
        const requestedModel = typeof obj.requested_model === 'string' ? obj.requested_model : '';
        const label = `Probe OK: ${name}${elapsed != null ? ` (${elapsed}ms)` : ''}${
          usedModel || requestedModel ? ` | model ${usedModel || requestedModel}` : ''
        }${url ? ` | ${url}` : ''} | You can ignore “catalog missing” if ping works.`;
        setUpstreamsNotice(label);
      } catch (err: unknown) {
        setUpstreamsError(err instanceof Error ? err.message : String(err));
      } finally {
        setUpstreamsBusy(false);
      }
    },
    [isAdmin, token],
  );

  const saveUpstreamModelMap = useCallback(async () => {
    if (!token || !isAdmin) return;
    if (!editingUpstreamName) return;
    setModelMapBusy(true);
    setModelMapError('');
    try {
      const catalogs = payload?.catalogs ?? [];
      const upstreamKey = String(editingUpstreamName || '').trim().toLowerCase();
      const upstreamCatalog = catalogs.find((row) => String(row?.upstreamName || '').trim().toLowerCase() === upstreamKey);
      const models = Array.isArray(upstreamCatalog?.models) ? upstreamCatalog.models.map((m) => String(m || '').trim()).filter(Boolean) : [];
      const mappingPayload: Record<string, string | null> = {};
      const hasAnyNonNull = Object.values(editUpstreamModelMap).some((value) => String(value ?? '').trim().length > 0);
      if (hasAnyNonNull && !models.length) {
        setModelMapError('No cached /models catalog for this upstream yet. Refresh catalog (or run Preflight) first.');
        setModelMapBusy(false);
        return;
      }
      const modelSet = new Set<string>(models.map((m) => m.toLowerCase()));
      for (const [canon, actual] of Object.entries(editUpstreamModelMap)) {
        const trimmed = String(actual || '').trim();
        if (trimmed && !modelSet.has(trimmed.toLowerCase())) {
          setModelMapError(`Mapping for "${canon}" must be selected from cached /models. Invalid value: "${trimmed}".`);
          setModelMapBusy(false);
          return;
        }
        mappingPayload[canon] = trimmed ? trimmed : null;
      }
      const res = await fetch('/api/admin/ai/model-map', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ mappings: { [editingUpstreamName]: mappingPayload } }),
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('Update AI model map', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to update model map';
        throw new Error(message);
      }
      const normalized = parseAIModelMap(data);
      setModelMap(normalized);
    } catch (err: unknown) {
      setModelMapError(err instanceof Error ? err.message : String(err));
    } finally {
      setModelMapBusy(false);
    }
  }, [editUpstreamModelMap, editingUpstreamName, isAdmin, payload?.catalogs, token]);

  const saveCanonicalModels = useCallback(async () => {
    if (!token || !isAdmin) return;
    const models = parseModelList(canonicalModelsDraft);
    if (!models.length) {
      setModelMapError('At least one canonical model is required.');
      return;
    }
    setModelMapBusy(true);
    setModelMapError('');
    try {
      const res = await fetch('/api/admin/ai/model-map', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ canonical_models: models }),
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('Update AI canonical models', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to update canonical models';
        throw new Error(message);
      }
      const normalized = parseAIModelMap(data);
      setModelMap(normalized);
      setCanonicalModelsTouched(false);
      canonicalModelsTouchedRef.current = false;
      setCanonicalModelsDraft(normalized.canonical_models.join('\n'));
    } catch (err: unknown) {
      setModelMapError(err instanceof Error ? err.message : String(err));
    } finally {
      setModelMapBusy(false);
    }
  }, [canonicalModelsDraft, isAdmin, token]);

  const deleteUpstream = useCallback(
    async (name: string) => {
      if (!token || !isAdmin) return;
      const ok = await confirm({
        title: `Delete upstream "${name}"?`,
        description: 'If this upstream comes from env, it will be disabled instead of removed.',
        confirmText: 'Delete',
        cancelText: 'Cancel',
        tone: 'danger',
      });
      if (!ok) return;
      setUpstreamsBusy(true);
      setUpstreamsError('');
      try {
        const res = await fetch(`/api/admin/ai/upstreams/${encodeURIComponent(name)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
        const parsed = await parseApiResponse(res);
        if (!parsed.isJson) {
          throw new Error(nonJsonErrorLabel('Delete AI upstream', res, parsed.text));
        }
        const data: unknown = parsed.data;
        if (!res.ok) {
          const message = extractApiMessage(data) || 'Failed to delete upstream';
          throw new Error(message);
        }
        setEditingUpstreamName((prev) => (prev === name ? null : prev));
        await fetchUpstreams();
        await fetchPerf();
      } catch (err: unknown) {
        setUpstreamsError(err instanceof Error ? err.message : String(err));
      } finally {
        setUpstreamsBusy(false);
      }
    },
    [confirm, fetchPerf, fetchUpstreams, isAdmin, token],
  );

  const saveDefaults = useCallback(async () => {
    if (!token || !isAdmin) return;
    const explorationTrimmed = defaultExplorationRate.trim();
    let explorationRateValue: number | null = null;
    if (explorationTrimmed) {
      const parsed = Number.parseFloat(explorationTrimmed);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 0.5) {
        setDefaultsError('Exploration rate must be a number between 0 and 0.5.');
        return;
      }
      explorationRateValue = parsed;
    }
    const minCallsTrimmed = defaultExplorationMinCalls.trim();
    let explorationMinCallsValue: number | null = null;
    if (minCallsTrimmed) {
      const parsed = Number.parseInt(minCallsTrimmed, 10);
      if (!Number.isFinite(parsed) || parsed < 0) {
        setDefaultsError('Exploration min calls must be a non-negative integer.');
        return;
      }
      explorationMinCallsValue = parsed;
    }

    const connectTimeoutTrimmed = defaultConnectTimeoutSecs.trim();
    const { value: connectTimeoutValue, ok: connectTimeoutOk } = parseOptionalPositiveInt(connectTimeoutTrimmed);
    if (!connectTimeoutOk) {
      setDefaultsError('Connect timeout must be a positive integer (seconds).');
      return;
    }
    const upstreamTimeoutTrimmed = defaultUpstreamTimeoutSecs.trim();
    const { value: upstreamTimeoutValue, ok: upstreamTimeoutOk } = parseOptionalPositiveInt(upstreamTimeoutTrimmed);
    if (!upstreamTimeoutOk) {
      setDefaultsError('Upstream timeout must be a positive integer (seconds).');
      return;
    }

    const upstreamAllowlistValue = defaultUpstreamAllowlist.trim() ? parseModelList(defaultUpstreamAllowlist) : null;
    const upstreamDenylistValue = defaultUpstreamDenylist.trim() ? parseModelList(defaultUpstreamDenylist) : null;
    const modelAllowlistValue = defaultModelAllowlist.trim() ? parseModelList(defaultModelAllowlist) : null;
    const modelDenylistValue = defaultModelDenylist.trim() ? parseModelList(defaultModelDenylist) : null;

    const serverWindowTrimmed = defaultServerRateLimitWindow.trim();
    let serverWindowValue: number | null = null;
    if (serverWindowTrimmed) {
      const parsed = Number.parseInt(serverWindowTrimmed, 10);
      if (!Number.isFinite(parsed) || parsed < 0) {
        setDefaultsError('Server rate limit window must be a non-negative integer (seconds).');
        return;
      }
      serverWindowValue = parsed;
    }
    const serverMaxTrimmed = defaultServerRateLimitMax.trim();
    let serverMaxValue: number | null = null;
    if (serverMaxTrimmed) {
      const parsed = Number.parseInt(serverMaxTrimmed, 10);
      if (!Number.isFinite(parsed) || parsed < 0) {
        setDefaultsError('Server rate limit max requests must be a non-negative integer.');
        return;
      }
      serverMaxValue = parsed;
    }
    const serverScaleCapTrimmed = defaultServerRateLimitScaleCap.trim();
    let serverScaleCapValue: number | null = null;
    if (serverScaleCapTrimmed) {
      const parsed = Number.parseInt(serverScaleCapTrimmed, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setDefaultsError('Server rate limit scale cap must be a positive integer.');
        return;
      }
      serverScaleCapValue = parsed;
    }

    setDefaultsBusy(true);
    setDefaultsError('');
    try {
      const res = await fetch('/api/admin/ai/routing', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          stream: defaultStreamMode === 'default' ? null : defaultStreamMode === 'true',
          strategy: defaultStrategy,
          upstream_name: defaultUpstreamName,
          model_priority: defaultModelPriorityMode === 'default' ? null : defaultModelPriorityMode === 'true',
          exploration_rate: explorationRateValue,
          exploration_min_calls: explorationMinCallsValue,
          connect_timeout_secs: connectTimeoutValue,
          upstream_timeout_secs: upstreamTimeoutValue,
          upstream_allowlist: upstreamAllowlistValue,
          upstream_denylist: upstreamDenylistValue,
          model_allowlist: modelAllowlistValue,
          model_denylist: modelDenylistValue,
          server_rate_limit_window_secs: serverWindowValue,
          server_rate_limit_max_requests: serverMaxValue,
          server_rate_limit_scale_by_available_upstreams:
            defaultServerRateLimitScaleMode === 'default' ? null : defaultServerRateLimitScaleMode === 'true',
          server_rate_limit_scale_cap: serverScaleCapValue,
        }),
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('Update AI routing', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to update AI routing settings';
        throw new Error(message);
      }
      const normalized = parseAIRouting(data);
      setDefaults(normalized);
      setDefaultStreamMode(
        normalized.overrides?.stream ? (normalized.stream ? 'true' : 'false') : 'default',
      );
      setDefaultStrategy(normalized.overrides?.strategy ? normalized.strategy || 'ucb' : '');
      setDefaultUpstreamName(normalized.overrides?.upstream_name ? normalized.upstream_name || '' : '');
      setDefaultModelPriorityMode(
        normalized.overrides?.model_priority ? ((normalized.model_priority ?? true) ? 'true' : 'false') : 'default',
      );
      setDefaultExplorationRate(normalized.overrides?.exploration_rate ? String(normalized.exploration_rate ?? '') : '');
      setDefaultExplorationMinCalls(
        normalized.overrides?.exploration_min_calls ? String(normalized.exploration_min_calls ?? '') : '',
      );
      setDefaultConnectTimeoutSecs(normalized.overrides?.connect_timeout_secs ? String(normalized.connect_timeout_secs ?? '') : '');
      setDefaultUpstreamTimeoutSecs(normalized.overrides?.upstream_timeout_secs ? String(normalized.upstream_timeout_secs ?? '') : '');
      setDefaultUpstreamAllowlist(
        normalized.overrides?.upstream_allowlist ? (normalized.upstream_allowlist || []).join('\n') : '',
      );
      setDefaultUpstreamDenylist(
        normalized.overrides?.upstream_denylist ? (normalized.upstream_denylist || []).join('\n') : '',
      );
      setDefaultModelAllowlist(normalized.overrides?.model_allowlist ? (normalized.model_allowlist || []).join('\n') : '');
      setDefaultModelDenylist(normalized.overrides?.model_denylist ? (normalized.model_denylist || []).join('\n') : '');
      setDefaultServerRateLimitWindow(
        normalized.overrides?.server_rate_limit_window_secs ? String(normalized.server_rate_limit_window_secs ?? '') : '',
      );
      setDefaultServerRateLimitMax(
        normalized.overrides?.server_rate_limit_max_requests ? String(normalized.server_rate_limit_max_requests ?? '') : '',
      );
      setDefaultServerRateLimitScaleMode(
        normalized.overrides?.server_rate_limit_scale_by_available_upstreams
          ? normalized.server_rate_limit_scale_by_available_upstreams
            ? 'true'
            : 'false'
          : 'default',
      );
      setDefaultServerRateLimitScaleCap(
        normalized.overrides?.server_rate_limit_scale_cap ? String(normalized.server_rate_limit_scale_cap ?? '') : '',
      );
    } catch (err: unknown) {
      setDefaultsError(err instanceof Error ? err.message : String(err));
    } finally {
      setDefaultsBusy(false);
    }
  }, [
    defaultConnectTimeoutSecs,
    defaultExplorationRate,
    defaultExplorationMinCalls,
    defaultModelPriorityMode,
    defaultModelAllowlist,
    defaultModelDenylist,
    defaultStreamMode,
    defaultUpstreamAllowlist,
    defaultUpstreamDenylist,
    defaultUpstreamName,
    defaultStrategy,
    defaultUpstreamTimeoutSecs,
    defaultServerRateLimitWindow,
    defaultServerRateLimitMax,
    defaultServerRateLimitScaleMode,
    defaultServerRateLimitScaleCap,
    isAdmin,
    token,
  ]);

  const saveHealth = useCallback(async () => {
    if (!token || !isAdmin) return;
    const penaltyTrimmed = healthPenaltyWeight.trim();
    const windowTrimmed = healthWindowMins.trim();
    const minCallsTrimmed = healthMinCalls.trim();
    let penaltyValue: number | null = null;
    let windowValue: number | null = null;
    let minCallsValue: number | null = null;
    if (penaltyTrimmed) {
      const parsed = Number.parseFloat(penaltyTrimmed);
      if (!Number.isFinite(parsed) || parsed < 0) {
        setHealthError('Penalty weight must be a non-negative number.');
        return;
      }
      penaltyValue = parsed;
    }
    if (windowTrimmed) {
      const parsed = Number.parseInt(windowTrimmed, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setHealthError('Window (mins) must be a positive integer.');
        return;
      }
      windowValue = parsed;
    }
    if (minCallsTrimmed) {
      const parsed = Number.parseInt(minCallsTrimmed, 10);
      if (!Number.isFinite(parsed) || parsed < 0) {
        setHealthError('Min calls must be a non-negative integer.');
        return;
      }
      minCallsValue = parsed;
    }
    let enabledValue: boolean | null = null;
    if (healthEnabledMode === 'true') {
      enabledValue = true;
    } else if (healthEnabledMode === 'false') {
      enabledValue = false;
    }
    setHealthBusy(true);
    setHealthError('');
    try {
      const res = await fetch('/api/admin/ai/health', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          enabled: enabledValue,
          penalty_weight: penaltyValue,
          window_mins: windowValue,
          min_calls: minCallsValue,
        }),
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('Update AI health', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to update AI health settings';
        throw new Error(message);
      }
      const normalized = parseAIHealth(data);
      setHealth(normalized);
      setHealthEnabledMode(normalized.overrides?.enabled ? (normalized.enabled ? 'true' : 'false') : 'default');
      setHealthPenaltyWeight(Number.isFinite(normalized.penalty_weight) ? String(normalized.penalty_weight) : '');
      setHealthWindowMins(Number.isFinite(normalized.window_mins) ? String(normalized.window_mins) : '');
      setHealthMinCalls(Number.isFinite(normalized.min_calls) ? String(normalized.min_calls) : '');
    } catch (err: unknown) {
      setHealthError(err instanceof Error ? err.message : String(err));
    } finally {
      setHealthBusy(false);
    }
  }, [healthEnabledMode, healthMinCalls, healthPenaltyWeight, healthWindowMins, isAdmin, token]);

  const saveModelHealth = useCallback(async () => {
    if (!token || !isAdmin) return;
    const windowTrimmed = modelHealthWindowMins.trim();
    const minCallsTrimmed = modelHealthMinCalls.trim();
    const weightTrimmed = modelHealthLatencyWeight.trim();
    let windowValue: number | null = null;
    let minCallsValue: number | null = null;
    let weightValue: number | null = null;
    if (windowTrimmed) {
      const parsed = Number.parseInt(windowTrimmed, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setModelHealthError('Window (mins) must be a positive integer.');
        return;
      }
      windowValue = parsed;
    }
    if (minCallsTrimmed) {
      const parsed = Number.parseInt(minCallsTrimmed, 10);
      if (!Number.isFinite(parsed) || parsed < 0) {
        setModelHealthError('Min calls must be a non-negative integer.');
        return;
      }
      minCallsValue = parsed;
    }
    if (weightTrimmed) {
      const parsed = Number.parseFloat(weightTrimmed);
      if (!Number.isFinite(parsed) || parsed < 0) {
        setModelHealthError('Latency weight must be a non-negative number.');
        return;
      }
      weightValue = parsed;
    }
    let enabledValue: boolean | null = null;
    if (modelHealthEnabledMode === 'true') {
      enabledValue = true;
    } else if (modelHealthEnabledMode === 'false') {
      enabledValue = false;
    }
    setModelHealthBusy(true);
    setModelHealthError('');
    try {
      const res = await fetch('/api/admin/ai/model-health', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          enabled: enabledValue,
          window_mins: windowValue,
          min_calls: minCallsValue,
          latency_weight: weightValue,
          profile: modelHealthProfile,
        }),
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('Update model health', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to update model health settings';
        throw new Error(message);
      }
      const normalized = parseAIModelHealth(data);
      setModelHealth(normalized);
      setModelHealthEnabledMode(normalized.overrides?.enabled ? (normalized.enabled ? 'true' : 'false') : 'default');
      setModelHealthWindowMins(normalized.overrides?.window_mins ? String(normalized.window_mins) : '');
      setModelHealthMinCalls(normalized.overrides?.min_calls ? String(normalized.min_calls) : '');
      setModelHealthLatencyWeight(normalized.overrides?.latency_weight ? String(normalized.latency_weight) : '');
      if (normalized.profile === 'conservative' || normalized.profile === 'aggressive' || normalized.profile === 'balanced') {
        setModelHealthProfile(normalized.profile);
      } else {
        setModelHealthProfile('balanced');
      }
    } catch (err: unknown) {
      setModelHealthError(err instanceof Error ? err.message : String(err));
    } finally {
      setModelHealthBusy(false);
    }
  }, [isAdmin, modelHealthEnabledMode, modelHealthLatencyWeight, modelHealthMinCalls, modelHealthProfile, modelHealthWindowMins, token]);

  const savePreflightSettings = useCallback(async () => {
    if (!token || !isAdmin) return;
    const intervalTrimmed = preflightSettingsIntervalSecs.trim();
    const modelsTrimmed = preflightSettingsModels.trim();
    const probeTimeoutTrimmed = preflightSettingsProbeTimeoutSecs.trim();
    const probeMaxTokensTrimmed = preflightSettingsProbeMaxTokens.trim();
    const probeMaxModelsTrimmed = preflightSettingsProbeMaxModels.trim();
    const probePromptTrimmed = preflightSettingsProbePrompt.trim();
    let enabledValue: boolean | null = null;
    if (preflightSettingsEnabledMode === 'true') {
      enabledValue = true;
    } else if (preflightSettingsEnabledMode === 'false') {
      enabledValue = false;
    }
    let probeEnabledValue: boolean | null = null;
    if (preflightSettingsProbeEnabledMode === 'true') probeEnabledValue = true;
    if (preflightSettingsProbeEnabledMode === 'false') probeEnabledValue = false;
    let intervalValue: number | null = null;
    if (intervalTrimmed) {
      const { value, ok } = parseOptionalPositiveInt(intervalTrimmed);
      if (!ok || !value) {
        setPreflightSettingsError('Interval must be a positive number.');
        return;
      }
      if (value < 60) {
        setPreflightSettingsError('Interval must be at least 60 seconds.');
        return;
      }
      intervalValue = value;
    }
    let modelsValue: string[] | null = null;
    if (modelsTrimmed) {
      const parsed = parseModelList(modelsTrimmed);
      if (!parsed.length) {
        setPreflightSettingsError('Models list is invalid.');
        return;
      }
      modelsValue = parsed;
    }
    let probeTimeoutValue: number | null = null;
    if (probeTimeoutTrimmed) {
      const { value, ok } = parseOptionalPositiveInt(probeTimeoutTrimmed);
      if (!ok || !value) {
        setPreflightSettingsError('Probe timeout must be a positive number.');
        return;
      }
      if (value < 5) {
        setPreflightSettingsError('Probe timeout must be at least 5 seconds.');
        return;
      }
      probeTimeoutValue = value;
    }
    let probeMaxTokensValue: number | null = null;
    if (probeMaxTokensTrimmed) {
      const { value, ok } = parseOptionalPositiveInt(probeMaxTokensTrimmed);
      if (!ok || !value) {
        setPreflightSettingsError('Probe max tokens must be a positive number.');
        return;
      }
      probeMaxTokensValue = value;
    }
    let probeMaxModelsValue: number | null = null;
    if (probeMaxModelsTrimmed) {
      const { value, ok } = parseOptionalPositiveInt(probeMaxModelsTrimmed);
      if (!ok || !value) {
        setPreflightSettingsError('Probe max models must be a positive number.');
        return;
      }
      if (value > 5) {
        setPreflightSettingsError('Probe max models must be at most 5.');
        return;
      }
      probeMaxModelsValue = value;
    }
    setPreflightSettingsBusy(true);
    setPreflightSettingsError('');
    try {
      const res = await fetch('/api/admin/ai/preflight', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          enabled: enabledValue,
          interval_secs: intervalValue,
          models: modelsValue ?? '',
          probe_enabled: probeEnabledValue,
          probe_timeout_secs: probeTimeoutValue,
          probe_max_tokens: probeMaxTokensValue,
          probe_max_models: probeMaxModelsValue,
          probe_prompt: probePromptTrimmed ? probePromptTrimmed : null,
        }),
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('Update AI preflight', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to update preflight settings';
        throw new Error(message);
      }
      const normalized = parseAIPreflightSettings(data);
      setPreflightSettings(normalized);
      setPreflightSettingsEnabledMode(normalized.overrides?.enabled ? (normalized.enabled ? 'true' : 'false') : 'default');
      setPreflightSettingsIntervalSecs(normalized.overrides?.interval_secs ? String(normalized.interval_secs || '') : '');
      setPreflightSettingsModels(normalized.overrides?.models ? normalized.models.join('\n') : '');
      setPreflightSettingsProbeEnabledMode(normalized.overrides?.probe_enabled ? (normalized.probe_enabled ? 'true' : 'false') : 'default');
      setPreflightSettingsProbeTimeoutSecs(normalized.overrides?.probe_timeout_secs ? String(normalized.probe_timeout_secs || '') : '');
      setPreflightSettingsProbeMaxTokens(normalized.overrides?.probe_max_tokens ? String(normalized.probe_max_tokens || '') : '');
      setPreflightSettingsProbeMaxModels(normalized.overrides?.probe_max_models ? String(normalized.probe_max_models || '') : '');
      setPreflightSettingsProbePrompt(normalized.overrides?.probe_prompt ? String(normalized.probe_prompt || '') : '');
    } catch (err: unknown) {
      setPreflightSettingsError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreflightSettingsBusy(false);
    }
  }, [
    isAdmin,
    preflightSettingsEnabledMode,
    preflightSettingsIntervalSecs,
    preflightSettingsModels,
    preflightSettingsProbeEnabledMode,
    preflightSettingsProbeMaxModels,
    preflightSettingsProbeMaxTokens,
    preflightSettingsProbePrompt,
    preflightSettingsProbeTimeoutSecs,
    token,
  ]);

  const saveCatalogFilter = useCallback(async () => {
    if (!token || !isAdmin) return;
    let enabledValue: boolean | null = null;
    if (catalogFilterEnabledMode === 'true') enabledValue = true;
    if (catalogFilterEnabledMode === 'false') enabledValue = false;

    let strictExplicitValue: boolean | null = null;
    if (catalogFilterStrictExplicitMode === 'true') strictExplicitValue = true;
    if (catalogFilterStrictExplicitMode === 'false') strictExplicitValue = false;

    let strictDefaultValue: boolean | null = null;
    if (catalogFilterStrictDefaultMode === 'true') strictDefaultValue = true;
    if (catalogFilterStrictDefaultMode === 'false') strictDefaultValue = false;

    let failOpenValue: boolean | null = null;
    if (catalogFilterFailOpenMode === 'true') failOpenValue = true;
    if (catalogFilterFailOpenMode === 'false') failOpenValue = false;

    const trimmedAge = catalogFilterMaxAgeMins.trim();
    const { value: ageValue, ok: ageOk } = parseOptionalPositiveInt(trimmedAge);
    if (!ageOk) {
      setCatalogFilterError('Max age must be a positive number.');
      return;
    }

    setCatalogFilterBusy(true);
    setCatalogFilterError('');
    try {
      const res = await fetch('/api/admin/ai/catalog-filter', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          enabled: enabledValue,
          max_age_mins: ageValue,
          strict_on_explicit: strictExplicitValue,
          strict_on_default: strictDefaultValue,
          fail_open_on_missing: failOpenValue,
        }),
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.isJson) {
        throw new Error(nonJsonErrorLabel('Update catalog filter', res, parsed.text));
      }
      const data: unknown = parsed.data;
      if (!res.ok) {
        const message = extractApiMessage(data) || 'Failed to update catalog filter settings';
        throw new Error(message);
      }
      const normalized = parseAICatalogFilter(data);
      setCatalogFilter(normalized);
      setCatalogFilterEnabledMode(normalized.overrides?.enabled ? (normalized.enabled ? 'true' : 'false') : 'default');
      setCatalogFilterMaxAgeMins(normalized.overrides?.max_age_mins ? String(normalized.max_age_mins || '') : '');
      setCatalogFilterStrictExplicitMode(normalized.overrides?.strict_on_explicit ? (normalized.strict_on_explicit ? 'true' : 'false') : 'default');
      setCatalogFilterStrictDefaultMode(normalized.overrides?.strict_on_default ? (normalized.strict_on_default ? 'true' : 'false') : 'default');
      setCatalogFilterFailOpenMode(normalized.overrides?.fail_open_on_missing ? (normalized.fail_open_on_missing ? 'true' : 'false') : 'default');
    } catch (err: unknown) {
      setCatalogFilterError(err instanceof Error ? err.message : String(err));
    } finally {
      setCatalogFilterBusy(false);
    }
  }, [
    catalogFilterEnabledMode,
    catalogFilterFailOpenMode,
    catalogFilterMaxAgeMins,
    catalogFilterStrictDefaultMode,
    catalogFilterStrictExplicitMode,
    isAdmin,
    token,
  ]);

  const clearModelCooldown = useCallback(
    async (upstreamName: string, model: string) => {
      if (!token || !isAdmin) return;
      setModelCooldownsLoading(true);
      setModelCooldownsError('');
      try {
        const res = await fetch('/api/admin/ai/model-cooldowns', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ upstream: upstreamName, model, clear: true }),
        });
        const parsed = await parseApiResponse(res);
        if (!parsed.isJson) {
          throw new Error(nonJsonErrorLabel('Clear model cooldown', res, parsed.text));
        }
        const data: unknown = parsed.data;
        if (!res.ok) {
          const message = extractApiMessage(data) || 'Failed to clear model cooldown';
          throw new Error(message);
        }
        await fetchModelCooldowns();
      } catch (err: unknown) {
        setModelCooldownsError(err instanceof Error ? err.message : String(err));
      } finally {
        setModelCooldownsLoading(false);
      }
    },
    [fetchModelCooldowns, isAdmin, token],
  );

  const requestClearAllRuntimeState = useCallback(async () => {
    if (!isAdmin) return;
    const ok = await confirm({
      title: 'Clear AI runtime state?',
      description: 'Clears persisted upstream cooldowns and model cooldowns (does not change disabled upstreams).',
      confirmText: 'Clear all',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!ok) return;
    await clearRuntimeState({});
  }, [clearRuntimeState, confirm, isAdmin]);

  const requestClearUpstreamRuntimeState = useCallback(
    async (upstreamName: string) => {
      if (!isAdmin) return;
      const name = String(upstreamName || '').trim();
      if (!name) return;
      const ok = await confirm({
        title: `Clear state for '${name}'?`,
        description: 'Clears persisted upstream cooldown + model cooldowns for this upstream only.',
        confirmText: 'Clear',
        cancelText: 'Cancel',
        tone: 'danger',
      });
      if (!ok) return;
      await clearRuntimeState({ upstream: name });
    },
    [clearRuntimeState, confirm, isAdmin],
  );

  const requestClearModelRuntimeState = useCallback(
    async (upstreamName: string, model: string) => {
      if (!isAdmin) return;
      const name = String(upstreamName || '').trim();
      const modelKey = String(model || '').trim();
      if (!name || !modelKey) return;
      await clearRuntimeState({ upstream: name, model: modelKey });
    },
    [clearRuntimeState, isAdmin],
  );

  useEffect(() => {
    void fetchPerf();
  }, [fetchPerf]);

  useEffect(() => {
    void fetchDefaults();
  }, [fetchDefaults]);

  useEffect(() => {
    void fetchHealth();
  }, [fetchHealth]);

  useEffect(() => {
    void fetchModelHealth();
  }, [fetchModelHealth]);

  useEffect(() => {
    void fetchPreflightSettings();
  }, [fetchPreflightSettings]);

  useEffect(() => {
    void fetchCatalogFilter();
  }, [fetchCatalogFilter]);

  useEffect(() => {
    void fetchModelCooldowns();
  }, [fetchModelCooldowns]);

  useEffect(() => {
    void fetchRuntimeState();
  }, [fetchRuntimeState]);

  useEffect(() => {
    void fetchUpstreams();
  }, [fetchUpstreams]);

  useEffect(() => {
    void fetchModelMap();
  }, [fetchModelMap]);

  useEffect(() => {
    persistCatalogExpandedState(expandedCatalogBlocked);
  }, [expandedCatalogBlocked]);

  useEffect(() => {
    if (!editingUpstreamName) return;
    if (!modelMap?.canonical_models?.length) return;
    const mapping = modelMap.mappings?.[String(editingUpstreamName || '').toLowerCase()] ?? {};
    setEditUpstreamModelMap((prev) => {
      const next: Record<string, string> = { ...prev };
      let changed = false;
      for (const canon of modelMap.canonical_models) {
        if (Object.prototype.hasOwnProperty.call(next, canon)) continue;
        next[canon] = mapping[canon] || '';
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [editingUpstreamName, modelMap]);

  const statRows = payload?.stats ?? EMPTY_STATS;
  const errorRows = payload?.recent_errors ?? EMPTY_ERRORS;
  const minuteRows = payload?.minute_stats ?? EMPTY_MINUTE_STATS;
  const rateRows = payload?.rates ?? EMPTY_RATES;
  const catalogs = payload?.catalogs ?? EMPTY_CATALOGS;

  const catalogByUpstreamName = useMemo(() => {
    const map = new Map<string, AIPerfCatalog>();
    for (const c of catalogs) {
      const key = String(c.upstreamName || '').trim().toLowerCase();
      if (!key) continue;
      map.set(key, c);
    }
    return map;
  }, [catalogs]);

  const editingUpstreamCatalogModels = useMemo(() => {
    const key = String(editingUpstreamName || '').trim().toLowerCase();
    if (!key) return [];
    const catalog = catalogByUpstreamName.get(key);
    const models = catalog?.models || [];
    return models.map((m) => String(m || '').trim()).filter((m) => m);
  }, [catalogByUpstreamName, editingUpstreamName]);

  const editingUpstreamCatalogModelSet = useMemo(() => {
    const set = new Set<string>();
    for (const m of editingUpstreamCatalogModels) {
      set.add(m.toLowerCase());
    }
    return set;
  }, [editingUpstreamCatalogModels]);

  const editUpstreamFallbackItems = useMemo(() => {
    const parts = String(editUpstreamModelFallbacks || '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      const key = part.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(part);
    }
    return out;
  }, [editUpstreamModelFallbacks]);

  const [expandedModelsUpstream, setExpandedModelsUpstream] = useState<string | null>(null);
  const [activeUpstreamMenuName, setActiveUpstreamMenuName] = useState<string | null>(null);
  const upstreamMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!activeUpstreamMenuName) return;
    const onMouseDown = (evt: MouseEvent) => {
      const node = upstreamMenuRef.current;
      if (!node) return;
      if (evt.target instanceof Node && node.contains(evt.target)) return;
      setActiveUpstreamMenuName(null);
    };
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') {
        setActiveUpstreamMenuName(null);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [activeUpstreamMenuName]);

  const switchTab = useCallback(
    (tab: 'upstreams' | 'routing' | 'state' | 'monitoring' | 'preflight') => {
      setActiveTab(tab);
      setExpandedModelsUpstream(null);
      setActiveUpstreamMenuName(null);
      setNewUpstreamOpen(false);
      closeEditUpstream();
    },
    [closeEditUpstream],
  );

  const rates = useMemo(() => {
    if (rateRows.length) {
      return rateRows
        .map((r) => ({
          upstreamName: r.upstreamName || 'unknown',
          upstreamHost: r.upstreamHost ?? null,
          model: r.model || '',
          mode: r.mode ?? null,
          latestBucket: r.latestBucket ?? null,
          latestCalls: Number.isFinite(r.calls1m) ? r.calls1m : 0,
          calls5m: Number.isFinite(r.calls5m) ? r.calls5m : 0,
          success5m: Number.isFinite(r.success5m) ? r.success5m : 0,
          fail5m: Number.isFinite(r.failure5m) ? r.failure5m : 0,
          avgPerMin5m: Number.isFinite(r.avgPerMin5m) ? r.avgPerMin5m : 0,
          successRate5m: formatRate(Number.isFinite(r.success5m) ? r.success5m : 0, Number.isFinite(r.calls5m) ? r.calls5m : 0),
          avgLatencyMs5m: typeof r.avgLatencyMs5m === 'number' && Number.isFinite(r.avgLatencyMs5m) ? r.avgLatencyMs5m : null,
        }))
        .sort((a, b) => b.calls5m - a.calls5m);
    }
    const now = Date.now();
    const window5m = now - 5 * 60 * 1000;
    const byKey = new Map<
      string,
      {
        upstreamName: string;
        upstreamHost?: string | null;
        model: string;
        mode?: string | null;
        latestBucket: string | null;
        latestCalls: number;
        calls5m: number;
        success5m: number;
        fail5m: number;
      }
    >();
    for (const row of minuteRows) {
      const upstreamName = row.upstreamName || 'unknown';
      const model = row.model || '';
      const mode = row.mode ?? null;
      const key = `${upstreamName}::${model}::${mode ?? ''}`;
      const prev = byKey.get(key) || {
        upstreamName,
        upstreamHost: row.upstreamHost ?? null,
        model,
        mode,
        latestBucket: null,
        latestCalls: 0,
        calls5m: 0,
        success5m: 0,
        fail5m: 0,
      };
      const t = row.bucketStart ? Date.parse(row.bucketStart) : Number.NaN;
      const total = Number.isFinite(row.totalCalls) ? row.totalCalls : 0;
      const succ = Number.isFinite(row.successCalls) ? row.successCalls : 0;
      const fail = Number.isFinite(row.failureCalls) ? row.failureCalls : 0;
      let latestBucket = prev.latestBucket;
      let latestCalls = prev.latestCalls;
      let calls5m = prev.calls5m;
      let success5m = prev.success5m;
      let fail5m = prev.fail5m;
      if (Number.isFinite(t)) {
        if (!latestBucket || t > Date.parse(latestBucket)) {
          latestBucket = row.bucketStart ?? null;
          latestCalls = total;
        }
        if (t >= window5m) {
          calls5m += total;
          success5m += succ;
          fail5m += fail;
        }
      }
      byKey.set(key, {
        ...prev,
        upstreamHost: row.upstreamHost ?? prev.upstreamHost ?? null,
        latestBucket,
        latestCalls,
        calls5m,
        success5m,
        fail5m,
      });
    }
    return Array.from(byKey.values())
      .map((r) => ({
        ...r,
        avgPerMin5m: r.calls5m / 5,
        successRate5m: formatRate(r.success5m, r.calls5m),
        avgLatencyMs5m: null as number | null,
      }))
      .sort((a, b) => b.calls5m - a.calls5m);
  }, [minuteRows, rateRows]);

  const modelHealthRows = useMemo(() => {
    return rates
      .map((row) => {
        const calls = Number.isFinite(row.calls5m) ? row.calls5m : 0;
        const success = Number.isFinite(row.success5m) ? row.success5m : 0;
        const failure = Number.isFinite(row.fail5m) ? row.fail5m : 0;
        const successRate = calls > 0 ? success / calls : null;
        return {
          ...row,
          calls,
          success,
          failure,
          successRate,
        };
      })
      .filter((row) => row.calls > 0)
      .sort((a, b) => {
        const ar = a.successRate ?? 2;
        const br = b.successRate ?? 2;
        if (ar !== br) return ar - br;
        if (a.calls !== b.calls) return b.calls - a.calls;
        return a.model.localeCompare(b.model);
      })
      .slice(0, 30);
  }, [rates]);

  const byUpstream = useMemo(() => {
    const map = new Map<string, { total: number; success: number; failure: number }>();
    for (const row of statRows) {
      const key = row.upstreamName || 'unknown';
      const prev = map.get(key) || { total: 0, success: 0, failure: 0 };
      prev.total += Number.isFinite(row.totalCalls) ? row.totalCalls : 0;
      prev.success += Number.isFinite(row.successCalls) ? row.successCalls : 0;
      prev.failure += Number.isFinite(row.failureCalls) ? row.failureCalls : 0;
      map.set(key, prev);
    }
    return Array.from(map.entries())
      .map(([name, agg]) => ({ name, ...agg }))
      .sort((a, b) => b.total - a.total);
  }, [statRows]);

  const emptyLabel = useMemo(() => {
    if (!isAdmin) return 'Admin access required.';
    if (!token) return 'Sign in required.';
    return 'No data.';
  }, [isAdmin, token]);

  return (
    <div
      ref={containerRef}
      role={variant === 'modal' ? 'dialog' : undefined}
      aria-modal={variant === 'modal' ? true : undefined}
      aria-labelledby="ai-perf-title"
      tabIndex={variant === 'modal' ? -1 : undefined}
      className={clsx(
        'rounded-lg bg-white p-6 flex flex-col min-h-0',
        variant === 'modal' ? 'w-[980px] max-h-[86vh] shadow-xl' : 'w-full border border-gray-200 shadow-sm',
      )}
      onPointerDown={
        variant === 'modal'
          ? (event) => {
              event.stopPropagation();
            }
          : undefined
      }
    >
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <Cpu className="h-5 w-5 text-slate-700" />
          <div>
            <h2 id="ai-perf-title" className="text-xl font-bold text-gray-800">
              AI Upstreams
            </h2>
            <div className="text-xs text-gray-500">Manage upstream endpoints and review health/traffic signals.</div>
          </div>
        </div>
        {variant === 'modal' && onClose && (
          <button onClick={onClose} className="text-gray-500 hover:text-gray-700" aria-label="Close">
            &times;
          </button>
        )}
      </div>

      {!isAdmin || !token ? (
        <div className="flex-1 flex items-center justify-center text-gray-500 text-sm">{emptyLabel}</div>
      ) : (
        <>
          {(error ||
            preflightError ||
            defaultsError ||
            healthError ||
            modelHealthError ||
            preflightSettingsError ||
            catalogFilterError ||
            modelCooldownsError ||
            modelMapError ||
            upstreamsError ||
            upstreamsNotice) && (
            <div className="mb-4 space-y-2">
              {error && <div className="rounded bg-red-100 px-4 py-2 text-sm text-red-700">{error}</div>}
              {preflightError && <div className="rounded bg-red-100 px-4 py-2 text-sm text-red-700">{preflightError}</div>}
              {defaultsError && <div className="rounded bg-red-100 px-4 py-2 text-sm text-red-700">{defaultsError}</div>}
              {healthError && <div className="rounded bg-red-100 px-4 py-2 text-sm text-red-700">{healthError}</div>}
              {modelHealthError && <div className="rounded bg-red-100 px-4 py-2 text-sm text-red-700">{modelHealthError}</div>}
              {preflightSettingsError && <div className="rounded bg-red-100 px-4 py-2 text-sm text-red-700">{preflightSettingsError}</div>}
              {catalogFilterError && <div className="rounded bg-red-100 px-4 py-2 text-sm text-red-700">{catalogFilterError}</div>}
              {modelCooldownsError && <div className="rounded bg-red-100 px-4 py-2 text-sm text-red-700">{modelCooldownsError}</div>}
              {modelMapError && <div className="rounded bg-red-100 px-4 py-2 text-sm text-red-700">{modelMapError}</div>}
              {upstreamsError && <div className="rounded bg-red-100 px-4 py-2 text-sm text-red-700">{upstreamsError}</div>}
              {upstreamsNotice ? (
                <div className="flex items-center justify-between gap-3 rounded bg-emerald-50 px-4 py-2 text-sm text-emerald-800">
                  <div className="min-w-0 truncate">{upstreamsNotice}</div>
                  <button
                    type="button"
                    className="shrink-0 rounded border border-emerald-200 bg-white px-2 py-1 text-xs font-semibold text-emerald-800 hover:bg-emerald-50"
                    onClick={() => setUpstreamsNotice('')}
                  >
                    Dismiss
                  </button>
                </div>
              ) : null}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                onClick={() => void fetchPerf()}
                disabled={loading}
              >
                {loading ? 'Loading...' : 'Refresh metrics'}
              </button>
              <div className="text-xs text-gray-500">
                {payload?.stats?.length ? `${payload.stats.length} stats` : ''}
                {payload?.recent_errors?.length ? ` | ${payload.recent_errors.length} recent errors` : ''}
              </div>
            </div>
            <div className="text-xs text-gray-500">
              {payload?.stats?.[0]?.updatedAt ? `Last updated: ${safeDateLabel(payload.stats[0].updatedAt)}` : ''}
            </div>
          </div>

          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center rounded-lg border border-gray-200 bg-white p-1">
              <button
                type="button"
                className={clsx(
                  'rounded-md px-3 py-1.5 text-xs font-semibold transition-colors',
                  activeTab === 'upstreams' ? 'bg-slate-900 text-white' : 'text-gray-700 hover:bg-gray-50',
                )}
                onClick={() => switchTab('upstreams')}
              >
                Upstreams{upstreams.length ? ` (${upstreams.length})` : ''}
              </button>
              <button
                type="button"
                className={clsx(
                  'rounded-md px-3 py-1.5 text-xs font-semibold transition-colors',
                  activeTab === 'routing' ? 'bg-slate-900 text-white' : 'text-gray-700 hover:bg-gray-50',
                )}
                onClick={() => switchTab('routing')}
              >
                Routing
              </button>
              <button
                type="button"
                className={clsx(
                  'rounded-md px-3 py-1.5 text-xs font-semibold transition-colors',
                  activeTab === 'state' ? 'bg-slate-900 text-white' : 'text-gray-700 hover:bg-gray-50',
                )}
                onClick={() => switchTab('state')}
              >
                State
              </button>
              <button
                type="button"
                className={clsx(
                  'rounded-md px-3 py-1.5 text-xs font-semibold transition-colors',
                  activeTab === 'monitoring' ? 'bg-slate-900 text-white' : 'text-gray-700 hover:bg-gray-50',
                )}
                onClick={() => switchTab('monitoring')}
              >
                Monitoring
              </button>
              <button
                type="button"
                className={clsx(
                  'rounded-md px-3 py-1.5 text-xs font-semibold transition-colors',
                  activeTab === 'preflight' ? 'bg-slate-900 text-white' : 'text-gray-700 hover:bg-gray-50',
                )}
                onClick={() => switchTab('preflight')}
              >
                Preflight
              </button>
            </div>
            <div className="text-xs text-gray-500">
              {activeTab === 'upstreams'
                ? 'Create, edit, enable/disable, and inspect upstream catalogs.'
                : activeTab === 'routing'
                  ? 'Configure routing for the upstream pool.'
                  : activeTab === 'state'
                    ? 'Inspect and clear persisted cooldown state.'
                  : activeTab === 'monitoring'
                    ? 'Review recent health and traffic signals.'
                    : 'Run lightweight checks for model availability.'}
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
            <div className="space-y-6">
              {activeTab === 'routing' ? (
                <section>
                  <div className="rounded-lg border border-gray-200 bg-white px-4 py-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <div className="text-sm font-semibold text-gray-900">Routing</div>
                          <div className="mt-1 text-xs text-gray-500">
                          {upstreamsLoading ? 'Loading...' : `Upstreams: ${upstreams.length} · keys: ${upstreams.filter((u) => u.has_key).length}`}
                          </div>
                        </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                          onClick={() => void fetchDefaults()}
                          disabled={defaultsLoading}
                        >
                          {defaultsLoading ? 'Loading...' : 'Reload'}
                        </button>
                        <button
                          type="button"
                          className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                          onClick={() => void saveDefaults()}
                          disabled={defaultsBusy || defaultsLoading}
                        >
                          {defaultsBusy ? 'Saving...' : 'Save'}
                        </button>
                      </div>
                    </div>

                    <div className="mt-4 rounded-md border border-slate-100 bg-slate-50 px-3 py-2 text-[11px] text-slate-700">
                      No default URL/key/model is configured here. Endpoints and credentials live in the Upstreams tab; model selection is automatic via catalogs + Model Map.
                    </div>

                    <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-3">
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-gray-700">Stream</span>
                          {defaults?.overrides?.stream ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <select
                          value={defaultStreamMode}
                          onChange={(e) => setDefaultStreamMode(e.target.value as 'default' | 'true' | 'false')}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="default">default</option>
                          <option value="true">enabled</option>
                          <option value="false">disabled</option>
                        </select>
                        <div className="text-[11px] text-gray-500">Effective: {defaults?.stream ? 'enabled' : 'disabled'}</div>
                      </div>
                    </div>

                    <div className="mt-4 rounded-lg border border-gray-200 bg-white px-4 py-4">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="text-sm font-semibold text-gray-900">Server Rate Limit (Pool)</div>
                          <div className="mt-1 text-xs text-gray-500">
                            Protects the pool when upstreams are scarce. Effective max scales by currently available upstreams (capped).
                          </div>
                        </div>
                        <div className="text-[11px] font-semibold text-gray-500">
                          {typeof defaults?.server_rate_limit_effective_max_requests === 'number'
                            ? `effective max: ${defaults.server_rate_limit_effective_max_requests} / ${(defaults?.server_rate_limit_window_secs ?? 300)}s`
                            : ''}
                          {typeof defaults?.server_rate_limit_available_upstreams === 'number'
                            ? ` | available: ${defaults.server_rate_limit_available_upstreams}`
                            : ''}
                        </div>
                      </div>

                      <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-4">
                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <label className="text-xs font-semibold text-gray-700">Window (secs)</label>
                            {defaults?.overrides?.server_rate_limit_window_secs ? (
                              <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                            ) : null}
                          </div>
                          <input
                            value={defaultServerRateLimitWindow}
                            onChange={(e) => setDefaultServerRateLimitWindow(e.target.value)}
                            className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                            placeholder={defaults?.server_rate_limit_window_secs != null ? String(defaults.server_rate_limit_window_secs) : '300'}
                            inputMode="numeric"
                          />
                          <div className="text-[11px] text-gray-500">Set empty to use default. Set 0 to disable.</div>
                        </div>

                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <label className="text-xs font-semibold text-gray-700">Max requests</label>
                            {defaults?.overrides?.server_rate_limit_max_requests ? (
                              <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                            ) : null}
                          </div>
                          <input
                            value={defaultServerRateLimitMax}
                            onChange={(e) => setDefaultServerRateLimitMax(e.target.value)}
                            className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                            placeholder={defaults?.server_rate_limit_max_requests != null ? String(defaults.server_rate_limit_max_requests) : '20'}
                            inputMode="numeric"
                          />
                          <div className="text-[11px] text-gray-500">Base max (before scaling). Set 0 to disable.</div>
                        </div>

                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <label className="text-xs font-semibold text-gray-700">Scale by available</label>
                            {defaults?.overrides?.server_rate_limit_scale_by_available_upstreams ? (
                              <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                            ) : null}
                          </div>
                          <select
                            value={defaultServerRateLimitScaleMode}
                            onChange={(e) =>
                              setDefaultServerRateLimitScaleMode(e.target.value as 'default' | 'true' | 'false')
                            }
                            className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                          >
                            <option value="default">default</option>
                            <option value="true">enabled</option>
                            <option value="false">disabled</option>
                          </select>
                          <div className="text-[11px] text-gray-500">Effective max = base max × min(available, cap).</div>
                        </div>

                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <label className="text-xs font-semibold text-gray-700">Scale cap</label>
                            {defaults?.overrides?.server_rate_limit_scale_cap ? (
                              <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                            ) : null}
                          </div>
                          <input
                            value={defaultServerRateLimitScaleCap}
                            onChange={(e) => setDefaultServerRateLimitScaleCap(e.target.value)}
                            className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                            placeholder={defaults?.server_rate_limit_scale_cap != null ? String(defaults.server_rate_limit_scale_cap) : '3'}
                            inputMode="numeric"
                          />
                          <div className="text-[11px] text-gray-500">Caps scaling when you have many upstreams.</div>
                        </div>
                      </div>
                    </div>

                    <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-3">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Routing strategy</label>
                          {defaults?.overrides?.strategy ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <select
                          value={defaultStrategy}
                          onChange={(e) => setDefaultStrategy(e.target.value)}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="">default (ucb)</option>
                          <option value="ucb">ucb (auto)</option>
                          <option value="priority">priority</option>
                          <option value="round_robin">round_robin</option>
                          <option value="adaptive">adaptive</option>
                          <option value="adaptive_latency">adaptive_latency</option>
                        </select>
                        <div className="text-[11px] text-gray-500">Effective: {defaults?.strategy || 'ucb'}</div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Pinned upstream</label>
                          {defaults?.overrides?.upstream_name ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <select
                          value={defaultUpstreamName}
                          onChange={(e) => setDefaultUpstreamName(e.target.value)}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="">auto (strategy)</option>
                          {upstreams.map((up) => (
                            <option key={up.name} value={up.name}>
                              {up.name}
                            </option>
                          ))}
                        </select>
                        <div className="text-[11px] text-gray-500">Optional. Forces a specific upstream when available; otherwise falls back to auto.</div>
                      </div>

                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-gray-700">Model priority</span>
                          {defaults?.overrides?.model_priority ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <select
                          value={defaultModelPriorityMode}
                          onChange={(e) => setDefaultModelPriorityMode(e.target.value as 'default' | 'true' | 'false')}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="default">default (enabled)</option>
                          <option value="true">enabled</option>
                          <option value="false">disabled</option>
                        </select>
                      </div>
                    </div>

                    <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-3">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Exploration rate</label>
                          {defaults?.overrides?.exploration_rate ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <input
                          value={defaultExplorationRate}
                          onChange={(e) => setDefaultExplorationRate(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder={defaults?.exploration_rate != null ? String(defaults.exploration_rate) : '0.05'}
                          inputMode="decimal"
                        />
                        <div className="text-[11px] text-gray-500">0-0.5. Only used for ucb.</div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Exploration min calls</label>
                          {defaults?.overrides?.exploration_min_calls ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <input
                          value={defaultExplorationMinCalls}
                          onChange={(e) => setDefaultExplorationMinCalls(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder={defaults?.exploration_min_calls != null ? String(defaults.exploration_min_calls) : '20'}
                          inputMode="numeric"
                        />
                        <div className="text-[11px] text-gray-500">Disable exploration until enough calls exist.</div>
                      </div>

                      <div className="space-y-3">
                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <label className="text-xs font-semibold text-gray-700">Connect timeout (secs)</label>
                            {defaults?.overrides?.connect_timeout_secs ? (
                              <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                            ) : null}
                          </div>
                          <input
                            value={defaultConnectTimeoutSecs}
                            onChange={(e) => setDefaultConnectTimeoutSecs(e.target.value)}
                            className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                            placeholder={defaults?.connect_timeout_secs != null ? String(defaults.connect_timeout_secs) : '10'}
                            inputMode="numeric"
                          />
                          <div className="text-[11px] text-gray-500">Used in pool mode when multiple upstreams are available.</div>
                        </div>
                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <label className="text-xs font-semibold text-gray-700">Upstream timeout (secs)</label>
                            {defaults?.overrides?.upstream_timeout_secs ? (
                              <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                            ) : null}
                          </div>
                          <input
                            value={defaultUpstreamTimeoutSecs}
                            onChange={(e) => setDefaultUpstreamTimeoutSecs(e.target.value)}
                            className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                            placeholder={defaults?.upstream_timeout_secs != null ? String(defaults.upstream_timeout_secs) : '120'}
                            inputMode="numeric"
                          />
                          <div className="text-[11px] text-gray-500">Keeps failover responsive; 1-upstream mode uses the global timeout.</div>
                        </div>
                      </div>
                    </div>

                  <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-xs font-semibold text-gray-700">Upstream allowlist</label>
                        {defaults?.overrides?.upstream_allowlist ? (
                          <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                        ) : null}
                      </div>
                      <textarea
                        value={defaultUpstreamAllowlist}
                        onChange={(e) => setDefaultUpstreamAllowlist(e.target.value)}
                        className="h-20 w-full resize-none rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                        placeholder="One upstream name per line (or comma-separated)."
                      />
                      <div className="text-[11px] text-gray-500">
                        Empty = allow all. Effective: {(defaults?.upstream_allowlist || []).join(', ') || 'all'}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-xs font-semibold text-gray-700">Upstream denylist</label>
                        {defaults?.overrides?.upstream_denylist ? (
                          <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                        ) : null}
                      </div>
                      <textarea
                        value={defaultUpstreamDenylist}
                        onChange={(e) => setDefaultUpstreamDenylist(e.target.value)}
                        className="h-20 w-full resize-none rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                        placeholder="Upstreams to exclude."
                      />
                      <div className="text-[11px] text-gray-500">Effective: {(defaults?.upstream_denylist || []).join(', ') || 'none'}</div>
                    </div>
                  </div>

                  <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-xs font-semibold text-gray-700">Model allowlist</label>
                        {defaults?.overrides?.model_allowlist ? (
                          <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                        ) : null}
                      </div>
                      <textarea
                        value={defaultModelAllowlist}
                        onChange={(e) => setDefaultModelAllowlist(e.target.value)}
                        className="h-20 w-full resize-none rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                        placeholder="One model per line (or comma-separated)."
                      />
                      <div className="text-[11px] text-gray-500">Empty = allow all. Effective: {(defaults?.model_allowlist || []).join(', ') || 'all'}</div>
                    </div>
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-xs font-semibold text-gray-700">Model denylist</label>
                        {defaults?.overrides?.model_denylist ? (
                          <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                        ) : null}
                      </div>
                      <textarea
                        value={defaultModelDenylist}
                        onChange={(e) => setDefaultModelDenylist(e.target.value)}
                        className="h-20 w-full resize-none rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                        placeholder="Models to exclude."
                      />
                      <div className="text-[11px] text-gray-500">Effective: {(defaults?.model_denylist || []).join(', ') || 'none'}</div>
                    </div>
                  </div>

                    <div className="mt-4 rounded-lg border border-gray-200 bg-white px-4 py-4">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <div className="text-sm font-semibold text-gray-900">Health Scoring</div>
                          <div className="mt-1 text-xs text-gray-500">
                            {healthLoading ? 'Loading...' : health ? `Enabled: ${health.enabled ? 'YES' : 'NO'}` : '-'}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                            onClick={() => void fetchHealth()}
                            disabled={healthLoading}
                          >
                            {healthLoading ? 'Loading...' : 'Reload'}
                          </button>
                          <button
                            type="button"
                            className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                            onClick={() => void saveHealth()}
                            disabled={healthBusy || healthLoading}
                          >
                            {healthBusy ? 'Saving...' : 'Save'}
                          </button>
                        </div>
                      </div>

                      <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-4">
                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-gray-700">Enabled</span>
                            {health?.overrides?.enabled ? (
                              <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                            ) : null}
                          </div>
                          <select
                            value={healthEnabledMode}
                            onChange={(e) => setHealthEnabledMode(e.target.value as 'default' | 'true' | 'false')}
                            className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                          >
                            <option value="default">default</option>
                            <option value="true">enabled</option>
                            <option value="false">disabled</option>
                          </select>
                          <div className="text-[11px] text-gray-500">Apply health score to priority ordering.</div>
                        </div>

                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <label className="text-xs font-semibold text-gray-700">Penalty weight</label>
                            {health?.overrides?.penalty_weight ? (
                              <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                            ) : null}
                          </div>
                          <input
                            type="number"
                            value={healthPenaltyWeight}
                            onChange={(e) => setHealthPenaltyWeight(e.target.value)}
                            className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                            placeholder="100"
                          />
                        </div>

                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <label className="text-xs font-semibold text-gray-700">Window (mins)</label>
                            {health?.overrides?.window_mins ? (
                              <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                            ) : null}
                          </div>
                          <input
                            type="number"
                            value={healthWindowMins}
                            onChange={(e) => setHealthWindowMins(e.target.value)}
                            className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                            placeholder="30"
                          />
                        </div>

                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <label className="text-xs font-semibold text-gray-700">Min calls</label>
                            {health?.overrides?.min_calls ? (
                              <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                            ) : null}
                          </div>
                          <input
                            type="number"
                            value={healthMinCalls}
                            onChange={(e) => setHealthMinCalls(e.target.value)}
                            className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                            placeholder="6"
                          />
                        </div>
                      </div>
                    <div className="mt-2 text-xs text-gray-500">
                      Lower scores (higher failure rates) reduce effective priority. Use "default" or blank fields to clear overrides.
                    </div>
                  </div>

                  <div className="mt-4 rounded-lg border border-gray-200 bg-white px-4 py-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="text-sm font-semibold text-gray-900">Model Health Scoring</div>
                        <div className="mt-1 text-xs text-gray-500">
                          {modelHealthLoading ? 'Loading...' : modelHealth ? `Enabled: ${modelHealth.enabled ? 'YES' : 'NO'}` : '-'}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                          onClick={() => void fetchModelHealth()}
                          disabled={modelHealthLoading}
                        >
                          {modelHealthLoading ? 'Loading...' : 'Reload'}
                        </button>
                        <button
                          type="button"
                          className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                          onClick={() => {
                            setModelHealthEnabledMode('default');
                            setModelHealthProfile('balanced');
                            setModelHealthWindowMins('');
                            setModelHealthMinCalls('');
                            setModelHealthLatencyWeight('');
                          }}
                          disabled={modelHealthBusy || modelHealthLoading}
                        >
                          Reset
                        </button>
                        <button
                          type="button"
                          className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                          onClick={() => void saveModelHealth()}
                          disabled={modelHealthBusy || modelHealthLoading}
                        >
                          {modelHealthBusy ? 'Saving...' : 'Save'}
                        </button>
                      </div>
                    </div>

                    <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-5">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-gray-700">Enabled</span>
                          {modelHealth?.overrides?.enabled ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <select
                          value={modelHealthEnabledMode}
                          onChange={(e) => setModelHealthEnabledMode(e.target.value as 'default' | 'true' | 'false')}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="default">default</option>
                          <option value="true">enabled</option>
                          <option value="false">disabled</option>
                        </select>
                        <div className="text-[11px] text-gray-500">Controls model ordering inside an upstream.</div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Profile</label>
                          {modelHealth?.overrides?.profile ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <select
                          value={modelHealthProfile}
                          onChange={(e) => setModelHealthProfile(e.target.value as 'balanced' | 'conservative' | 'aggressive')}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="balanced">balanced</option>
                          <option value="conservative">conservative</option>
                          <option value="aggressive">aggressive</option>
                        </select>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Window (mins)</label>
                          {modelHealth?.overrides?.window_mins ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <input
                          type="number"
                          value={modelHealthWindowMins}
                          onChange={(e) => setModelHealthWindowMins(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder="30"
                        />
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Min calls</label>
                          {modelHealth?.overrides?.min_calls ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <input
                          type="number"
                          value={modelHealthMinCalls}
                          onChange={(e) => setModelHealthMinCalls(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder="6"
                        />
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Latency weight</label>
                          {modelHealth?.overrides?.latency_weight ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <input
                          type="number"
                          value={modelHealthLatencyWeight}
                          onChange={(e) => setModelHealthLatencyWeight(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder="0"
                        />
                      </div>
                    </div>
                    <div className="mt-2 text-xs text-gray-500">
                      Profile presets adjust defaults unless overridden. Latency weight 0 means success-rate only.
                    </div>
                    <div className="mt-3 rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-[11px] text-gray-600">
                      <div className="font-semibold text-gray-700">Formula</div>
                      <div>score = success_rate - (avg_latency_ms/1000 * latency_weight)</div>
                      <div>eligible if calls &gt;= min_calls; otherwise keep original order</div>
                      <div className="mt-1">
                        current: window {modelHealth?.window_mins ?? '-'}m, min_calls {modelHealth?.min_calls ?? '-'}, latency_weight{' '}
                        {modelHealth?.latency_weight ?? '-'}, profile {modelHealth?.profile || 'balanced'}
                      </div>
                    </div>
                  </div>

                  <div className="mt-4 rounded-lg border border-gray-200 bg-white px-4 py-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="text-sm font-semibold text-gray-900">Canonical Models (Whitelist)</div>
                        <div className="mt-1 text-xs text-gray-500">
                          {modelMapLoading
                            ? 'Loading...'
                            : modelMap?.canonical_models?.length
                              ? `${modelMap.canonical_models.length} models${modelMap.updated_at ? ` - Updated ${safeDateLabel(modelMap.updated_at)}` : ''}${canonicalModelsTouched ? ' - Unsaved changes' : ''}`
                              : 'No canonical models configured yet.'}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                          onClick={() => {
                            setCanonicalModelsTouched(false);
                            canonicalModelsTouchedRef.current = false;
                            void fetchModelMap();
                          }}
                          disabled={modelMapLoading || modelMapBusy}
                        >
                          {modelMapLoading ? 'Loading...' : 'Reload'}
                        </button>
                        <button
                          type="button"
                          className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                          onClick={() => void saveCanonicalModels()}
                          disabled={modelMapBusy || modelMapLoading}
                        >
                          {modelMapBusy ? 'Saving...' : 'Save'}
                        </button>
                      </div>
                    </div>
                    <div className="mt-3 space-y-2">
                      <textarea
                        rows={4}
                        value={canonicalModelsDraft}
                        onChange={(e) => {
                          setCanonicalModelsDraft(e.target.value);
                          setCanonicalModelsTouched(true);
                          canonicalModelsTouchedRef.current = true;
                        }}
                        className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                        placeholder={canonicalModelsPlaceholder}
                      />
                      <div className="text-[11px] text-gray-500">One per line or comma-separated. Used for routing + preflight + mapping.</div>
                    </div>
                  </div>

                  <div className="mt-4 rounded-lg border border-gray-200 bg-white px-4 py-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="text-sm font-semibold text-gray-900">Scheduled Preflight</div>
                        <div className="mt-1 text-xs text-gray-500">
                          {preflightSettingsLoading ? 'Loading...' : preflightSettings ? `Enabled: ${preflightSettings.enabled ? 'YES' : 'NO'}` : '-'}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                          onClick={() => void fetchPreflightSettings()}
                          disabled={preflightSettingsLoading || preflightSettingsBusy}
                        >
                          {preflightSettingsLoading ? 'Loading...' : 'Reload'}
                        </button>
                        <button
                          type="button"
                          className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                          onClick={() => void savePreflightSettings()}
                          disabled={preflightSettingsBusy || preflightSettingsLoading}
                        >
                          {preflightSettingsBusy ? 'Saving...' : 'Save'}
                        </button>
                      </div>
                    </div>

                    <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-3">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-gray-700">Enabled</span>
                          {preflightSettings?.overrides?.enabled ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <select
                          value={preflightSettingsEnabledMode}
                          onChange={(e) => setPreflightSettingsEnabledMode(e.target.value as 'default' | 'true' | 'false')}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="default">default</option>
                          <option value="true">enabled</option>
                          <option value="false">disabled</option>
                        </select>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Interval (secs)</label>
                          {preflightSettings?.overrides?.interval_secs ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <input
                          type="number"
                          value={preflightSettingsIntervalSecs}
                          onChange={(e) => setPreflightSettingsIntervalSecs(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder="1800"
                        />
                      </div>

                      <div className="space-y-1 lg:col-span-3">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Models (optional)</label>
                          {preflightSettings?.overrides?.models ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <textarea
                          rows={3}
                          value={preflightSettingsModels}
                          onChange={(e) => setPreflightSettingsModels(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder={'blank uses canonical models'}
                        />
                        <div className="text-[11px] text-gray-500">One per line or comma-separated. Blank uses the canonical whitelist.</div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-gray-700">Probe models</span>
                          {preflightSettings?.overrides?.probe_enabled ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <select
                          value={preflightSettingsProbeEnabledMode}
                          onChange={(e) => setPreflightSettingsProbeEnabledMode(e.target.value as 'default' | 'true' | 'false')}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="default">default</option>
                          <option value="true">enabled</option>
                          <option value="false">disabled</option>
                        </select>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Probe timeout (secs)</label>
                          {preflightSettings?.overrides?.probe_timeout_secs ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <input
                          type="number"
                          value={preflightSettingsProbeTimeoutSecs}
                          onChange={(e) => setPreflightSettingsProbeTimeoutSecs(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder={String(preflightSettings?.probe_timeout_secs || 20)}
                        />
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Probe max tokens</label>
                          {preflightSettings?.overrides?.probe_max_tokens ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <input
                          type="number"
                          value={preflightSettingsProbeMaxTokens}
                          onChange={(e) => setPreflightSettingsProbeMaxTokens(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder={String(preflightSettings?.probe_max_tokens || 16)}
                        />
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Probe max models</label>
                          {preflightSettings?.overrides?.probe_max_models ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <input
                          type="number"
                          value={preflightSettingsProbeMaxModels}
                          onChange={(e) => setPreflightSettingsProbeMaxModels(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder={String(preflightSettings?.probe_max_models || 2)}
                        />
                      </div>

                      <div className="space-y-1 lg:col-span-2">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Probe prompt (optional)</label>
                          {preflightSettings?.overrides?.probe_prompt ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <input
                          value={preflightSettingsProbePrompt}
                          onChange={(e) => setPreflightSettingsProbePrompt(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder={String(preflightSettings?.probe_prompt || 'Reply with exactly: pong')}
                        />
                      </div>
                    </div>

                    <div className="mt-3 text-xs text-gray-500">
                      {preflightSettings?.status ? (
                        <>
                          <span>{preflightSettings.status.running ? 'Status: running' : 'Status: idle'}</span>
                          {preflightSettings.status.last_run_at ? ` - Last run ${safeDateLabel(preflightSettings.status.last_run_at)}` : ''}
                          {typeof preflightSettings.status.ok_count === 'number' && typeof preflightSettings.status.upstream_count === 'number'
                            ? ` - OK ${preflightSettings.status.ok_count}/${preflightSettings.status.upstream_count}`
                            : ''}
                          {preflightSettings.status.last_error ? ` - Error: ${preflightSettings.status.last_error}` : ''}
                        </>
                      ) : (
                        'No status yet.'
                      )}
                    </div>
                  </div>

                  <div className="mt-4 rounded-lg border border-gray-200 bg-white px-4 py-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="text-sm font-semibold text-gray-900">Catalog Filter</div>
                        <div className="mt-1 text-xs text-gray-500">
                          {catalogFilterLoading
                            ? 'Loading...'
                            : catalogFilter
                              ? `Enabled: ${catalogFilter.enabled ? 'YES' : 'NO'}`
                              : 'No catalog filter settings loaded.'}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                          onClick={() => void fetchCatalogFilter()}
                          disabled={catalogFilterLoading || catalogFilterBusy}
                        >
                          {catalogFilterLoading ? 'Loading...' : 'Reload'}
                        </button>
                        <button
                          type="button"
                          className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                          onClick={() => void saveCatalogFilter()}
                          disabled={catalogFilterBusy || catalogFilterLoading}
                        >
                          {catalogFilterBusy ? 'Saving...' : 'Save'}
                        </button>
                      </div>
                    </div>

                    <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-5">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-gray-700">Enabled</span>
                          {catalogFilter?.overrides?.enabled ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <select
                          value={catalogFilterEnabledMode}
                          onChange={(e) => setCatalogFilterEnabledMode(e.target.value as 'default' | 'true' | 'false')}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="default">default</option>
                          <option value="true">enabled</option>
                          <option value="false">disabled</option>
                        </select>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Max age (mins)</label>
                          {catalogFilter?.overrides?.max_age_mins ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <input
                          type="number"
                          value={catalogFilterMaxAgeMins}
                          onChange={(e) => setCatalogFilterMaxAgeMins(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder="60"
                        />
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Strict explicit</label>
                          {catalogFilter?.overrides?.strict_on_explicit ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <select
                          value={catalogFilterStrictExplicitMode}
                          onChange={(e) => setCatalogFilterStrictExplicitMode(e.target.value as 'default' | 'true' | 'false')}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="default">default</option>
                          <option value="true">true</option>
                          <option value="false">false</option>
                        </select>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Strict default</label>
                          {catalogFilter?.overrides?.strict_on_default ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <select
                          value={catalogFilterStrictDefaultMode}
                          onChange={(e) => setCatalogFilterStrictDefaultMode(e.target.value as 'default' | 'true' | 'false')}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="default">default</option>
                          <option value="true">true</option>
                          <option value="false">false</option>
                        </select>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-semibold text-gray-700">Fail open</label>
                          {catalogFilter?.overrides?.fail_open_on_missing ? (
                            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">Override</span>
                          ) : null}
                        </div>
                        <select
                          value={catalogFilterFailOpenMode}
                          onChange={(e) => setCatalogFilterFailOpenMode(e.target.value as 'default' | 'true' | 'false')}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="default">default</option>
                          <option value="true">true</option>
                          <option value="false">false</option>
                        </select>
                      </div>
                    </div>

                    <div className="mt-2 text-xs text-gray-500">
                      Filters upstreams using preflight catalogs. Strict explicit applies when a model is specified.
                    </div>
                  </div>

                  <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
                  <div className="rounded-lg border border-gray-200 bg-white px-4 py-4">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="text-sm font-semibold text-gray-900">Current Effective Policy</div>
                          <div className="mt-1 text-xs text-gray-500">What the backend applies for default AI routing.</div>
                        </div>
                        <div className="text-[11px] font-semibold text-gray-500">
                          {defaults ? `strategy: ${defaults.strategy || 'ucb'}` : '-'}
                        </div>
                      </div>

                      <div className="mt-3 space-y-2 text-sm text-gray-700">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-gray-600">Primary upstream</span>
                          <span className="rounded-full bg-gray-50 px-2 py-0.5 text-[11px] font-semibold text-gray-700">
                            {defaults?.upstream_name ? defaults.upstream_name : 'auto (by strategy)'}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-gray-600">Failover</span>
                          <span className="text-xs text-gray-600">If the primary fails, requests fall back to other upstreams in pool order.</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-gray-600">Model selection</span>
                          <span className="text-xs text-gray-600">
                            {defaults?.model_priority
                              ? 'Auto mode prefers the canonical model order from the model map.'
                              : 'Auto mode does not apply the canonical model priority order.'}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-gray-600">Per-upstream hint</span>
                          <span className="text-xs text-gray-600">Each upstream can define a preferred model + fallback chain.</span>
                        </div>
                      </div>
                    </div>

                    <div className="rounded-lg border border-gray-200 bg-white px-4 py-4">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="text-sm font-semibold text-gray-900">Routing Preview</div>
                          <div className="mt-1 text-xs text-gray-500">Simulate upstream order and model candidates.</div>
                        </div>
                        <button
                          type="button"
                          className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                          onClick={() => void runRoutingPreview()}
                          disabled={routingPreviewBusy}
                        >
                          {routingPreviewBusy ? 'Running...' : 'Preview'}
                        </button>
                      </div>

                      {routingPreviewError ? <div className="mt-3 rounded bg-red-100 px-3 py-2 text-sm text-red-700">{routingPreviewError}</div> : null}

                      <div className="mt-3 grid grid-cols-1 gap-3">
                        <div className="grid grid-cols-1 gap-3 lg:grid-cols-5">
                          <div className="space-y-1 lg:col-span-2">
                            <label className="text-xs font-semibold text-gray-700">Requested model (optional)</label>
                            <input
                              value={previewRequestedModel}
                              onChange={(e) => setPreviewRequestedModel(e.target.value)}
                              className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                              placeholder="auto"
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="text-xs font-semibold text-gray-700">Mode</label>
                            <select
                              value={previewMode}
                              onChange={(e) => setPreviewMode(e.target.value as 'auto' | 'chat_only' | 'responses_only')}
                              className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                            >
                              <option value="auto">auto</option>
                              <option value="chat_only">chat_only</option>
                              <option value="responses_only">responses_only</option>
                            </select>
                          </div>
                          <div className="space-y-1">
                            <label className="text-xs font-semibold text-gray-700">Model health</label>
                            <select
                              value={previewModelHealthOverride}
                              onChange={(e) => setPreviewModelHealthOverride(e.target.value as 'default' | 'true' | 'false')}
                              className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                            >
                              <option value="default">default</option>
                              <option value="true">enabled</option>
                              <option value="false">disabled</option>
                            </select>
                          </div>
                          <div className="space-y-1">
                            <label className="text-xs font-semibold text-gray-700">Health profile</label>
                            <select
                              value={previewModelHealthProfile}
                              onChange={(e) => setPreviewModelHealthProfile(e.target.value as 'default' | 'balanced' | 'conservative' | 'aggressive')}
                              className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                            >
                              <option value="default">default</option>
                              <option value="balanced">balanced</option>
                              <option value="conservative">conservative</option>
                              <option value="aggressive">aggressive</option>
                            </select>
                          </div>
                        </div>

                        <label className="flex items-center gap-2 text-sm text-gray-700">
                          <input type="checkbox" checked={previewExplicitModel} onChange={(e) => setPreviewExplicitModel(e.target.checked)} />
                          Treat requested model as explicit (use fallback chain)
                        </label>
                      </div>

                      {routingPreview ? (
                        <div className="mt-3 rounded-lg border border-gray-200 bg-white overflow-hidden">
                          <div className="flex flex-wrap items-center justify-between gap-2 bg-gray-50 px-3 py-2 text-xs">
                            <div className="font-semibold text-gray-700">Upstream routing</div>
                            <div className="text-gray-500">
                              strategy: {routingPreview.result.strategy || 'priority'} | model priority:{' '}
                              {routingPreview.result.model_priority_enabled ? 'enabled' : 'disabled'}
                              {routingPreview.effective.strategy ? ` | effective: ${routingPreview.effective.strategy}` : ''}
                              {routingPreview.effective.strategy === 'ucb' && typeof routingPreview.effective.exploration_rate === 'number'
                                ? ` (eps=${routingPreview.effective.exploration_rate.toFixed(2)})`
                                : ''}
                              {typeof routingPreview.effective.exploration_min_calls === 'number'
                                ? ` | min calls: ${routingPreview.effective.exploration_min_calls}`
                                : ''}
                              {routingPreview.effective.upstream_allowlist?.length ? ` | up allow: ${routingPreview.effective.upstream_allowlist.length}` : ''}
                              {routingPreview.effective.upstream_denylist?.length ? ` | up deny: ${routingPreview.effective.upstream_denylist.length}` : ''}
                              {routingPreview.effective.model_allowlist?.length ? ` | model allow: ${routingPreview.effective.model_allowlist.length}` : ''}
                              {routingPreview.effective.model_denylist?.length ? ` | model deny: ${routingPreview.effective.model_denylist.length}` : ''}
                            </div>
                          </div>
                          <div className="divide-y divide-gray-100">
                            {routingPreview.result.upstream_attempts.map((row, idx) => {
                              const catalogBlocked = Boolean(row.catalog_filter_applied && row.catalog_filter_allowed === false);
                              const attempted = Boolean(row.attempted);
                              const attemptIndex = typeof row.attempt_index === 'number' ? row.attempt_index : attempted ? idx + 1 : null;
                              const excludedReasons = (row.excluded_reasons || []).map(formatRoutingReason).filter(Boolean);
                              const excludedReasonLabel = excludedReasons.join(', ');
                              const upstreamKey = String(row.name || '').toLowerCase() || `idx:${idx}`;
                              const catalogExpanded = Boolean(expandedCatalogBlocked[upstreamKey]);
                              const catalogReason = formatCatalogFilterReason(row.catalog_filter_reason);
                              const catalogUpdated = row.catalog_updated_at ? safeDateLabel(row.catalog_updated_at) : '';
                              const catalogCount = typeof row.catalog_models_count === 'number' ? row.catalog_models_count : null;
                              const metaParts: string[] = [];
                              const auto = row.auto_upstream;
                              if (routingPreview.effective.strategy === 'ucb' && auto && Number.isFinite(auto.score)) {
                                metaParts.push(`auto score ${auto.score.toFixed(3)}`);
                                if (Number.isFinite(auto.reward)) metaParts.push(`reward ${auto.reward.toFixed(3)}`);
                                if (Number.isFinite(auto.ucb_bonus)) metaParts.push(`ucb ${auto.ucb_bonus.toFixed(3)}`);
                              }
                              if (!attempted) {
                                metaParts.push(excludedReasonLabel ? `excluded: ${excludedReasonLabel}` : 'excluded');
                              }
                              if (row.catalog_filter_applied && catalogReason) {
                                metaParts.push(`filter: ${catalogReason}`);
                              }
                              if (catalogCount && catalogCount > 0) {
                                metaParts.push(`${catalogCount} models`);
                              }
                              if (catalogUpdated) {
                                metaParts.push(`updated ${catalogUpdated}`);
                              }
                              const metaLabel = metaParts.join(' | ');
                              return (
                                <div
                                  key={`${row.name}-${idx}`}
                                  className={clsx(
                                    'px-3 py-2 text-sm',
                                    !attempted ? 'bg-gray-50/70 opacity-80' : '',
                                    catalogBlocked && !catalogExpanded ? 'bg-rose-50/40 opacity-70' : catalogBlocked ? 'bg-rose-50/40' : '',
                                  )}
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex min-w-0 items-center gap-2">
                                      <div className="text-xs font-semibold text-gray-500">{attemptIndex || '-'}</div>
                                      <div className="truncate font-semibold text-gray-900">{row.name}</div>
                                      {row.primary ? (
                                        <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">primary</span>
                                      ) : null}
                                      {!attempted ? (
                                        <span
                                          className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-semibold text-gray-700"
                                          title={excludedReasonLabel || undefined}
                                        >
                                          excluded
                                        </span>
                                      ) : null}
                                      {row.disabled ? (
                                        <span className="rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-700">disabled</span>
                                      ) : null}
                                      {!row.disabled && row.cooldown_until_epoch ? (
                                        <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-700">cooldown</span>
                                      ) : null}
                                      {!row.disabled && row.quarantine_until_epoch ? (
                                        <span className="rounded-full bg-purple-50 px-2 py-0.5 text-[10px] font-semibold text-purple-700">quarantine</span>
                                      ) : null}
                                      {row.catalog_filter_applied ? (
                                        <span
                                          className={clsx(
                                            'rounded-full px-2 py-0.5 text-[10px] font-semibold',
                                            row.catalog_filter_allowed ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700',
                                          )}
                                          title={catalogReason || undefined}
                                        >
                                          {row.catalog_filter_allowed ? 'catalog ok' : 'catalog blocked'}
                                        </span>
                                      ) : null}
                                      {catalogBlocked ? (
                                        <button
                                          type="button"
                                          className="rounded-full border border-rose-200 bg-white px-2 py-0.5 text-[10px] font-semibold text-rose-700 hover:bg-rose-50"
                                          onClick={() =>
                                            setExpandedCatalogBlocked((prev) => ({
                                              ...prev,
                                              [upstreamKey]: !catalogExpanded,
                                            }))
                                          }
                                        >
                                          {catalogExpanded ? 'hide models' : 'show models'}
                                        </button>
                                      ) : null}
                                    </div>
                                    <div className="text-[11px] text-gray-500">{row.mode || 'auto'}</div>
                                  </div>
                                  {metaLabel ? <div className="mt-1 text-[11px] text-gray-500">{metaLabel}</div> : null}
                                  {catalogBlocked && !catalogExpanded ? (
                                    <div className="mt-1 text-xs text-rose-700">Catalog blocked; model candidates collapsed.</div>
                                  ) : row.model_candidates?.length ? (
                                    <div className="mt-1 flex flex-wrap gap-1">
                                      {row.model_candidates.slice(0, 6).map((m) => {
                                        const stats = row.model_scores?.[m];
                                        const parts: string[] = [];
                                        if (stats && typeof stats.calls5m === 'number') {
                                          parts.push(`${stats.calls5m} calls`);
                                        }
                                        if (stats && typeof stats.successRate5m === 'number') {
                                          parts.push(`${Math.round(stats.successRate5m * 100)}% success`);
                                        }
                                        if (stats && typeof stats.avgLatencyMs5m === 'number') {
                                          parts.push(`${Math.round(stats.avgLatencyMs5m)}ms avg`);
                                        }
                                        if (stats && typeof stats.score === 'number') {
                                          parts.push(`score ${stats.score.toFixed(3)}`);
                                        } else if (stats && stats.eligible === false && row.model_health_min_calls) {
                                          parts.push(`min ${row.model_health_min_calls} calls`);
                                        }
                                        const windowMins = row.model_health_window_mins ? `${row.model_health_window_mins}m` : '5m';
                                        const profile = row.model_health_profile ? ` (${row.model_health_profile})` : '';
                                        const header = row.model_health_enabled === false ? 'model health off' : `${windowMins}${profile}`;
                                        const title = parts.length ? `${header}: ${parts.join(' / ')}` : header;
                                        return (
                                          <span
                                            key={`${row.name}-${m}`}
                                            className="rounded-full border border-gray-200 bg-gray-50 px-2 py-0.5 text-[10px] font-semibold text-gray-700"
                                            title={title}
                                          >
                                            {m}
                                          </span>
                                        );
                                      })}
                                    </div>
                                  ) : (
                                    <div className="mt-1 text-xs text-gray-500">No model candidates.</div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </div>
                  </div>
                </section>
              ) : null}

              {activeTab === 'state' ? (
                <section>
                  <div className="rounded-lg border border-gray-200 bg-white px-4 py-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="text-sm font-semibold text-gray-900">Runtime State</div>
                        <div className="mt-1 text-xs text-gray-500">
                          Persisted cooldowns across restarts (<span className="font-mono">data/ai_upstreams_state.json</span>).
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                          onClick={() => void fetchRuntimeState()}
                          disabled={runtimeStateLoading || runtimeStateBusy}
                        >
                          {runtimeStateLoading ? 'Loading...' : 'Reload'}
                        </button>
                        <button
                          type="button"
                          className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                          onClick={() => void requestClearAllRuntimeState()}
                          disabled={runtimeStateLoading || runtimeStateBusy}
                        >
                          Clear all
                        </button>
                      </div>
                    </div>

                    {runtimeStateError ? <div className="mt-3 text-xs text-red-600">{runtimeStateError}</div> : null}

                    <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
                      <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-xs font-semibold text-gray-800">Upstream cooldowns</div>
                          <div className="text-[11px] text-gray-500">{safeDateLabel(runtimeState?.updated_at || null)}</div>
                        </div>

                        {runtimeState?.health && Object.keys(runtimeState.health).length ? (
                          <div className="mt-2 space-y-2">
                            {Object.entries(runtimeState.health)
                              .map(([name, rec]) => ({ name, rec }))
                              .sort((a, b) => {
                                const nowEpoch = Date.now() / 1000;
                                const aUntil = typeof a.rec?.cooldown_until_epoch === 'number' ? a.rec.cooldown_until_epoch : 0;
                                const bUntil = typeof b.rec?.cooldown_until_epoch === 'number' ? b.rec.cooldown_until_epoch : 0;
                                const aQuarantine = typeof a.rec?.quarantine_until_epoch === 'number' ? a.rec.quarantine_until_epoch : 0;
                                const bQuarantine = typeof b.rec?.quarantine_until_epoch === 'number' ? b.rec.quarantine_until_epoch : 0;
                                const aBlocked = Math.max(aUntil, aQuarantine);
                                const bBlocked = Math.max(bUntil, bQuarantine);
                                const aRemain = aBlocked > nowEpoch ? aBlocked - nowEpoch : 0;
                                const bRemain = bBlocked > nowEpoch ? bBlocked - nowEpoch : 0;
                                if (aRemain !== bRemain) return bRemain - aRemain;
                                return String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' });
                              })
                              .map(({ name, rec }) => {
                                const nowEpoch = Date.now() / 1000;
                                const until = typeof rec?.cooldown_until_epoch === 'number' ? rec.cooldown_until_epoch : 0;
                                const remaining = until > nowEpoch ? Math.max(0, Math.ceil(until - nowEpoch)) : 0;
                                const quarantineUntil = typeof rec?.quarantine_until_epoch === 'number' ? rec.quarantine_until_epoch : 0;
                                const quarantineRemaining = quarantineUntil > nowEpoch ? Math.max(0, Math.ceil(quarantineUntil - nowEpoch)) : 0;
                                const failures = typeof rec?.consecutive_failures === 'number' ? rec.consecutive_failures : 0;
                                const lastStatus = typeof rec?.last_status === 'number' ? rec.last_status : null;
                                const lastError = typeof rec?.last_error === 'string' ? rec.last_error : '';
                                const lastSuccess = formatEpochAge(rec?.last_success_epoch);
                                const lastSuccessModel = typeof rec?.last_success_model === 'string' ? rec.last_success_model : '';
                                return (
                                  <div key={name} className="rounded-md border border-gray-200 bg-white px-3 py-2">
                                    <div className="flex items-start justify-between gap-2">
                                      <div className="min-w-0">
                                        <div className="truncate text-xs font-semibold text-gray-900" title={name}>
                                          {name}
                                        </div>
                                        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-gray-600">
                                          <span>Cooldown: {remaining > 0 ? formatCooldownRemaining(remaining) : '—'}</span>
                                          <span>Quarantine: {quarantineRemaining > 0 ? formatCooldownRemaining(quarantineRemaining) : '—'}</span>
                                          <span>Failures: {failures}</span>
                                          {lastStatus !== null ? <span>Status: {lastStatus}</span> : null}
                                          {lastSuccess ? <span>Last OK: {lastSuccess}</span> : null}
                                        </div>
                                        {lastSuccessModel ? (
                                          <div className="mt-1 line-clamp-2 text-[11px] text-gray-500" title={lastSuccessModel}>
                                            Last OK model: <span className="font-mono">{lastSuccessModel}</span>
                                          </div>
                                        ) : null}
                                        {lastError ? (
                                          <div className="mt-1 line-clamp-2 text-[11px] text-gray-500" title={lastError}>
                                            {lastError}
                                          </div>
                                        ) : null}
                                      </div>
                                      <button
                                        type="button"
                                        className="shrink-0 rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                                        onClick={() => void requestClearUpstreamRuntimeState(name)}
                                        disabled={runtimeStateBusy}
                                      >
                                        Clear
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                          </div>
                        ) : (
                          <div className="mt-2 text-xs text-gray-600">No persisted upstream cooldowns.</div>
                        )}
                      </div>

                      <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-xs font-semibold text-gray-800">Model cooldowns</div>
                          <button
                            type="button"
                            className="rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                            onClick={() => void fetchModelCooldowns()}
                            disabled={modelCooldownsLoading || runtimeStateBusy}
                            title="Refresh in-memory model cooldowns"
                          >
                            Reload
                          </button>
                        </div>

                        {runtimeState?.models && Object.keys(runtimeState.models).length ? (
                          <div className="mt-2 space-y-2">
                            {Object.entries(runtimeState.models)
                              .map(([name, models]) => ({ name, models }))
                              .sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' }))
                              .map(({ name, models }) => {
                                const entries = Object.entries(models || {})
                                  .map(([modelKey, until]) => ({ modelKey, until }))
                                  .sort((a, b) => a.modelKey.localeCompare(b.modelKey, undefined, { sensitivity: 'base' }));
                                if (!entries.length) return null;
                                return (
                                  <div key={name} className="rounded-md border border-gray-200 bg-white px-3 py-2">
                                    <div className="flex items-start justify-between gap-2">
                                      <div className="min-w-0">
                                        <div className="truncate text-xs font-semibold text-gray-900" title={name}>
                                          {name}
                                        </div>
                                        <div className="mt-1 flex flex-wrap gap-1.5">
                                          {entries.map(({ modelKey, until }) => {
                                            const nowEpoch = Date.now() / 1000;
                                            const remaining = until > nowEpoch ? Math.max(0, Math.ceil(until - nowEpoch)) : 0;
                                            return (
                                              <button
                                                key={`${name}-${modelKey}`}
                                                type="button"
                                                className="inline-flex items-center gap-1 rounded-full border border-gray-200 bg-gray-50 px-2 py-0.5 text-[10px] font-semibold text-gray-700 hover:bg-gray-100 disabled:opacity-50"
                                                onClick={() => void requestClearModelRuntimeState(name, modelKey)}
                                                disabled={runtimeStateBusy}
                                                title={`Clear model cooldown (${remaining > 0 ? formatCooldownRemaining(remaining) : '—'})`}
                                              >
                                                <span className="font-mono">{modelKey}</span>
                                                <span className="text-gray-500">{remaining > 0 ? formatCooldownRemaining(remaining) : '—'}</span>
                                                <Trash2 className="h-3 w-3" />
                                              </button>
                                            );
                                          })}
                                        </div>
                                      </div>
                                      <button
                                        type="button"
                                        className="shrink-0 rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                                        onClick={() => void requestClearUpstreamRuntimeState(name)}
                                        disabled={runtimeStateBusy}
                                      >
                                        Clear all
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                          </div>
                        ) : (
                          <div className="mt-2 text-xs text-gray-600">No persisted model cooldowns.</div>
                        )}
                      </div>
                    </div>

                    <div className="mt-4 rounded-lg border border-gray-200 bg-gray-50 p-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <div className="text-xs font-semibold text-gray-800">Routing Explain (Recent)</div>
                          <div className="mt-0.5 text-[11px] text-gray-500">
                            Reads <span className="font-mono">logs/ai/ai_requests.jsonl</span> via <span className="font-mono">/api/admin/ai/logs</span>.
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                            onClick={() => void fetchAiLogs()}
                            disabled={aiLogsLoading || runtimeStateBusy}
                          >
                            {aiLogsLoading ? 'Loading...' : 'Reload'}
                          </button>
                        </div>
                      </div>

                      <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
                        <div className="space-y-1">
                          <label className="text-[11px] font-semibold text-gray-700">Request ID (optional)</label>
                          <input
                            value={aiLogsRequestId}
                            onChange={(e) => setAiLogsRequestId(e.target.value)}
                            placeholder="req-..."
                            className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[11px] font-semibold text-gray-700">Limit</label>
                          <input
                            type="number"
                            value={aiLogsLimit}
                            onChange={(e) => setAiLogsLimit(e.target.value)}
                            className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                            min={1}
                            max={2000}
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[11px] font-semibold text-gray-700">Include all stages</label>
                          <div className="flex items-center gap-2 rounded-md border border-gray-200 bg-white px-3 py-2">
                            <input
                              type="checkbox"
                              checked={aiLogsIncludeAll}
                              onChange={(e) => setAiLogsIncludeAll(Boolean(e.target.checked))}
                            />
                            <span className="text-sm text-gray-700">include_all</span>
                          </div>
                        </div>
                      </div>

                      {aiLogsError ? <div className="mt-2 text-xs text-red-600">{aiLogsError}</div> : null}

                      {aiLogs?.entries?.length ? (
                        <div className="mt-3 rounded-md border border-gray-200 bg-white">
                          <div className="divide-y divide-gray-100">
                            {aiLogs.entries.slice(0, 200).map((entry, idx) => {
                              const stage = String(entry.stage || entry.label || '');
                              const requestId = String(entry.request_id || entry.requestId || '');
                              const ts = String(entry.timestamp || '');
                              const source = String(entry._source_file || '');
                              const summaryParts: string[] = [];
                              const chosenUpstream = entry.chosen_upstream;
                              if (typeof chosenUpstream === 'string' && chosenUpstream) summaryParts.push(`up=${chosenUpstream}`);
                              const chosenModel = entry.chosen_model;
                              if (typeof chosenModel === 'string' && chosenModel) summaryParts.push(`model=${chosenModel}`);
                              const status = entry.status;
                              if (typeof status === 'number') summaryParts.push(`status=${status}`);
                              const elapsed = entry.elapsed_ms ?? entry.elapsedMs;
                              if (typeof elapsed === 'number') summaryParts.push(`ms=${elapsed}`);
                              return (
                                <div key={`${requestId}-${stage}-${idx}`} className="px-3 py-2 text-xs">
                                  <div className="flex flex-wrap items-start justify-between gap-2">
                                    <div className="min-w-0">
                                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                        <span className="font-mono text-[11px] text-gray-500">{ts || '—'}</span>
                                        {requestId ? <span className="font-mono text-[11px] text-gray-700">{requestId}</span> : null}
                                        {stage ? (
                                          <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-semibold text-gray-700">
                                            {stage}
                                          </span>
                                        ) : null}
                                        {summaryParts.length ? (
                                          <span className="text-[11px] text-gray-600">{summaryParts.join(' ')}</span>
                                        ) : null}
                                      </div>
                                      {'excluded_upstreams' in entry ? (
                                        <div className="mt-1 text-[11px] text-gray-500">
                                          excluded_upstreams: <span className="font-mono">{JSON.stringify(entry.excluded_upstreams)}</span>
                                        </div>
                                      ) : null}
                                    </div>
                                    {source ? <div className="text-[11px] text-gray-400">{source}</div> : null}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ) : aiLogsLoading ? (
                        <div className="mt-3 text-xs text-gray-600">Loading...</div>
                      ) : (
                        <div className="mt-3 text-xs text-gray-600">No log entries found.</div>
                      )}
                    </div>
                  </div>
                </section>
              ) : null}

              {activeTab === 'monitoring' ? (
                <>
                  <section>
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                      {byUpstream.slice(0, 3).map((row) => (
                        <div key={row.name} className="rounded-lg border border-gray-200 bg-white px-4 py-3">
                          <div className="text-sm font-semibold text-gray-900">{row.name}</div>
                          <div className="mt-1 text-xs text-gray-600">
                            {row.total} calls | {formatRate(row.success, row.total)} success | {row.failure} failures
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                  <section>
                    <div className="mb-2 flex items-center justify-between">
                      <div>
                        <div className="text-sm font-semibold text-gray-800">Request Rate (5m avg)</div>
                        <div className="mt-0.5 text-xs text-gray-500">Top 30 rows by calls in the last 5 minutes.</div>
                      </div>
                      <div className="text-xs text-gray-500">{minuteRows.length ? `${minuteRows.length} minute buckets` : ''}</div>
                    </div>
                    {rates.length === 0 ? (
                      <div className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-4 text-sm text-gray-600">No rate data.</div>
                    ) : (
                      <div className="rounded-lg border border-gray-200 bg-white overflow-x-auto">
                        <div className="grid grid-cols-[140px_190px_90px_90px_110px_160px] bg-gray-50 px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                          <div>Upstream</div>
                          <div>Model</div>
                          <div className="text-right">Avg/min</div>
                          <div className="text-right">5m calls</div>
                          <div className="text-right">Avg ms</div>
                          <div>Latest bucket</div>
                        </div>
                        <div className="divide-y divide-gray-100">
                          {rates.slice(0, 30).map((row) => (
                            <div
                              key={`${row.upstreamName}-${row.model}-${row.mode || 'auto'}`}
                              className="grid grid-cols-[140px_190px_90px_90px_110px_160px] px-3 py-2 text-xs"
                              title={`${row.successRate5m} success in last 5m`}
                            >
                              <div className="truncate font-semibold text-gray-900" title={row.upstreamHost || row.upstreamName}>
                                {row.upstreamName}
                              </div>
                              <div className="truncate font-mono text-[11px] text-gray-700" title={row.model}>
                                {row.model || '—'}
                              </div>
                              <div className="text-right text-gray-700">{Number.isFinite(row.avgPerMin5m) ? row.avgPerMin5m.toFixed(1) : '—'}</div>
                              <div className="text-right text-gray-700">{row.calls5m}</div>
                              <div className="text-right text-gray-700">{row.avgLatencyMs5m == null ? '—' : Math.round(row.avgLatencyMs5m)}</div>
                              <div className="text-gray-500">{safeDateLabel(row.latestBucket)}</div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </section>
                  <section>
                    <div className="mb-2 flex items-center justify-between">
                      <div>
                        <div className="text-sm font-semibold text-gray-800">Model Health (5m)</div>
                        <div className="mt-0.5 text-xs text-gray-500">
                          Worst success rates across active models{modelHealth?.window_mins ? ` (window ${modelHealth.window_mins}m)` : ''}.
                        </div>
                      </div>
                      <div className="text-xs text-gray-500">{modelHealthRows.length ? `${modelHealthRows.length} rows` : ''}</div>
                    </div>
                    {modelHealthRows.length === 0 ? (
                      <div className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-4 text-sm text-gray-600">No model health data.</div>
                    ) : (
                      <div className="rounded-lg border border-gray-200 bg-white overflow-x-auto">
                        <div className="grid grid-cols-[140px_220px_90px_80px_80px_90px] bg-gray-50 px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                          <div>Upstream</div>
                          <div>Model</div>
                          <div className="text-right">Success</div>
                          <div className="text-right">Calls</div>
                          <div className="text-right">Failures</div>
                          <div className="text-right">Avg ms</div>
                        </div>
                        <div className="divide-y divide-gray-100">
                          {modelHealthRows.map((row) => {
                            const upstreamKey = String(row.upstreamName || '').toLowerCase();
                            const cooldowns = modelCooldowns[upstreamKey] || [];
                            const onCooldown = cooldowns.some(
                              (item) => item.model.toLowerCase() === String(row.model || '').toLowerCase() && item.remaining_secs > 0,
                            );
                            return (
                              <div
                                key={`${row.upstreamName}-${row.model}-${row.mode || 'auto'}-health`}
                                className="grid grid-cols-[140px_220px_90px_80px_80px_90px] px-3 py-2 text-xs"
                              >
                                <div className="truncate font-semibold text-gray-900" title={row.upstreamHost || row.upstreamName}>
                                  {row.upstreamName}
                                </div>
                                <div className="flex items-center gap-2">
                                  <span className="truncate font-mono text-[11px] text-gray-700" title={row.model}>
                                    {row.model || '-'}
                                  </span>
                                  {onCooldown ? (
                                    <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-700">cooldown</span>
                                  ) : null}
                                </div>
                                <div className="text-right text-gray-700">{formatRate(row.success, row.calls)}</div>
                                <div className="text-right text-gray-700">{row.calls}</div>
                                <div className="text-right text-gray-700">{row.failure}</div>
                                <div className="text-right text-gray-700">{row.avgLatencyMs5m == null ? '-' : Math.round(row.avgLatencyMs5m)}</div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </section>
                  <section>
                    <div className="mb-2 flex items-center justify-between">
                      <div className="text-sm font-semibold text-gray-800">Stats</div>
                      <div className="text-xs text-gray-500">{statRows.length ? `${statRows.length} rows` : ''}</div>
                    </div>
                    {loading ? (
                      <div className="flex justify-center py-10">
                        <Loader2 className="h-8 w-8 animate-spin text-blue-600" />
                      </div>
                    ) : statRows.length === 0 ? (
                      <div className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-6 text-sm text-gray-600">{emptyLabel}</div>
                    ) : (
                      <div className="rounded-lg border border-gray-200 bg-white overflow-x-auto">
                        <div className="grid grid-cols-[140px_190px_1fr_90px_90px_90px] bg-gray-50 px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                          <div>Upstream</div>
                          <div>Model</div>
                          <div>Last Error</div>
                          <div className="text-right">Success</div>
                          <div className="text-right">Fail</div>
                          <div className="text-right">Last</div>
                        </div>
                        <div className="divide-y divide-gray-100">
                          {statRows.map((row, idx) => {
                            const total = Number.isFinite(row.totalCalls) ? row.totalCalls : 0;
                            const success = Number.isFinite(row.successCalls) ? row.successCalls : 0;
                            const fail = Number.isFinite(row.failureCalls) ? row.failureCalls : 0;
                            const successRate = formatRate(success, total);
                            const err = (row.lastError || '').trim();
                            const status = row.lastStatus ?? null;
                            const statusTone =
                              status == null
                                ? 'text-gray-400'
                                : status >= 200 && status < 300
                                  ? 'text-green-700'
                                  : status >= 400 && status < 500
                                    ? 'text-amber-700'
                                    : 'text-red-700';
                            return (
                              <div
                                key={`${row.upstreamName}-${row.model}-${row.mode || 'auto'}-${idx}`}
                                className={clsx(
                                  'grid grid-cols-[140px_190px_1fr_90px_90px_90px] px-3 py-2 text-xs',
                                  idx % 2 ? 'bg-white' : 'bg-gray-50/40',
                                )}
                              >
                                <div className="truncate font-semibold text-gray-900" title={row.upstreamHost || row.upstreamName}>
                                  {row.upstreamName}
                                </div>
                                <div className="truncate font-mono text-[11px] text-gray-700" title={row.model}>
                                  {row.model}
                                </div>
                                <div className="truncate text-gray-600" title={err || undefined}>
                                  {err || '—'}
                                </div>
                                <div className="text-right text-gray-700" title={`Total: ${total}`}>
                                  {success} <span className="text-gray-400">({successRate})</span>
                                </div>
                                <div className="text-right text-gray-700">{fail}</div>
                                <div className={clsx('text-right font-semibold', statusTone)}>{status ?? '—'}</div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </section>
                  <section>
                    <div className="mb-2 flex items-center justify-between">
                      <div className="text-sm font-semibold text-gray-800">Recent Errors</div>
                      <div className="text-xs text-gray-500">{errorRows.length ? `${errorRows.length} rows` : ''}</div>
                    </div>
                    {errorRows.length === 0 ? (
                      <div className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-4 text-sm text-gray-600">No errors recorded.</div>
                    ) : (
                      <div className="rounded-lg border border-gray-200 bg-white overflow-x-auto">
                        <div className="grid grid-cols-[120px_110px_1fr_120px_160px] bg-gray-50 px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                          <div>Upstream</div>
                          <div>Status</div>
                          <div>Message</div>
                          <div>Stage</div>
                          <div>At</div>
                        </div>
                        <div className="divide-y divide-gray-100">
                          {errorRows.slice(0, 120).map((row) => (
                            <div key={row.id} className="grid grid-cols-[120px_110px_1fr_120px_160px] px-3 py-2 text-xs">
                              <div className="truncate font-semibold text-gray-900">{row.upstreamName || '—'}</div>
                              <div className="font-mono text-[11px] text-gray-700">{row.status ?? '—'}</div>
                              <div className="truncate text-gray-600" title={row.message || undefined}>
                                {row.message || '—'}
                              </div>
                              <div className="truncate text-gray-600" title={row.stage}>
                                {row.stage}
                              </div>
                              <div className="text-gray-500">{safeDateLabel(row.createdAt)}</div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </section>
                </>
              ) : null}

              {activeTab === 'upstreams' ? (
                <section>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3">
                  <div className="text-sm font-semibold text-gray-800">Upstreams</div>
                  <div className="hidden sm:flex items-center gap-2">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
                      <input
                        value={upstreamsQuery}
                        onChange={(e) => setUpstreamsQuery(e.target.value)}
                        className="w-56 rounded-md border border-gray-200 bg-white pl-7 pr-2 py-1.5 text-xs text-gray-700 placeholder:text-gray-400"
                        placeholder="Search name or URL"
                      />
                    </div>
                    <select
                      value={upstreamsSortKey}
                      onChange={(e) =>
                        setUpstreamsSortKey(e.target.value as 'health_score' | 'success_rate' | 'latency' | 'priority' | 'name')
                      }
                      className="rounded-md border border-gray-200 bg-white px-2 py-1.5 text-xs text-gray-700"
                      aria-label="Sort upstreams"
                    >
                      <option value="health_score">Sort: health score</option>
                      <option value="success_rate">Sort: success rate</option>
                      <option value="latency">Sort: latency</option>
                      <option value="priority">Sort: priority</option>
                      <option value="name">Sort: name</option>
                    </select>
                    <label className="flex items-center gap-2 text-xs text-gray-600">
                      <input
                        type="checkbox"
                        checked={upstreamsShowDisabled}
                        onChange={(e) => setUpstreamsShowDisabled(e.target.checked)}
                      />
                      Show disabled
                    </label>
                    <div className="text-xs text-gray-400">{filteredUpstreams.length}/{upstreams.length}</div>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="inline-flex items-center gap-2 rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                    onClick={() => void fetchUpstreams()}
                    disabled={upstreamsLoading || upstreamsBusy}
                  >
                    <RefreshCw className={clsx('h-3.5 w-3.5', upstreamsLoading ? 'animate-spin' : '')} />
                    Reload
                  </button>
                  <button
                    type="button"
                    className="inline-flex items-center gap-2 rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                    onClick={() => void exportConfig()}
                    disabled={upstreamsLoading || upstreamsBusy}
                  >
                    <Download className="h-3.5 w-3.5" />
                    Export
                  </button>
                  <select
                    value={configImportMode}
                    onChange={(e) => setConfigImportMode(e.target.value as 'merge' | 'replace')}
                    className="rounded-md border border-gray-200 bg-white px-2 py-1.5 text-xs text-gray-700"
                    disabled={upstreamsLoading || upstreamsBusy}
                    aria-label="Import mode"
                  >
                    <option value="merge">Import: merge</option>
                    <option value="replace">Import: replace</option>
                  </select>
                  <button
                    type="button"
                    className="inline-flex items-center gap-2 rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                    onClick={beginImportConfig}
                    disabled={upstreamsLoading || upstreamsBusy}
                  >
                    <Upload className="h-3.5 w-3.5" />
                    Import
                  </button>
                  <input
                    ref={configImportInputRef}
                    type="file"
                    accept="application/json"
                    className="hidden"
                    onChange={handleImportConfigFile}
                  />
                  <button
                    type="button"
                    className="inline-flex items-center gap-2 rounded-md bg-green-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-green-700 disabled:opacity-50"
                    onClick={() => setNewUpstreamOpen((prev) => !prev)}
                    disabled={upstreamsLoading || upstreamsBusy}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add
                  </button>
                </div>
              </div>

              <div className="mb-3 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900">
                Configure per-upstream model mapping via <span className="font-semibold">Edit</span> → <span className="font-semibold">Model mapping</span> (pick ids from cached <span className="font-mono">/models</span>; choose <span className="font-mono">null</span> to disable a canonical model on this upstream).
              </div>

              {newUpstreamOpen ? (
                <div className="mb-3 rounded-lg border border-gray-200 bg-white p-3">
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
                    <div className="space-y-1">
                      <label className="text-xs font-semibold text-gray-700">Name</label>
                      <input
                        value={newUpstreamName}
                        onChange={(e) => setNewUpstreamName(e.target.value)}
                        className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                        placeholder="upstream_1"
                      />
                    </div>
                    <div className="space-y-1 lg:col-span-2">
                      <label className="text-xs font-semibold text-gray-700">URL</label>
                      <input
                        value={newUpstreamUrl}
                        onChange={(e) => setNewUpstreamUrl(e.target.value)}
                        className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                        placeholder="https://example.com/v1"
                      />
                    </div>
                    <div className="space-y-1 lg:col-span-2">
                      <label className="text-xs font-semibold text-gray-700">Key</label>
                      <input
                        type="password"
                        value={newUpstreamKey}
                        onChange={(e) => setNewUpstreamKey(e.target.value)}
                        className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                        placeholder="API key"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-semibold text-gray-700">Mode</label>
                      <select
                        value={newUpstreamMode}
                        onChange={(e) => setNewUpstreamMode(e.target.value as 'auto' | 'chat_only' | 'responses_only')}
                        className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                      >
                        <option value="auto">auto</option>
                        <option value="chat_only">chat_only</option>
                        <option value="responses_only">responses_only</option>
                      </select>
                    </div>
                      <div className="space-y-1">
                        <label className="text-xs font-semibold text-gray-700">Stream</label>
                        <select
                          value={newUpstreamStream === null ? 'inherit' : newUpstreamStream ? 'true' : 'false'}
                          onChange={(e) => {
                            const v = e.target.value;
                            setNewUpstreamStream(v === 'inherit' ? null : v === 'true');
                          }}
                          className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                        >
                          <option value="inherit">inherit</option>
                          <option value="true">enabled</option>
                          <option value="false">disabled</option>
                        </select>
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-semibold text-gray-700">Priority</label>
                        <input
                          type="number"
                          value={newUpstreamPriority}
                          onChange={(e) => setNewUpstreamPriority(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder="0"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-semibold text-gray-700">Rate limit window (secs)</label>
                        <input
                          type="number"
                          value={newUpstreamRateLimitWindow}
                          onChange={(e) => setNewUpstreamRateLimitWindow(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder="60"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-semibold text-gray-700">Rate limit max requests</label>
                        <input
                          type="number"
                          value={newUpstreamRateLimitMax}
                          onChange={(e) => setNewUpstreamRateLimitMax(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder="100"
                        />
                      </div>
                      <div className="space-y-1 lg:col-span-2">
                        <label className="text-xs font-semibold text-gray-700">Preferred model</label>
                        <input
                          value={newUpstreamPreferredModel}
                          onChange={(e) => setNewUpstreamPreferredModel(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder="Set after creating (Refresh /models, then Edit)"
                          disabled
                        />
                        <div className="text-xs text-gray-500">Create upstream first, then Refresh /models and configure preferred/fallback models from the catalog.</div>
                      </div>
                      <div className="space-y-1 lg:col-span-2">
                        <label className="text-xs font-semibold text-gray-700">Model fallbacks (comma-separated)</label>
                        <input
                          value={newUpstreamModelFallbacks}
                          onChange={(e) => setNewUpstreamModelFallbacks(e.target.value)}
                          className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                          placeholder="Set after creating (Refresh /models, then Edit)"
                          disabled
                        />
                      </div>
                      <div className="flex items-end justify-end gap-2 lg:col-span-2">
                      <button
                        type="button"
                        className="rounded-md border border-gray-200 bg-white px-3 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                          onClick={() => {
                            setNewUpstreamOpen(false);
                            setNewUpstreamName('');
                            setNewUpstreamUrl('');
                            setNewUpstreamKey('');
                            setNewUpstreamMode('auto');
                            setNewUpstreamStream(null);
                            setNewUpstreamPriority('');
                            setNewUpstreamRateLimitWindow('');
                            setNewUpstreamRateLimitMax('');
                            setNewUpstreamPreferredModel('');
                            setNewUpstreamModelFallbacks('');
                          }}
                        disabled={upstreamsBusy}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="rounded-md bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                        onClick={() => void createUpstream()}
                        disabled={upstreamsBusy}
                      >
                        {upstreamsBusy ? 'Working…' : 'Create'}
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}

              {upstreamsLoading ? (
                <div className="flex justify-center py-6">
                  <Loader2 className="h-6 w-6 animate-spin text-blue-600" />
                </div>
              ) : upstreams.length === 0 ? (
                <div className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-4 text-sm text-gray-600">
                  No upstreams. Click Add to create one, or Import to load a saved config.
                </div>
              ) : filteredUpstreams.length === 0 ? (
                <div className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-4 text-sm text-gray-600">
                  No upstreams match your filter.
                </div>
              ) : (
                <div className="rounded-lg border border-gray-200 overflow-hidden bg-white">
                  <div className="hidden lg:grid lg:grid-cols-12 bg-gray-50 px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-gray-500 lg:sticky lg:top-0 lg:z-10">
                    <div className="lg:col-span-3">Upstream</div>
                    <div className="lg:col-span-4">URL</div>
                    <div className="lg:col-span-2">Mode</div>
                    <div className="lg:col-span-1">Stream</div>
                    <div className="lg:col-span-2 text-right">Actions</div>
                  </div>
                  <div className="divide-y divide-gray-100">
                    {filteredUpstreams.map((row, idx) => {
                      const scoreValue = typeof row.health_score === 'number' && Number.isFinite(row.health_score) ? row.health_score : null;
                      const successRate =
                        typeof row.window_success_rate === 'number' && Number.isFinite(row.window_success_rate) ? row.window_success_rate : null;
                      const avgLatency =
                        typeof row.window_avg_latency_ms === 'number' && Number.isFinite(row.window_avg_latency_ms) ? row.window_avg_latency_ms : null;
                      const windowCalls =
                        typeof row.window_total_calls === 'number' && Number.isFinite(row.window_total_calls) ? row.window_total_calls : null;
                      const windowMins = typeof row.window_mins === 'number' && Number.isFinite(row.window_mins) ? row.window_mins : null;
                      const catalogEntry = catalogByUpstreamName.get(String(row.name || '').toLowerCase());
                      const catalogUpdatedLabel = catalogEntry?.updatedAt ? safeDateLabel(catalogEntry.updatedAt) : '';
                      const catalogAgeMins = getCatalogAgeMins(catalogEntry?.updatedAt || null);
                      const catalogMaxAge = catalogFilter?.max_age_mins ?? 60;
                      const catalogFresh = catalogAgeMins != null ? catalogAgeMins <= catalogMaxAge : null;
                      const catalogFilterEnabled = Boolean(catalogFilter?.enabled);
                      const failOpenOnMissing = catalogFilterEnabled ? Boolean(catalogFilter?.fail_open_on_missing) : false;
                      const showCatalogStatus = Boolean(catalogFilterEnabled || catalogEntry);
                      const catalogStatusLabel = catalogEntry
                        ? catalogFresh
                          ? 'catalog ok'
                          : failOpenOnMissing
                            ? 'catalog stale (fail-open)'
                            : 'catalog stale'
                        : failOpenOnMissing
                          ? 'catalog missing (fail-open)'
                          : 'catalog missing';
                      const catalogStatusTitle = catalogEntry
                        ? catalogAgeMins != null && catalogFresh != null
                          ? `catalog age ${Math.round(catalogAgeMins)}m (max ${catalogMaxAge}m)`
                          : undefined
                        : 'No /models catalog saved yet. This can be normal. Use Test (ping) to verify the upstream works, or Refresh catalog / run Preflight to cache models.';
                      const healthParts: string[] = [];
                      if (windowMins) {
                        healthParts.push(`${windowMins}m window`);
                      }
                      if (windowCalls !== null) {
                        healthParts.push(`${windowCalls} calls`);
                      }
                      if (successRate !== null) {
                        healthParts.push(`${Math.round(successRate * 100)}% success`);
                      }
                      if (avgLatency !== null) {
                        healthParts.push(`${Math.round(avgLatency)}ms avg`);
                      }
                      const healthTitle = healthParts.join(' / ');
                      const nowEpoch = Date.now() / 1000;
                      const cooldownRemaining =
                        typeof row.cooldown_until_epoch === 'number' && row.cooldown_until_epoch > nowEpoch
                          ? Math.max(0, Math.ceil(row.cooldown_until_epoch - nowEpoch))
                          : 0;
                      const responsesDisabledRemaining =
                        typeof row.no_responses_until_epoch === 'number' && row.no_responses_until_epoch > nowEpoch
                          ? Math.max(0, Math.ceil(row.no_responses_until_epoch - nowEpoch))
                          : 0;
                      const chatDisabledRemaining =
                        typeof row.no_chat_until_epoch === 'number' && row.no_chat_until_epoch > nowEpoch
                          ? Math.max(0, Math.ceil(row.no_chat_until_epoch - nowEpoch))
                          : 0;
                      const cooldownLabel = cooldownRemaining > 0 ? formatCooldownRemaining(cooldownRemaining) : '';
                      const lastStatus = typeof row.last_status === 'number' ? row.last_status : null;
                      const lastError = typeof row.last_error === 'string' ? row.last_error : '';
                      const showLastError = Boolean(lastError && lastError.trim());
                      return (
                        <div
                          key={`${row.name}-${idx}`}
                          className={clsx(
                            'px-3 py-3 text-xs transition-colors',
                            idx % 2 ? 'bg-white' : 'bg-gray-50/40',
                            'hover:bg-slate-50',
                          )}
                        >
                        <div className="grid grid-cols-1 gap-2 lg:grid-cols-12 lg:items-center lg:gap-3">
                          <div className="min-w-0 lg:col-span-3">
                            <div className="flex items-center gap-2 min-w-0">
                              <div className="truncate font-semibold text-gray-900" title={row.name}>
                                {row.name}
                              </div>
                              <span className="rounded-full bg-slate-50 px-2 py-0.5 text-[10px] font-semibold text-slate-700">{row.source}</span>
                            </div>
                              <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-gray-500">
                                {row.disabled ? (
                                  <span className="rounded-full bg-red-50 px-2 py-0.5 font-semibold text-red-700">disabled</span>
                                ) : (
                                  <span className="rounded-full bg-green-50 px-2 py-0.5 font-semibold text-green-700">active</span>
                                )}
                                {cooldownRemaining > 0 ? (
                                  <span
                                    className="rounded-full bg-amber-50 px-2 py-0.5 font-semibold text-amber-700"
                                    title={cooldownLabel ? `cooldown ${cooldownLabel}` : undefined}
                                  >
                                    cooldown {cooldownLabel}
                                  </span>
                                ) : null}
                                {responsesDisabledRemaining > 0 ? (
                                  <span
                                    className="rounded-full bg-slate-50 px-2 py-0.5 font-semibold text-slate-700"
                                    title="This upstream appears not to support the OpenAI /responses endpoint; the router will prefer /chat/completions."
                                  >
                                    no /responses
                                  </span>
                                ) : null}
                                {chatDisabledRemaining > 0 ? (
                                  <span
                                    className="rounded-full bg-slate-50 px-2 py-0.5 font-semibold text-slate-700"
                                    title="This upstream appears not to support the OpenAI /chat/completions endpoint; the router will prefer /responses."
                                  >
                                    no /chat
                                  </span>
                                ) : null}
                                {row.has_key ? <span className="rounded-full bg-slate-50 px-2 py-0.5 font-semibold text-slate-700">key</span> : null}
                                {typeof row.priority === 'number' ? (
                                  <span className="rounded-full bg-slate-50 px-2 py-0.5 font-semibold text-slate-700">prio {row.priority}</span>
                                ) : null}
                                {scoreValue !== null ? (
                                  <span className="rounded-full bg-blue-50 px-2 py-0.5 font-semibold text-blue-700" title={healthTitle || undefined}>
                                    score {scoreValue.toFixed(1)}
                                  </span>
                                ) : null}
                                {successRate !== null ? (
                                  <span className="rounded-full bg-emerald-50 px-2 py-0.5 font-semibold text-emerald-700" title={healthTitle || undefined}>
                                    success {Math.round(successRate * 100)}%
                                  </span>
                                ) : null}
                                {showLastError || (lastStatus !== null && lastStatus >= 400) ? (
                                  <span
                                    className="rounded-full bg-rose-50 px-2 py-0.5 font-semibold text-rose-700"
                                    title={(showLastError ? lastError : null) || (lastStatus != null ? `last status ${lastStatus}` : undefined) || undefined}
                                  >
                                    last {lastStatus ?? 'error'}
                                  </span>
                                ) : null}
                                {catalogEntry ? (
                                  <span
                                    className="rounded-full bg-indigo-50 px-2 py-0.5 font-semibold text-indigo-700"
                                    title={catalogUpdatedLabel ? `catalog updated ${catalogUpdatedLabel}` : undefined}
                                  >
                                    {catalogEntry.models.length} models
                                  </span>
                                ) : null}
                                {showCatalogStatus ? (
                                  <span
                                    className={clsx(
                                      'rounded-full px-2 py-0.5 font-semibold',
                                      catalogEntry
                                        ? catalogFresh
                                          ? 'bg-emerald-50 text-emerald-700'
                                          : catalogFilterEnabled && !failOpenOnMissing
                                            ? 'bg-red-50 text-red-700'
                                            : 'bg-amber-50 text-amber-700'
                                        : catalogFilterEnabled
                                          ? failOpenOnMissing
                                            ? 'bg-amber-50 text-amber-700'
                                            : 'bg-red-50 text-red-700'
                                          : 'bg-slate-50 text-slate-600',
                                    )}
                                    title={catalogStatusTitle}
                                  >
                                    {catalogStatusLabel}
                                  </span>
                                ) : null}
                              </div>
                              {catalogUpdatedLabel ? (
                                <div className="mt-1 text-[11px] text-gray-500">catalog updated {catalogUpdatedLabel}</div>
                              ) : null}
                          </div>

                          <div className="min-w-0 lg:col-span-4">
                            <div className="text-[11px] font-semibold text-gray-500 lg:hidden">URL</div>
                            <div className="truncate font-mono text-[11px] text-gray-700" title={row.url}>
                              {row.url}
                            </div>
                          </div>

                          <div className="lg:col-span-2">
                            <div className="text-[11px] font-semibold text-gray-500 lg:hidden">Mode</div>
                            <div className="text-gray-700">{row.mode || 'auto'}</div>
                          </div>

                          <div className="lg:col-span-1">
                            <div className="text-[11px] font-semibold text-gray-500 lg:hidden">Stream</div>
                            <div className="text-gray-700">{typeof row.stream === 'boolean' ? (row.stream ? 'enabled' : 'disabled') : 'inherit'}</div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 lg:col-span-2 lg:justify-end">
                            <button
                              type="button"
                              className="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                              onClick={() => {
                                setActiveUpstreamMenuName(null);
                                setExpandedModelsUpstream((prev) => (prev === row.name ? null : row.name));
                              }}
                              disabled={upstreamsBusy}
                            >
                              <Cpu className="h-3.5 w-3.5" />
                              Models
                            </button>
                            <button
                              type="button"
                              className="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                              onClick={() => {
                                setActiveUpstreamMenuName(null);
                                setExpandedModelsUpstream(null);
                                if (editingUpstreamName === row.name) {
                                  closeEditUpstream();
                                } else {
                                  beginEditUpstream(row);
                                }
                              }}
                              disabled={upstreamsBusy}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                              Edit
                            </button>
                            <div className="relative" ref={activeUpstreamMenuName === row.name ? upstreamMenuRef : undefined}>
                              <button
                                type="button"
                                className={clsx(
                                  'inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50',
                                  activeUpstreamMenuName === row.name ? 'ring-2 ring-blue-200' : '',
                                )}
                                onClick={() => setActiveUpstreamMenuName((prev) => (prev === row.name ? null : row.name))}
                                disabled={upstreamsBusy}
                                aria-label="Upstream actions"
                                aria-expanded={activeUpstreamMenuName === row.name}
                              >
                                <MoreHorizontal className="h-3.5 w-3.5" />
                              </button>
                              {activeUpstreamMenuName === row.name ? (
                                <div className="absolute right-0 top-8 w-56 rounded-lg border border-gray-200 bg-white py-1 shadow-xl z-20" onClick={(e) => e.stopPropagation()}>
                                  <button
                                    type="button"
                                    className="w-full px-4 py-2 text-left text-sm hover:bg-gray-50 flex items-center gap-2 text-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                                    onClick={() => {
                                      setActiveUpstreamMenuName(null);
                                      void refreshUpstreamCatalog(row.name);
                                    }}
                                    disabled={upstreamsBusy}
                                  >
                                    <RefreshCw className={clsx('h-4 w-4', upstreamsBusy ? 'animate-spin' : '')} />
                                    Refresh catalog
                                  </button>
                                  <button
                                    type="button"
                                    className="w-full px-4 py-2 text-left text-sm hover:bg-gray-50 flex items-center gap-2 text-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                                    onClick={() => {
                                      setActiveUpstreamMenuName(null);
                                      void probeUpstream(row.name);
                                    }}
                                    disabled={upstreamsBusy}
                                  >
                                    <Activity className="h-4 w-4" />
                                    Test (ping)
                                  </button>
                                  <button
                                    type="button"
                                    className="w-full px-4 py-2 text-left text-sm hover:bg-gray-50 flex items-center gap-2 text-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                                    onClick={() => {
                                      setActiveUpstreamMenuName(null);
                                      void toggleUpstreamDisabled(row.name, !row.disabled);
                                    }}
                                    disabled={upstreamsBusy}
                                  >
                                    {row.disabled ? 'Enable' : 'Disable'}
                                  </button>
                                  <button
                                    type="button"
                                    className="w-full px-4 py-2 text-left text-sm hover:bg-gray-50 flex items-center gap-2 text-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                                    onClick={() => {
                                      setActiveUpstreamMenuName(null);
                                      void setUpstreamCooldown(row.name, 300);
                                    }}
                                    disabled={upstreamsBusy}
                                  >
                                    Cooldown 5m
                                  </button>
                                  {cooldownRemaining > 0 ? (
                                    <button
                                      type="button"
                                      className="w-full px-4 py-2 text-left text-sm hover:bg-gray-50 flex items-center gap-2 text-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                                      onClick={() => {
                                        setActiveUpstreamMenuName(null);
                                        void setUpstreamCooldown(row.name, null);
                                      }}
                                      disabled={upstreamsBusy}
                                    >
                                      Clear cooldown
                                    </button>
                                  ) : null}
                                  <div className="h-px bg-gray-100 my-1" />
                                  <button
                                    type="button"
                                    className="w-full px-4 py-2 text-left text-sm hover:bg-red-50 flex items-center gap-2 text-red-600 disabled:opacity-50 disabled:cursor-not-allowed"
                                    onClick={() => {
                                      setActiveUpstreamMenuName(null);
                                      void deleteUpstream(row.name);
                                    }}
                                    disabled={upstreamsBusy}
                                  >
                                    <Trash2 className="h-4 w-4" />
                                    Delete
                                  </button>
                                </div>
                              ) : null}
                            </div>
                          </div>
                        </div>

                        {editingUpstreamName === row.name ? (
                          <div className="mt-3 rounded-md border border-blue-200 bg-blue-50/40 p-3">
                            <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
                              <div className="space-y-1 lg:col-span-7">
                                <label className="text-[11px] font-semibold text-gray-700">URL</label>
                                <input
                                  value={editUpstreamUrl}
                                  onChange={(e) => setEditUpstreamUrl(e.target.value)}
                                  className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                                  placeholder="https://example.com/v1"
                                />
                              </div>
                              <div className="space-y-1 lg:col-span-2">
                                <label className="text-[11px] font-semibold text-gray-700">Mode</label>
                                <select
                                  value={editUpstreamMode}
                                  onChange={(e) => setEditUpstreamMode(e.target.value as 'auto' | 'chat_only' | 'responses_only')}
                                  className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                                >
                                  <option value="auto">auto</option>
                                  <option value="chat_only">chat_only</option>
                                  <option value="responses_only">responses_only</option>
                                </select>
                              </div>
                              <div className="space-y-1 lg:col-span-3">
                                <label className="text-[11px] font-semibold text-gray-700">Stream</label>
                                <select
                                  value={editUpstreamStream === null ? 'inherit' : editUpstreamStream ? 'true' : 'false'}
                                  onChange={(e) => {
                                    const v = e.target.value;
                                    setEditUpstreamStream(v === 'inherit' ? null : v === 'true');
                                  }}
                                  className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                                >
                                  <option value="inherit">inherit</option>
                                  <option value="true">enabled</option>
                                  <option value="false">disabled</option>
                                </select>
                              </div>
                              <div className="space-y-1 lg:col-span-6">
                                <label className="text-[11px] font-semibold text-gray-700">Key (optional)</label>
                                <input
                                  type="password"
                                  value={editUpstreamKey}
                                  onChange={(e) => {
                                    setEditUpstreamKey(e.target.value);
                                    setEditUpstreamKeyTouched(true);
                                  }}
                                  className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                                  placeholder="Leave blank to keep current key"
                                />
                              </div>
                              <div className="space-y-1 lg:col-span-3">
                                <label className="text-[11px] font-semibold text-gray-700">Priority</label>
                                <input
                                  type="number"
                                  value={editUpstreamPriority}
                                  onChange={(e) => setEditUpstreamPriority(e.target.value)}
                                  className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                                  placeholder="0"
                                />
                              </div>
                              <div className="space-y-1 lg:col-span-3">
                                <label className="text-[11px] font-semibold text-gray-700">Rate limit window (secs)</label>
                                <input
                                  type="number"
                                  value={editUpstreamRateLimitWindow}
                                  onChange={(e) => setEditUpstreamRateLimitWindow(e.target.value)}
                                  className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                                  placeholder="60"
                                />
                              </div>
                              <div className="space-y-1 lg:col-span-3">
                                <label className="text-[11px] font-semibold text-gray-700">Rate limit max requests</label>
                                <input
                                  type="number"
                                  value={editUpstreamRateLimitMax}
                                  onChange={(e) => setEditUpstreamRateLimitMax(e.target.value)}
                                  className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800"
                                  placeholder="100"
                                />
                              </div>
                              <div className="space-y-1 lg:col-span-6">
                                <label className="text-[11px] font-semibold text-gray-700">Preferred model</label>
                                <select
                                  value={editUpstreamPreferredModel}
                                  onChange={(e) => setEditUpstreamPreferredModel(e.target.value)}
                                  className="w-full rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800 disabled:opacity-60"
                                  disabled={!editingUpstreamCatalogModels.length}
                                >
                                  <option value="">{editingUpstreamCatalogModels.length ? '(none)' : 'Refresh /models first'}</option>
                                  {editingUpstreamCatalogModels.map((m) => (
                                    <option key={m} value={m}>
                                      {m}
                                    </option>
                                  ))}
                                </select>
                                <div className="text-[11px] text-gray-500">Must be selected from cached /models to avoid typos.</div>
                              </div>
                              <div className="space-y-1 lg:col-span-6">
                                <label className="text-[11px] font-semibold text-gray-700">Model fallbacks (comma-separated)</label>
                                <div className="flex flex-col gap-2 rounded-md border border-gray-200 bg-white px-3 py-2">
                                  {editUpstreamFallbackItems.length ? (
                                    <div className="flex flex-wrap gap-2">
                                      {editUpstreamFallbackItems.map((m) => (
                                        <span key={m} className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-1 text-[11px] text-gray-700">
                                          <span className="max-w-[220px] truncate">{m}</span>
                                          <button
                                            type="button"
                                            className="rounded-full px-1 text-gray-500 hover:text-gray-800"
                                            onClick={() => {
                                              const next = editUpstreamFallbackItems.filter((x) => x.toLowerCase() !== m.toLowerCase());
                                              setEditUpstreamModelFallbacks(next.join(','));
                                            }}
                                          >
                                            ×
                                          </button>
                                        </span>
                                      ))}
                                      <button
                                        type="button"
                                        className="rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50"
                                        onClick={() => setEditUpstreamModelFallbacks('')}
                                      >
                                        Clear
                                      </button>
                                    </div>
                                  ) : (
                                    <div className="text-[11px] text-gray-500">(none)</div>
                                  )}
                                  <div className="flex flex-wrap items-center gap-2">
                                    <select
                                      value={editUpstreamFallbackToAdd}
                                      onChange={(e) => setEditUpstreamFallbackToAdd(e.target.value)}
                                      className="min-w-[240px] flex-1 rounded-md border border-gray-200 bg-white px-2 py-1 text-[12px] text-gray-800 disabled:opacity-60"
                                      disabled={!editingUpstreamCatalogModels.length}
                                    >
                                      <option value="">{editingUpstreamCatalogModels.length ? 'Add fallback…' : 'Refresh /models first'}</option>
                                      {editingUpstreamCatalogModels
                                        .filter((m) => !editUpstreamFallbackItems.some((x) => x.toLowerCase() === m.toLowerCase()))
                                        .map((m) => (
                                          <option key={m} value={m}>
                                            {m}
                                          </option>
                                        ))}
                                    </select>
                                    <button
                                      type="button"
                                      className="rounded-md bg-blue-600 px-3 py-1 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                                      disabled={!editUpstreamFallbackToAdd || !editingUpstreamCatalogModels.length}
                                      onClick={() => {
                                        const picked = String(editUpstreamFallbackToAdd || '').trim();
                                        if (!picked) return;
                                        const next = [...editUpstreamFallbackItems, picked];
                                        setEditUpstreamModelFallbacks(next.join(','));
                                        setEditUpstreamFallbackToAdd('');
                                      }}
                                    >
                                      Add
                                    </button>
                                  </div>
                                </div>
                                <div className="text-[11px] text-gray-500">Fall back models are also selected from cached /models.</div>
                              </div>
                              {modelMap?.canonical_models?.length ? (
                                <div className="lg:col-span-12 rounded-md border border-gray-200 bg-white p-3">
                                  <div className="flex flex-wrap items-start justify-between gap-2">
                                    <div>
                                      <div className="text-[11px] font-semibold text-gray-700">Model mapping</div>
                                      <div className="text-[10px] text-gray-500">Pick model ids from cached /models. Choose null to disable a canonical model for this upstream.</div>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2">
                                      <button
                                        type="button"
                                        className="rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                                        onClick={() => void refreshUpstreamCatalog(editingUpstreamName || '')}
                                        disabled={upstreamsBusy || modelMapBusy || modelMapLoading}
                                      >
                                        Refresh /models
                                      </button>
                                      <button
                                        type="button"
                                        className="rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                                        onClick={() => void fetchModelMap()}
                                        disabled={modelMapLoading || modelMapBusy}
                                      >
                                        {modelMapLoading ? 'Loading...' : 'Reload'}
                                      </button>
                                      <button
                                        type="button"
                                        className="rounded-md bg-blue-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                                        onClick={() => void saveUpstreamModelMap()}
                                        disabled={
                                          modelMapBusy ||
                                          modelMapLoading ||
                                          (!editingUpstreamCatalogModels.length &&
                                            Object.values(editUpstreamModelMap).some((value) => String(value ?? '').trim().length > 0))
                                        }
                                      >
                                        {modelMapBusy ? 'Saving...' : 'Save mapping'}
                                      </button>
                                    </div>
                                  </div>
                                  {!editingUpstreamCatalogModels.length ? (
                                    <div className="mt-2 text-[11px] text-amber-700">
                                      No cached /models catalog for this upstream yet. Refresh /models to set real model ids, or save all-null mapping to disable canonicals for this upstream.
                                    </div>
                                  ) : null}
                                  <div className="mt-3 grid grid-cols-1 gap-2 lg:grid-cols-2">
                                    {modelMap.canonical_models.map((canon) => (
                                      <label key={`${editingUpstreamName || 'map'}-${canon}`} className="flex items-center gap-2 text-[11px] text-gray-600">
                                        <span className="w-40 truncate font-semibold text-gray-600" title={canon}>
                                          {canon}
                                        </span>
                                        <select
                                          value={editUpstreamModelMap[canon] ?? ''}
                                          onChange={(e) =>
                                            setEditUpstreamModelMap((prev) => ({
                                              ...prev,
                                              [canon]: e.target.value,
                                            }))
                                          }
                                          className={clsx(
                                            'flex-1 rounded-md border bg-white px-2 py-1 text-[11px] text-gray-700',
                                            editingUpstreamCatalogModels.length ? 'border-gray-200' : 'border-amber-200 bg-amber-50/40 text-amber-900',
                                            editUpstreamModelMap[canon] && !editingUpstreamCatalogModelSet.has(String(editUpstreamModelMap[canon]).toLowerCase())
                                              ? 'border-red-300 bg-red-50/40 text-red-800'
                                              : null,
                                          )}
                                        >
                                          <option value="">null (disabled)</option>
                                          {(() => {
                                            const current = String(editUpstreamModelMap[canon] ?? '').trim();
                                            if (current && !editingUpstreamCatalogModelSet.has(current.toLowerCase())) {
                                              return (
                                                <option key={`${canon}-invalid`} value={current}>
                                                  {current} (not in catalog)
                                                </option>
                                              );
                                            }
                                            return null;
                                          })()}
                                          {editingUpstreamCatalogModels.map((mid) => (
                                            <option key={`${canon}-${mid}`} value={mid}>
                                              {mid}
                                            </option>
                                          ))}
                                        </select>
                                      </label>
                                    ))}
                                  </div>
                                </div>
                              ) : null}
                              {(() => {
                                const cooldowns = modelCooldowns[String(editingUpstreamName || '').toLowerCase()] || [];
                                if (!cooldowns.length) return null;
                                return (
                                  <div className="lg:col-span-12 rounded-md border border-amber-200 bg-amber-50/40 p-3">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <div className="text-[11px] font-semibold text-amber-900">Model cooldowns</div>
                                      <button
                                        type="button"
                                        className="rounded-md border border-amber-200 bg-white px-2 py-1 text-[11px] font-semibold text-amber-800 hover:bg-amber-50 disabled:opacity-50"
                                        onClick={() => void fetchModelCooldowns()}
                                        disabled={modelCooldownsLoading}
                                      >
                                        {modelCooldownsLoading ? 'Loading...' : 'Reload'}
                                      </button>
                                    </div>
                                    <div className="mt-2 flex flex-wrap gap-2">
                                      {cooldowns.map((item) => (
                                        <div
                                          key={`${editingUpstreamName}-cd-${item.model}`}
                                          className="flex items-center gap-2 rounded-full border border-amber-200 bg-white px-2 py-1 text-[10px] font-semibold text-amber-800"
                                        >
                                          <span className="max-w-[160px] truncate" title={item.model}>
                                            {item.model}
                                          </span>
                                          <span className="text-[10px] text-amber-700">{formatCooldownRemaining(item.remaining_secs)}</span>
                                          <button
                                            type="button"
                                            className="rounded-full border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 hover:bg-amber-100"
                                            onClick={() => void clearModelCooldown(editingUpstreamName || '', item.model)}
                                          >
                                            Clear
                                          </button>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                );
                              })()}
                              <div className="flex items-end justify-end gap-2 lg:col-span-12">
                                <button
                                  type="button"
                                  className="rounded-md border border-gray-200 bg-white px-3 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                                  onClick={closeEditUpstream}
                                  disabled={upstreamsBusy}
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  className="rounded-md bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                                  onClick={() => void saveUpstreamEdit()}
                                  disabled={upstreamsBusy}
                                >
                                  {upstreamsBusy ? 'Working…' : 'Save'}
                                </button>
                              </div>
                            </div>
                          </div>
                        ) : null}

                        {expandedModelsUpstream === row.name ? (
                          <div className="mt-3 rounded-md border border-gray-200 bg-white p-3">
                            {(() => {
                              const c = catalogByUpstreamName.get(String(row.name || '').toLowerCase());
                              const models = c?.models || [];
                              return models.length ? (
                                <div className="flex flex-wrap gap-1">
                                  {models.map((m) => (
                                    <span key={`${row.name}-${m}`} className="rounded-full border border-gray-200 bg-gray-50 px-2 py-0.5 text-[10px] font-semibold text-gray-700">
                                      {m}
                                    </span>
                                  ))}
                                </div>
                              ) : (
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="text-xs text-gray-600">No catalog data yet. Try Refresh catalog (or run Preflight).</div>
                                  <button
                                    type="button"
                                    className="inline-flex items-center gap-2 rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                                    onClick={() => void refreshUpstreamCatalog(row.name)}
                                    disabled={upstreamsBusy}
                                  >
                                    <RefreshCw className={clsx('h-3.5 w-3.5', upstreamsBusy ? 'animate-spin' : '')} />
                                    Refresh catalog
                                  </button>
                                </div>
                              );
                            })()}
                          </div>
                        ) : null}
                      </div>
                      );
                    })}
                  </div>
                </div>
              )}
                </section>
              ) : null}

              {activeTab === 'preflight' ? (
                <section>
              <div className="mb-2 flex items-center justify-between">
                <div className="text-sm font-semibold text-gray-800">Preflight</div>
                <div className="text-xs text-gray-500">{catalogs.length ? `${catalogs.length} catalogs` : ''}</div>
              </div>
              <div className="rounded-lg border border-gray-200 bg-white p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    value={preflightModelsRaw}
                    onChange={(e) => {
                      preflightModelsTouchedRef.current = true;
                      setPreflightModelsRaw(e.target.value);
                    }}
                    className="flex-1 min-w-[240px] rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800"
                    placeholder="Comma-separated models (leave blank to use canonical list)"
                  />
                  <button
                    type="button"
                    className="rounded-md bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                    onClick={() => void runPreflight()}
                    disabled={preflightBusy}
                  >
                    {preflightBusy ? 'Running...' : 'Run Preflight'}
                  </button>
                </div>

                {preflight ? (
                  <div className="mt-3 rounded-lg border border-gray-200 overflow-hidden">
                    <div className="grid grid-cols-[140px_70px_70px_90px_1fr] bg-gray-50 px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                      <div>Upstream</div>
                      <div>Catalog</div>
                      <div>Probe</div>
                      <div>Count</div>
                      <div>Has</div>
                    </div>
                    <div className="max-h-[340px] overflow-auto custom-scrollbar divide-y divide-gray-100">
                      {preflight.results.map((row) => (
                        <div key={`${row.upstreamName}-${row.mode || 'auto'}`} className="grid grid-cols-[140px_70px_70px_90px_1fr] px-3 py-2 text-xs">
                          <div className="truncate font-semibold text-gray-900" title={row.upstreamHost || row.upstreamName}>
                            {row.upstreamName}
                          </div>
                          <div className={clsx('font-semibold', row.ok ? 'text-green-700' : 'text-red-700')}>{row.ok ? 'YES' : 'NO'}</div>
                          {(() => {
                            const probe = row.probe;
                            if (!probe || !probe.enabled) {
                              return <div className="text-gray-400">-</div>;
                            }
                            const ok = Boolean(probe.ok);
                            const label = ok ? 'YES' : 'NO';
                            const model = String(probe.model || '').trim();
                            const status = typeof probe.status === 'number' ? probe.status : null;
                            const message = String(probe.message || '').trim();
                            const titleParts = [
                              model ? `model=${model}` : '',
                              status !== null ? `status=${status}` : '',
                              message ? message : '',
                            ].filter(Boolean);
                            return (
                              <div className={clsx('font-semibold', ok ? 'text-green-700' : 'text-red-700')} title={titleParts.join(' | ')}>
                                {label}
                              </div>
                            );
                          })()}
                          <div className="text-gray-700">{row.count}</div>
                          <div className="flex flex-wrap gap-1">
                            {preflight.models.map((m) => {
                              const resolvedTo = row.resolved?.[m] ?? null;
                              const resolvedToText = String(resolvedTo || '').trim();
                              const showResolved = Boolean(resolvedToText && resolvedToText !== m);
                              const title = showResolved ? `${m} → ${resolvedToText}` : m;
                              return (
                                <span
                                  key={`${row.upstreamName}-${m}`}
                                  className={clsx(
                                    'rounded-full border px-2 py-0.5 text-[10px] font-semibold',
                                    row.has?.[m] ? 'border-green-200 bg-green-50 text-green-700' : 'border-gray-200 bg-gray-50 text-gray-600',
                                  )}
                                  title={title}
                                >
                                  {m}
                                </span>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {catalogs.length ? (
                  <div className="mt-3">
                    <div className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-2">Catalogs</div>
                    <div className="space-y-2">
                      {catalogs.slice(0, 8).map((c) => (
                        <div key={c.upstreamName} className="rounded-lg border border-gray-200 bg-white px-3 py-2">
                          <div className="flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <div className="truncate text-sm font-semibold text-gray-900">{c.upstreamName}</div>
                              <div className="text-xs text-gray-500">
                                {c.models.length} models{c.updatedAt ? ` | ${safeDateLabel(c.updatedAt)}` : ''}
                              </div>
                            </div>
                            <div className="text-xs text-gray-500">{c.upstreamHost || ''}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
                </section>
              ) : null}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export default function AIPerformanceModal({ isOpen, onClose }: AIPerformanceModalProps) {
  const dialogRef = useFocusTrap<HTMLDivElement>(isOpen, onClose);
  useBodyScrollLock(isOpen);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 animate-modal-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <AIPerformanceMonitor variant="modal" onClose={onClose} containerRef={dialogRef} />
    </div>
  );
}
