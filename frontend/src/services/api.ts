import {
  IncidentCreatePayload,
  IncidentOut,
  IncidentStatusResponse,
  RiskZoneOut,
  DecisionRequest,
  DecisionResponse,
  WhatIfRequest,
  WhatIfResponse,
  AuthStatus,
  AuthInfo,
} from '../types/api'

export type { AuthStatus, AuthInfo }

const API_BASE =
  (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_API_URL) ||
  'https://samvedna-sih2026-1.onrender.com'

export function apiUrl(path: string): string {
  if (!API_BASE) return path
  return `${API_BASE.replace(/\/$/, '')}${path}`
}

let authToken: string | null =
  typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function'
    ? localStorage.getItem('crisiscore_token')
    : null

export function decodeTokenPayload(token: string): { sub?: string; role?: string; exp?: number } | null {
  try {
    const parts = token.split('.')
    if (parts.length === 3) {
      const decoded = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')))
      if (decoded && typeof decoded === 'object') {
        return decoded
      }
    }
  } catch {
    // ignore
  }
  return null
}

export function isTokenExpired(token: string): boolean {
  const payload = decodeTokenPayload(token)
  if (!payload || typeof payload.exp !== 'number') return true
  return payload.exp * 1000 < Date.now() + 5000
}

export function notifyAuthChange() {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('crisiscore-auth-change'))
  }
}

function hasWorkingLocalStorage(): boolean {
  if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function' || typeof localStorage.setItem !== 'function') {
    return false
  }
  try {
    const k = '__samvedna_ls_check__'
    localStorage.setItem(k, '1')
    const ok = localStorage.getItem(k) === '1'
    localStorage.removeItem(k)
    return ok
  } catch {
    return false
  }
}

export function setAuthToken(token: string | null) {
  authToken = token
  if (hasWorkingLocalStorage()) {
    if (token) localStorage.setItem('crisiscore_token', token)
    else {
      localStorage.removeItem('crisiscore_token')
      localStorage.removeItem('crisiscore_user_role')
    }
  }
}

export function getAuthToken(): string | null {
  if (hasWorkingLocalStorage()) {
    authToken = localStorage.getItem('crisiscore_token')
  }
  if (authToken) {
    const payload = decodeTokenPayload(authToken)
    if (payload && typeof payload.exp === 'number' && payload.exp * 1000 < Date.now() + 5000) {
      logout()
      return null
    }
  }
  return authToken
}

export function isAuthenticated(): boolean {
  return getAuthInfo().status === 'authenticated'
}

export function getAuthInfo(): AuthInfo {
  const token = getAuthToken()
  if (!token) {
    return { status: 'unauthenticated', role: null, token: null }
  }
  const payload = decodeTokenPayload(token)
  const storedRole = hasWorkingLocalStorage() ? localStorage.getItem('crisiscore_user_role') : null
  const role = payload?.role || storedRole || null
  if (!role) {
    return { status: 'unauthenticated', role: null, token: null }
  }
  return { status: 'authenticated', role, token }
}

export function getUserRole(): string | null {
  return getAuthInfo().role
}

export function isOperationsRole(role: string | null): boolean {
  return role === 'officer' || role === 'admin'
}

export function isOperationsUser(): boolean {
  return isOperationsRole(getUserRole())
}

export function isOfficerRole(): boolean {
  return isOperationsUser()
}

export interface RequestOptions extends RequestInit {
  retries?: number
  retryDelayMs?: number
  skipAuth?: boolean
  timeoutMs?: number
}

