import { chatOwnerScope } from './chatSessionStore';
export type ApiSettings = {
  url: string;
  model: string;
  key: string;
  stream: boolean;
};

export const SETTINGS_STORAGE_KEY = 'fw1126.aiSettings.v1';
export const SETTINGS_META_STORAGE_KEY = 'fw1126.aiSettings.meta';
export const SETTINGS_KEY_SESSION = 'fw1126.aiSettings.key';
export const STREAM_PREF_STORAGE_KEY = 'fw1126.aiSettings.streamPref';

export const DEFAULT_SETTINGS: ApiSettings = {
  url: '',
  model: '',
  key: '',
  stream: true,
};

export const sanitizeSettings = (settings: Partial<ApiSettings>): ApiSettings => ({
  url: settings.url?.trim() || DEFAULT_SETTINGS.url,
  model: settings.model?.trim() || DEFAULT_SETTINGS.model,
  key: settings.key?.trim() || '',
  stream: typeof settings.stream === 'boolean' ? settings.stream : true,
});

export const mapServerConfig = (config: unknown): ApiSettings => {
  const record = config && typeof config === 'object' && !Array.isArray(config) ? (config as Record<string, unknown>) : {};
  const urlRaw = typeof record.ai_api_url === 'string' ? record.ai_api_url : typeof record.url === 'string' ? record.url : undefined;
  const url = typeof urlRaw === 'string' ? urlRaw.trim() : '';
  const settings = sanitizeSettings({
    url: url || undefined,
    model: typeof record.ai_model === 'string' ? record.ai_model : typeof record.model === 'string' ? record.model : undefined,
    key: typeof record.ai_api_key === 'string' ? record.ai_api_key : typeof record.key === 'string' ? record.key : undefined,
    stream:
      typeof record.ai_stream === 'boolean'
        ? record.ai_stream
        : typeof record.stream === 'boolean'
          ? record.stream
          : undefined,
  });
  if (typeof urlRaw === 'string') {
    settings.url = url;
  }
  return settings;
};

const settingsKeys = (ownerId: number | null) => {
  const prefix = `callflow.aiSettings.v2.${chatOwnerScope(ownerId)}`;
  return { settings: prefix, key: `${prefix}.key`, meta: `${prefix}.meta` };
};

export const persistSettings = (settings: ApiSettings, ownerId: number | null = null) => {
  const keys = settingsKeys(ownerId);
  const { key, ...rest } = settings;
  try {
    sessionStorage.setItem(keys.key, key);
    localStorage.setItem(keys.settings, JSON.stringify(rest));
    localStorage.setItem(keys.meta, JSON.stringify({ hasCustomKey: Boolean(key) }));
  } catch { /* Keep the entered settings in this editor. */ }
};

export const clearSavedSettings = (ownerId: number | null = null) => {
  const keys = settingsKeys(ownerId);
  try { localStorage.removeItem(keys.settings); sessionStorage.removeItem(keys.key); localStorage.removeItem(keys.meta); }
  catch { /* Keep other account scopes. */ }
};

export const loadStreamPreference = (): { value: boolean; stored: boolean } => {
  if (typeof window === 'undefined') {
    return { value: DEFAULT_SETTINGS.stream, stored: false };
  }
  try {
    const rawPref = localStorage.getItem(STREAM_PREF_STORAGE_KEY);
    if (rawPref !== null) {
      if (rawPref === '1' || rawPref === 'true') {
        return { value: true, stored: true };
      }
      if (rawPref === '0' || rawPref === 'false') {
        return { value: false, stored: true };
      }
      const parsedPref = JSON.parse(rawPref);
      if (typeof parsedPref === 'boolean') {
        return { value: parsedPref, stored: true };
      }
      if (parsedPref && typeof parsedPref === 'object' && typeof parsedPref.value === 'boolean') {
        return { value: parsedPref.value, stored: true };
      }
    }
    const savedRaw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (savedRaw) {
      const saved = JSON.parse(savedRaw);
      if (saved && typeof saved === 'object' && typeof saved.stream === 'boolean') {
        return { value: saved.stream, stored: true };
      }
    }
  } catch {
    /* ignore */
  }
  return { value: DEFAULT_SETTINGS.stream, stored: false };
};

export const persistStreamPreference = (value: boolean) => {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(STREAM_PREF_STORAGE_KEY, value ? '1' : '0');
  } catch {
    /* ignore */
  }
};

export const clearStreamPreference = () => {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(STREAM_PREF_STORAGE_KEY);
  } catch {
    /* ignore */
  }
};

export type RestoredSettings = { settings: ApiSettings; requiresCustomKey: boolean; hasKey: boolean };

export const loadSavedSettings = (ownerId: number | null = null): RestoredSettings | null => {
  const keys = settingsKeys(ownerId);
  try {
    const raw = localStorage.getItem(keys.settings);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return null;
    const meta = JSON.parse(localStorage.getItem(keys.meta) || '{}');
    const key = sessionStorage.getItem(keys.key) || '';
    return { settings: sanitizeSettings({ ...saved, key }), requiresCustomKey: Boolean(meta.hasCustomKey), hasKey: Boolean(key) };
  } catch { return null; }
};

export const normalizeUrl = (value: unknown): string => {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\/+$/, '');
};

export const isLikelyCustomUpstream = (overrides: Record<string, unknown> | null): boolean => {
  if (!overrides) return false;
  const key = typeof overrides.key === 'string' ? overrides.key.trim() : '';
  if (key) return true;
  const url = normalizeUrl(overrides.url);
  if (!url) return false;
  return url !== normalizeUrl(DEFAULT_SETTINGS.url);
};

export const loadCustomSettingsOverrides = (ownerId: number | null = null): Record<string, unknown> | null => {
  const restored = loadSavedSettings(ownerId);
  // Missing custom credentials must never silently fall back to another upstream.
  if (!restored || (restored.requiresCustomKey && !restored.hasKey)) return null;
  return { ...restored.settings };
};
