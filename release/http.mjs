/** A response outside 2xx. Redirects are never followed, so credentials stay on one host. */
export class HttpError extends Error {
  constructor(status, body = '') {
    super(`HTTP ${status}`)
    this.status = status
    this.body = body
  }
}

/** One authenticated JSON request. */
export async function requestJson(url, token, { method = 'GET', body, headers = {}, fetchFn = globalThis.fetch } = {}) {
  const response = await fetchFn(url, {
    method,
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...headers }
  })
  if (!response.ok) throw new HttpError(response.status, (await response.text()).slice(0, 16_384))
  return response.json()
}
