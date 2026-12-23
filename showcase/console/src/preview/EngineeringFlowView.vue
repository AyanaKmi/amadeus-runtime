<script setup lang="ts">
import { computed, ref } from 'vue';
import PreviewPill from './PreviewPill.vue';
import { P1_BANDS, P1_NODES, type P1Node, type P1NodeId } from './scenarios';

const activeId = ref<P1NodeId>('architecture');

const active = computed<P1Node>(() => P1_NODES.find((node) => node.id === activeId.value) ?? P1_NODES[0]);

const LINK_CAPTIONS: Record<P1Node['band'], string> = {
  host: '合成入口输入',
  runtime: '受控工具与外部边界',
  external: '',
};

function nodesForBand(band: P1Node['band']): P1Node[] {
  return P1_NODES.filter((node) => node.band === band);
}

function selectNode(id: P1NodeId): void {
  activeId.value = id;
}
</script>

<template>
  <div class="cp-eng">
    <section class="cp-panel cp-eng-diagram" aria-labelledby="cp-eng-diagram-title">
      <div class="cp-panel-head">
        <div>
          <p class="cp-eyebrow">P1 · 次级工程视图</p>
          <h3 id="cp-eng-diagram-title" class="cp-panel-title">合成结构图 · 7 个工程关注点</h3>
          <p class="cp-panel-desc">只用于说明模块关系与未发行边界；不是可连接清单，也不代表发布日期。</p>
        </div>
        <PreviewPill tone="unknown">合成结构 · 未连接</PreviewPill>
      </div>

      <div class="cp-diagram" role="group" aria-label="P1 工程结构图节点，选择后可查看边界说明">
        <template v-for="(band, bandIndex) in P1_BANDS" :key="band.id">
          <div class="cp-band" :data-band="band.id">
            <div class="cp-band-head">
              <span class="cp-band-index" aria-hidden="true">{{ bandIndex + 1 }}</span>
              <div class="cp-band-text">
                <strong>{{ band.label }}</strong>
                <span>{{ band.caption }}</span>
              </div>
            </div>
            <div class="cp-node-row" :data-band="band.id">
              <button
                v-for="node in nodesForBand(band.id)"
                :key="node.id"
                type="button"
                class="cp-node"
                :class="{ 'is-active': node.id === activeId }"
                :aria-pressed="node.id === activeId"
                :data-node="node.id"
                @click="selectNode(node.id)"
              >
                <span class="cp-node-top">
                  <span class="cp-node-order">{{ node.order }}</span>
                  <span class="cp-node-label">{{ node.label }}</span>
                </span>
                <span class="cp-node-state">{{ node.statusLabel }}</span>
                <span class="cp-node-cta">{{ node.id === activeId ? '正在查看说明' : '查看边界说明' }} →</span>
              </button>
            </div>
          </div>
          <div v-if="bandIndex < P1_BANDS.length - 1" class="cp-band-link" aria-hidden="true">
            <span class="cp-band-link-line">↓</span>
            <span class="cp-band-link-text">{{ LINK_CAPTIONS[band.id] }}</span>
          </div>
        </template>
      </div>
    </section>

    <div class="cp-eng-body">
      <section class="cp-panel cp-eng-detail" aria-live="polite" aria-labelledby="cp-eng-detail-title">
        <div class="cp-panel-head">
          <div>
            <p class="cp-eyebrow">节点 {{ active.order }} · 合成说明</p>
            <h3 id="cp-eng-detail-title" class="cp-panel-title">{{ active.label }}</h3>
            <p class="cp-panel-desc">{{ active.summary }}</p>
          </div>
          <PreviewPill :tone="active.statusTone">{{ active.statusLabel }}</PreviewPill>
        </div>

        <div class="cp-eng-block cp-eng-public">
          <h4>当前公开可用部分</h4>
          <p>{{ active.publicPart }}</p>
        </div>

        <div class="cp-eng-block cp-eng-missing">
          <h4>未发行 / 未实现</h4>
          <ul>
            <li v-for="item in active.notReleased" :key="item">{{ item }}</li>
          </ul>
        </div>

        <div class="cp-eng-block">
          <h4>合成流程位置</h4>
          <ol class="cp-flow-steps">
            <li v-for="step in active.flowSteps" :key="step.label" class="cp-flow-step" :data-available="step.availability === '公开可用'">
              <div class="cp-flow-step-head">
                <strong>{{ step.label }}</strong>
                <PreviewPill :tone="step.availability === '公开可用' ? 'success' : 'unknown'">{{ step.availability }}</PreviewPill>
              </div>
              <p>{{ step.detail }}</p>
            </li>
          </ol>
        </div>

        <div class="cp-eng-links">
          <div class="cp-eng-link-group">
            <h4>关联 P0 场景</h4>
            <div class="cp-tag-row">
              <span v-for="label in active.linkedScenarios" :key="label" class="cp-tag">{{ label }}</span>
            </div>
          </div>
          <div class="cp-eng-link-group">
            <h4>关联能力</h4>
            <div class="cp-tag-row">
              <span v-for="label in active.linkedCapabilities" :key="label" class="cp-tag">{{ label }}</span>
            </div>
          </div>
        </div>

        <p class="cp-eng-note"><strong>边界：</strong>{{ active.boundaryNote }}</p>
      </section>

      <section class="cp-panel cp-eng-list" aria-labelledby="cp-eng-list-title">
        <div class="cp-panel-head">
          <div>
            <h3 id="cp-eng-list-title" class="cp-panel-title">全部 P1 未发行 / 未实现项</h3>
            <p class="cp-panel-desc">逐项列出公开部分之外的管理宿主或外部闭环，避免把结构示意读成已可连接。</p>
          </div>
          <span class="cp-count">{{ P1_NODES.length }} 个节点</span>
        </div>
        <ol class="cp-boundary-list">
          <li v-for="node in P1_NODES" :key="node.id" class="cp-boundary-item" :data-active="node.id === activeId">
            <div class="cp-boundary-head">
              <span class="cp-node-order">{{ node.order }}</span>
              <strong>{{ node.label }}</strong>
              <PreviewPill :tone="node.statusTone">{{ node.statusLabel }}</PreviewPill>
            </div>
            <ul class="cp-boundary-sublist">
              <li v-for="item in node.notReleased" :key="item">{{ item }}</li>
            </ul>
          </li>
        </ol>
      </section>
    </div>
  </div>
