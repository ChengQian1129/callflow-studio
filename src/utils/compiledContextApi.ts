import type {
  CompiledContextCatalogResponse,
  CompiledContextDetailResponse,
  ProductContextCatalogResponse,
  ProductContextDetailResponse,
} from '../types/compiledContext';

export class CompiledContextApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'CompiledContextApiError';
    this.status = status;
  }
}

const requestJson = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => ({})) as { error?: string };
  if (!response.ok) {
    throw new CompiledContextApiError(body.error || `Request failed (${response.status})`, response.status);
  }
  return body as T;
};

export const listCompiledContexts = (query = ''): Promise<CompiledContextCatalogResponse> => {
  const search = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
  return requestJson(`/api/v1/contexts${search}`);
};

export const getCompiledContext = (contextId: string): Promise<CompiledContextDetailResponse> =>
  requestJson(`/api/v1/contexts/${encodeURIComponent(contextId)}`);

export const listProductContexts = (query = ''): Promise<ProductContextCatalogResponse> => {
  const search = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
  return requestJson(`/api/v2/contexts${search}`);
};

export const getProductContext = (contextId: string): Promise<ProductContextDetailResponse> =>
  requestJson(`/api/v2/contexts/${encodeURIComponent(contextId)}`);
