// 工具参数的"容忍解析"：把模型写歪的 JSON 还原成对象。
//
// ── 为什么需要 ────────────────────────────────────────────────────────────
// 中文场景下模型经常把自然语言直接塞进函数参数，结构是对的、语法是坏的：
//   {"messages": hi，咋了}                    ← 值没加引号
//   {"messages": ["他说"你好"，走了"]}         ← 字符串里的引号没转义
//   {“messages”: "你好"}                      ← 全角标点 / 弯引号
// 这类输入在 JSON.parse 里一律是语法错误，于是整条调用被丢弃，模型只能
// 白等一轮再重发。结构其实清清楚楚，没必要让它重来。
//
// ── 边界（很重要）─────────────────────────────────────────────────────────
//   · 只在严格 JSON.parse 失败后才调用 —— 合法 JSON 永远走原路径，行为不变。
//   · 只做"把已有文本重新理解成结构"：不补内容、不改写、不猜测缺失字段。
//   · 结果必须是普通对象，且包含工具 schema 的 required 字段，否则放弃修复。
//   · 字符串在文本末尾还没闭合（输出被截断）时放弃 —— 半句话不该发进群。
//   · 失败一律抛错，由调用方决定是否降级成原来的"参数不是合法 JSON"。
//
// 解析器本身是手写的递归下降，覆盖 JSON 的常用子集 + 上述容错点；
// 单独放一个文件是为了能被测试逐条驱动（这条链路直接决定发不发消息）。

const SPACE = /[\s\u3000]/;
const BARE_KEY_CHAR = /[A-Za-z0-9_.$-]/;
const MAX_LENGTH = 512 * 1024;

export class ToolArgsError extends Error {}

/**
 * 宽松解析一段"JSON-ish"文本。
 * @returns {{ value: any, strategy: string }} strategy 用 `+` 连接本次用到的容错手段
 */
export function parseToolArgs(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw new ToolArgsError('参数为空');
  if (text.length > MAX_LENGTH) throw new ToolArgsError('参数过长');
  const parser = new Parser(text);
  const value = parser.parseDocument();
  return { value, strategy: [...parser.tolerances].sort().join('+') || 'strict' };
}

/**
 * 解析 + 按工具 schema 收敛。任何一步不成立都返回 null（交给原错误路径）。
 * @param {string} raw 模型给出的 arguments 原文
 * @param {object} schema 工具 def.parameters
 * @returns {{ args: object, strategy: string } | null}
 */
export function repairToolArgs(raw, schema) {
  try {
    const { value, strategy } = parseToolArgs(raw);
    const args = fitToolArgs(value, schema);
    return args ? { args, strategy } : null;
  } catch {
    return null;
  }
}

/** 把解析结果收敛成工具能接受的参数对象；不成立返回 null。 */
export function fitToolArgs(value, schema) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const props = schema?.properties;
  const hasProps = !!props && typeof props === 'object' && Object.keys(props).length > 0;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (hasProps && !Object.hasOwn(props, key)) continue;   // schema 之外的键一律丢弃
    out[key] = v;
  }
  for (const key of Array.isArray(schema?.required) ? schema.required : []) {
    if (!Object.hasOwn(out, key) || out[key] === null || out[key] === undefined) return null;
  }
  if (hasProps) {
    for (const [key, v] of Object.entries(out)) out[key] = coerceValue(v, props[key]);
  }
  return out;
}

/** 只做无损的标量互转（数字/布尔 ↔ 字符串），不动数组/对象。 */
function coerceValue(value, schema) {
  if (!schema || typeof schema !== 'object') return value;
  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    const branches = schema.oneOf || schema.anyOf;
    const match = branches.find((b) => matchesType(value, b));
    // 没有精确匹配时按第一支做标量互转（如 "字符串或数组" 收到了数字 → 当成字符串）
    return coerceValue(value, match || branches[0]);
  }
  const types = Array.isArray(schema.type) ? schema.type : (schema.type ? [schema.type] : []);
  if (!types.length) return value;
  if (types.includes('string') && (typeof value === 'number' || typeof value === 'boolean')) return String(value);
  if ((types.includes('integer') || types.includes('number')) && typeof value === 'string'
    && /^-?\d+(?:\.\d+)?$/.test(value.trim())) return Number(value.trim());
  return value;
}

