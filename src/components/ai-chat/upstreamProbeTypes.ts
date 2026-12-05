export type UpstreamProbeAttempt = { url: string; status?: number; elapsed_ms?: number; error?: string };

export type UpstreamProbeStream = {
  url: string;
  supports: boolean;
  status?: number | null;
  content_type?: string | null;
  elapsed_ms?: number;
  error?: string | null;
};

export type UpstreamProbeResult = {
  ok: boolean;
  mode?: 'default' | 'custom';
  base_url?: string;
  model?: string;
  used_url?: string | null;
  elapsed_ms?: number | null;
  content_type?: string | null;
  tried?: UpstreamProbeAttempt[];
  error?: string | null;
  stream?: UpstreamProbeStream | null;
};

