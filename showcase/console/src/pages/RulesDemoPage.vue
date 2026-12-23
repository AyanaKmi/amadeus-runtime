<script setup lang="ts">
import { computed, ref } from 'vue';
import AmCompactHead from '../components/AmCompactHead.vue';
import rulesDemoRaw from '../data/rulesDemoFixtures.json';
import { consoleMode } from '../stores/consoleStore';
import '../styles/rules-demo.css';

type StepTone = 'ok' | 'warn' | 'danger' | 'neutral';

interface RuleStep {
  label: string;
  value: string;
  tone: StepTone;
}

interface RuleCase {
  id: string;
  title: string;
  input: string[];
  steps: RuleStep[];
  note: string;
}

interface RuleTab {
  id: string;
  label: string;
  summary: string;
  source: string;
  cases: RuleCase[];
}

const fixture = rulesDemoRaw as { schema: string; note: string; tabs: RuleTab[] };
const TABS = fixture.tabs;
const activeTabId = ref(TABS[0]?.id ?? '');
const activeTab = computed(() => TABS.find((tab) => tab.id === activeTabId.value) ?? TABS[0]);

const modeNote = computed(() => {
  if (consoleMode.value === 'local-runtime') return '当前 Local Mock Mode（本地回环）· 本页仍为纯规则示例';
  if (consoleMode.value === 'demo') return '当前 Demo Mode · 本页仍为固定纯规则示例';
  return '当前正在探测本地 Runtime · 本页不依赖模式';
});

const TONE_ATTR: Record<StepTone, 'success' | 'warning' | 'danger' | 'unknown'> = {
  ok: 'success',
  warn: 'warning',
  danger: 'danger',
  neutral: 'unknown',
};

function selectTab(id: string): void {
  if (TABS.some((tab) => tab.id === id)) activeTabId.value = id;
}
</script>

<template>
  <section class="am-console-page rd" data-page="rules-demo" aria-labelledby="rd-title">
    <AmCompactHead
      label="公开规则"
      title="规则示例"
      title-id="rd-title"
      :note="`${fixture.note} ${modeNote}。`"
    />

    <p class="rd-boundary" role="note">
      <strong>只读边界：</strong>
      本页只计算公开纯规则函数并展示确定性结果：合成输入、固定样例，不读取真实账号、聊天、数据库或凭据；不连接 TaskBridge / 订阅引擎 / 发送器宿主，不访问网络，不保存配置，也不代表完整运行时已接入这些宿主。
    </p>

    <div class="rd-tabs" role="tablist" aria-label="规则示例分类">
      <button
        v-for="tab in TABS"
        :key="tab.id"
        :id="`rd-tab-${tab.id}`"
        type="button"
        role="tab"
        class="rd-tab"
        :class="{ 'is-active': tab.id === activeTab?.id }"
        :aria-selected="tab.id === activeTab?.id ? 'true' : 'false'"
        :aria-controls="`rd-panel-${tab.id}`"
        :data-tab="tab.id"
        @click="selectTab(tab.id)"
      >
        {{ tab.label }}
      </button>
    </div>

    <section
      v-if="activeTab"
      :id="`rd-panel-${activeTab.id}`"
      class="rd-panel"
      role="tabpanel"
      :aria-labelledby="`rd-tab-${activeTab.id}`"
      :data-active-tab="activeTab.id"
    >
      <header class="am-panel rd-head">
        <div>
          <h2 class="am-panel-title">{{ activeTab.label }} · 公开纯规则</h2>
          <p class="am-panel-desc">{{ activeTab.summary }}</p>
        </div>
        <code class="rd-source">{{ activeTab.source }}</code>
      </header>

      <div class="rd-grid">
        <article
          v-for="item in activeTab.cases"
          :key="item.id"
          class="am-panel rd-case"
          :data-case="item.id"
        >
          <h3 class="rd-case-title">{{ item.title }}</h3>
          <div class="rd-case-body">
            <div class="rd-block">
              <h4>合成输入</h4>
              <ul class="rd-input-list">
                <li v-for="(line, index) in item.input" :key="index">{{ line }}</li>
              </ul>
            </div>
            <div class="rd-block">
              <h4>判定结果</h4>
              <dl class="rd-result-list">
                <template v-for="step in item.steps" :key="step.label">
                  <dt>{{ step.label }}</dt>
                  <dd>
                    <span class="am-pill rd-step-pill" :data-tone="TONE_ATTR[step.tone]">
                      {{ step.value }}
                    </span>
                  </dd>
                </template>
              </dl>
            </div>
          </div>
          <p class="rd-case-note">{{ item.note }}</p>
        </article>
      </div>
    </section>

    <p class="rd-foot">
      结果来自公开包导出：<code>amadeus-runtime/subscriptions/rules</code>、<code>amadeus-runtime/tasks/rules</code>、<code>amadeus-runtime/delivery</code>。可运行 <code>npm --prefix showcase/console run verify:rules</code> 对照同一组合成输入复核；完整宿主、真实平台与生产数据不在本页范围。
    </p>
  </section>
</template>
