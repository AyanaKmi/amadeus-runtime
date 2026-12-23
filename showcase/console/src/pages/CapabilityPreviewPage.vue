<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import PreviewPill from '../preview/PreviewPill.vue';
import ScenarioMeta from '../preview/ScenarioMeta.vue';
import TaskApprovalView from '../preview/TaskApprovalView.vue';
import SubscriptionDeliveryView from '../preview/SubscriptionDeliveryView.vue';
import MemoryGrowthView from '../preview/MemoryGrowthView.vue';
import IdentityScopeView from '../preview/IdentityScopeView.vue';
import EngineeringFlowView from '../preview/EngineeringFlowView.vue';
import {
  P0_CAPABILITIES,
  P0_SCENARIOS,
  type P0CapabilityId,
  type P0SceneId,
} from '../preview/scenarios';

defineOptions({ name: 'CapabilityPreviewPage' });

type PageView = 'scenarios' | 'engineering';

const COMPACT_BANNER_QUERY = '(max-width: 800px), (max-height: 700px)';

function matchesCompactBanner(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(COMPACT_BANNER_QUERY).matches;
}

const view = ref<PageView>('scenarios');
const activeSceneId = ref<P0SceneId>('task-approval');
const pageEl = ref<HTMLElement | null>(null);
const bannerEl = ref<HTMLElement | null>(null);
const compactBanner = ref(matchesCompactBanner());
let bannerQuery: MediaQueryList | null = null;
let bannerObserver: ResizeObserver | null = null;

function syncCompactBanner(): void {
  compactBanner.value = bannerQuery?.matches ?? false;
}

function syncBannerHeight(): void {
  const page = pageEl.value;
  const banner = bannerEl.value;
  if (!page || !banner) return;
  page.style.setProperty('--cp-banner-height', `${Math.ceil(banner.getBoundingClientRect().height)}px`);
}

onMounted(() => {
  bannerQuery = window.matchMedia(COMPACT_BANNER_QUERY);
  syncCompactBanner();
  bannerQuery.addEventListener?.('change', syncCompactBanner);
  if (bannerEl.value && typeof ResizeObserver !== 'undefined') {
    bannerObserver = new ResizeObserver(syncBannerHeight);
    bannerObserver.observe(bannerEl.value);
  }
  syncBannerHeight();
});

onBeforeUnmount(() => {
  bannerQuery?.removeEventListener?.('change', syncCompactBanner);
  bannerObserver?.disconnect();
  bannerObserver = null;
  bannerQuery = null;
});

const CAPABILITY_LABEL = Object.fromEntries(
  P0_CAPABILITIES.map((item) => [item.id, item.label]),
) as Record<P0CapabilityId, string>;

function capabilityText(ids: P0CapabilityId[]): string {
  return ids.map((id) => CAPABILITY_LABEL[id]).join(' · ');
}

function selectView(next: PageView): void {
  view.value = next;
}

function selectScene(id: P0SceneId): void {
  activeSceneId.value = id;
}

const activeScenario = computed(() => {
  return P0_SCENARIOS.find((scene) => scene.id === activeSceneId.value) ?? P0_SCENARIOS[0];
});

const taskScenario = computed(() =>
  activeScenario.value.id === 'task-approval' ? activeScenario.value : null,
);
const subscriptionScenario = computed(() =>
  activeScenario.value.id === 'subscription-delivery' ? activeScenario.value : null,
);
const memoryScenario = computed(() =>
  activeScenario.value.id === 'memory-growth' ? activeScenario.value : null,
);
const identityScenario = computed(() =>
  activeScenario.value.id === 'identity-authorization' ? activeScenario.value : null,
);
</script>