function matchesType(value, schema) {
  const types = Array.isArray(schema?.type) ? schema.type : (schema?.type ? [schema.type] : []);
  if (!types.length) return true;
  return types.some((t) => {
    if (t === 'string') return typeof value === 'string';
    if (t === 'number' || t === 'integer') return typeof value === 'number';
    if (t === 'boolean') return typeof value === 'boolean';
    if (t === 'array') return Array.isArray(value);
    if (t === 'object') return !!value && typeof value === 'object' && !Array.isArray(value);
    return false;
  });
}

class Parser {
  constructor(text) {
    this.text = text;
    this.i = 0;
    this.tolerances = new Set();
  }

  fail(reason) {
    throw new ToolArgsError(`${reason}（位置 ${this.i + 1}）`);
  }

  skipSpace() {
    while (this.i < this.text.length && SPACE.test(this.text[this.i])) this.i += 1;
  }

  parseDocument() {
    this.skipSpace();
    const value = this.parseValue();
    this.skipSpace();
    if (this.i < this.text.length) this.fail('参数末尾还有多余内容');
    return value;
  }

  parseValue() {
    this.skipSpace();
    const c = this.text[this.i];
    if (c === undefined) this.fail('缺少值');
    if (c === '{' || c === '｛') return this.parseObject();
    if (c === '[' || c === '［') return this.parseArray();
    if (c === '"' || c === '“') return this.parseString();
    if (c === '-' || (c >= '0' && c <= '9')) {
      const number = this.tryNumber();
      if (number !== undefined) return number;
      return this.parseBare();
    }
    const literal = this.tryLiteral();
    if (literal !== undefined) return literal;
    return this.parseBare();
  }

  parseObject() {
    if (this.text[this.i] === '｛') this.tolerances.add('fullwidth-brace');
    this.i += 1;
    const obj = {};
    let count = 0;
    for (;;) {
      this.skipSpace();
      const c = this.text[this.i];
      if (c === undefined) {
        if (count) { this.tolerances.add('unclosed-object'); return obj; }
        this.fail('对象没有闭合');
      }
      if (c === '}' || c === '｝') {
        if (c === '｝') this.tolerances.add('fullwidth-brace');
        this.i += 1;
        return obj;
      }
      if (c === ',' || c === '，') { this.tolerances.add('stray-comma'); this.i += 1; continue; }
      const key = this.parseKey();
      this.skipSpace();
      const colon = this.text[this.i];
      if (colon !== ':' && colon !== '：') this.fail(`键 ${key} 后面缺少冒号`);
      if (colon === '：') this.tolerances.add('fullwidth-colon');
      this.i += 1;
      obj[key] = this.parseValue();
      count += 1;
      this.skipSpace();
      const sep = this.text[this.i];
      if (sep === undefined) { this.tolerances.add('unclosed-object'); return obj; }
      if (sep === ',' || sep === '，') { this.i += 1; continue; }
      if (sep === '}' || sep === '｝') {
        if (sep === '｝') this.tolerances.add('fullwidth-brace');
        this.i += 1;
        return obj;
      }
      // 少写逗号的下一对键：后面确实像 "key": 才继续，否则报错
      if (this.looksLikeKeyAt(this.i)) { this.tolerances.add('missing-comma'); continue; }
      this.fail(`对象里出现意外字符 ${sep}`);
    }
  }

  parseArray() {
    if (this.text[this.i] === '［') this.tolerances.add('fullwidth-bracket');
    this.i += 1;
    const arr = [];
    for (;;) {
      this.skipSpace();
      const c = this.text[this.i];
      if (c === undefined) {
        if (arr.length) { this.tolerances.add('unclosed-array'); return arr; }
        this.fail('数组没有闭合');
      }
      if (c === ']' || c === '］') { this.i += 1; return arr; }
      if (c === ',' || c === '，') { this.tolerances.add('stray-comma'); this.i += 1; continue; }
      arr.push(this.parseValue());
      this.skipSpace();
      const sep = this.text[this.i];
      if (sep === undefined) { this.tolerances.add('unclosed-array'); return arr; }
      if (sep === ',' || sep === '，') { this.i += 1; continue; }
      if (sep === ']' || sep === '］') { this.i += 1; return arr; }
      this.fail(`数组里出现意外字符 ${sep}`);
    }
  }

