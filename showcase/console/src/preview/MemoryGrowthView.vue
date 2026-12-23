<script setup lang="ts">
import PreviewInputList from './PreviewInputList.vue';
import PreviewPill from './PreviewPill.vue';
import type { MemoryGrowthScenario } from './scenarios';

defineProps<{ scenario: MemoryGrowthScenario }>();
</script>

<template>
  <div class="cp-view cp-mem">
    <PreviewInputList :items="scenario.input" title="输入 · 虚构角色与来源" />

    <section class="cp-panel cp-character" aria-labelledby="cp-mem-char-title">
      <div class="cp-character-head">
        <div class="cp-avatar" aria-hidden="true">青</div>
        <div class="cp-character-main">
          <p class="cp-eyebrow">{{ scenario.character.label }}</p>
          <h3 id="cp-mem-char-title" class="cp-panel-title">
            {{ scenario.character.name }}
            <span class="cp-character-kind">{{ scenario.character.kind }}</span>
          </h3>
        </div>
        <PreviewPill tone="warning">候选待复核</PreviewPill>
      </div>
      <dl class="cp-kv">
        <template v-for="entry in scenario.sourceEntries" :key="entry.label">
          <dt>{{ entry.label }}</dt>
          <dd>{{ entry.value }}</dd>
        </template>
      </dl>
    </section>

    <section class="cp-panel" aria-labelledby="cp-mem-diff-title">
      <div class="cp-panel-head">
        <div>
          <h3 id="cp-mem-diff-title" class="cp-panel-title">前后差异 · 现行记忆与候选变更</h3>
          <p class="cp-panel-desc">候选值不会自动覆盖现行值；待复核项保持原值。</p>
        </div>
        <span class="cp-count">1 项待复核 · 0 项已写入</span>
      </div>
      <div class="cp-table-scroll" tabindex="0" role="region" aria-label="记忆前后差异表（可横向滚动）">
        <table class="cp-table cp-diff-table">
          <caption class="cp-sr-only">虚构角色记忆前后差异与待复核状态</caption>
          <thead>
            <tr>
              <th scope="col">记忆字段</th>
              <th scope="col">现行值</th>
              <th scope="col">候选值</th>
              <th scope="col">状态</th>
              <th scope="col">复核前处理</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in scenario.diff" :key="row.field" :data-tone="row.tone">
              <td><strong>{{ row.field }}</strong></td>
              <td><span class="cp-value-before">{{ row.current }}</span></td>
              <td>
                <span class="cp-value-after">{{ row.candidate }}</span>
              </td>
              <td><PreviewPill :tone="row.tone">{{ row.state }}</PreviewPill></td>
              <td>{{ row.effect }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="cp-panel cp-review" aria-labelledby="cp-mem-review-title">
      <div class="cp-panel-head">
        <div>
          <h3 id="cp-mem-review-title" class="cp-panel-title">复核说明</h3>
          <p class="cp-panel-desc">{{ scenario.review.reviewer }}；本页只列出复核条件，不提供复核操作。</p>
        </div>
        <PreviewPill :tone="scenario.review.tone">{{ scenario.review.state }}</PreviewPill>
      </div>
      <p class="cp-review-basis">{{ scenario.review.basis }}</p>
      <div class="cp-branch-list">
        <div class="cp-branch">
          <span class="cp-branch-label">若未来通过</span>
          <p>{{ scenario.review.ifApproved }}</p>
        </div>
        <div class="cp-branch">
          <span class="cp-branch-label">若未来拒绝</span>
          <p>{{ scenario.review.ifRejected }}</p>
        </div>
      </div>
      <p class="cp-review-boundary">{{ scenario.review.boundary }}</p>
    </section>

    <section class="cp-panel" aria-labelledby="cp-mem-timeline-title">
      <div class="cp-panel-head">
        <div>
          <h3 id="cp-mem-timeline-title" class="cp-panel-title">成长时间线</h3>
          <p class="cp-panel-desc">观察与候选只追加说明；复核前不写入成长阶段。</p>
        </div>
        <span class="cp-count">停在候选节点</span>
      </div>
      <ol class="cp-timeline">
        <li v-for="item in scenario.growthTimeline" :key="item.time" class="cp-timeline-item" :data-tone="item.tone">
          <div class="cp-timeline-axis" aria-hidden="true">
            <span class="cp-timeline-dot"></span>
          </div>
          <div class="cp-timeline-main">
            <p class="cp-timeline-time">{{ item.time }}</p>
            <div class="cp-timeline-head">
              <strong>{{ item.title }}</strong>
              <PreviewPill :tone="item.tone">{{ item.state }}</PreviewPill>
            </div>
            <p class="cp-timeline-detail">{{ item.detail }}</p>
          </div>
        </li>
      </ol>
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
.cp-character { display: grid; gap: 8px; }
.cp-character-head { display: flex; flex-wrap: wrap; align-items: center; gap: 9px; min-width: 0; }
.cp-avatar {
  display: grid;
  place-items: center;
  flex: none;
  width: 38px;
  height: 38px;
  border: 1px solid var(--am-color-accent-border);
  border-radius: 10px;
  background: var(--am-color-accent-soft);
  color: var(--am-color-accent);
  font-size: var(--am-font-size-title);
  font-weight: 700;
}
.cp-character-main { flex: 1 1 180px; min-width: 0; }
.cp-eyebrow { margin: 0 0 2px; color: var(--am-color-text-muted); font-size: 12px; line-height: 1.4; }
.cp-character-kind { margin-inline-start: 5px; color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); font-weight: 500; }
.cp-kv { display: grid; grid-template-columns: minmax(72px, 96px) minmax(0, 1fr); gap: 5px 10px; margin: 0; font-size: var(--am-font-size-micro); line-height: 1.6; }
.cp-kv dt { color: var(--am-color-text-secondary); }
.cp-kv dd { margin: 0; min-width: 0; color: var(--am-color-text-primary); overflow-wrap: anywhere; }
.cp-table-scroll { overflow-x: auto; max-width: 100%; min-width: 0; border: 1px solid var(--am-color-border); border-radius: var(--am-radius-sm); }
.cp-table-scroll:focus-visible { outline: 2px solid var(--am-color-accent); outline-offset: 2px; }
.cp-table { width: 100%; min-width: 680px; border-collapse: collapse; text-align: left; font-size: var(--am-font-size-small); line-height: 1.55; }
.cp-table th { padding: 7px 9px; border-bottom: 1px solid var(--am-color-border); background: var(--am-color-surface-secondary); color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); font-weight: 600; }
.cp-table td { padding: 8px 9px; border-top: 1px solid var(--am-color-border); vertical-align: top; overflow-wrap: anywhere; }
.cp-table tbody tr:first-child td { border-top: 0; }
.cp-diff-table th:nth-child(1) { width: 15%; }
.cp-diff-table th:nth-child(2) { width: 16%; }
.cp-diff-table th:nth-child(3) { width: 16%; }
.cp-diff-table th:nth-child(4) { width: 19%; }
.cp-value-before,
.cp-value-after {
  display: inline-block;
  max-width: 100%;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: var(--am-font-size-micro);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.cp-value-before { border: 1px solid var(--am-color-border); background: var(--am-color-surface-secondary); color: var(--am-color-text-primary); }
.cp-value-after { border: 1px dashed var(--am-color-warning); background: var(--am-color-warning-soft); color: var(--am-color-text-primary); }
.cp-diff-table tr[data-tone='neutral'] .cp-value-after { border-style: solid; border-color: var(--am-color-border); background: var(--am-color-surface-secondary); color: var(--am-color-text-secondary); }
.cp-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.cp-review { border-color: color-mix(in srgb, var(--am-color-warning) 34%, var(--am-color-border)); border-inline-start: 3px solid var(--am-color-warning); }
.cp-review-basis { margin: 0; font-size: var(--am-font-size-small); line-height: 1.6; overflow-wrap: anywhere; }
.cp-branch-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 9px; }
.cp-branch { min-width: 0; padding: 8px 9px; border: 1px dashed var(--am-color-border-strong); border-radius: var(--am-radius-sm); background: var(--am-color-surface-secondary); }
.cp-branch-label { display: block; margin-bottom: 3px; color: var(--am-color-text-muted); font-size: 12px; font-weight: 600; }
.cp-branch p { margin: 0; color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); line-height: 1.6; overflow-wrap: anywhere; }
.cp-review-boundary { margin: 8px 0 0; color: var(--am-color-text-muted); font-size: var(--am-font-size-micro); line-height: 1.6; overflow-wrap: anywhere; }
.cp-timeline { list-style: none; margin: 0; padding: 0; display: grid; gap: 0; }
.cp-timeline-item { display: grid; grid-template-columns: 18px minmax(0, 1fr); gap: 8px; min-width: 0; }
.cp-timeline-axis { position: relative; display: flex; justify-content: center; }
.cp-timeline-axis::before { content: ''; position: absolute; top: 0; bottom: 0; width: 2px; background: var(--am-color-border); }
.cp-timeline-item:first-child .cp-timeline-axis::before { top: 8px; }
.cp-timeline-item:last-child .cp-timeline-axis::before { bottom: calc(100% - 8px); }
.cp-timeline-dot { position: relative; z-index: 1; width: 9px; height: 9px; margin-top: 5px; border: 2px solid var(--am-color-surface); border-radius: 50%; background: var(--am-color-text-muted); box-shadow: 0 0 0 1px var(--am-color-border-strong); }
.cp-timeline-item[data-tone='success'] .cp-timeline-dot { background: var(--am-color-success); }
.cp-timeline-item[data-tone='accent'] .cp-timeline-dot { background: var(--am-color-accent); }
.cp-timeline-item[data-tone='warning'] .cp-timeline-dot { background: var(--am-color-warning); }
.cp-timeline-main { min-width: 0; padding: 0 0 12px; }
.cp-timeline-item:last-child .cp-timeline-main { padding-bottom: 0; }
.cp-timeline-time { margin: 0 0 2px; color: var(--am-color-text-muted); font-size: 12px; line-height: 1.45; }
.cp-timeline-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 8px; min-width: 0; }
.cp-timeline-head strong { font-size: var(--am-font-size-small); font-weight: 600; overflow-wrap: anywhere; }
.cp-timeline-detail { margin: 2px 0 0; color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); line-height: 1.6; overflow-wrap: anywhere; }
@media (max-width: 720px) {
  .cp-branch-list { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 520px) {
  .cp-kv { grid-template-columns: minmax(0, 1fr); gap: 1px; }
  .cp-kv dt { margin-top: 4px; }
  .cp-table { min-width: 620px; }
}
</style>