<template>
  <section ref="pageEl" class="am-console-page cp-page" data-page="capability-preview" aria-labelledby="cp-title">
    <div ref="bannerEl" class="cp-banner" role="note" aria-label="未发行管理界面与当前公开范围">
      <div class="cp-banner-top">
        <span class="cp-banner-mark" aria-hidden="true">◇</span>
        <strong class="cp-banner-badge">未发行管理界面 · 合成示意</strong>
        <span class="cp-banner-mode">只读浏览</span>
      </div>
      <details v-if="compactBanner" class="cp-banner-more">
        <summary>完整说明：公开可用范围与未发行边界</summary>
        <p class="cp-banner-public">
          <strong>当前公开可用：</strong>
          本地 Mock 闭环与合成回放（Playground 提交/取消本地任务，Runs / Tools / Knowledge / Runtime 只读页面），以及可独立导入的规则、存储、工具与 Prompt 装配基础。
        </p>
        <p class="cp-banner-boundary">
          本页展示的完整管理宿主、审批或授权写入、真实渠道连接、外部投递闭环与桌面生命周期均未发行；仅可浏览、切换、展开与返回。
        </p>
      </details>
      <template v-else>
        <p class="cp-banner-public">
          <strong>当前公开可用：</strong>
          本地 Mock 闭环与合成回放（Playground 提交/取消本地任务，Runs / Tools / Knowledge / Runtime 只读页面），以及可独立导入的规则、存储、工具与 Prompt 装配基础。
        </p>
        <p class="cp-banner-boundary">
          本页展示的完整管理宿主、审批或授权写入、真实渠道连接、外部投递闭环与桌面生命周期均未发行；仅可浏览、切换、展开与返回。
        </p>
      </template>
    </div>

    <header class="cp-head">
      <div class="cp-head-main">
        <p class="cp-eyebrow">Amadeus Runtime · Web Console / 能力预览</p>
        <h1 id="cp-title" class="cp-title">未发行管理能力预览</h1>
        <p class="cp-desc">
          四个合成场景说明未发行的管理能力如何接收输入、按规则停止，以及为什么不会产生真实副作用；另附 P1 工程结构图，查看公开模块与未发行边界。
        </p>
      </div>
      <div class="cp-head-tags">
        <PreviewPill tone="warning">合成样例</PreviewPill>
        <PreviewPill tone="neutral">无网络 · 场景数据不持久化</PreviewPill>
      </div>
    </header>

    <div class="cp-view-tabs" role="group" aria-label="切换能力预览视图">
      <button
        type="button"
        class="cp-view-tab"
        :aria-pressed="view === 'scenarios'"
        data-view="scenarios"
        @click="selectView('scenarios')"
      >
        <span class="cp-view-tab-title">场景浏览</span>
        <span class="cp-view-tab-meta">P0 · 四个场景 / 七项能力</span>
      </button>
      <button
        type="button"
        class="cp-view-tab"
        :aria-pressed="view === 'engineering'"
        data-view="engineering"
        @click="selectView('engineering')"
      >
        <span class="cp-view-tab-title">工程结构</span>
        <span class="cp-view-tab-meta">P1 · 七个节点 / 未发行边界</span>
      </button>
    </div>

    <template v-if="view === 'scenarios'">
      <section class="cp-coverage-panel" aria-label="P0 七项能力覆盖">
        <div class="cp-coverage-head">
          <h2 class="cp-section-title">P0 能力覆盖 · 7 项</h2>
          <p class="cp-section-desc">四个完整场景覆盖未发行管理能力；当前场景对应的能力已标记。</p>
        </div>
        <ul class="cp-coverage">
          <li
            v-for="cap in P0_CAPABILITIES"
            :key="cap.id"
            class="cp-cap"
            :class="{ 'is-active': activeScenario.capabilityIds.includes(cap.id) }"
            :data-capability="cap.id"
          >
            <span class="cp-cap-label">{{ cap.label }}</span>
            <span class="cp-cap-scene">{{ cap.sceneLabel }}</span>
            <span class="cp-cap-flag">{{ activeScenario.capabilityIds.includes(cap.id) ? '当前场景' : '同组场景' }}</span>
          </li>
        </ul>
      </section>

      <div class="cp-scene-tabs" role="group" aria-label="选择 P0 合成场景">
        <button
          v-for="scene in P0_SCENARIOS"
          :key="scene.id"
          type="button"
          class="cp-scene-tab"
          :class="{ 'is-active': scene.id === activeSceneId }"
          :aria-pressed="scene.id === activeSceneId"
          :data-scene="scene.id"
          @click="selectScene(scene.id)"
        >
          <span class="cp-scene-tab-index" aria-hidden="true">{{ scene.order }}</span>
          <span class="cp-scene-tab-text">
            <span class="cp-scene-tab-label">{{ scene.shortLabel }}</span>
            <span class="cp-scene-tab-caps">{{ capabilityText(scene.capabilityIds) }}</span>
          </span>
        </button>
      </div>

      <article class="cp-scene" :data-scene="activeScenario.id" aria-labelledby="cp-scene-title">
        <header class="cp-scene-head">
          <div class="cp-scene-head-main">
            <p class="cp-eyebrow">合成场景 {{ activeScenario.order }} · {{ activeScenario.shortLabel }}</p>
            <h2 id="cp-scene-title" class="cp-scene-title">{{ activeScenario.title }}</h2>
            <p class="cp-scene-subtitle">{{ activeScenario.subtitle }}</p>
          </div>
          <div class="cp-scene-tags">
            <PreviewPill
              v-for="capId in activeScenario.capabilityIds"
              :key="capId"
              tone="accent"
            >
              {{ CAPABILITY_LABEL[capId] }}
            </PreviewPill>
          </div>
        </header>

        <p class="cp-synthetic-note"><strong>合成说明：</strong>{{ activeScenario.syntheticNote }}</p>

        <div class="cp-scene-layout">
          <div class="cp-scene-main">
            <TaskApprovalView v-if="taskScenario" :scenario="taskScenario" />
            <SubscriptionDeliveryView v-else-if="subscriptionScenario" :scenario="subscriptionScenario" />
            <MemoryGrowthView v-else-if="memoryScenario" :scenario="memoryScenario" />
            <IdentityScopeView v-else-if="identityScenario" :scenario="identityScenario" />
          </div>
          <aside class="cp-scene-aside" aria-label="适用规则、结果台账与停止原因">
            <ScenarioMeta :scenario="activeScenario" />
          </aside>
        </div>

        <footer class="cp-scene-foot">
          <span>本场景数据与临时状态仅保存在当前组件内存，不写入浏览器存储，切换视图或刷新后不保留。</span>
          <span>页面不提供审批、授权、保存、连接、执行或发送控件。</span>
        </footer>
      </article>
    </template>

    <EngineeringFlowView v-else />

    <footer class="cp-page-foot">
      <p>
        <strong>边界说明：</strong>所有场景、角色、标识、回执与结构节点均为合成示意，不来自真实日志、真实账号、真实配置或生产数据。未实现项只列出当前公开部分之外的宿主或外部闭环，不构成发布日期或可连接承诺。
      </p>
      <p>
        本页不发起网络请求；场景数据与交互不使用浏览器持久化存储、IPC、文件访问或外链资源，仅提供浏览、切换、展开与返回。控制台主题偏好属于全局外壳，仅在用户主动切换主题时保存。
      </p>
    </footer>
  </section>
