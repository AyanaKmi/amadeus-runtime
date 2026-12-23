// 证据保留策略的单一事实源（P3）。
//
// 「裁剪」和「引用审计」必须读同一份声明：裁剪端按这里的窗口/条数删除，
// 审计端按同一个 prunable 清单把缺失解释成「按策略退役」而不是断链。
// 两个独立数字（代码里 24h、审计里 30 天）必然漂移，所以只在这里声明。
//
// key 是 manifest 条目的 `type`（见 src/bot/review/evidence.js 的 tableFor），
// 不是数据库表名——保留策略讨论的是「证据引用指向哪类记录」。

export const PRUNABLE_EVIDENCE = Object.freeze({
  // growth 分析任务：入队时裁剪超过 24h 的终态 job；数组到 50 条才触发一次。
  // 报告/观察按 30 天保留并引用这些 job，因此这里的数字就是审计端判定退役的依据。
  job: Object.freeze({ maxAgeMs: 24 * 60 * 60 * 1000, maxCount: 50, owner: 'src/bot/growth/service.js' }),
});

/** 可以在保留期后被删除、且删除不算断链的 manifest 条目类型。 */
export const PRUNABLE_EVIDENCE_TYPES = Object.freeze(Object.keys(PRUNABLE_EVIDENCE));

/** 某类证据的保留策略；未知类型返回 null（不可按策略退役，缺失就是断链）。 */
export function evidenceRetention(type) {
  return PRUNABLE_EVIDENCE[String(type ?? '')] ?? null;
}

export function prunableEvidenceType(type) {
  return evidenceRetention(type) !== null;
}