  parseKey() {
    this.skipSpace();
    const c = this.text[this.i];
    if (c === '"' || c === '“') return this.parseString();
    const start = this.i;
    while (this.i < this.text.length && !/[:：,，{}｛｝[\]［］"]/.test(this.text[this.i])) this.i += 1;
    const key = this.text.slice(start, this.i).trim();
    if (!key) this.fail('缺少键名');
    this.tolerances.add('bare-key');
    return key;
  }

  parseString() {
    const open = this.text[this.i];
    if (open !== '"' && open !== '“') this.fail('不是字符串');
    if (open === '“') this.tolerances.add('fullwidth-quote');
    this.i += 1;
    let out = '';
    while (this.i < this.text.length) {
      const c = this.text[this.i];
      if (c === '\\') { out += this.readEscape(); continue; }
      if (c === '"' || c === '”') {
        if (this.isStringEnd()) { this.i += 1; return out; }
        // 正文里的引号（模型忘了转义）：原样保留，不截断
        this.tolerances.add('inner-quote');
        out += c;
        this.i += 1;
        continue;
      }
      out += c;
      this.i += 1;
    }
    // 走到末尾还没闭合 —— 输入被截断，宁可失败也不发半句话
    this.fail('字符串没有闭合（输出可能被截断）');
  }

  /** 收尾引号判定：只有后面紧跟结构字符时才算真的结束。 */
  isStringEnd() {
    let j = this.i + 1;
    while (j < this.text.length && SPACE.test(this.text[j])) j += 1;
    const next = this.text[j];
    if (next === undefined) return true;
    if (next === ',' || next === '}' || next === ']' || next === ':') return true;
    if (next === '，' || next === '：') return this.startsValue(j + 1) || this.looksLikeKeyAt(j + 1);
    return false;
  }

  /** @returns {string} 已消费文本 */
  readEscape() {
    const next = this.text[this.i + 1];
    if (next === undefined) this.fail('字符串以反斜杠结尾');
    if (next === 'u') {
      const hex = this.text.slice(this.i + 2, this.i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        this.i += 6;
        return String.fromCharCode(parseInt(hex, 16));
      }
      this.i += 2;
      return '\\u';
    }
    const map = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/', "'": "'" };
    this.i += 2;
    return map[next] ?? next;
  }

  tryNumber() {
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.text.slice(this.i));
    if (!m) return undefined;
    const end = this.i + m[0].length;
    const next = this.text[end];
    if (next !== undefined && !SPACE.test(next) && !',，}｝]］:：'.includes(next)) return undefined;
    this.i = end;
    return Number(m[0]);
  }

  tryLiteral() {
    const m = /^(true|false|null)(?=$|[\s\u3000,，}｝\]]|:)/.exec(this.text.slice(this.i));
    if (!m) return undefined;
    this.i += m[0].length;
    return m[1] === 'true' ? true : m[1] === 'false' ? false : null;
  }

  /** 未加引号的裸值：一直吃到结构分隔符，或"看起来是下一个键"的逗号为止。 */
  parseBare() {
    const start = this.i;
    while (this.i < this.text.length) {
      const c = this.text[this.i];
      if (c === '}' || c === '｝' || c === ']' || c === '］') break;
      if (c === ',' || c === '，') {
        if (this.looksLikeKeyAt(this.i + 1)) break;
        this.tolerances.add('comma-in-value');
        this.i += 1;
        continue;
      }
      this.i += 1;
    }
    const value = this.text.slice(start, this.i).trim();
    if (!value) this.fail('缺少值');
    this.tolerances.add('unquoted-value');
    return value;
  }

  /** 位置 j 起是不是 `"key":` / `key:`。 */
  looksLikeKeyAt(j) {
    let k = j;
    while (k < this.text.length && SPACE.test(this.text[k])) k += 1;
    const c = this.text[k];
    if (c === undefined) return false;
    if (c === '"' || c === '“') {
      k += 1;
      while (k < this.text.length && this.text[k] !== '"' && this.text[k] !== '”') {
        if (this.text[k] === ':') return false;
        k += 1;
      }
      k += 1;
    } else {
      const start = k;
      while (k < this.text.length && BARE_KEY_CHAR.test(this.text[k])) k += 1;
      if (k === start) return false;
    }
    while (k < this.text.length && SPACE.test(this.text[k])) k += 1;
    return this.text[k] === ':' || this.text[k] === '：';
  }

  /** 位置 j 起是不是一个新值的开头。 */
  startsValue(j) {
    let k = j;
    while (k < this.text.length && SPACE.test(this.text[k])) k += 1;
    const c = this.text[k];
    return c === '"' || c === '“' || c === '{' || c === '｛' || c === '[' || c === '［'
      || c === '-' || (c >= '0' && c <= '9') || c === 't' || c === 'f' || c === 'n';
  }
}
