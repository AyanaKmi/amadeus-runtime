<script setup lang="ts">
import { computed, ref } from 'vue';
import { buildJsonView, displayOf, fragmentOf, type JsonKind, type JsonView } from './jsonView';
// 任意 JSON 的只读展示。props 与既有调用方保持一致（14 个页面、39 处用法）：
// - 不传 open：默认折叠，展开后才构建文本（大对象不会在挂载时被格式化）；
// - static open：`open` 布尔值只在初始化时生效，与原生 <details> 一致；
// - 动态 :open：接受 null/undefined（既有调用方用「未读到」表示不打开）。
const props = defineProps<{ value: unknown; title?: string; open?: boolean | null }>();

// 入口即标量（字符串/数字）时不展开成节点表，按原文显示，避免「来源事实」退化成一行路径。
const scalarEntry = computed(() => props.value === null || typeof props.value !== 'object');

const query = ref('');
const opened = ref(props.open === true);
// Pretty-printing a session snapshot can be hundreds of KB. Only build the node
// table once the details element is actually open; closing releases it again.
const view = computed<JsonView | null>(() => (opened.value ? buildJsonView(props.value) : null));

/** 搜索命中：匹配路径或匹配值的节点。匹配值不再依赖打印文本的换行。 */
const hits = computed<Set<string> | null>(() => {
  const needle = query.value.trim().toLowerCase();
  if (!needle || !view.value) return null;
  const found = new Set<string>();
  for (const node of view.value.all) {
    const matched = node.path.toLowerCase().includes(needle) || displayOf(node).toLowerCase().includes(needle);
    if (matched) found.add(node.path);
  }
  return found;
});

const shownText = computed(() => {
  const current = view.value;
  const found = hits.value;
  if (!current || !found) return '';
  const hitPaths = [...found];
  // 命中容器时展开到它的叶子：容器本身不含可直接阅读的值，只给人看路径。
  const leaves = current.all.filter(node => !node.children && (found.has(node.path)
    || hitPaths.some(hit => node.path.startsWith(hit + '.') || node.path.startsWith(hit + '['))));
  return leaves.map(node => `${node.path}\n${fragmentOf(current, node)}`).join('\n\n') || '没有匹配内容';
});

/** 入口是标量时的显示文本：字符串按原文，其余按 JSON 字面量。 */
const entryText = computed(() => {
  const current = view.value;
  if (!current) return '';
  return typeof props.value === 'string' ? props.value : displayOf(current.root);
});

function onToggle(event: Event) { opened.value = (event.target as HTMLDetailsElement).open; }
const kindLabel: Record<JsonKind, string> = { object: '对象', array: '数组', string: '字符串', number: '数字', boolean: '布尔', null: '空值' };
</script>
<template>
  <details class="am-json" :open="open === true" @toggle="onToggle">
    <summary>{{ title || '完整来源事实' }}</summary>
    <template v-if="opened">
      <label>搜索内容<input v-model="query" type="search" :aria-label="'搜索 ' + (title || '来源事实')" placeholder="匹配字段路径或值" /></label>
      <p v-if="hits" class="am-json-hits">{{ hits.size }} 个节点匹配（按路径与值匹配）</p>
      <pre v-if="hits">{{ shownText }}</pre>
      <pre v-else-if="scalarEntry">{{ entryText }}</pre>
      <div v-else-if="view" class="am-json-tree">
        <div v-for="node in view.all" :key="node.path" class="am-json-line" :data-kind="node.kind"
          :data-json-path="node.path" :style="{ paddingInlineStart: (node.depth * 14) + 'px' }">
          <span class="am-json-key">{{ node.key || '根' }}</span>
          <span v-if="node.children" class="am-json-meta">
            {{ node.kind === 'object' ? '{' : '[' }}{{ node.size }} {{ node.kind === 'object' ? '个字段' : '项' }}
          </span>
          <template v-else>
            <span class="am-json-colon">:</span>
            <span class="am-json-value" :data-kind="node.kind" :title="kindLabel[node.kind]">{{ displayOf(node).slice(0, 400) }}{{ displayOf(node).length > 400 ? '…' : '' }}</span>
            <small v-if="node.kind === 'string'" class="am-json-meta">{{ node.chars }} 字符</small>
          </template>
        </div>
      </div>
    </template>
  </details>
</template>
