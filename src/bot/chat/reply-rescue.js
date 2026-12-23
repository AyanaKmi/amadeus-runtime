// 回复安全网：把"写在正文里、但没通过工具发出去"的成稿抢救成一条 send_message 调用。
//
// ── 这是给谁用的 ──────────────────────────────────────────────────────────
// 不遵守工具协议的模型（尤其是本地小模型）。它们有时把"要说的话"直接写在正文里，
// 而正文按设计不会发到 QQ —— 于是群友什么都收不到，用户看到的是"机器人不理我了"。
//
// ── 为什么抽成独立模块 ────────────────────────────────────────────────────
// 这段是整条链路上**最可能造成事故**的一环：判错了就是把内心戏发进群，
// 比"这轮不说话"严重得多。所以它必须能被测试用假的裁判直接驱动，
// 把"该发的发出去、不该发的坚决不发"逐条验证 —— 留在 orchestrator 的私有方法里
// 就只能起整个会话才能试。
//
// ── 硬约束 ────────────────────────────────────────────────────────────────
//   · 只搬**原句**：不生成、不改写、不润色、不"帮模型把话说完"
//   · 拿不准一律沉默：任何一级判定失败都往"不发"走
//   · 不自己发送：返回合成好的 tool_call，由核心走统一的发送链路
//     （限频/去重/分条/CQ 转义/存档/守卫都在那里，不另开旁路）

/**
 * 内置兜底：把「写进正文的成品话」拆成几条消息。
 *
 * 这是仓库里没有任何 reply.* 能力提供者时的私聊安全网（决定群友能否收到这句话
 * 的最后一道闸）。判定原则是"宁可少发"：任何一条可疑特征命中，整段都不发——
 * 把内心戏发进私聊比这轮不说话严重得多。
 *
 * @param {string} text 模型正文
 * @param {{maxChars?:number, maxLines?:number, maxLineChars?:number}} [limits]
 * @returns {string[]} 要发的消息（空数组 = 不发）
 */
