<script setup lang="ts">
import PreviewInputList from './PreviewInputList.vue';
import PreviewPill from './PreviewPill.vue';
import type { IdentityAuthorizationScenario } from './scenarios';

defineProps<{ scenario: IdentityAuthorizationScenario }>();
</script>

<template>
  <div class="cp-view cp-id">
    <PreviewInputList :items="scenario.input" title="输入 · 合成主体与请求" />

    <div class="cp-id-grid">
      <section class="cp-panel" aria-labelledby="cp-id-subject-title">
        <div class="cp-panel-head">
          <div>
            <h3 id="cp-id-subject-title" class="cp-panel-title">合成主体</h3>
            <p class="cp-panel-desc">仅绑定当前本地合成会话，不代表真实账号。</p>
          </div>
          <PreviewPill tone="accent">虚构身份</PreviewPill>
        </div>
        <dl class="cp-kv">
          <dt>显示名</dt>
          <dd><strong>{{ scenario.subject.name }}</strong></dd>
          <dt>主体类型</dt>
          <dd>{{ scenario.subject.kind }}</dd>
          <dt>合成标识</dt>
          <dd class="cp-mono">{{ scenario.subject.anchor }}</dd>
          <dt>会话绑定</dt>
          <dd>{{ scenario.subject.session }}</dd>
        </dl>
      </section>

      <section class="cp-panel" aria-labelledby="cp-id-request-title">
        <div class="cp-panel-head">
          <div>
            <h3 id="cp-id-request-title" class="cp-panel-title">请求</h3>
            <p class="cp-panel-desc">合成动作与合成资源，不读取任何真实内容。</p>
          </div>
          <PreviewPill tone="warning">正在检查作用域</PreviewPill>
        </div>
        <dl class="cp-kv">
          <dt>动作</dt>
          <dd><strong>{{ scenario.requestDetail.action }}</strong></dd>
          <dt>资源</dt>
          <dd>{{ scenario.requestDetail.resource }}</dd>
          <dt>资源类别</dt>
          <dd>{{ scenario.requestDetail.resourceKind }}</dd>
          <dt>请求说明</dt>
          <dd>{{ scenario.requestDetail.detail }}</dd>
        </dl>
      </section>
    </div>

    <section class="cp-panel" aria-labelledby="cp-id-scope-title">
      <div class="cp-panel-head">
        <div>
          <h3 id="cp-id-scope-title" class="cp-panel-title">作用域视图</h3>
          <p class="cp-panel-desc">允许、拒绝与未发行分别标明；只有作用域内资源才允许读取。</p>
        </div>
        <span class="cp-count">5 个合成作用域</span>
      </div>
      <div class="cp-table-scroll" tabindex="0" role="region" aria-label="合成主体作用域矩阵（可横向滚动）">
        <table class="cp-table">
          <caption class="cp-sr-only">合成主体作用域：作用域、判定与说明</caption>
          <thead>
            <tr>
              <th scope="col">作用域</th>
              <th scope="col">判定</th>
              <th scope="col">说明</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in scenario.scopeMatrix" :key="row.scope" :data-tone="row.tone">
              <td><strong>{{ row.scope }}</strong></td>
              <td><PreviewPill :tone="row.tone">{{ row.decision }}</PreviewPill></td>
              <td>{{ row.detail }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="cp-panel" aria-labelledby="cp-id-trace-title">
      <div class="cp-panel-head">
        <div>
          <h3 id="cp-id-trace-title" class="cp-panel-title">判定路径</h3>
          <p class="cp-panel-desc">从收到请求到失败关闭拒绝，只展示判定依据。</p>
        </div>
      </div>
      <ol class="cp-trace">
        <li v-for="step in scenario.trace" :key="step.step" class="cp-trace-step" :data-tone="step.tone">
          <span class="cp-trace-num" aria-hidden="true">{{ step.step }}</span>
          <div class="cp-trace-main">
            <strong>{{ step.label }}</strong>
            <p>{{ step.detail }}</p>
          </div>
        </li>
      </ol>
    </section>

    <section class="cp-panel cp-denial" aria-labelledby="cp-id-denial-title">
      <div class="cp-panel-head">
        <div>
          <h3 id="cp-id-denial-title" class="cp-panel-title">拒绝结果</h3>
          <p class="cp-panel-desc">失败关闭：没有匹配允许规则，不读取内容。</p>
        </div>
        <PreviewPill :tone="scenario.denial.tone">{{ scenario.denial.label }}</PreviewPill>
      </div>
      <dl class="cp-kv">
        <dt>合成拒绝码</dt>
        <dd class="cp-mono">{{ scenario.denial.code }}</dd>
        <dt>拒绝原因</dt>
        <dd>{{ scenario.denial.reason }}</dd>
        <dt>读取结果</dt>
        <dd>{{ scenario.denial.readAttempt }}</dd>
        <dt>页面边界</dt>
        <dd>{{ scenario.denial.boundary }}</dd>
      </dl>
    </section>
  </div>
</template>

<style scoped>
.cp-view { display: grid; gap: var(--am-space-3); min-width: 0; }
.cp-panel {
  min-width: 0;
  padding: var(--am-space-3);
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-md);
  background: var(--am-color-surface);
  box-shadow: var(--am-shadow-panel);
}
.cp-panel-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px 12px;
  margin-bottom: 9px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--am-color-border);
}
.cp-panel-head > div { min-width: 0; }
.cp-panel-title { margin: 0; font-size: var(--am-font-size-panel-title); font-weight: 700; line-height: 1.35; overflow-wrap: anywhere; }
.cp-panel-desc { margin: 3px 0 0; color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); line-height: 1.55; overflow-wrap: anywhere; }
.cp-count { flex: none; padding: 2px 7px; border: 1px solid var(--am-color-border); border-radius: 5px; background: var(--am-color-surface-secondary); color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); font-weight: 600; white-space: nowrap; }
.cp-id-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--am-space-3); align-items: start; min-width: 0; }
.cp-kv { display: grid; grid-template-columns: minmax(66px, 86px) minmax(0, 1fr); gap: 5px 10px; margin: 0; font-size: var(--am-font-size-micro); line-height: 1.6; }
.cp-kv dt { color: var(--am-color-text-secondary); }
.cp-kv dd { margin: 0; min-width: 0; color: var(--am-color-text-primary); overflow-wrap: anywhere; }
.cp-kv dd strong { font-weight: 600; }
.cp-mono { font-family: var(--am-font-mono); }
.cp-table-scroll { overflow-x: auto; max-width: 100%; min-width: 0; border: 1px solid var(--am-color-border); border-radius: var(--am-radius-sm); }
.cp-table-scroll:focus-visible { outline: 2px solid var(--am-color-accent); outline-offset: 2px; }
.cp-table { width: 100%; min-width: 520px; border-collapse: collapse; text-align: left; font-size: var(--am-font-size-small); line-height: 1.55; }
.cp-table th { padding: 7px 9px; border-bottom: 1px solid var(--am-color-border); background: var(--am-color-surface-secondary); color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); font-weight: 600; }
.cp-table td { padding: 8px 9px; border-top: 1px solid var(--am-color-border); vertical-align: top; overflow-wrap: anywhere; }
.cp-table tbody tr:first-child td { border-top: 0; }
.cp-table th:nth-child(1) { width: 23%; }
.cp-table th:nth-child(2) { width: 17%; }
.cp-table tr[data-tone='danger'] { background: color-mix(in srgb, var(--am-color-danger-soft) 55%, var(--am-color-surface)); }
.cp-table tr[data-tone='danger'] td:first-child { box-shadow: inset 3px 0 0 var(--am-color-danger); }
.cp-trace { list-style: none; margin: 0; padding: 0; display: grid; gap: 7px; }
.cp-trace-step {
  display: grid;
  grid-template-columns: 24px minmax(0, 1fr);
  gap: 8px;
  min-width: 0;
  padding: 8px 9px;
  border: 1px solid var(--am-color-border);
  border-inline-start: 3px solid var(--am-color-border-strong);
  border-radius: var(--am-radius-sm);
  background: var(--am-color-surface-subtle);
}
.cp-trace-step[data-tone='accent'] { border-inline-start-color: var(--am-color-accent); }
.cp-trace-step[data-tone='warning'] { border-inline-start-color: var(--am-color-warning); }
.cp-trace-step[data-tone='danger'] { border-inline-start-color: var(--am-color-danger); }
.cp-trace-num {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border: 1px solid var(--am-color-border);
  border-radius: 50%;
  background: var(--am-color-surface);
  color: var(--am-color-text-secondary);
  font: 700 12px/1 var(--am-font-mono);
}
.cp-trace-main { min-width: 0; }
.cp-trace-main strong { display: block; font-size: var(--am-font-size-small); font-weight: 600; line-height: 1.45; overflow-wrap: anywhere; }
.cp-trace-main p { margin: 2px 0 0; color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); line-height: 1.55; overflow-wrap: anywhere; }
.cp-denial {
  border-color: color-mix(in srgb, var(--am-color-danger) 36%, var(--am-color-border));
  border-inline-start: 3px solid var(--am-color-danger);
  background: color-mix(in srgb, var(--am-color-danger-soft) 36%, var(--am-color-surface));
}
.cp-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
@media (max-width: 820px) {
  .cp-id-grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 520px) {
  .cp-kv { grid-template-columns: minmax(0, 1fr); gap: 1px; }
  .cp-kv dt { margin-top: 4px; }
  .cp-table { min-width: 480px; }
}
</style>
