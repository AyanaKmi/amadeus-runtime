// JSON 安全克隆：与 Gateway request 校验保持同等硬约束，保证 Prompt 产出的
// tool arguments / tool parameters / metadata 可被 Gateway 直接消费。
// 拒绝：函数/undefined/symbol/bigint、非有限数字、循环引用、非普通对象、
// __proto__/constructor/prototype 键、过深嵌套、过大数组/对象。
// 不包含任何输入内容的错误文本。
const MAX_DEPTH = 32;
const MAX_ARRAY = 1000;
const MAX_OBJECT_KEYS = 256;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function reject(reason) {
  throw Object.assign(new Error('json value rejected'), { promptJsonReason: reason });
}

export function cloneJsonSafe(value) {
  const seen = new Set();
  const walk = (current, depth) => {
    if (current === null) return null;
    const type = typeof current;
    if (type === 'string' || type === 'boolean') return current;
    if (type === 'number') {
      if (!Number.isFinite(current)) reject('number');
      return current;
    }
    if (type !== 'object') reject('type');
    if (depth > MAX_DEPTH) reject('depth');
    if (seen.has(current)) reject('cycle');
    seen.add(current);
    let output;
    if (Array.isArray(current)) {
      if (current.length > MAX_ARRAY) reject('array');
      output = current.map((item) => walk(item, depth + 1));
    } else {
      const prototype = Object.getPrototypeOf(current);
      if (prototype !== Object.prototype && prototype !== null) reject('object');
      const keys = Object.keys(current);
      if (keys.length > MAX_OBJECT_KEYS) reject('keys');
      output = {};
      for (const key of keys) {
        if (FORBIDDEN_KEYS.has(key)) reject('key');
        output[key] = walk(current[key], depth + 1);
      }
    }
    seen.delete(current);
    return output;
  };
  return walk(value, 0);
}
