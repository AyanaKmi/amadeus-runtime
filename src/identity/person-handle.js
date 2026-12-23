// PersonService 的进程内句柄（阶段 4.4）。
//
// 订阅工具等"非 HTTP、非装配期"调用方通过这里取当前应用的 PersonService；
// 未启用 person 时为 null。与 subscriptions/handle.js 同一模式：只存/取，不管生命周期。

let service = null;

export function setPersonService(value) {
  service = value ?? null;
  return service;
}

export function getPersonService() {
  return service;
}

/** 仅当当前全局 PersonService 仍属于 expected 时清空。 */
export function clearPersonService(expected) {
  if (expected !== undefined && service !== expected) return false;
  service = null;
  return true;
}
