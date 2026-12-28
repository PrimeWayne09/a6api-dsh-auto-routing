import { channelScopedKey } from './credentials.mjs';
import { reserveCallCostCny, estimateCallCostCny } from './pricing.mjs';
import { settleProbe, reserveProbePaced } from './ledger.mjs';
import { truncate } from './util.mjs';

function cleanMessage(m) {
  const out = { role: 'assistant', content: '' };
  if (typeof m?.content === 'string') out.content = m.content.slice(0, 12000);
  else if (Array.isArray(m?.content)) out.content = m.content.map((p) => typeof p === 'string' ? p : (p?.text || '')).join('').slice(0, 12000);
  if (Array.isArray(m?.tool_calls)) {
    out.tool_calls = m.tool_calls.slice(0, 4).map((c) => ({
      id: c.id || null, type: c.type || 'function',
      function: { name: c.function?.name || '', arguments: String(c.function?.arguments || '').slice(0, 4000) },
    }));
  }
  if (m?.function_call) out.function_call = {
    name: m.function_call.name || '', arguments: String(m.function_call.arguments || '').slice(0, 4000),
  };
  return out;
}

function errorText(status, payload) {
  const e = payload?.error;
  let msg = '';
  if (typeof e === 'string') msg = e;
  else msg = e?.message || e?.reason || payload?.message || '';
  return truncate((msg || `HTTP ${status}`).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-[redacted]'), 300);
}

export function buildChatBody(candidate, { messages, maxTokens, tools, temperature = 0 }) {
  const body = {
    model: candidate.model,
    messages,
    max_tokens: maxTokens,
    temperature,
    stream: false,
  };
  if (Array.isArray(tools) && tools.length) body.tools = tools;
  return body;
}

async function invokeOnce({
  config, creds, candidate, body, taskId, exchangeRate, now = new Date(),
}) {
  const rawBody = JSON.stringify(body);
  const bodyBytes = Buffer.byteLength(rawBody, 'utf8');
  const reserved = reserveCallCostCny(candidate, exchangeRate, { bodyBytes, maxTokens: body.max_tokens });
  const reservation = await reserveProbePaced(config, {
    reservedCny: reserved, channelId: candidate.channelId, model: candidate.model,
    listingId: candidate.listingId, taskId,
  });
  const started = Date.now();
  let status = 0;
  let payload = null;
  let text = '';
  let netError = null;
  try {
    const res = await fetch(`${config.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${channelScopedKey(creds.apiKey, candidate.channelId)}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: rawBody,
      signal: AbortSignal.timeout(config.probes.requestTimeoutMs || 90000),
    });
    status = res.status;
    text = await res.text();
    try { payload = JSON.parse(text); } catch { /* handled below */ }
    const requestId = res.headers.get('x-oneapi-request-id') || res.headers.get('x-request-id') || null;
    if (!res.ok || !Array.isArray(payload?.choices) || !payload.choices[0]?.message) {
      const errMsg = errorText(res.status, payload) || (text ? truncate(text, 200) : 'invalid response');
      settleProbe(config, reservation, {
        actualCny: estimateCallCostCny(candidate, exchangeRate, payload?.usage),
        ok: false, usage: payload?.usage || null, requestId, channelId: candidate.channelId,
        model: candidate.model, listingId: candidate.listingId, taskId, httpStatus: status,
      });
      return {
        ok: false, httpStatus: status, error: errMsg, requestId, latencyMs: Date.now() - started,
        usage: payload?.usage || null, reservedCny: reserved,
      };
    }
    const usage = payload.usage || null;
    const actual = estimateCallCostCny(candidate, exchangeRate, usage);
    settleProbe(config, reservation, {
      actualCny: actual, ok: true, usage, requestId, channelId: candidate.channelId,
      model: candidate.model, listingId: candidate.listingId, taskId, httpStatus: status,
    });
    return {
      ok: true, httpStatus: status, requestId, latencyMs: Date.now() - started,
      usage, reservedCny: reserved,
      finishReason: payload.choices[0].finish_reason || null,
      message: cleanMessage(payload.choices[0].message),
      modelReturned: payload.model || null,
    };
  } catch (err) {
    netError = err?.name === 'TimeoutError' ? 'timeout' : (err?.cause?.code || err?.message || 'network_error');
    settleProbe(config, reservation, {
      actualCny: null, ok: false, usage: null, requestId: null, channelId: candidate.channelId,
      model: candidate.model, listingId: candidate.listingId, taskId, httpStatus: status,
    });
    return {
      ok: false, httpStatus: status, error: `network: ${netError}`, requestId: null,
      latencyMs: Date.now() - started, usage: null, reservedCny: reserved,
    };
  }
}

function isTransientStatus(status) {
  // 429 is the documented not-sent/not-billed rate limit; 5xx/524/network are
  // upstream transport failures. Client/auth/billing-like 4xx are never retried.
  return status === 0 || status === 200 || status === 408 || status === 429 || status >= 500;
}

/**
 * One lm-eval request, with bounded retries for transient relay failures. Every
 * attempt gets its own paced ledger reservation; a retry is never a free or
 * untracked request. 524/503 occur on real channels under long generations.
 */
export async function invokeChat(args) {
  const { config } = args;
  const maxRetries = Math.max(0, Math.min(6, Math.floor(Number(config.probes?.maxTransientRetries ?? 3))));
  const transientErrors = [];
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    const inv = await invokeOnce(args);
    if (inv.ok || !isTransientStatus(inv.httpStatus) || attempt > maxRetries) {
      return { ...inv, attempts: attempt, transientErrors };
    }
    transientErrors.push({ attempt, httpStatus: inv.httpStatus, error: inv.error, requestId: inv.requestId || null });
    const base = Math.max(250, Number(config.probes?.transientRetryBaseDelayMs ?? 2000));
    const cap = Math.max(base, Number(config.probes?.transientRetryMaxDelayMs ?? 15000));
    const delay = Math.min(cap, base * (2 ** (attempt - 1)));
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  // Unreachable: loop either returns or throws.
}
