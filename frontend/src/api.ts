/** Same-origin API boundary. CSRF material is intentionally held only in memory. */
export class ApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly fields: { field: string; message: string }[] = [], public readonly code = '', public readonly retryAfterSeconds: number | null = null) {
    super(message);
    this.name = 'ApiError';
  }
}

let csrfToken: string | null = null;

export function setCsrfToken(token: string | null) {
  csrfToken = token;
}

export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfToken) headers.set('X-CSRF-Token', csrfToken);
  const response = await fetch(`/api/v1/${path.replace(/^\/+/, '')}`, {
    ...init,
    method,
    headers,
    credentials: 'same-origin',
  });
  if (!response.ok) {
    // A 401 from sign-in means wrong credentials: there is no session to expire.
    if (response.status === 401 && path !== 'auth/login') window.dispatchEvent(new Event('session-expired'));
    let message = `Request failed (${response.status})`;
    let fields: { field: string; message: string }[] = [];
    let code = '';
    try {
      const body = await response.json() as { detail?: string | { msg?: string }[]; error?: { message?: string; code?: string; details?: { fields?: { field?: string; message?: string }[] } } };
      const detail = Array.isArray(body.detail) ? body.detail.map((item: { msg?: string }) => item.msg).join('; ') : body.detail;
      message = body.error?.message ?? detail ?? message;
      fields = (body.error?.details?.fields ?? []).map((field) => ({ field: field.field ?? '', message: field.message ?? 'Invalid value' }));
      code = body.error?.code ?? '';
    } catch { /* Keep the useful status message when the response is not JSON. */ }
    const retryAfter = Number.parseInt(response.headers.get('Retry-After') ?? '', 10);
    throw new ApiError(response.status, message, fields, code, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null);
  }
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}
