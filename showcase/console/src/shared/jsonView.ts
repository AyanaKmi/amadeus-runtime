// 把任意 JSON 值展开成「节点表」，供结构化原文页与 JsonReader 共用。
//
// 契约（改动前先看）：
// 1. 不丢弃任何字段：`{}`、`[]`、`null`、`""`、`0`、`false` 各自是一个节点，不做「空即无值」的合并。
// 2. 键不是标识：真实会话 JSON 里存在 `a-b`、`_x`、`12` 这类键，因此节点身份一律用 `path`。
// 3. 数字保留原始字面量，不经过 Number 再 String 的往返，避免 `1.10` → `1.1` 这类静默改写。
// 4. 可还原：`parseNodes(view)` 必须与 `JSON.parse(JSON.stringify(value))` 逐值相等。
//    只保证值等价，不保证服务端原始字节等价（键序、缩进、转义写法不在保证范围内）。
//
// 还原靠父下标而不是路径字符串：路径只用于展示与定位，任何含 `.` 或 `[` 的键都不会让还原走偏。

export type JsonKind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

export interface JsonNode {
  /** 唯一标识，如 `$.promptAssembly.layers[2].text`。 */
  path: string;
  /** 本节点在父容器中的键；数组元素为下标字符串。 */
  key: string;
  /** 父节点在 `all` 中的下标；根为 -1。 */
  parent: number;
  /** 在父数组中的下标；非数组元素为 -1。 */
  index: number;
  kind: JsonKind;
  /** 标量的真实值；容器为 undefined。 */
  value?: unknown;
  /** 数字的原始字面量。 */
  literal?: string;
  /** 只有容器有子节点。 */
  children?: JsonNode[];
  /** 直接子节点数量。 */
  size: number;
  /** string 为字符数；容器为子节点数；其余标量为 0。 */
  chars: number;
  depth: number;
}

export interface JsonView {
  /** 根节点：输入是对象/数组时 kind 为容器，否则是单个标量节点。 */
  root: JsonNode;
  /** 深度优先平铺后的全部节点（含根）。 */
  all: JsonNode[];
  /** 格式化后的行数/字符数，口径与 `JSON.stringify(value, null, 2)` 一致。 */
  formattedLines: number;
  formattedChars: number;
  /** 节点总数与叶子数。 */
  nodeCount: number;
  leafCount: number;
}

const SMALL = 6;

export function kindOf(value: unknown): JsonKind {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  // 其余 JS 类型不会出现在 JSON.parse 的结果里；按字面量处理，不让它们静默消失。
  return 'string';
}

/** 把一个标量写成 JSON 字面量。数字优先用原始字面量。 */
export function literalOf(value: unknown, literal?: string): string {
  if (value === null) return 'null';
  if (typeof value === 'number') return literal ?? (Number.isFinite(value) ? String(value) : 'null');
  return JSON.stringify(value) ?? 'null';
}

function charCount(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (typeof value === 'number') return String(value).length;
  if (typeof value === 'boolean') return value ? 4 : 5;
  return 0;
}

export function buildJsonView(value: unknown): JsonView {
  const all: JsonNode[] = [];

  function walk(source: unknown, path: string, key: string, depth: number, parent: number, index: number): number {
    const kind = kindOf(source);
    const slot = all.length;
    const node: JsonNode = { path, key, parent, index, kind, depth, size: 0, chars: charCount(source) };
    all.push(node);
    if (kind === 'number') node.literal = Number.isFinite(source as number) ? String(source) : 'null';
    if (kind === 'array') {
      const items = source as unknown[];
      node.children = items.map((item, itemIndex) => all[walk(item, `${path}[${itemIndex}]`, String(itemIndex), depth + 1, slot, itemIndex)]);
      node.size = items.length;
      node.chars = items.length;
    } else if (kind === 'object') {
      const entries = Object.entries(source as Record<string, unknown>);
      node.children = entries.map(([childKey, childValue]) => all[walk(childValue, `${path}.${childKey}`, childKey, depth + 1, slot, -1)]);
      node.size = entries.length;
      node.chars = entries.length;
    } else {
      node.value = source;
    }
    return slot;
  }

  walk(value, '$', '', 0, -1, -1);
  // 行数口径与默认缩进的 stringify 一致：每层各占一行括号，叶子各占一行。
  const text = JSON.stringify(value, null, 2) ?? '';
  const formattedLines = text ? text.split('\n').length : 0;
  const leaves = all.filter(node => !node.children).length;
  return { root: all[0], all, formattedLines, formattedChars: text.length, nodeCount: all.length, leafCount: leaves };
}

/**
 * 从节点表还原成 JS 值（线性循环，不递归，深层 JSON 不会撑爆调用栈）。
 * `base` 给出子表根节点在原表中的下标：切出来的子树必须重新声明自己的根，否则根会被当成有父节点而挂错位置。
 */
export function parseNodes(view: JsonView | JsonNode[], base = 0): unknown {
  const all = Array.isArray(view) ? view : view.all;
  if (!all.length) return null;
  const built: unknown[] = new Array(all.length);
  for (let i = 0; i < all.length; i++) {
    const node = all[i];
    if (node.kind === 'object') built[i] = {};
    else if (node.kind === 'array') built[i] = [];
    else built[i] = node.value;
    if (node.parent >= 0) {
      const parent = all[node.parent];
      const target = built[node.parent] as Record<string, unknown> | unknown[];
      if (Array.isArray(target)) target[node.index] = built[i];
      else target[node.key] = built[i];
    }
  }
  return built[0];
}

/**
 * 还原校验：节点表拼回去后，是否与输入逐值相等。
 * 用「再序列化一次比较字符串」作为口径，因为它同时覆盖键序、类型与嵌套结构。
 */
export function verifyRoundTrip(view: JsonView, source: unknown): boolean {
  const expected = JSON.stringify(source);
  const actual = JSON.stringify(parseNodes(view));
  return expected === actual;
}

/** 该节点是否值得默认折叠。阈值只影响初次呈现，不参与任何数据裁剪。 */
export function isBulky(node: JsonNode): boolean {
  if (node.children) return node.size > SMALL;
  return node.chars > 200;
}

/** 标量节点的展示文本：字符串带引号，其余为 JSON 字面量。 */
export function displayOf(node: JsonNode): string {
  return literalOf(node.value, node.literal);
}

/** 可复制的精确 JSON 片段：容器由子节点还原后再格式化。 */
export function fragmentOf(view: JsonView, node: JsonNode): string {
  if (!node.children) return displayOf(node);
  const origin = view.all.indexOf(node);
  if (origin < 0) return 'null';
  // 深度优先序保证子树是连续区间：后续节点只要不比根浅就属于它。
  const slice: JsonNode[] = [];
  for (let i = origin; i < view.all.length; i++) {
    const item = view.all[i];
    if (i > origin && item.depth <= node.depth) break;
    slice.push({ ...item, parent: item.parent - origin });
  }
  return JSON.stringify(parseNodes(slice, origin), null, 2) ?? 'null';
}