</template>

<style scoped>
.cp-page {
  width: 100%;
  max-width: var(--am-content-max, 1760px);
  margin-inline: auto;
  padding: var(--am-content-pad-y, 14px) var(--am-content-pad-x, 22px) 34px;
  display: grid;
  gap: var(--am-space-3);
  align-content: start;
  min-width: 0;
  overflow-wrap: anywhere;
}

/* Keep keyboard/programmatic focus clear of the sticky unissued banner. */
.cp-page :is(a, button, summary, [tabindex]):focus {
  scroll-margin-top: calc(var(--cp-banner-height, 96px) + 10px);
}

/* 始终可见的未发行声明：随 main 滚动区域吸顶 */
.cp-banner {
  position: sticky;
  top: 0;
  z-index: 10;
  display: grid;
  gap: 4px;
  min-width: 0;
  padding: 9px 12px;
  border: 1px solid color-mix(in srgb, var(--am-color-warning) 42%, var(--am-color-border));
  border-inline-start: 3px solid var(--am-color-warning);
  border-radius: var(--am-radius-md);
  background: color-mix(in srgb, var(--am-color-warning-soft) 72%, var(--am-color-surface));
  color: var(--am-color-text-primary);
  box-shadow: var(--am-shadow-panel);
  overflow-wrap: anywhere;
}
.cp-banner-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px 8px;
  min-width: 0;
}
.cp-banner-mark { color: var(--am-color-warning); font-size: 13px; line-height: 1; }
.cp-banner-badge { font-size: var(--am-font-size-small); font-weight: 700; line-height: 1.45; }
.cp-banner-mode {
  padding: 1px 7px;
  border: 1px solid color-mix(in srgb, var(--am-color-warning) 38%, var(--am-color-border));
  border-radius: 4px;
  background: var(--am-color-surface);
  color: var(--am-color-warning);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
}
.cp-banner-public,
.cp-banner-boundary {
  margin: 0;
  font-size: var(--am-font-size-micro);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.cp-banner-public { color: var(--am-color-text-primary); }
.cp-banner-boundary { color: var(--am-color-text-secondary); }
.cp-banner-public strong { font-weight: 700; }
.cp-banner-more { min-width: 0; }
.cp-banner-more > summary {
  color: var(--am-color-text-secondary);
  font-size: var(--am-font-size-micro);
  font-weight: 600;
  line-height: 1.45;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.cp-banner-more > summary:hover { color: var(--am-color-text-primary); }
.cp-banner-more > summary:focus-visible {
  outline: 2px solid var(--am-color-accent);
  outline-offset: 2px;
  border-radius: 3px;
}
.cp-banner-more[open] {
  display: grid;
  gap: 3px;
  padding-top: 2px;
  border-top: 1px dashed color-mix(in srgb, var(--am-color-warning) 32%, var(--am-color-border));
}
.cp-banner-more[open] > summary { color: var(--am-color-text-primary); }

.cp-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--am-space-2) var(--am-space-4);
  min-width: 0;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--am-color-border);
}
.cp-head-main { flex: 1 1 420px; min-width: 0; }
.cp-eyebrow {
  margin: 0 0 4px;
  color: var(--am-color-accent);
  font-size: var(--am-font-size-micro);
  font-weight: 600;
  letter-spacing: 0.03em;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.cp-title {
  margin: 0;
  font-size: clamp(23px, 2vw, 28px);
  font-weight: 700;
  line-height: 1.25;
  letter-spacing: -0.02em;
}
.cp-desc {
  margin: 6px 0 0;
  max-width: 88ch;
  color: var(--am-color-text-secondary);
  font-size: var(--am-font-size-small);
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.cp-head-tags { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }

.cp-view-tabs { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
.cp-view-tab {
  display: inline-grid;
  gap: 1px;
  min-width: 0;
  max-width: 100%;
  padding: 7px 12px;
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-sm);
  background: var(--am-color-surface);
  color: var(--am-color-text-primary);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.cp-view-tab:hover { border-color: var(--am-color-accent-border); background: var(--am-color-surface-hover); }
.cp-view-tab:focus-visible,
.cp-scene-tab:focus-visible { outline: 2px solid var(--am-color-accent); outline-offset: 2px; }
.cp-view-tab[aria-pressed='true'] {
  border-color: var(--am-color-accent);
  background: var(--am-color-accent-soft);
  box-shadow: inset 0 2px 0 var(--am-color-accent);
}
.cp-view-tab-title { font-size: var(--am-font-size-small); font-weight: 700; line-height: 1.4; }
.cp-view-tab-meta { color: var(--am-color-text-secondary); font-size: 12px; line-height: 1.45; }
.cp-view-tab[aria-pressed='true'] .cp-view-tab-title { color: var(--am-color-accent); }

.cp-coverage-panel {
  min-width: 0;
  padding: var(--am-space-3);
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-md);
  background: var(--am-color-surface);
  box-shadow: var(--am-shadow-panel);
}
.cp-coverage-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 12px;
  margin-bottom: 8px;
  padding-bottom: 7px;
  border-bottom: 1px solid var(--am-color-border);
}
.cp-section-title { margin: 0; font-size: var(--am-font-size-panel-title); font-weight: 700; line-height: 1.35; }
.cp-section-desc { margin: 0; color: var(--am-color-text-secondary); font-size: var(--am-font-size-micro); line-height: 1.5; overflow-wrap: anywhere; }
.cp-coverage {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 6px;
}
.cp-cap {
  display: grid;
  gap: 2px;
  min-width: 0;
  padding: 7px 8px;
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-sm);
  background: var(--am-color-surface-subtle);
}
.cp-cap.is-active {
  border-color: var(--am-color-accent-border);
  background: var(--am-color-accent-soft);
  box-shadow: inset 0 2px 0 var(--am-color-accent);
}
.cp-cap-label { font-size: var(--am-font-size-small); font-weight: 700; line-height: 1.4; overflow-wrap: anywhere; }
.cp-cap-scene { color: var(--am-color-text-secondary); font-size: 12px; line-height: 1.45; overflow-wrap: anywhere; }
.cp-cap-flag { color: var(--am-color-text-muted); font-size: 11px; font-weight: 600; line-height: 1.45; }
.cp-cap.is-active .cp-cap-flag { color: var(--am-color-accent); }

