import path from 'node:path';
import { readJson, ROOT } from './util.mjs';

export function loadConfig(file = process.env.A6_KEY_OPS_CONFIG || path.join(ROOT, 'config', 'default.json')) {
  const config = readJson(file);
  if (!config.baseUrl || !config.budget || !config.probes) throw new Error('配置不完整：缺少 baseUrl/budget/probes');
  config.baseUrl = String(config.baseUrl).replace(/\/+$/, '');
  config.paths = {
    root: ROOT,
    reports: path.join(ROOT, 'reports'),
    runs: path.join(ROOT, 'runs'),
    state: path.join(ROOT, 'state'),
    runtime: path.join(ROOT, '.runtime'),
  };
  return config;
}

