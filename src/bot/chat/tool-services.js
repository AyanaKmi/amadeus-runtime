// Only these methods may enter a turn. Keep lifecycle and administrative ports at the host.
// 单一白名单来源：新增服务依赖先在此声明最小方法集，再由宿主 createToolServices 注入。
// 只读视图供测试/文档引用，不暴露原始服务对象，也不扩展调用面。
export const TOOL_SERVICE_METHODS = Object.freeze({
  dayDigest: Object.freeze(['summary']),
  runtimeDocs: Object.freeze(['info']),
  dshFallback: Object.freeze(['create']),
  usage: Object.freeze(['buildSubject', 'buildChat', 'attributionOf', 'resolvePermission', 'audit']),
});

// 实例级签发与使用边界：每个 issuer 只能接受自己签发的端口对象。
// 只接受 createToolServicesIssuer() 创建的实例签发域，不再提供模块级默认 issuer；
// 缺失/伪造/已释放 issuer 的调用一律失败关闭。
const issuedByIssuer = new WeakMap();
const issuerTokens = new WeakSet();
const issuerFacades = new WeakMap();
const disposedIssuers = new WeakSet();

function issuedSetFor(issuer) {
  let set = issuedByIssuer.get(issuer);
  if (!set) {
    set = new WeakSet();
    issuedByIssuer.set(issuer, set);
  }
  return set;
}

function resolveIssuer(options) {
  const candidate = options && typeof options === 'object' ? options.issuer : undefined;
  if (!candidate) return null;
  if (issuerTokens.has(candidate)) return candidate;
  return issuerFacades.get(candidate) ?? null;
}

export function createToolServices(sources, options = {}) {
  const issuer = resolveIssuer(options);
  if (!issuer) throw new Error('ToolServices 需要由 createToolServicesIssuer() 创建的 issuer');
  if (disposedIssuers.has(issuer)) throw new Error('ToolServices issuer 已释放');
  const services = {};
  for (const [key, names] of Object.entries(TOOL_SERVICE_METHODS)) {
    try {
      const source = sources?.[key];
      if (!source) continue;
      const port = {};
      for (const name of names) {
        const method = source[name];
        if (typeof method !== 'function') throw new TypeError(name);
        port[name] = method.bind(source);
      }
      services[key] = Object.freeze(port);
    } catch {
      // A partial service (especially usage without authorization) must stay unavailable.
    }
  }
  const frozen = Object.freeze(services);
  issuedSetFor(issuer).add(frozen);
  return frozen;
}

// Never spread an arbitrary dependency object over identity, privacy or session fields.
export function toolContextFields(services, options = {}) {
  const issuer = resolveIssuer(options);
  if (!issuer || disposedIssuers.has(issuer)) return null;
  const issued = issuedByIssuer.get(issuer);
  return issued && issued.has(services) ? services : null;
}

/**
 * 创建一个独立签发域：Runtime 使用它创建并校验自己的工具服务端口。
 * 释放后既有端口不再被接受，且不能再签发新端口。
 */
export function createToolServicesIssuer() {
  const token = Object.freeze({ id: 'tool-services-issuer' });
  issuerTokens.add(token);
  let disposed = false;
  const facade = Object.freeze({
    get issuer() { return token; },
    get disposed() { return disposed; },
    create(sources) {
      if (disposed) throw new Error('ToolServices issuer 已释放');
      return createToolServices(sources, { issuer: token });
    },
    fields(services) {
      if (disposed) return null;
      return toolContextFields(services, { issuer: token });
    },
    accepts(services) {
      return this.fields(services) !== null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      disposedIssuers.add(token);
      issuedByIssuer.delete(token);
    }
  });
  issuerFacades.set(facade, token);
  return facade;
}
