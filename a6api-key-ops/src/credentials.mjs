import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Read the small `refs:` subset of the DSH credentials file. Values are never logged. */
export function parseRefs(text) {
  const refs = {};
  let inRefs = false;
  for (const line of String(text).split(/\r?\n/)) {
    if (/^refs:\s*(#.*)?$/.test(line)) { inRefs = true; continue; }
    if (!inRefs) continue;
    if (/^\S/.test(line)) break;
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const m = line.match(/^\s+([A-Za-z0-9_.-]+):\s*(.*?)\s*$/);
    if (!m) continue;
    let value = m[2];
    const quoted = value.match(/^(['"])(.*)\1$/);
    if (quoted) value = quoted[2];
    refs[m[1]] = value;
  }
  return refs;
}

export function loadCredentials(env = process.env) {
  const candidates = [];
  if (env.DSH_HOME) candidates.push(path.join(env.DSH_HOME, '.credentials.yaml'));
  candidates.push(path.join(os.homedir(), '.dsh', '.credentials.yaml'));
  let refs = {};
  let source = null;
  for (const candidate of candidates) {
    try {
      const parsed = parseRefs(fs.readFileSync(candidate, 'utf8'));
      if (parsed.A6API_API_KEY || parsed.A6API_ACCESS_TOKEN) {
        refs = parsed;
        source = candidate;
        break;
      }
    } catch { /* try next candidate */ }
  }
  const pick = (name) => String(env[`A6_KEY_OPS_${name}`] || env[name] || refs[name] || '').trim();
  return {
    source,
    apiKey: pick('A6API_API_KEY'),
    accessToken: pick('A6API_ACCESS_TOKEN'),
    userId: pick('A6API_USER_ID'),
  };
}

export function maskKey(value) {
  const s = String(value || '');
  if (!s) return '(missing)';
  return s.length <= 8 ? '***' : `${s.slice(0, 3)}…${s.slice(-3)}`;
}

/**
 * A6API marketplace supports a channel-scoped form of the same key for a single request.
 * The real key is only ever placed in an Authorization header, never persisted or printed.
 */
export function channelScopedKey(apiKey, channelId) {
  const key = String(apiKey || '').trim();
  const id = Number(channelId);
  if (!key || !Number.isSafeInteger(id) || id <= 0) throw new Error('invalid api key or channel id');
  const bare = key.startsWith('sk-') ? key.slice(3) : key;
  return `sk-${bare}-${id}`;
}
