// Runtime Path / Data Directory Port — 公共契约。
// 来源类型：公开独立实现（仅依赖 node:path / node:fs）。
//
// 设计边界：
//   · dataDir 必须显式给出（调用方参数 / ConfigPort / AMADEUS_DATA_DIR），没有隐式默认值。
//     这避免在宿主 cwd、私有仓库 data/ 或开发者个人目录里悄悄创建/读写运行数据。
//   · 每个 Runtime 实例使用自己的 dataDir；logs/ 与 traces/ 都位于该目录之下。
//   · 路径先校验再做词法规范化（path.resolve）；不解析符号链接（不做 realpath）。
//   · 目录初始化显式调用 ensure()（Runtime Context 默认会调用）；清理责任归调用方，
//     Runtime 关闭不会删除数据目录。
//   · 本模块不读取私有路径/环境变量，也不假设任何私有目录布局。
import fs from 'node:fs';
import path from 'node:path';

export class PathPortError extends Error {
  constructor(code = 'PATH_INVALID', field = null) {
    super(field ? `${code}:${field}` : code);
    this.name = 'PathPortError';
    this.code = code;
    this.field = field;
  }

  toJSON() {
    return { name: this.name, code: this.code, field: this.field };
  }
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_PATH_LENGTH = 4096;

function pathText(value, field) {
  if (typeof value !== 'string' || CONTROL.test(value) || value.length > MAX_PATH_LENGTH) {
    throw new PathPortError('PATH_INVALID', field);
  }
  const trimmed = value.trim();
  if (!trimmed) throw new PathPortError('PATH_INVALID', field);
  return trimmed;
}

function assertNotFilesystemRoot(resolved, field) {
  const root = path.parse(resolved).root;
  if (resolved === root) throw new PathPortError('PATH_UNSAFE_ROOT', field);
}

/**
 * 创建路径端口。`dataDir` 必填；`logDir` 缺省为 `<root>/logs`，`traces` 为 `<root>/traces`。
 * @param {{ dataDir?: string, logDir?: string|null, cwd?: string }} [options]
 */
export function createPathPort(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new PathPortError('PATH_INVALID', 'options');
  }
  if (options.dataDir === undefined || options.dataDir === null) {
    throw new PathPortError('PATH_DATA_DIR_REQUIRED', 'dataDir');
  }
  const dataDir = pathText(options.dataDir, 'dataDir');
  const cwd = options.cwd === undefined ? process.cwd() : pathText(options.cwd, 'cwd');
  const cwdResolved = path.resolve(cwd);
  const root = path.resolve(cwdResolved, dataDir);
  assertNotFilesystemRoot(root, 'dataDir');

  let logs;
  if (options.logDir === undefined || options.logDir === null) {
    logs = path.join(root, 'logs');
  } else {
    logs = path.resolve(cwdResolved, pathText(options.logDir, 'logDir'));
    assertNotFilesystemRoot(logs, 'logDir');
  }
  const traces = path.join(root, 'traces');

  const port = {
    get root() { return root; },
    get logs() { return logs; },
    get traces() { return traces; },
    get cwd() { return cwdResolved; },

    /** 幂等创建运行所需目录：root、logs、traces。 */
    ensure() {
      for (const [field, directory] of [['dataDir', root], ['logDir', logs], ['traces', traces]]) {
        try {
          fs.mkdirSync(directory, { recursive: true });
        } catch {
          throw new PathPortError('PATH_INIT_FAILED', field);
        }
        let stat;
        try { stat = fs.statSync(directory); } catch { throw new PathPortError('PATH_INIT_FAILED', field); }
        if (!stat.isDirectory()) throw new PathPortError('PATH_INIT_FAILED', field);
      }
      return { root, logs, traces };
    },

    /** 在数据目录内解析子路径；越界（.. 或绝对路径逃逸）返回 PATH_ESCAPE。 */
    resolveInside(...parts) {
      const target = path.resolve(root, ...parts.map(part => pathText(part, 'segment')));
      const relative = path.relative(root, target);
      if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
        if (relative === '') return target;
        throw new PathPortError('PATH_ESCAPE', 'segment');
      }
      return target;
    },

    describe() { return { root, logs, traces }; }
  };
  return Object.freeze(port);
}
