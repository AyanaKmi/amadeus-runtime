<script setup lang="ts">
import { computed, onMounted } from 'vue';
import AmCompactHead from '../components/AmCompactHead.vue';
import AmState from '../components/AmState.vue';
import PromptLayersView from '../components/PromptLayersView.vue';
import JsonReader from '../shared/JsonReader.vue';
import type { RuntimeInfo, RuntimeModuleInfo } from '../data';
import {
  consoleError,
  consoleMode,
  initConsole,
  loadRuntimeInfo,
  runtimeInfo,
} from '../stores/consoleStore';
import '../styles/runtime.css';

type CoreKey = keyof RuntimeInfo['core'];

const CORE_ROWS: Array<{ key: CoreKey; label: string }> = [
  { key: 'agentRuntime', label: 'Agent Runtime' },
  { key: 'toolRuntime', label: 'Tool Runtime' },
  { key: 'promptCore', label: 'Prompt Core' },
  { key: 'retrieval', label: 'Retrieval' },
  { key: 'localChannel', label: 'Local Channel' },
  { key: 'storage', label: 'Storage' },
  { key: 'network', label: 'Network' },
];

const KIND_LABEL: Record<string, string> = {
  'shared-core': '共享核心',
  'public-adapter': '公开适配器',
  mock: 'Mock 模块',
  lab: '实验模块',
  excluded: '未包含',
};

type ModuleTone = 'success' | 'warning' | 'unknown';

const MODULE_STATUS: Record<string, { label: string; tone: ModuleTone }> = {
  enabled: { label: '已启用', tone: 'success' },
  'available-separately': { label: '需单独启动', tone: 'warning' },
  'not-included': { label: '未包含', tone: 'unknown' },
};

const isDemoMode = computed(() => consoleMode.value === 'demo');
const isLiveMode = computed(() => consoleMode.value === 'local-runtime');

const headNote = computed(() => {
  if (isLiveMode.value) {
    return '只读展示 Local Mock Mode 的实际模式、共享运行组件、运行限制与固定 Prompt 分层预览：共享 Agent Runtime + Local Channel 在本地回环执行，模型为离线确定性 Mock Model（Token 为本地估算），不连接真实模型、外部平台或生产数据。';
  }
  if (isDemoMode.value) {
    return 'Demo Mode 的静态回退说明：未连接本地 Runtime，不展示真实实例限制、真实模块状态或共享 Prompt 层；以下均为静态合成夹具元数据。';
  }
  return '正在检测本地 Runtime；未连接或不可达时回退 Demo Mode 静态合成夹具说明。';
});

const limitEntries = computed<Array<[string, unknown]>>(() =>
  Object.entries(runtimeInfo.value?.limits ?? {}),
);

/** Synthetic corpus metadata; missing optional fields stay visibly "未提供". */
const knowledgeRows = computed<Array<{ key: string; label: string; value: string }>>(() => {
  const knowledge = runtimeInfo.value?.knowledge;
  const synthetic =
    typeof knowledge?.synthetic === 'boolean'
      ? knowledge.synthetic
        ? 'true（合成语料）'
        : 'false（非合成标记）'
      : '未提供';
  return [
    {
      key: 'docs',
      label: '合成语料文档',
      value:
        typeof knowledge?.docs === 'number' && Number.isFinite(knowledge.docs)
          ? `${knowledge.docs.toLocaleString('zh-CN')} 篇`
          : '未提供',
    },
    {
      key: 'retrievalStrategy',
      label: '检索策略',
      value: knowledge?.retrievalStrategy?.trim() || '未提供',
    },
    { key: 'corpusLabel', label: '语料库标签', value: knowledge?.corpusLabel?.trim() || '未提供' },
    { key: 'corpusId', label: '语料库 ID', value: knowledge?.corpusId?.trim() || '未提供' },
    { key: 'synthetic', label: '合成语料标记', value: synthetic },
  ];
});

