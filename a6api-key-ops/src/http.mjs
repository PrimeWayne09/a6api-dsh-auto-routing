import { safeErrorMessage, sleep, truncate } from './util.mjs';

export async function fetchJson(url, {
  method = 'GET', headers = {}, body, timeoutMs = 30000, retries = 0, retryDelayMs = 700,
} = {}) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: { Accept: 'application/json', ...headers },
        body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* reported below */ }
      if (!res.ok) {
        const msg = json?.message || json?.error?.message || (typeof json?.error === 'string' ? json.error : '') || truncate(text, 160);
        const err = new Error(`HTTP ${res.status}: ${safeErrorMessage(msg)}`);
        err.status = res.status;
        err.payload = json;
        if (res.status === 429 || res.status >= 500) { last = err; if (attempt < retries) { await sleep(retryDelayMs * (attempt + 1)); continue; } }
        throw err;
      }
      if (json === null) throw new Error(`响应不是 JSON（HTTP ${res.status}）`);
      return json;
    } catch (err) {
      last = err;
      if (err?.status && err.status !== 429 && err.status < 500) throw err;
      if (attempt < retries) await sleep(retryDelayMs * (attempt + 1));
    }
  }
  throw last;
}

