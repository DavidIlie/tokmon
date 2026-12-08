import { readJson } from '../../http'

/**
 * Cursor's Connect-RPC dashboard service, the same read-only `Get*` methods the
 * Cursor IDE and the official cursor-agent `/usage` command call with the
 * user's bearer token. Tokmon identifies itself honestly (no client-type or
 * version headers copied from the official clients).
 */
export const CURSOR_API_BASE = 'https://api2.cursor.sh'
export const DASHBOARD_SERVICE = `${CURSOR_API_BASE}/aiserver.v1.DashboardService`

export type ConnectResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number | null; data: null }

export async function dashboardRpc<T = any>(
  method: string,
  token: string,
  body: Record<string, unknown> = {},
  timeoutMs = 10_000,
): Promise<ConnectResult<T>> {
  try {
    const res = await fetch(`${DASHBOARD_SERVICE}/${method}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'User-Agent': 'tokmon',
      },
      body: JSON.stringify(body),
      // Never forward the bearer token through a redirect.
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return { ok: false, status: res.status, data: null }
    const data = await readJson<T>(res)
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return { ok: false, status: res.status, data: null }
    return { ok: true, status: res.status, data }
  } catch {
    return { ok: false, status: null, data: null }
  }
}

export const isAuthFailure = (status: number | null): boolean => status === 401 || status === 403