function moduleKindText(mod: RuntimeModuleInfo): string {
  return KIND_LABEL[mod.kind] ?? mod.kind ?? '未知类型';
}

function moduleStatusMeta(mod: RuntimeModuleInfo): { label: string; tone: ModuleTone } {
  return MODULE_STATUS[mod.status] ?? { label: mod.status || '未知状态', tone: 'unknown' };
}

function formatValue(value: unknown): string {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

onMounted(async () => {
  await initConsole();
  if (!runtimeInfo.value) await loadRuntimeInfo();
});
</script>

<template>
  <section class="am-console-page rt" data-page="runtime">
    <AmCompactHead label="实例" title="Runtime" title-id="rt-title" :note="headNote" />

    <AmState
      v-if="!runtimeInfo"
      :state="consoleError ? 'error' : 'loading'"
      :title="consoleError ? 'Runtime 信息读取失败' : '正在读取 Runtime 信息'"
      :message="consoleError ?? '正在等待本地控制台服务器响应本地 Runtime 只读信息…'"
    />

    <template v-else>
      <p v-if="consoleError" class="am-note rt-error" role="alert">Runtime 信息读取失败：{{ consoleError }}</p>

      <section class="am-panel rt-mode" data-testid="runtime-mode" aria-label="当前运行模式">
        <div class="rt-mode-head">
          <div class="rt-mode-title">
            <p class="am-tiny">Runtime · {{ isLiveMode ? '本地回环实例（只读）' : '静态托管回退' }}</p>
            <h2>
              {{ runtimeInfo.name || '未提供' }}
              <span v-if="runtimeInfo.version" class="rt-version am-mono">v{{ runtimeInfo.version }}</span>
            </h2>
            <p class="rt-mode-label">{{ runtimeInfo.modeLabel || '模式标签未提供' }}</p>
          </div>
          <div class="rt-mode-tags">
            <span v-if="isLiveMode" class="am-pill rt-mode-pill" data-tone="success">Local Mock Mode · 本地回环</span>
            <span v-else class="am-pill rt-mode-pill" data-tone="warning">Demo Mode · 静态合成夹具</span>
          </div>
        </div>

        <div
          class="am-scope-strip rt-scope"
          :data-mode="isLiveMode ? 'local-runtime' : 'demo'"
          role="note"
          aria-label="实际模式与运行边界"
        >
          <span class="am-scope-label">{{ isLiveMode ? 'Local Mock Mode' : 'Demo Mode' }}</span>
          <span class="am-scope-item">
            dataMode <code class="am-mono">{{ runtimeInfo.dataMode || '未提供' }}</code> · mode
            <code class="am-mono">{{ runtimeInfo.mode || '未提供' }}</code>
          </span>
          <template v-if="isLiveMode">
            <span class="am-scope-item">共享 Agent Runtime + Local Channel 在本地回环执行</span>
            <span class="am-scope-item">离线确定性 Mock 模型 · Token 为本地估算（非 Provider 实际用量 / 账单）</span>
            <span class="am-scope-item">本地回执 externalConfirmed=false（非外部投递确认） · 状态仅存内存</span>
          </template>
          <template v-else>
            <span class="am-scope-item">未连接本地 Runtime · 不展示真实实例限制、真实模块状态或共享 Prompt 层</span>
            <span class="am-scope-item">以下为静态合成夹具元数据 · 无外部调用与投递</span>
          </template>
        </div>

        <p class="rt-mode-note">{{ runtimeInfo.note || '当前数据源未提供实例说明。' }}</p>
        <p class="am-tiny rt-mode-foot">
          本页仅只读展示实际模式、运行组件与边界，不显示路径 / 端口 / 凭据，也不提供修改或启停入口。
        </p>
        <nav class="rt-links" aria-label="相关只读页面">
          <a class="rt-link" href="#/interaction/sessions">Runs · 运行记录</a>
          <a class="rt-link" href="#/tools">Tools · 工具目录</a>
          <a class="rt-link" href="#/knowledge">Knowledge · 合成语料</a>
        </nav>
      </section>

      <div class="rt-grid">
        <section class="am-panel rt-section rt-model" aria-label="Model">
          <div class="am-panel-header">
            <div>
              <h2 class="am-panel-title">Model</h2>
              <p class="am-panel-desc">确定性离线 Mock Model，不调用真实在线模型；Token 为本地估算</p>
            </div>
          </div>
          <dl class="am-kv rt-kv rt-model-kv">
            <dt>id</dt>
            <dd class="am-mono">{{ runtimeInfo.model.id || '未提供' }}</dd>
            <dt>provider</dt>
            <dd class="am-mono">{{ runtimeInfo.model.provider || '未提供' }}</dd>
            <dt>online</dt>
            <dd>
              {{
                runtimeInfo.model.online
                  ? 'true（在线标记；仍非真实模型）'
                  : 'false（离线 · 本地确定性）'
              }}
            </dd>
            <dt>deterministic</dt>
            <dd>{{ runtimeInfo.model.deterministic ? 'true（确定性输出）' : 'false' }}</dd>
            <dt>Token 计量</dt>
            <dd>本地估算（非 Provider 实际用量；不折算供应商账单）</dd>
          </dl>
          <p v-if="runtimeInfo.model.note" class="rt-note">{{ runtimeInfo.model.note }}</p>
        </section>

        <section class="am-panel rt-section rt-core" aria-label="Core">
          <div class="am-panel-header">
            <div>
              <h2 class="am-panel-title">Core</h2>
              <p class="am-panel-desc">7 项共享核心与适配层来源（正式共享算法在本地运行）；长值按窄栏换行</p>
            </div>
          </div>
          <dl class="am-kv rt-kv rt-core-kv">
            <template v-for="row in CORE_ROWS" :key="row.key">
              <dt>
                <span class="rt-key">{{ row.label }}</span>
                <code class="rt-key-code">{{ row.key }}</code>
              </dt>
              <dd>{{ runtimeInfo.core[row.key] || '未提供' }}</dd>
            </template>
          </dl>
        </section>
      </div>

      <section class="am-panel rt-section rt-knowledge" data-testid="runtime-knowledge" aria-label="Knowledge 合成语料">
        <div class="am-panel-header">
          <div>
            <h2 class="am-panel-title">Knowledge · 合成语料</h2>
            <p class="am-panel-desc">
              本地检索使用的合成语料元数据；缺失的可选字段显示为“未提供”，不代表已接入真实知识库或外部检索。
            </p>
          </div>
          <a class="rt-link rt-header-link" href="#/knowledge">查看合成语料详情 →</a>
        </div>
        <dl class="am-kv rt-kv rt-corpus-kv">
          <template v-for="row in knowledgeRows" :key="row.key">
            <dt>{{ row.label }} <code class="rt-inline-code">{{ row.key }}</code></dt>
            <dd :data-field="row.key">{{ row.value }}</dd>
          </template>
        </dl>
      </section>

      <section class="am-panel rt-section rt-modules" aria-label="Modules">
        <div class="am-panel-header">
          <div>
            <h2 class="am-panel-title">Modules</h2>
            <p class="am-panel-desc">
              共享核心 / 公开适配器 / Mock / 实验模块 / 未包含边界（只读） · 共 {{ runtimeInfo.modules.length }} 项
            </p>
          </div>
        </div>
        <ul class="rt-module-legend" aria-label="模块状态说明">
          <li>
            <span class="rt-legend-swatch" data-tone="success" aria-hidden="true"></span>
            <strong>已启用</strong>
            <span>当前本地实例已加载并启用。</span>
          </li>
          <li>
            <span class="rt-legend-swatch" data-tone="warning" aria-hidden="true"></span>
            <strong>需单独启动</strong>
            <span>模块已包含但未启用，需单独启动或完成配置后生效。</span>
          </li>
          <li>
            <span class="rt-legend-swatch" data-tone="unknown" aria-hidden="true"></span>
            <strong>未包含</strong>
            <span>当前公开导出未包含该模块（缺少依赖、未配置或不在公开边界内）。</span>
          </li>
        </ul>
        <div class="rt-table-scroll" tabindex="0" role="region" aria-label="Modules 模块表格（可横向滚动）">
          <table class="am-table am-table--auto rt-modules-table">
            <thead>
              <tr>
                <th scope="col">模块</th>
                <th scope="col">类型</th>
                <th scope="col">状态</th>
                <th scope="col">说明</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="mod in runtimeInfo.modules" :key="mod.id" :data-module-id="mod.id">
                <td>
                  <strong>{{ mod.label || mod.id || '未命名模块' }}</strong>
                  <div class="am-tiny am-mono">{{ mod.id || 'id 未提供' }}</div>
                </td>
                <td>
                  <span class="rt-kind-tag">{{ moduleKindText(mod) }}</span>
                </td>
                <td>
                  <span class="am-pill rt-status-tag" :data-tone="moduleStatusMeta(mod).tone">
                    {{ moduleStatusMeta(mod).label }}
                  </span>
                </td>
                <td>{{ mod.note || '未提供说明' }}</td>
              </tr>
              <tr v-if="!runtimeInfo.modules.length">
                <td colspan="4" class="am-tiny rt-empty-note">当前数据源未返回模块列表。</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="am-panel rt-section rt-limits" data-testid="runtime-limits" aria-label="Limits">
        <div class="am-panel-header">
          <div>
            <h2 class="am-panel-title">Limits</h2>
            <p class="am-panel-desc">shared Agent Runtime 运行限制（只读，不提供修改或启停入口）</p>
          </div>
        </div>
        <dl v-if="limitEntries.length" class="am-kv rt-kv rt-limits-kv">
          <template v-for="[key, value] in limitEntries" :key="key">
            <dt class="am-mono">{{ key }}</dt>
            <dd class="am-mono">{{ formatValue(value) }}</dd>
          </template>
        </dl>
        <p v-else class="rt-empty-note">Demo Mode 无真实 limits；启动本地控制台服务器后显示共享 Agent Runtime 的运行限制。</p>
        <JsonReader
          v-if="limitEntries.length"
          :value="runtimeInfo.limits"
          title="查看原始 Limits JSON（只读）"
          :open="false"
        />
        <p v-if="limitEntries.length" class="rt-readonly-note">以上限制只读展示；空值或缺失显示为“—”，不推断未返回的配置。</p>
      </section>

      <section class="am-panel rt-section rt-prompt" aria-label="Prompt 分层">
        <div class="am-panel-header">
          <div>
            <h2 class="am-panel-title">Prompt 分层</h2>
            <p class="am-panel-desc">
              共享 composeAgentPromptBundle 的固定分层预览（只读）；仅字符占比，不折算 token。
            </p>
          </div>
          <span class="rt-layer-count">{{ runtimeInfo.promptLayers.length }} 层</span>
        </div>
        <div class="rt-prompt-notice" role="note" data-testid="prompt-preview-notice">
          <p>
            <strong>固定预览，不是某次 Run 的实际快照。</strong>本区展示共享
            <code>composeAgentPromptBundle</code> 组装的分层 Prompt 固定预览；检索证据动态段在每次 Run 时注入，不在固定层中。
          </p>
          <p>
            每轮 Run 实际发往模型的请求预览在
            <a class="rt-link" href="#/interaction/sessions">Runs 页</a>
            只读展示（来自共享 <code>createAgent</code> 的模型请求）；本页不展示、也不模拟任何单次运行的 Prompt 快照。
          </p>
        </div>
        <PromptLayersView :layers="runtimeInfo.promptLayers" />
      </section>
    </template>
  </section>
</template>
