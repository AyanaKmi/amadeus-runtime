<script setup lang="ts">
import PreviewInputList from './PreviewInputList.vue';
import PreviewPill from './PreviewPill.vue';
import type { TaskApprovalScenario } from './scenarios';

defineProps<{ scenario: TaskApprovalScenario }>();
</script>

<template>
  <div class="cp-view cp-task">
    <PreviewInputList :items="scenario.input" title="输入 · 合成请求" />

    <section class="cp-panel" aria-labelledby="cp-task-queue-title">
      <div class="cp-panel-head">
        <div>
          <h3 id="cp-task-queue-title" class="cp-panel-title">任务队列</h3>
          <p class="cp-panel-desc">{{ scenario.queue.length }} 项合成任务；当前查看待审批的 {{ scenario.queue[0].id }}。</p>
        </div>
        <PreviewPill tone="warning">停在审批前</PreviewPill>
      </div>
      <div class="cp-table-scroll" tabindex="0" role="region" aria-label="合成任务队列（可横向滚动）">
        <table class="cp-table cp-queue-table">
          <caption class="cp-sr-only">合成任务队列：任务、状态与说明</caption>
          <thead>
            <tr>
              <th scope="col">队列项</th>
              <th scope="col">状态</th>
              <th scope="col">说明</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in scenario.queue" :key="item.id" :data-selected="item.selected">
              <td>
                <div class="cp-cell-strong">{{ item.title }}</div>
                <div class="cp-mono cp-cell-sub">{{ item.id }}</div>
                <span v-if="item.selected" class="cp-current-mark">当前查看</span>
              </td>
              <td><PreviewPill :tone="item.tone">{{ item.state }}</PreviewPill></td>
              <td>{{ item.detail }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="cp-panel" aria-labelledby="cp-task-plan-title">
      <div class="cp-panel-head">
        <div>
          <h3 id="cp-task-plan-title" class="cp-panel-title">计划与执行边界</h3>
          <p class="cp-panel-desc">按顺序展示步骤；审批未通过时，后续步骤保持未执行。</p>
        </div>
        <span class="cp-count">{{ scenario.plan.filter((step) => step.executed).length }} / {{ scenario.plan.length }} 已执行</span>
      </div>
      <ol class="cp-plan-list">
        <li
          v-for="step in scenario.plan"
          :key="step.order"
          class="cp-plan-step"
          :data-executed="step.executed"
          :data-tone="step.tone"
        >
          <span class="cp-plan-index" aria-hidden="true">{{ step.order }}</span>
          <div class="cp-plan-main">
            <div class="cp-plan-top">
              <strong class="cp-plan-label">{{ step.label }}</strong>
              <PreviewPill :tone="step.tone">{{ step.state }}</PreviewPill>
            </div>
            <p class="cp-plan-detail">{{ step.detail }}</p>
            <p class="cp-plan-flag">{{ step.executed ? '结果：已执行并留在合成内存' : '结果：未执行，等待前置条件' }}</p>
          </div>
        </li>
      </ol>
    </section>

    <section class="cp-panel cp-pending" aria-labelledby="cp-task-pending-title">
      <div class="cp-panel-head">
        <div>
          <h3 id="cp-task-pending-title" class="cp-panel-title">{{ scenario.pending.title }}</h3>
          <p class="cp-panel-desc">待审理由与适用范围；这里只做说明，不提供审批控件。</p>
        </div>
        <PreviewPill :tone="scenario.pending.tone">{{ scenario.pending.state }}</PreviewPill>
      </div>
      <dl class="cp-kv">
        <dt>{{ scenario.pending.scopeLabel }}</dt>
        <dd><strong>{{ scenario.pending.scopeValue }}</strong></dd>
        <dt>待审理由</dt>
        <dd>{{ scenario.pending.reason }}</dd>
        <dt>页面边界</dt>
        <dd>{{ scenario.pending.boundary }}</dd>
      </dl>
      <div class="cp-path" aria-label="判定路径">
        <template v-for="(node, index) in scenario.pending.decisionPath" :key="node">
          <span class="cp-path-node">{{ node }}</span>
          <span v-if="index < scenario.pending.decisionPath.length - 1" class="cp-path-arrow" aria-hidden="true">→</span>
        </template>
      </div>
    </section>
  </div>
</template>

<style scoped>
.cp-view {
  display: grid;
  gap: var(--am-space-3);
  min-width: 0;
}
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
.cp-panel-title {
  margin: 0;
  font-size: var(--am-font-size-panel-title);
  font-weight: 700;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.cp-panel-desc {
  margin: 3px 0 0;
  color: var(--am-color-text-secondary);
  font-size: var(--am-font-size-micro);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.cp-count {
  flex: none;
  padding: 2px 7px;
  border: 1px solid var(--am-color-border);
  border-radius: 5px;
  background: var(--am-color-surface-secondary);
  color: var(--am-color-text-secondary);
  font-size: var(--am-font-size-micro);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.cp-table-scroll {
  overflow-x: auto;
  max-width: 100%;
  min-width: 0;
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-sm);
}
.cp-table-scroll:focus-visible { outline: 2px solid var(--am-color-accent); outline-offset: 2px; }
.cp-table {
  width: 100%;
  min-width: 560px;
  border-collapse: collapse;
  text-align: left;
  font-size: var(--am-font-size-small);
  line-height: 1.55;
}
.cp-table th {
  padding: 7px 9px;
  border-bottom: 1px solid var(--am-color-border);
  background: var(--am-color-surface-secondary);
  color: var(--am-color-text-secondary);
  font-size: var(--am-font-size-micro);
  font-weight: 600;
}
.cp-table td {
  padding: 9px;
  border-top: 1px solid var(--am-color-border);
  vertical-align: top;
  overflow-wrap: anywhere;
}
.cp-table tbody tr:first-child td { border-top: 0; }
.cp-table tbody tr[data-selected='true'] {
  background: color-mix(in srgb, var(--am-color-accent) 8%, var(--am-color-surface));
}
.cp-table tbody tr[data-selected='true'] td:first-child {
  box-shadow: inset 3px 0 0 var(--am-color-accent);
}
.cp-queue-table th:nth-child(1) { width: 32%; }
.cp-queue-table th:nth-child(2) { width: 22%; }
.cp-cell-strong { font-weight: 600; overflow-wrap: anywhere; }
.cp-cell-sub { color: var(--am-color-text-muted); font-size: 11px; overflow-wrap: anywhere; }
.cp-mono { font-family: var(--am-font-mono); }
.cp-current-mark {
  display: inline-block;
  margin-top: 4px;
  color: var(--am-color-accent);
  font-size: 12px;
  font-weight: 600;
}
.cp-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.cp-plan-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 7px;
}
.cp-plan-step {
  display: grid;
  grid-template-columns: 26px minmax(0, 1fr);
  gap: 9px;
  min-width: 0;
  padding: 8px 9px;
  border: 1px solid var(--am-color-border);
  border-inline-start: 3px solid var(--am-color-border-strong);
  border-radius: var(--am-radius-sm);
  background: var(--am-color-surface-subtle);
}
.cp-plan-step[data-executed='false'] {
  border-style: dashed;
  border-inline-start-style: solid;
  background: var(--am-color-surface-secondary);
}
.cp-plan-step[data-tone='success'] { border-inline-start-color: var(--am-color-success); }
.cp-plan-step[data-tone='warning'] { border-inline-start-color: var(--am-color-warning); }
.cp-plan-step[data-tone='unknown'] { border-inline-start-color: var(--am-color-border-strong); }
.cp-plan-index {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border: 1px solid var(--am-color-border);
  border-radius: 50%;
  background: var(--am-color-surface);
  color: var(--am-color-text-secondary);
  font: 700 12px/1 var(--am-font-mono);
}
.cp-plan-main { display: grid; gap: 3px; min-width: 0; }
.cp-plan-top {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 8px;
  min-width: 0;
}
.cp-plan-label { font-size: var(--am-font-size-small); font-weight: 600; overflow-wrap: anywhere; }
.cp-plan-detail { margin: 0; color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); line-height: 1.6; overflow-wrap: anywhere; }
.cp-plan-flag { margin: 0; color: var(--am-color-text-muted); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.cp-pending {
  border-color: color-mix(in srgb, var(--am-color-warning) 34%, var(--am-color-border));
  border-inline-start: 3px solid var(--am-color-warning);
}
.cp-kv {
  display: grid;
  grid-template-columns: minmax(72px, 92px) minmax(0, 1fr);
  gap: 5px 10px;
  margin: 0;
  font-size: var(--am-font-size-micro);
  line-height: 1.6;
}
.cp-kv dt { color: var(--am-color-text-secondary); }
.cp-kv dd { margin: 0; min-width: 0; color: var(--am-color-text-primary); overflow-wrap: anywhere; }
.cp-kv dd strong { font-weight: 600; }
.cp-path {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px dashed var(--am-color-border);
}
.cp-path-node {
  max-width: 100%;
  padding: 2px 7px;
  border: 1px solid var(--am-color-border);
  border-radius: 4px;
  background: var(--am-color-surface);
  color: var(--am-color-text-secondary);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.cp-path-arrow { color: var(--am-color-text-muted); font-size: 12px; }
@media (max-width: 520px) {
  .cp-kv { grid-template-columns: minmax(0, 1fr); gap: 1px; }
  .cp-kv dt { margin-top: 4px; }
  .cp-table { min-width: 520px; }
}
</style>
