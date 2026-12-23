/** 旧 Chat JSON 的文件名规则：运行时与迁移/导出共用，避免迁移反向依赖 ChatStore。 */
export function chatFileName(chatKey) {
  return `${String(chatKey).replace(/[^a-z0-9_]/gi, '_')}.json`;
}