async function request(path: string, opts: RequestOptions = {}) {
  const {
    retries = 0,
    retryDelayMs = 800,
    skipAuth = false,
    timeoutMs = 12000,
    signal: externalSignal,
    ...fetchOpts
  } = opts
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((fetchOpts.headers as Record<string, string>) || {}),
  }

  if (!skipAuth) {
    const token = getAuthToken()
    if (token) {
      headers['Authorization'] = `Bearer ${token}`
    }
  }

  let attempt = 0
  while (true) {
    if (externalSignal?.aborted) {
      throw new DOMException('Request aborted', 'AbortError')
    }

    const controller = new AbortController()
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null
    const onExternalAbort = () => controller.abort()
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true })

    try {
      const res = await fetch(apiUrl(path), { ...fetchOpts, headers, signal: controller.signal })
      if (!res.ok) {
        if (res.status === 401) {
          if (!skipAuth && getAuthToken()) {
            logout()
          }
          const rawTxt = await res.text().catch(() => '')
          let detail = rawTxt
          try {
            const parsed = JSON.parse(rawTxt)
            detail = parsed?.detail || rawTxt
          } catch {
            // keep rawTxt
          }
          const err = new Error(detail ? `${res.status} Unauthorized: ${detail}` : '401 Unauthorized')
          ;(err as any).status = 401
          ;(err as any).code = res.headers?.get?.('X-Error-Code') || 'UNAUTHORIZED'
          throw err
        }

        // Transient gateway/server startup codes (502, 503, 504)
        if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < retries) {
          attempt++
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt))
          continue
        }

        const rawTxt = await res.text().catch(() => '')
        let detail = rawTxt
        try {
          const parsed = JSON.parse(rawTxt)
          detail = parsed?.detail || rawTxt
        } catch {
          // keep rawTxt
        }
        const err = new Error(detail ? `${res.status}: ${detail}` : `HTTP ${res.status}`)
        ;(err as any).status = res.status
        ;(err as any).code = res.headers?.get?.('X-Error-Code') || undefined
        throw err
      }
      return res.json().catch(() => ({}))
    } catch (err: any) {
      if (externalSignal?.aborted || err?.name === 'AbortError') {
        if (externalSignal?.aborted) {
          throw err
        }
        if (attempt >= retries) {
          const timeoutErr = new Error('Request timed out. The server may be waking up — please retry.')
          ;(timeoutErr as any).status = 408
          ;(timeoutErr as any).code = 'TIMEOUT'
          throw timeoutErr
        }
      }

      if (err?.status && err.status >= 400 && err.status < 500 && err.status !== 408) {
        throw err
      }

      // Retry transient network errors (Failed to fetch, backend startup delay)
      if (attempt < retries) {
        attempt++
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt))
        continue
      }
      throw err
    } finally {
      if (timer) clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }
}

// --- Auth ---
export async function login(phone: string, password: string): Promise<{ access_token: string; role: string }> {
  const data = await request('/auth/login', {
    method: 'POST',
    skipAuth: true,
    body: JSON.stringify({ phone, password }),
  })
  if (!data?.access_token) {
    throw new Error('Server login response did not include an access token.')
  }
  setAuthToken(data.access_token)
  const payload = decodeTokenPayload(data.access_token)
  const verifiedRole = payload?.role || data.role || ''
  if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
    localStorage.setItem('crisiscore_user_role', verifiedRole)
  }
  notifyAuthChange()
  return { access_token: data.access_token, role: verifiedRole }
}

export async function registerUser(payload: {
  phone: string
  password: string
  name: string
  role?: 'citizen' | 'volunteer'
}): Promise<{ id: number; phone: string; name: string; role: string }> {
  return request('/auth/register', {
    method: 'POST',
    skipAuth: true,
    body: JSON.stringify({ ...payload, role: payload.role || 'citizen' }),
  })
}

/**
 * Demo login — calls the dedicated backend endpoint that reads credentials
 * from server-side environment variables only.
 *
 * Security: credentials never travel through the frontend or Vite env vars.
 * The backend validates the account, confirms the officer role, and returns
 * a short-lived JWT identical in structure to a normal login response.
 */