</template>

<style scoped>
.cp-eng { display: grid; gap: var(--am-space-3); min-width: 0; }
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
  margin-bottom: 10px;
  padding-bottom: 9px;
  border-bottom: 1px solid var(--am-color-border);
}
.cp-panel-head > div { min-width: 0; }
.cp-eyebrow { margin: 0 0 3px; color: var(--am-color-text-muted); font-size: 12px; line-height: 1.45; }
.cp-panel-title { margin: 0; font-size: var(--am-font-size-panel-title); font-weight: 700; line-height: 1.35; overflow-wrap: anywhere; }
.cp-panel-desc { margin: 3px 0 0; color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); line-height: 1.55; overflow-wrap: anywhere; }
.cp-count { flex: none; padding: 2px 7px; border: 1px solid var(--am-color-border); border-radius: 5px; background: var(--am-color-surface-secondary); color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); font-weight: 600; white-space: nowrap; }
.cp-diagram { display: grid; gap: 6px; min-width: 0; }
.cp-band {
  min-width: 0;
  padding: 9px;
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-sm);
  background: var(--am-color-surface-subtle);
}
.cp-band[data-band='host'] { border-style: dashed; }
.cp-band-head { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 8px; min-width: 0; }
.cp-band-index {
  display: grid;
  place-items: center;
  flex: none;
  width: 22px;
  height: 22px;
  border: 1px solid var(--am-color-border);
  border-radius: 50%;
  background: var(--am-color-surface);
  color: var(--am-color-text-secondary);
  font: 700 11px/1 var(--am-font-mono);
}
.cp-band-text { display: grid; gap: 1px; min-width: 0; }
.cp-band-text strong { font-size: var(--am-font-size-small); font-weight: 700; line-height: 1.4; }
.cp-band-text span { color: var(--am-color-text-muted); font-size: 12px; line-height: 1.45; overflow-wrap: anywhere; }
.cp-node-row { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 7px; min-width: 0; }
.cp-node-row[data-band='host'] { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.cp-node-row[data-band='external'] { grid-template-columns: minmax(220px, 360px); }
.cp-node {
  display: grid;
  gap: 5px;
  align-content: start;
  min-width: 0;
  padding: 8px 9px;
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-sm);
  background: var(--am-color-surface);
  color: var(--am-color-text-primary);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.cp-node:hover { border-color: var(--am-color-accent-border); background: var(--am-color-surface-hover); }
.cp-node:focus-visible { outline: 2px solid var(--am-color-accent); outline-offset: 2px; }
.cp-node.is-active { border-color: var(--am-color-accent); background: var(--am-color-accent-soft); box-shadow: inset 3px 0 0 var(--am-color-accent); }
.cp-node-top { display: flex; align-items: baseline; gap: 5px; min-width: 0; }
.cp-node-order { flex: none; color: var(--am-color-text-muted); font: 700 11px/1.5 var(--am-font-mono); }
.cp-node-label { font-size: var(--am-font-size-small); font-weight: 700; line-height: 1.4; overflow-wrap: anywhere; }
.cp-node-state { color: var(--am-color-text-secondary); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.cp-node-cta { color: var(--am-color-accent); font-size: 12px; font-weight: 600; line-height: 1.45; }
.cp-node.is-active .cp-node-cta { color: var(--am-color-accent); }
.cp-band-link { display: flex; align-items: center; justify-content: center; gap: 6px; padding: 1px 0; color: var(--am-color-text-muted); font-size: 12px; line-height: 1.4; }
.cp-band-link-line { color: var(--am-color-accent); font: 700 15px/1 var(--am-font-mono); }
.cp-band-link-text { overflow-wrap: anywhere; }
.cp-eng-body { display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr); gap: var(--am-space-3); align-items: start; min-width: 0; }
.cp-eng-detail,
.cp-eng-list { display: grid; gap: 9px; align-content: start; }
.cp-eng-detail .cp-panel-head,
.cp-eng-list .cp-panel-head { margin-bottom: 0; }
.cp-eng-block { min-width: 0; }
.cp-eng-block h4,
.cp-eng-link-group h4 { margin: 0 0 4px; color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); font-weight: 700; letter-spacing: 0.02em; line-height: 1.45; }
.cp-eng-block p { margin: 0; font-size: var(--am-font-size-small); line-height: 1.65; overflow-wrap: anywhere; }
.cp-eng-public { padding: 8px 9px; border: 1px solid var(--am-color-border); border-inline-start: 3px solid var(--am-color-success); border-radius: var(--am-radius-sm); background: var(--am-color-surface-subtle); }
.cp-eng-missing { padding: 8px 9px; border: 1px dashed var(--am-color-border-strong); border-inline-start: 3px solid var(--am-color-warning); border-radius: var(--am-radius-sm); background: var(--am-color-surface-secondary); }
.cp-eng-missing ul { margin: 0; padding-inline-start: 18px; display: grid; gap: 3px; color: var(--am-color-text-primary); font-size: var(--am-font-size-micro); line-height: 1.6; }
.cp-eng-missing li { overflow-wrap: anywhere; }
.cp-flow-steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 5px; }
.cp-flow-step { min-width: 0; padding: 7px 8px; border: 1px solid var(--am-color-border); border-radius: var(--am-radius-sm); background: var(--am-color-surface-subtle); }
.cp-flow-step[data-available='false'] { border-style: dashed; background: var(--am-color-surface-secondary); }
.cp-flow-step-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 8px; min-width: 0; }
.cp-flow-step-head strong { font-size: var(--am-font-size-small); font-weight: 600; }
.cp-flow-step p { margin: 3px 0 0; color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); line-height: 1.55; overflow-wrap: anywhere; }
.cp-eng-links { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; }
.cp-eng-link-group { min-width: 0; }
.cp-tag-row { display: flex; flex-wrap: wrap; gap: 4px; }
.cp-tag { display: inline-block; max-width: 100%; padding: 1px 7px; border: 1px solid var(--am-color-border); border-radius: 4px; background: var(--am-color-surface-secondary); color: var(--am-color-text-secondary); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
.cp-eng-note { margin: 0; padding-top: 8px; border-top: 1px dashed var(--am-color-border); color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); line-height: 1.65; overflow-wrap: anywhere; }
.cp-eng-note strong { color: var(--am-color-text-primary); }
.cp-boundary-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 7px; }
.cp-boundary-item { min-width: 0; padding: 8px 9px; border: 1px solid var(--am-color-border); border-radius: var(--am-radius-sm); background: var(--am-color-surface-subtle); }
.cp-boundary-item[data-active='true'] { border-color: var(--am-color-accent-border); background: color-mix(in srgb, var(--am-color-accent-soft) 46%, var(--am-color-surface)); }
.cp-boundary-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 7px; min-width: 0; }
.cp-boundary-head strong { font-size: var(--am-font-size-small); font-weight: 600; overflow-wrap: anywhere; }
.cp-boundary-sublist { margin: 5px 0 0; padding-inline-start: 18px; display: grid; gap: 2px; color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); line-height: 1.55; }
.cp-boundary-sublist li { overflow-wrap: anywhere; }
@media (max-width: 1100px) {
  .cp-node-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .cp-eng-body { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 720px) {
  .cp-node-row,
  .cp-node-row[data-band='host'],
  .cp-node-row[data-band='external'] { grid-template-columns: minmax(0, 1fr); }
  .cp-eng-links { grid-template-columns: minmax(0, 1fr); }
}
</style>
