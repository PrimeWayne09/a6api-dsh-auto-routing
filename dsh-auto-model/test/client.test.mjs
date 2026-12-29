import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadClientModule() {
  let definition = null;
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load(value) { definition = value; } } } }, { filename: 'client.js' });
  assert.ok(definition, 'client registers through window.__ModuleLoader__.load');
  assert.equal(definition.id, 'dsh-auto-model');
  return definition.factory((name) => {
    assert.equal(name, 'react');
    return {};
  });
}

test('client label uses host-owned failure text instead of collapsing every error into 暂无合格模型', () => {
  const { formatAutoModelLabel } = loadClientModule();
  assert.equal(typeof formatAutoModelLabel, 'function');
  // Initial paint before the first status response, and a healthy eligible lock.
  assert.equal(formatAutoModelLabel(null), '自动选择');
  assert.equal(formatAutoModelLabel({ ok: true, status: 'eligible', current: 'deepseek-v4.1-flash-1017', currentName: 'DeepSeek v4.1 Flash 1017', text: '自动选择 · DeepSeek v4.1 Flash 1017' }), '自动选择 · DeepSeek v4.1 Flash 1017');
  // Host-provided status text is rendered verbatim for each distinct failure.
  for (const [status, text] of [
    ['catalog-loading', '自动选择 · 正在读取模型目录'],
    ['catalog-empty', '自动选择 · 未发现已配置模型'],
    ['catalog-unavailable', '自动选择 · 模型目录读取失败'],
    ['report-stale', '自动选择 · 守卫报告已过期'],
    ['not-configured', '自动选择 · 配置未完成'],
    ['no-eligible', '自动选择 · 暂无合格模型'],
  ]) {
    assert.equal(formatAutoModelLabel({ ok: false, status, text }), text, status);
  }
  // Only the genuine no-eligible state carries the "暂无合格模型" wording.
  for (const status of ['catalog-loading', 'catalog-empty', 'catalog-unavailable', 'report-stale', 'report-invalid', 'report-unavailable', 'not-configured', 'starting']) {
    const label = formatAutoModelLabel({ ok: false, status, text: `自动选择 · ${status}` });
    assert.doesNotMatch(label, /暂无合格模型/, status);
  }
  // Transport fallbacks: old host without text, missing prefix, and unreachable endpoint.
  assert.equal(formatAutoModelLabel({ ok: false, status: 'catalog-empty' }), '自动选择 · 状态未知');
  assert.equal(formatAutoModelLabel({ ok: false, status: 'unreachable' }), '自动选择 · 状态服务不可达');
  assert.equal(formatAutoModelLabel({ ok: false, status: 'catalog-empty', text: '模型目录为空' }), '自动选择 · 模型目录为空');
  assert.equal(formatAutoModelLabel({ ok: false, status: 'catalog-empty', text: '  自动选择 · 未发现已配置模型  ' }), '自动选择 · 未发现已配置模型');
  assert.equal(formatAutoModelLabel({ ok: false, status: 'unknown', text: '   ' }), '自动选择 · 状态未知');
});
