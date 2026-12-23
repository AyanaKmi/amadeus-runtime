<script setup lang="ts">
import { computed } from 'vue';
import JsonReader from '../shared/JsonReader.vue';

const props = defineProps<{
  schema?: unknown;
  title?: string;
  open?: boolean;
}>();

interface SchemaSummary {
  type: string;
  hasProperties: boolean;
  propertyNames: string[];
  required: string[];
  additionalProperties: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const missing = computed(() => props.schema === undefined || props.schema === null);

const summary = computed<SchemaSummary | null>(() => {
  const schema = props.schema;
  if (!isPlainObject(schema)) return null;

  const rawType = schema.type;
  const typeNames = Array.isArray(rawType)
    ? rawType.filter((item): item is string => typeof item === 'string')
    : [];
  const type = typeof rawType === 'string'
    ? rawType
    : typeNames.length ? typeNames.join(' | ') : '未声明';

  const rawProperties = schema.properties;
  const hasProperties = isPlainObject(rawProperties);
  const propertyNames = hasProperties ? Object.keys(rawProperties) : [];

  const rawRequired = schema.required;
  const required = Array.isArray(rawRequired)
    ? rawRequired.filter((item): item is string => typeof item === 'string')
    : [];

  const rawAdditional = schema.additionalProperties;
  const additionalProperties = typeof rawAdditional === 'boolean'
    ? (rawAdditional ? 'true' : 'false')
    : '未声明';

  return { type, hasProperties, propertyNames, required, additionalProperties };
});
</script>

<template>
  <div class="am-schema">
    <template v-if="!missing">
      <dl v-if="summary" class="am-schema-summary" aria-label="JSON Schema 摘要">
        <dt>type</dt>
        <dd>{{ summary.type }}</dd>
        <dt>properties</dt>
        <dd>
          <template v-if="summary.hasProperties">
            {{ summary.propertyNames.length }} 个字段
            <span v-if="summary.propertyNames.length" class="am-schema-fields">
              <code v-for="name in summary.propertyNames" :key="name" class="am-schema-field">{{ name }}</code>
            </span>
          </template>
          <template v-else>未声明</template>
        </dd>
        <dt>required</dt>
        <dd>{{ summary.required.length ? summary.required.join('、') : '未声明必填' }}</dd>
        <dt>additionalProperties</dt>
        <dd>{{ summary.additionalProperties }}</dd>
      </dl>
      <JsonReader
        :value="schema"
        :title="title || '参数 Schema（JSON Schema）'"
        :open="open === true"
      />
    </template>
    <div v-else class="am-state" data-state="empty" role="status">
      <strong>未提供参数 Schema</strong>
      <p>当前对象未暴露可展示的 JSON Schema；这里不做推断或补全。</p>
    </div>
  </div>
</template>