export async function demoLogin(): Promise<{ access_token: string; role: string }> {
  const data = await request('/auth/demo-login', {
    method: 'POST',
    skipAuth: true,
  })
  if (data?.access_token) {
    setAuthToken(data.access_token)
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem('crisiscore_user_role', data.role || '')
    }
    notifyAuthChange()
  }
  return data
}

export function logout(): void {
  setAuthToken(null)
  if (typeof localStorage !== 'undefined' && typeof localStorage.removeItem === 'function') {
    localStorage.removeItem('crisiscore_user_role')
    localStorage.removeItem('crisiscore_token')
  }
  notifyAuthChange()
}

// --- Incidents ---
export async function createIncident(payload: IncidentCreatePayload): Promise<IncidentOut> {
  const data = await request('/incidents', { method: 'POST', body: JSON.stringify(payload) })
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('crisiscore-refresh-telemetry'))
  }
  return data
}

export async function createIncidentSMS(payload: { phone: string; text: string; lat?: number; lng?: number }) {
  return request('/incidents/sms', { method: 'POST', body: JSON.stringify(payload) })
}

export async function getIncidents(
  status?: string,
  bbox?: string,
  limit?: number,
  retries = 2,
  signal?: AbortSignal
): Promise<IncidentOut[]> {
  const params = new URLSearchParams()
  if (status) params.set('status', status)
  if (bbox) params.set('bbox', bbox)
  if (limit !== undefined) params.set('limit', String(limit))
  const q = params.toString() ? `?${params.toString()}` : ''
  return request(`/incidents${q}`, { retries, retryDelayMs: 900, signal })
}

export async function verifyIncident(
  id: string,
  dataLabel?: string
): Promise<IncidentOut> {
  return request(`/incidents/${id}/verify`, {
    method: 'POST',
    body: JSON.stringify({ data_label: dataLabel || 'live' }),
  })
}

export async function rejectIncident(id: string): Promise<IncidentOut> {
  return request(`/incidents/${id}/reject`, {
    method: 'PATCH',
  })
}

// --- Status ---
export async function getStatus(incidentId: string): Promise<IncidentStatusResponse> {
  return request(`/status/${incidentId}`)
}

// --- Health ---
export async function getHealth(retries = 2, signal?: AbortSignal) {
  return request('/health', { retries, retryDelayMs: 800, skipAuth: true, signal })
}

// --- Risk ---
export async function getRisk(
  bbox?: string,
  horizon: string = '24h',
  retries = 2,
  signal?: AbortSignal
): Promise<RiskZoneOut[]> {
  const params = new URLSearchParams()
  if (bbox) params.set('bbox', bbox)
  if (horizon) params.set('horizon', horizon)
  const q = params.toString() ? `?${params.toString()}` : ''
  return request(`/risk${q}`, { retries, retryDelayMs: 900, signal })
}

export async function predictRisk(
  payload: import('../types/api').RiskPredictionRequest,
  signal?: AbortSignal
): Promise<import('../types/api').RiskPredictionResponse> {
  return request('/risk', {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  })
}

export async function assessLocationCoverage(
  lat: number,
  lng: number,
  resolveLive = true,
  signal?: AbortSignal
): Promise<import('../types/api').RiskCoverageOut> {
  const params = new URLSearchParams({
    lat: String(lat),
    lng: String(lng),
    resolve_live: String(resolveLive),
  })
  return request(`/risk/coverage?${params.toString()}`, {
    retries: 1,
    retryDelayMs: 700,
    signal,
  })
}

// --- Notifications / Alerts ---
export async function getNotifications(signal?: AbortSignal): Promise<import('../types/api').NotificationOut[]> {
  return request('/notifications', { retries: 1, retryDelayMs: 800, signal })
}

// --- Intelligence ---
export async function getIntelligenceDecision(payload: DecisionRequest): Promise<DecisionResponse> {
  return request('/intelligence/decision', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function simulateWhatIf(payload: WhatIfRequest): Promise<WhatIfResponse> {
  return request('/intelligence/whatif', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}
