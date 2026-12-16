/**
 * 呼叫月下語詩後端。
 *
 * 使用者可以填自己的 Gemini API Key：存在這台裝置的 localStorage，
 * 不會跟作品一起同步到雲端。每次請求放在 X-Gemini-Key 標頭交給後端，
 * 後端只在那次請求裡拿來呼叫 Gemini，不儲存、不寫進日誌。
 * 後端會先用使用者的 Key，用完才退回共用的免費金鑰池。
 */

const DEFAULT_API = 'https://moonlight-backend-chdj.onrender.com'
export const API_BASE_URL: string =
  localStorage.getItem('moonlight_api_base') || import.meta.env.VITE_API_BASE_URL || DEFAULT_API

const KEY_STORAGE = 'moonlight_gemini_key'

export function getUserKey(): string {
  return localStorage.getItem(KEY_STORAGE) ?? ''
}
export function setUserKey(k: string): void {
  if (k.trim()) localStorage.setItem(KEY_STORAGE, k.trim())
  else localStorage.removeItem(KEY_STORAGE)
}
/** 顯示用：只露出前 4 碼與後 4 碼。 */
export function maskKey(k: string): string {
  return k.length <= 10 ? '••••' : `${k.slice(0, 4)}••••${k.slice(-4)}`
}

export type KeySource = 'user' | 'server'

export interface ApiResult<T> {
  status: 'success' | 'error' | 'not_found'
  data?: T
  message?: string
  key_source?: KeySource
  [extra: string]: unknown
}

export async function api<T = string>(path: string, body: unknown = {}, key: string = getUserKey()): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (key) headers['X-Gemini-Key'] = key
  try {
    const res = await fetch(`${API_BASE_URL}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
    if (!res.ok) return { status: 'error', message: `伺服器回應 ${res.status}` }
    return await res.json()
  } catch {
    return { status: 'error', message: '連線失敗。後端可能正在喚醒（Render 免費方案閒置後第一次要等約 30 秒），請稍後再試。' }
  }
}