.cp-scene-tabs { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 7px; min-width: 0; }
.cp-scene-tab {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  padding: 9px 10px;
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-sm);
  background: var(--am-color-surface);
  color: var(--am-color-text-primary);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.cp-scene-tab:hover { border-color: var(--am-color-accent-border); background: var(--am-color-surface-hover); }
.cp-scene-tab[aria-pressed='true'] {
  border-color: var(--am-color-accent);
  background: var(--am-color-accent-soft);
  box-shadow: inset 0 2px 0 var(--am-color-accent);
}
.cp-scene-tab-index {
  display: grid;
  place-items: center;
  flex: none;
  width: 24px;
  height: 24px;
  border: 1px solid var(--am-color-border);
  border-radius: 6px;
  background: var(--am-color-surface);
  color: var(--am-color-text-secondary);
  font: 700 11px/1 var(--am-font-mono);
}
.cp-scene-tab[aria-pressed='true'] .cp-scene-tab-index { border-color: var(--am-color-accent-border); color: var(--am-color-accent); }
.cp-scene-tab-text { display: grid; gap: 2px; min-width: 0; }
.cp-scene-tab-label { font-size: var(--am-font-size-small); font-weight: 700; line-height: 1.4; overflow-wrap: anywhere; }
.cp-scene-tab-caps { color: var(--am-color-text-secondary); font-size: 12px; line-height: 1.45; overflow-wrap: anywhere; }
.cp-scene-tab[aria-pressed='true'] .cp-scene-tab-label { color: var(--am-color-accent); }

