<script setup lang="ts">
import PreviewInputList from './PreviewInputList.vue';
import PreviewPill from './PreviewPill.vue';
import type { SubscriptionDeliveryScenario } from './scenarios';

defineProps<{ scenario: SubscriptionDeliveryScenario }>();
</script>

<template>
  <div class="cp-view cp-sub">
    <PreviewInputList :items="scenario.input" title="输入 · 订阅与触发" />

    <section class="cp-panel" aria-labelledby="cp-sub-pipe-title">
      <div class="cp-panel-head">
        <div>
          <h3 id="cp-sub-pipe-title" class="cp-panel-title">触发 → 范围 → 摘要 → 投递交接</h3>
          <p class="cp-panel-desc">每一步都保留状态与停止点；本地回执与外部确认分开判断。</p>
        </div>
        <PreviewPill tone="warning">停在本地回执</PreviewPill>
      </div>
      <ol class="cp-pipeline">
        <li v-for="(stage, index) in scenario.stages" :key="stage.id" class="cp-stage" :data-tone="stage.tone">
          <div class="cp-stage-top">
            <span class="cp-stage-order" aria-hidden="true">0{{ index + 1 }}</span>
            <strong class="cp-stage-label">{{ stage.label }}</strong>
          </div>
          <PreviewPill :tone="stage.tone">{{ stage.state }}</PreviewPill>
          <p class="cp-stage-detail">{{ stage.detail }}</p>
        </li>
      </ol>
    </section>

    <section class="cp-panel" aria-labelledby="cp-sub-scope-title">
      <div class="cp-panel-head">
        <div>
          <h3 id="cp-sub-scope-title" class="cp-panel-title">范围台账</h3>
          <p class="cp-panel-desc">6 条合成事件：2 条纳入摘要，4 条按规则排除并保留原因。</p>
        </div>
        <span class="cp-count">2 / 6 纳入</span>
      </div>
      <div class="cp-table-scroll" tabindex="0" role="region" aria-label="合成订阅范围台账（可横向滚动）">
        <table class="cp-table">
          <caption class="cp-sr-only">合成订阅范围台账：事件、是否纳入与原因</caption>
          <thead>
            <tr>
              <th scope="col">事件</th>
              <th scope="col">范围判定</th>
              <th scope="col">原因</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in scenario.scopeLedger" :key="item.id" :data-included="item.included">
              <td>
                <div class="cp-cell-strong">{{ item.title }}</div>
                <div class="cp-mono cp-cell-sub">{{ item.id }}</div>
              </td>
              <td>
                <PreviewPill :tone="item.included ? 'success' : 'neutral'">
                  {{ item.included ? '纳入摘要' : '排除' }}
                </PreviewPill>
              </td>
              <td>{{ item.reason }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <div class="cp-sub-grid">
      <section class="cp-panel cp-digest" aria-labelledby="cp-sub-digest-title">
        <div class="cp-panel-head">
          <div>
            <h3 id="cp-sub-digest-title" class="cp-panel-title">摘要</h3>
            <p class="cp-panel-desc">仅汇总范围内事件；内容只存在于当前组件内存。</p>
          </div>
          <PreviewPill tone="success">已生成 · 内存</PreviewPill>
        </div>
        <h4 class="cp-digest-title">{{ scenario.digest.title }}</h4>
        <ul class="cp-digest-list">
          <li v-for="bullet in scenario.digest.bullets" :key="bullet">{{ bullet }}</li>
        </ul>
        <p class="cp-digest-note">{{ scenario.digest.note }}</p>
      </section>

      <section class="cp-panel" aria-labelledby="cp-sub-receipt-title">
        <div class="cp-panel-head">
          <div>
            <h3 id="cp-sub-receipt-title" class="cp-panel-title">回执核对</h3>
            <p class="cp-panel-desc">本地回执 ≠ 外部送达确认；缺失确认时保持未确认。</p>
          </div>
        </div>
        <div class="cp-receipt-list">
          <article
            v-for="receipt in scenario.receipts"
            :key="receipt.id"
            class="cp-receipt"
            :data-tone="receipt.tone"
          >
            <div class="cp-receipt-top">
              <strong>{{ receipt.label }}</strong>
              <PreviewPill :tone="receipt.tone">{{ receipt.state }}</PreviewPill>
            </div>
            <p class="cp-mono cp-receipt-id">{{ receipt.id }}</p>
            <p class="cp-receipt-detail">{{ receipt.detail }}</p>
            <p class="cp-receipt-note">{{ receipt.note }}</p>
          </article>
        </div>
      </section>
    </div>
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
.cp-count {
  flex: none;
  padding: 2px 7px;
  border: 1px solid var(--am-color-border);
  border-radius: 5px;
  background: var(--am-color-surface-secondary);
  color: var(--am-color-text-secondary);
  font-size: var(--am-font-size-micro);
  font-weight: 600;
  white-space: nowrap;
}
.cp-pipeline {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.cp-stage {
  display: grid;
  align-content: start;
  gap: 5px;
  min-width: 0;
  padding: 9px;
  border: 1px solid var(--am-color-border);
  border-top: 3px solid var(--am-color-border-strong);
  border-radius: var(--am-radius-sm);
  background: var(--am-color-surface-subtle);
}
.cp-stage[data-tone='accent'] { border-top-color: var(--am-color-accent); }
.cp-stage[data-tone='success'] { border-top-color: var(--am-color-success); }
.cp-stage[data-tone='warning'] { border-top-color: var(--am-color-warning); }
.cp-stage-top { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.cp-stage-order { flex: none; color: var(--am-color-text-muted); font: 700 11px/1.5 var(--am-font-mono); }
.cp-stage-label { font-size: var(--am-font-size-small); font-weight: 600; overflow-wrap: anywhere; }
.cp-stage-detail { margin: 0; color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); line-height: 1.55; overflow-wrap: anywhere; }
.cp-table-scroll {
  overflow-x: auto;
  max-width: 100%;
  min-width: 0;
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-sm);
}
.cp-table-scroll:focus-visible { outline: 2px solid var(--am-color-accent); outline-offset: 2px; }
.cp-table { width: 100%; min-width: 540px; border-collapse: collapse; text-align: left; font-size: var(--am-font-size-small); line-height: 1.55; }
.cp-table th { padding: 7px 9px; border-bottom: 1px solid var(--am-color-border); background: var(--am-color-surface-secondary); color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); font-weight: 600; }
.cp-table td { padding: 8px 9px; border-top: 1px solid var(--am-color-border); vertical-align: top; overflow-wrap: anywhere; }
.cp-table tbody tr:first-child td { border-top: 0; }
.cp-table tbody tr[data-included='true'] td:first-child { box-shadow: inset 3px 0 0 var(--am-color-success); }
.cp-cell-strong { font-weight: 600; overflow-wrap: anywhere; }
.cp-cell-sub { color: var(--am-color-text-muted); font-size: 11px; overflow-wrap: anywhere; }
.cp-mono { font-family: var(--am-font-mono); }
.cp-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.cp-sub-grid { display: grid; grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.1fr); gap: var(--am-space-3); align-items: start; min-width: 0; }
.cp-digest-title { margin: 0 0 5px; font-size: var(--am-font-size-small); font-weight: 700; line-height: 1.5; overflow-wrap: anywhere; }
.cp-digest-list { margin: 0; padding-inline-start: 18px; display: grid; gap: 4px; color: var(--am-color-text-primary); font-size: var(--am-font-size-small); line-height: 1.6; }
.cp-digest-list li { overflow-wrap: anywhere; }
.cp-digest-note { margin: 7px 0 0; color: var(--am-color-text-muted); font-size: var(--am-font-size-micro); line-height: 1.55; overflow-wrap: anywhere; }
.cp-receipt-list { display: grid; gap: 8px; }
.cp-receipt {
  min-width: 0;
  padding: 9px;
  border: 1px dashed var(--am-color-border-strong);
  border-inline-start: 3px solid var(--am-color-warning);
  border-radius: var(--am-radius-sm);
  background: var(--am-color-surface-subtle);
}
.cp-receipt[data-tone='unknown'] {
  border-color: var(--am-color-border-strong);
  border-inline-start-color: var(--am-color-text-muted);
  background: var(--am-color-surface-secondary);
}
.cp-receipt-top { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 8px; min-width: 0; }
.cp-receipt-top strong { font-size: var(--am-font-size-small); font-weight: 600; overflow-wrap: anywhere; }
.cp-receipt-id { margin: 4px 0 0; color: var(--am-color-text-muted); font-size: 11px; overflow-wrap: anywhere; }
.cp-receipt-detail { margin: 3px 0 0; color: var(--am-color-text-primary); font-size: var(--am-font-size-micro); line-height: 1.6; overflow-wrap: anywhere; }
.cp-receipt-note { margin: 4px 0 0; color: var(--am-color-text-secondary); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
@media (max-width: 980px) {
  .cp-pipeline { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .cp-sub-grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 560px) {
  .cp-pipeline { grid-template-columns: minmax(0, 1fr); }
  .cp-table { min-width: 500px; }
}
</style>
