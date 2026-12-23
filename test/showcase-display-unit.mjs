// Public showcase display unit test: read-only JSON view, status mapping, and
// presentation formatting shared by the Console. Offline only; imports the
// TypeScript sources directly with Node 24 type stripping.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// The Console sources use bundler-style extensionless relative imports; Node's
// ESM resolver requires extensions, so resolve relative TS imports to `.ts`.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z0-9]+$/i.test(specifier)) {
      try {
        return nextResolve(`${specifier}.ts`, context);
      } catch {
        // Fall through to Node's normal resolution error.
      }
    }
    return nextResolve(specifier, context);
  },
});

const results = [];
async function check(name, fn) {
  await fn();
  results.push(name);
  console.log(`PASS ${name}`);
}

const jsonView = await import('../showcase/console/src/shared/jsonView.ts');
const statusMetaModule = await import('../showcase/console/src/shared/statusMeta.ts');
const presentation = await import('../showcase/console/src/shared/presentation.ts');
const format = await import('../showcase/console/src/shared/format.ts');

try {
  await check('jsonView builds a lossless node table and parses back to the same value', () => {
    const source = {
      a: 1,
      nested: { items: [true, false, null, 'text', 0, ''] },
      'a-b': { 'x.y': 1.5, '[0]': 'bracket' },
      emptyObject: {},
      emptyArray: [],
    };
    const view = jsonView.buildJsonView(source);
    assert.equal(view.root.kind, 'object');
    assert.equal(view.nodeCount, view.all.length);
    assert.ok(view.all.some((node) => node.path === '$.nested.items[3]'));
    assert.equal(jsonView.verifyRoundTrip(view, source), true);
    assert.deepEqual(jsonView.parseNodes(view), source);
    assert.deepEqual(JSON.parse(JSON.stringify(jsonView.parseNodes(view))), JSON.parse(JSON.stringify(source)));
  });

  await check('jsonView preserves scalar entry display and fragment formatting', () => {
    const scalarView = jsonView.buildJsonView('hello');
    assert.equal(jsonView.displayOf(scalarView.root), '"hello"');
    assert.equal(jsonView.parseNodes(scalarView), 'hello');

    const view = jsonView.buildJsonView({ list: [1, { ok: true }] });
    const listNode = view.all.find((node) => node.path === '$.list');
    assert.ok(listNode?.children);
    assert.equal(jsonView.fragmentOf(view, listNode), JSON.stringify([1, { ok: true }], null, 2));
    assert.equal(jsonView.isBulky(listNode), false);
  });

  await check('statusMeta maps known states and keeps unknown states neutral with original text', () => {
    assert.deepEqual(statusMetaModule.statusMeta('awaiting_owner'), {
      label: '待你确认',
      tone: 'warning',
      raw: 'awaiting_owner',
    });
    assert.deepEqual(statusMetaModule.statusMeta(' DONE '), {
      label: '已完成',
      tone: 'success',
      raw: 'DONE',
    });
    assert.deepEqual(statusMetaModule.statusMeta('mystery_state'), {
      label: 'mystery_state',
      tone: 'neutral',
      raw: 'mystery_state',
    });
    assert.deepEqual(statusMetaModule.statusMeta(''), { label: 'UNKNOWN', tone: 'neutral', raw: '' });
  });

  await check('presentation errorText formats strings, Error objects, and code/message objects', () => {
    assert.equal(presentation.errorText(null), '');
    assert.equal(presentation.errorText('plain failure'), 'plain failure');
    assert.equal(presentation.errorText(new Error('boom')), 'boom');
    assert.equal(
      presentation.errorText({ code: 'E_LIMIT', message: '超出限制' }),
      'E_LIMIT · 超出限制',
    );
    assert.equal(presentation.errorText({ message: '只有消息' }), '只有消息');
    assert.equal(format.errorText({ code: 'E_ONLY' }), 'E_ONLY');
  });

  await check('presentation number, byte, duration and time formatters follow fixed rules', () => {
    assert.equal(presentation.fmtMs(0.5), '0.50 ms');
    assert.equal(presentation.fmtMs(12.34), '12.3 ms');
    assert.equal(presentation.fmtMs(150.4), '150 ms');
    assert.equal(presentation.fmtMs(1500), '1.50 s');
    assert.equal(presentation.fmtMs(undefined), '—');
    assert.equal(presentation.fmtMs('not-a-number', 'n/a'), 'n/a');

    assert.equal(presentation.fmtBytes(512), '512 B');
    assert.equal(presentation.fmtBytes(2048), '2.00 KB');
    assert.equal(presentation.fmtBytes(1024 * 1024), '1.00 MB');
    assert.equal(presentation.fmtBytes(-1), '—');
    assert.equal(presentation.fmtBytes(null), '—');

    assert.equal(presentation.fmtNumber(1234567), (1234567).toLocaleString('zh-CN'));
    assert.equal(presentation.fmtNumber('42'), '42');
    assert.equal(presentation.fmtNumber(undefined), '—');

    assert.equal(presentation.fmtTime(undefined), '—');
    assert.equal(presentation.fmtTime(''), '—');
    assert.equal(presentation.fmtTime(1e20, '—', { invalidNumericFallback: true }), '—');
  });

  await check('format compactTokens and inline helpers keep the established Console contract', () => {
    assert.equal(format.compactTokens(999), '999');
    assert.equal(format.compactTokens(1000), '1k');
    assert.equal(format.compactTokens(1200), '1.2k');
    assert.equal(format.compactTokens(1_000_000), '1M');
    assert.equal(format.compactTokens(1_500_000), '1.5M');
    assert.equal(format.compactTokens(10_000_000), '10M');

    assert.equal(
      format.argsInline({ expression: '1 + 1', nested: { ok: true } }),
      'expression=1 + 1 · nested={"ok":true}',
    );
    assert.equal(format.jsonInline({ a: 1, b: 'x' }), '{"a":1,"b":"x"}');
    const truncated = format.jsonInline({ long: 'abcdefghijklmnopqrstuvwxyz' }, 12);
    assert.equal(truncated.length, 12);
    assert.ok(truncated.endsWith('…'));
    assert.equal(format.jsonPretty({ a: 1 }), '{\n  "a": 1\n}');
    assert.equal(format.formatDuration(0), '0 ms');
    assert.equal(format.formatDuration(1500), '1.50 s');
    assert.equal(format.truncate('  a   b  ', 20), 'a b');
    assert.equal(format.RUN_STATUS_META.running.label, '运行中');
    assert.equal(typeof format.statusMeta, 'function');
    assert.equal(format.statusMeta('mystery_state').tone, 'neutral');
  });

  console.log(`\n${results.length} display checks passed.`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
