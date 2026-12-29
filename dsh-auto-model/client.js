/**
 * dsh-auto-model — browser half.
 *
 * Occupies only the shipped, non-interactive `conversation.input.model.label`
 * slot. Selection controls stay owned by DSH. For the virtual auto model the
 * label appends the selector's current real model, refreshed from the local
 * host route; every concrete model renders its native catalog name.
 */
window.__ModuleLoader__.load({
  id: 'dsh-auto-model',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const AUTO_ID = 'auto';
    const STATUS_URL = '/dsh-auto-model/state';

    // Pure label formatting, exported on the module for hermetic tests. The
    // host owns failure wording; this layer only provides transport fallbacks.
    function formatAutoModelLabel(snapshot) {
      if (!snapshot) return '自动选择';
      if (snapshot.ok) return snapshot.currentName ? '自动选择 · ' + snapshot.currentName : '自动选择';
      // Never collapse a missing catalog, startup race, stale report, or
      // invalid config into "暂无合格模型" — that phrase is reserved for
      // the host's no-eligible state.
      const fallback = snapshot.status === 'unreachable' ? '自动选择 · 状态服务不可达' : '自动选择 · 状态未知';
      const serverText = typeof snapshot.text === 'string' ? snapshot.text.trim() : '';
      return !serverText ? fallback : serverText.startsWith('自动选择') ? serverText : '自动选择 · ' + serverText;
    }

    return {
      inject: ['slots'],
      formatAutoModelLabel,
      apply(ctx) {
        function AutoModelLabel(props) {
          const model = props && props.model;
          const isAuto = Boolean(model && model.id === AUTO_ID);
          const [snapshot, setSnapshot] = React.useState(null);
          React.useEffect(() => {
            if (!isAuto) return undefined;
            let alive = true;
            let controller = null;
            const load = async () => {
              try {
                controller?.abort?.();
                controller = new AbortController();
                const response = await fetch(STATUS_URL, { cache: 'no-store', signal: controller.signal });
                if (!response.ok) throw new Error('HTTP ' + response.status);
                const data = await response.json();
                if (alive) setSnapshot(data);
              } catch (error) {
                if (alive && error && error.name !== 'AbortError') setSnapshot((previous) => previous ?? { ok: false, status: 'unreachable' });
              }
            };
            load();
            const timer = setInterval(load, 1000);
            return () => { alive = false; clearInterval(timer); controller?.abort?.(); };
          }, [isAuto]);

          if (!isAuto) return model ? model.name : null;
          const text = formatAutoModelLabel(snapshot);
          const real = snapshot && snapshot.ok ? snapshot.current : '';
          const status = snapshot ? snapshot.status : 'loading';
          const title = snapshot && snapshot.ok
            ? '自动选择：本轮真实模型锁定为 ' + snapshot.currentName + '（' + (snapshot.current || '') + '）'
            : snapshot && snapshot.status === 'unreachable'
              ? '自动选择：无法读取本地选模器状态'
              : '自动选择：' + (snapshot && snapshot.reason ? snapshot.reason : '正在读取自动选模器状态');
          return h('span', {
            'data-auto-model': 'true',
            'data-auto-status': status,
            'data-auto-real': real || '',
            title,
          }, text);
        }

        ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register({
          name: 'conversation.input.model.label',
        }, AutoModelLabel));
      },
    };
  },
});