export function privateLooseSend(text, { maxChars = 240, maxLines = 3, maxLineChars = 140 } = {}) {
  const body = String(text ?? '').trim();
  if (!body || body.length > maxChars) return [];
  // 计划腔 / 候选稿 / 代码 / 内心戏：整段丢弃。
  if (/```|<tool_call/i.test(body)) return [];
  if (/"name"\s*:|"arguments"\s*:/.test(body)) return [];
  if (/^\s*(#{1,6}\s|[-*+]\s|>\s)/m.test(body)) return [];
  if (/^(让我|我先|首先|我打算|我准备|我需要|我看看|等下|稍等|先确认|先分析|等|不回|跳过|沉默|再看|想想)/.test(body)) return [];
  if (/(潜水|不关我事|不接话)/.test(body)) return [];

  const lines = body.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length || lines.length > maxLines) return [];
  // 任一行太长或整行是括号内心戏 → 整段放弃（不发半截）。
  if (lines.some((line) => line.length > maxLineChars || /^（[^）]*）$/.test(line) || /^\([^)]*\)$/.test(line))) return [];
  return lines;
}

/**
 * 本轮没发消息时的留痕文案：让 UI/日志能区分"决定不回"与"想回没发出去"。
 * @param {{text?:string, sent?:number}} [input]
 * @returns {string}
 */
export function noReplyFinishReason({ text = '', sent = 0, deliveryAttempted = false, deliveryState = null } = {}) {
  if (Number(sent) > 0) return '已发言，本轮后续无新增输出';
  if (deliveryAttempted) {
    if (deliveryState === 'unknown') return '发送结果未知，未确认送达';
    if (deliveryState === 'failed') return '发送失败，未确认送达';
    return '已尝试发送，未确认送达';
  }
  const chars = String(text ?? '').trim().length;
  return chars > 0
    ? `模型未调用发送工具：正文 ${chars} 字未发送`
    : '本轮无输出（模型未调用任何工具）';
}

/**
 * 把候选正文抢救成一条 send_message 的 tool_call。
 *
 * 三级递进，一级比一级宽松：
 *   ① 正则否决（reply.is-planning-text）—— 计划腔/候选稿整段放弃
 *   ② reply.loose-send —— 正则级抽取，不花模型调用
 *   ②b 内置兜底（allowLocalLoose）—— 仓库里没有任何 reply.* 能力时，
 *      私聊也还能把成稿发出去；规则与②同级，纯本地、不花模型调用
 *   ③ reply.salvage-lines / reply.salvage —— 模型当裁判判"成品话 vs 内心戏"
 * 最后过一遍 reply.grounded-select：只保留确实出自已记录草稿、且没发过的原句。
 *
 * @param {string} text     模型写在本轮正文里的内容
 * @param {string} trigger  本轮收到的消息（裁判判断"这是不是对它的回复"要用）
 * @param {Array}  sent     本次运行已发出的记录（[{type, text}]），用于避免重复发
 * @param {object} api      裁判用的模型参数（{baseUrl, apiKey, model, provider}）
 * @param {Function} cap    取能力提供者的函数：(name) => fn | null
 * @param {Function} log
 * @param {boolean} allowLocalLoose 是否允许内置兜底（调用方只在私聊且本轮一条没发时打开）
 * @returns {Promise<Array>} tool_call 数组；[] = 什么都别发
 */
export async function rescueUnsentReply({
  text, trigger = '', sent = [], api = null, cap = () => null, log = () => {}, allowLocalLoose = false
} = {}) {
  const body = String(text || '').trim();
  if (!body) return [];
  const asMessages = (v) => (Array.isArray(v)
    ? v.filter((m) => typeof m === 'string' && String(m).trim())
    : []);

  // ① 计划腔/候选稿否决。
  // 模型在正文里比较几个备选说法时（"回一句…或者…→太长"），任何一句单独看都像成品，
  // 整段都不能发 —— 这正是 isReplyPlanningText 存在的理由。
  const planningFn = cap('reply.is-planning-text');
  if (planningFn) {
    try { if (planningFn({ text: body })?.planning) return []; } catch { /* 判不了就继续往下走 */ }
  }

  const alreadySent = (sent || []).filter((s) => s?.type === 'text').map((s) => String(s.text || ''));

  // ② 正则级抢救（便宜、不花模型调用）
  let messages = [];
  const looseFn = cap('reply.loose-send');
  if (looseFn) {
    try { messages = asMessages(looseFn({ text: body })?.messages); } catch { messages = []; }
  }
  // ②b 内置兜底：仓库当前没有任何 reply.* 能力提供者，私聊里这条是唯一的安全网。
  // 只在调用方明确允许时生效（私聊 + 本轮一条都没发），规则详见 privateLooseSend。
  if (!messages.length && allowLocalLoose) messages = privateLooseSend(body);

  // ③ 裁判级抢救。默认关闭，且只在②没捞到时才走（省一次模型调用）。
  if (!messages.length) {
    const linesFn = cap('reply.salvage-lines');
    if (linesFn) {
      try {
        const r = await linesFn({ text: body, trigger, alreadySent, api });
        if (r?.say) messages = asMessages(r.messages);
      } catch (error) { log(`salvage-lines 失败：${error?.message ?? error}`); }
    }
    if (!messages.length) {
      const salvageFn = cap('reply.salvage');
      if (salvageFn) {
        try {
          const r = await salvageFn({ text: body, trigger, api });
          if (r?.say) messages = asMessages(r.messages);
        } catch (error) { log(`salvage 失败：${error?.message ?? error}`); }
      }
    }
  }
  if (!messages.length) return [];

  // ④ 草稿溯源：确认这些句子确实出自模型自己写过的草稿、且没发过。
  // 开启后这是最后一道闸 —— 裁判选错句子时靠它拦住。
  const groundedFn = cap('reply.grounded-select');
  if (groundedFn) {
    try {
      const r = groundedFn({ proposed: messages, sent: sent.map((s) => ({ type: s?.type, text: s?.text })) });
      if (r?.enabled) messages = asMessages(r.picked);
    } catch { return []; }   // 筛不了就不发（保守侧）
  }
  if (!messages.length) return [];

  // 合成 tool_call 交给核心统一执行：这样限频、去重、分条、存档、before-tool 守卫
  // 一个都不会被绕开。id 带一个随机后缀，避免同一轮里两次抢救撞 id。
  return [{
    id: `rescue_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    type: 'function',
    function: { name: 'send_message', arguments: JSON.stringify({ messages }) }
  }];
}