.cp-scene {
  display: grid;
  gap: var(--am-space-3);
  min-width: 0;
  padding: var(--am-space-3);
  border: 1px solid var(--am-color-border);
  border-radius: var(--am-radius-md);
  background: var(--am-color-surface-subtle);
  box-shadow: var(--am-shadow-panel);
}
.cp-scene-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px 12px;
  min-width: 0;
}
.cp-scene-head-main { flex: 1 1 360px; min-width: 0; }
.cp-scene-title { margin: 0; font-size: var(--am-font-size-heading); font-weight: 700; line-height: 1.35; overflow-wrap: anywhere; }
.cp-scene-subtitle { margin: 4px 0 0; color: var(--am-color-text-secondary); font-size: var(--am-font-size-small); line-height: 1.6; overflow-wrap: anywhere; }
.cp-scene-tags { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
.cp-synthetic-note {
  margin: 0;
  padding: 7px 10px;
  border: 1px dashed var(--am-color-border-strong);
  border-radius: var(--am-radius-sm);
  background: var(--am-color-surface);
  color: var(--am-color-text-secondary);
  font-size: var(--am-font-size-micro);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.cp-synthetic-note strong { color: var(--am-color-text-primary); font-weight: 700; }
.cp-scene-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(300px, 360px);
  gap: var(--am-space-3);
  align-items: start;
  min-width: 0;
}
.cp-scene-main,
.cp-scene-aside { min-width: 0; }
.cp-scene-foot {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 14px;
  padding-top: 8px;
  border-top: 1px solid var(--am-color-border);
  color: var(--am-color-text-muted);
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.cp-page-foot {
  display: grid;
  gap: 4px;
  padding-top: 2px;
  color: var(--am-color-text-muted);
  font-size: 12px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.cp-page-foot p { margin: 0; }
.cp-page-foot strong { color: var(--am-color-text-secondary); }

@media (max-width: 1180px) {
  .cp-coverage { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .cp-scene-tabs { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 1100px) {
  .cp-scene-layout { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 800px) {
  .cp-page { padding: 10px 12px 26px; gap: var(--am-space-2); }
  .cp-banner { padding: 8px 10px; }
  .cp-coverage { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
/* Narrow or short viewports: keep the unissued/synthetic badge visible and
   move the long explanation behind a compact, accessible disclosure. */
@media (max-width: 800px), (max-height: 700px) {
  .cp-banner { padding: 6px 10px; gap: 2px; border-radius: var(--am-radius-sm); }
  .cp-banner-top { gap: 3px 6px; }
  .cp-banner-mark { font-size: 12px; }
  .cp-banner-badge { font-size: 13px; line-height: 1.35; }
  .cp-banner-mode { padding: 0 6px; font-size: 11px; line-height: 1.45; }
  .cp-banner-public,
  .cp-banner-boundary { font-size: 12px; line-height: 1.5; }
  .cp-banner-more > summary { font-size: 12px; line-height: 1.4; }
}
@media (max-width: 560px) {
  .cp-scene-tabs { grid-template-columns: minmax(0, 1fr); }
  .cp-coverage { grid-template-columns: minmax(0, 1fr); }
  .cp-scene { padding: 10px; }
  .cp-view-tabs { display: grid; grid-template-columns: minmax(0, 1fr); }
}
</style>
