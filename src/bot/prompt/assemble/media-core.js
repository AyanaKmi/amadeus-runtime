// 「模型这次实际看到了什么」——把媒体提交方式与转发读取来源说准的纯函数共享核心。
//
// 背景：GIF 与合并转发的工具反馈曾经只说「已转成视频」「已展开」，但真正进入
// 模型请求的部件由别处决定（`applyMediaPartBudget` 可能少送、供应商可能只解 GIF
// 首帧、快照可能不完整）。于是会出现「工具说发了、模型其实没看到」这种错误声明。
//
// 这里只做翻译，不做 I/O、不选模型、不改请求：
//   · describePreparedResults —— prepareImageForModel 的产物 → 确定的提交方式；
//   · describeSubmittedMedia  —— 进入下一轮请求的实际部件 → 模型能引用的口径；
//   · describeForwardRead     —— read_forward 的来源/页码 → 覆盖范围；
//   · forwardCardProvenance   —— Prompt 卡片 → 原文/摘要/占位符的级别。
//
// 关键边界：GIF 按原图作为图片部件提交时，任何模型能解出几帧的说法都不可验证，
// 因此这里一律标 `framesVerified: false`。供应商拒收 GIF 时由
// `src/models/image-compat.js` 换成首帧重试；反馈在换帧后由同一模块改写。
//
// 平台名称与整数规整函数由宿主 bundle 注入；共享核心不读取配置或平台数据。

export function createMediaAssembly({
  platformLabel = '账号',
  normalizePositiveInteger = value => (Number.isSafeInteger(value) && value > 0 ? value : null)
} = {}) {
  const platform = String(platformLabel || '账号');
  const normalizePositiveIntegerTrunc = normalizePositiveInteger;

  const MEDIA_STATES = {
    GIF_VIDEO: 'gif-video',
    GIF_AS_IMAGE: 'gif-as-image',
    GIF_SINGLE_FRAME: 'gif-single-frame',
    STATIC_IMAGE: 'static-image',
    GIF_CONVERT_FAILED: 'gif-convert-failed'
  };

  const GIF_UNVERIFIED = '模型实际能解出几帧无法验证（供应商拒收 GIF 时会改用首帧重试）';

  /**
   * 单张已准备媒体的提交事实。
   *
   * @param {object} prepared prepareImageForModel 的返回值
   * @returns {{state:string, kind:'image'|'video', frames:number|null, framesVerified:boolean, gif:boolean, text:string, compact:string}}
   */
  function describePreparedMedia(prepared = {}) {
    const videoFrames = normalizePositiveIntegerTrunc(prepared?.gifVideo?.frames);
    if (prepared?.gifVideo) {
      return { state: MEDIA_STATES.GIF_VIDEO, kind: 'video', frames: videoFrames, framesVerified: true, gif: true,
        text: `1 段视频（GIF 转码：${videoFrames ?? '未知'} 帧，最长边 ≤480px，覆盖整段动画）`,
        compact: `GIF→视频（${videoFrames ?? '未知'} 帧，覆盖整段）` };
    }
    const isGif = prepared?.isGif === true || prepared?.original?.mime === 'image/gif';
    const frames = normalizePositiveIntegerTrunc(prepared?.original?.frames);
    if (!isGif) {
      return { state: MEDIA_STATES.STATIC_IMAGE, kind: 'image', frames: null, framesVerified: true, gif: false,
        text: '1 张静态图片', compact: '静态图' };
    }
    if (prepared?.gifVideoFailed) {
      return { state: MEDIA_STATES.GIF_CONVERT_FAILED, kind: 'image', frames, framesVerified: false, gif: true,
        text: `1 张 GIF 原图${frames ? `（${frames} 帧）` : ''}：转视频未成功，按原图作为图片部件提交；${GIF_UNVERIFIED}`,
        compact: `GIF（转视频未成功，按原图${frames ? `，${frames} 帧` : ''}；帧数不可验证）` };
    }
    if (frames === 1) {
      return { state: MEDIA_STATES.GIF_SINGLE_FRAME, kind: 'image', frames: 1, framesVerified: true, gif: true,
        text: '1 张单帧 GIF（等同静态图）', compact: '单帧 GIF' };
    }
    return { state: MEDIA_STATES.GIF_AS_IMAGE, kind: 'image', frames, framesVerified: false, gif: true,
      text: `1 张 GIF 原图${frames ? `（${frames} 帧）` : '（帧数未知）'}：作为图片部件提交；${GIF_UNVERIFIED}`,
      compact: `GIF（${frames ? `${frames} 帧` : '帧数未知'}，帧数不可验证）` };
  }

  /** 一批媒体的类型统计（清单头部用）。 */
  function summarizeMediaStates(items = []) {
    const count = (state) => items.filter(item => item?.state === state).length;
    const parts = [];
    const staticCount = count(MEDIA_STATES.STATIC_IMAGE) + count(MEDIA_STATES.GIF_SINGLE_FRAME);
    if (staticCount) parts.push(`${staticCount} 静态`);
    const gifCount = count(MEDIA_STATES.GIF_AS_IMAGE) + count(MEDIA_STATES.GIF_CONVERT_FAILED) + count(MEDIA_STATES.GIF_VIDEO);
    if (gifCount) parts.push(`${gifCount} GIF`);
    return parts.length ? `（${parts.join(' + ')}）` : '';
  }

  /**
   * 逐图清单：模型据此知道“消息里有哪些图、各是什么、本次准备了哪几张”。
   * 只描述准备事实，不宣称已送入——实际送入由 describeSubmittedMedia 说。
   *
   * @param {object} plan
   * @param {number} plan.total          消息内图片总数
   * @param {Array}  plan.items          [{sourceIndex, state, frames, compact, kind}]，按原顺序
   * @param {Array}  [plan.failed]       [{sourceIndex, reason}]
   * @param {boolean} [plan.explicit]    是否按用户指定序号补看
   */
  function describeImagePlan({ total = 0, items = [], failed = [], explicit = false } = {}) {
    const sorted = [...items].sort((a, b) => a.sourceIndex - b.sourceIndex);
    const failures = [...(failed ?? [])].sort((a, b) => a.sourceIndex - b.sourceIndex);
    const requested = sorted.length + failures.length;
    const head = `[图片清单] 消息共 ${total} 张${summarizeMediaStates(sorted)}，本次${explicit ? '按序号补看' : '准备'} ${requested} 张：`;
    const lines = sorted.map(item => `第${item.sourceIndex}张 ${item.compact ?? item.state}`);
    for (const failure of failures) lines.push(`第${failure.sourceIndex}张 读取失败（${failure.reason || 'unknown'}）`);
    return `${head}\n${lines.join('\n') || '（没有可读取的图片）'}`;
  }

  /**
   * 一批已准备媒体的提交方式。同一状态合并计数，避免「1 张静态图片 + 1 张静态图片」。
   *
   * @param {Array} results prepareImageForModel 的返回值数组
   */
  function describePreparedResults(results = []) {
    const items = (Array.isArray(results) ? results : []).filter(Boolean).map(describePreparedMedia);
    const grouped = new Map();
    for (const item of items) {
      if (!grouped.has(item.state)) grouped.set(item.state, []);
      grouped.get(item.state).push(item);
    }
    const clauses = [];
    const staticImages = grouped.get(MEDIA_STATES.STATIC_IMAGE) ?? [];
    if (staticImages.length) clauses.push(`${staticImages.length} 张静态图片`);
    const singleFrame = grouped.get(MEDIA_STATES.GIF_SINGLE_FRAME) ?? [];
    if (singleFrame.length) clauses.push(`${singleFrame.length} 张单帧 GIF（等同静态图）`);
    const videos = grouped.get(MEDIA_STATES.GIF_VIDEO) ?? [];
    if (videos.length) {
      const frames = [...new Set(videos.map(v => v.frames).filter(Boolean))];
      const frameText = frames.length === 1 ? `：${frames[0]} 帧` : '';
      clauses.push(`${videos.length} 段视频${frameText}（GIF 转码，最长边 ≤480px，覆盖整段动画）`);
    }
    const convertFailed = grouped.get(MEDIA_STATES.GIF_CONVERT_FAILED) ?? [];
    if (convertFailed.length) {
      clauses.push(`${convertFailed.length} 张 GIF 原图（转视频未成功，按原图作为图片部件提交；${GIF_UNVERIFIED}）`);
    }
    const gifImages = grouped.get(MEDIA_STATES.GIF_AS_IMAGE) ?? [];
    if (gifImages.length) {
      const frames = [...new Set(gifImages.map(v => v.frames).filter(Boolean))];
      const frameText = frames.length ? `（${frames.join('/')} 帧）` : '（帧数未知）';
      clauses.push(`${gifImages.length} 张 GIF 原图${frameText}：作为图片部件提交；${GIF_UNVERIFIED}`);
    }
    return {
      items,
      images: items.filter(item => item.kind === 'image').length,
      videos: items.filter(item => item.kind === 'video').length,
      gif: items.some(item => item.gif),
      framesVerified: items.every(item => item.framesVerified),
      text: clauses.join(' + ') || '没有可提交的媒体'
    };
  }

  /**
   * 下一轮请求里**实际带上**的媒体说明（模型唯一可以据以声称“看到”的口径）。
   *
   * 有 `plan`（逐图计划）时按序号说清“第几张送入了、第几张没送、可按序号补看”；
   * 没有 plan 的工具退回按类型计数，不猜测。
   */
  function describeSubmittedMedia({ tool = '', media = [], kept = [], prepared = [], plan = null, omitted = 0, maxParts = 0 } = {}) {
    const allParts = Array.isArray(media) ? media : [];
    const keptParts = Array.isArray(kept) ? kept : [];
    const kinds = keptParts.map(part => (part?.type === 'video_url' ? 'video' : part?.type === 'image_url' ? 'image' : 'other'));
    const images = kinds.filter(kind => kind === 'image').length;
    const videos = kinds.filter(kind => kind === 'video').length;
    const omittedCount = Math.max(0, Number(omitted) || 0);
    const limit = normalizePositiveIntegerTrunc(maxParts);
    const mediaName = `工具 ${tool || '未知工具'} 返回的媒体`;
    const planItems = Array.isArray(plan?.items) && plan.items.length === allParts.length && plan.items.length > 0
      ? plan.items : null;
    const keptSet = new Set(keptParts);
    const keptItems = planItems
      ? planItems.filter((_item, index) => keptSet.has(allParts[index]))
      : [];
    const keptIndices = keptItems.map(item => Number(item?.sourceIndex)).filter(value => Number.isFinite(value) && value > 0);
    const omittedIndices = planItems
      ? planItems.filter((_item, index) => !keptSet.has(allParts[index]))
        .map(item => Number(item?.sourceIndex)).filter(value => Number.isFinite(value) && value > 0)
      : [];
    const total = Number(plan?.total) || allParts.length;

    if (!keptParts.length) {
      const cap = limit ? `本次请求媒体上限 ${limit}` : '本次请求';
      return {
        images: 0, videos: 0, omitted: omittedCount, keptIndices: [], omittedIndices,
        text: `[系统：${mediaName}没有实际送入本轮请求（${cap}）。你没有看到这些媒体，不要声称看过；需要时下一轮再取少量。]`
      };
    }

    // 有逐图计划：用序号讲清楚，模型才能说“我看了第几张”并知道还能补看哪些。
    if (keptIndices.length) {
      const cap = limit ? `，上限 ${limit}` : '';
      const omittedText = omittedIndices.length
        ? `；第 ${omittedIndices.join('/')} 张未送入（共 ${total} 张），可按序号用 get_message_images(indices=[…]) 补看，不要描述没送入的图。`
        : `；${total > keptIndices.length ? `其余 ${total - keptIndices.length} 张本次没有请求。` : '本次请求已覆盖准备的图片。'}`;
      return {
        images, videos, omitted: omittedCount, keptIndices, omittedIndices,
        text: `[本次送入] 本次请求已实际送入第 ${keptIndices.join('/')} 张（共 ${keptIndices.length} 张${cap}）${omittedText}`
      };
    }

    let detail = '';
    const aligned = Array.isArray(prepared) && prepared.length === allParts.length && prepared.length > 0;
    if (aligned) {
      detail = prepared.filter((_item, index) => keptSet.has(allParts[index]))
        .map(item => item?.text ?? '').filter(Boolean).join(' + ');
    }
    if (!detail) detail = [images ? `${images} 张图片` : '', videos ? `${videos} 段视频` : ''].filter(Boolean).join(' + ');
    const cap = omittedCount ? `（本次请求媒体上限 ${limit ?? '未知'}）` : '';
    const omittedNote = omittedCount
      ? `另有 ${omittedCount} 个未送入${cap}，这些你没有看到，不要当成看过。`
      : '';
    return {
      images, videos, omitted: omittedCount, keptIndices: [], omittedIndices: [],
      text: `[系统：以下是${mediaName}，已实际送入本次请求 ${detail || `${keptParts.length} 个部件`}。${omittedNote}请直接"看"了回应]`
    };
  }

  const FORWARD_SOURCES = {
    live: `原始节点（本次从 ${platform} 读取）`,
    snapshot: `保存的节点快照（本地，未回源 ${platform}）`,
    'stored-preview': '入站时的局部预览（不是完整原文）',
    'stored-archive': '入站时展开并保存的存档原文（覆盖全部节点）',
    summary: 'AI 摘要（不是原文）',
    placeholder: '只有占位符，原文未读取'
  };

  /**
   * 转发读取的覆盖范围。页码按 1 起算，`offset` 是本次起点（0 起算）。
   *
   * @param {object} input
   * @param {number} input.offset     本次起点（快照/节点数组下标）
   * @param {number} input.shown      本页实际给出的节点数
   * @param {number} input.total      本次数据源里的节点总数
   * @param {string} [input.source]   FORWARD_SOURCES 的键
   * @param {number|null} [input.sourceTotal] 原始节点总数（快照不完整时大于 total）
   * @param {number|null} [input.nextOffset]  下一段起点；null 表示没有后续
   * @param {number|null} [input.remaining]   已知的剩余条数（优先于按 offset 推算）
   * @param {number} [input.nodeImages]       本页节点里的图片数（只登记，未送视觉）
   */
  function describeForwardRead({
    offset = 0, shown = 0, total = 0, source = 'live', sourceTotal = null,
    nextOffset = null, remaining = null, nodeImages = 0, hiddenNodes = 0
  } = {}) {
    const start = Math.max(0, Number(offset) || 0);
    const count = Math.max(0, Number(shown) || 0);
    const all = Math.max(0, Number(total) || 0);
    const hidden = Math.max(0, Number(hiddenNodes) || 0);
    const knownRemaining = remaining == null ? null : Math.max(0, Number(remaining) || 0);
    const from = count > 0 ? start + 1 : null;
    const to = count > 0 ? start + count : null;
    const left = knownRemaining ?? (nextOffset == null ? 0 : Math.max(0, all - (start + count)));
    // 快照可能只保存了原始节点的一部分：读到快照末尾不等于读到了转发末尾。
    // 被本轮读取资格隐藏的节点单独计数，不能冒充“没有保存”。
    const unsaved = source === 'snapshot' && Number(sourceTotal) > all + hidden
      ? Number(sourceTotal) - all - hidden : 0;
    const head = from
      ? `本次读了第 ${from}–${to} 条（共 ${all} 条）`
      : `本次没有读到节点（共 ${all} 条）`;
    const tail = left > 0
      ? `，后面还有 ${left} 条${nextOffset == null ? '' : `，用 offset=${nextOffset} 继续`}`
      : unsaved > 0
        ? `，已到已保存部分的末尾；另有 ${unsaved} 条原始节点没有保存，read_forward 读不到`
        : '，已到末尾';
    const label = FORWARD_SOURCES[source] ?? String(source || '来源未知');
    const sourceClause = source === 'snapshot' && Number(sourceTotal) > all + hidden
      ? `；快照只保存了 ${sourceTotal} 条中的 ${all + hidden} 条（内容不完整）`
      : '';
    const hiddenClause = hidden > 0 ? `；本轮已隐藏 ${hidden} 条被排除节点` : '';
    const imageNote = Number(nodeImages) > 0
      ? `；本页节点里有 ${nodeImages} 张图片，只登记了定位、没有送进视觉请求（要看用 get_message_images）`
      : '';
    return {
      source, sourceLabel: label, from, to, total: all, remaining: left,
      nodeImages: Number(nodeImages) || 0,
      text: `来源：${label}；${head}${tail}${sourceClause}${hiddenClause}${imageNote}`
    };
  }

  /**
   * Prompt 卡片该按哪一级呈现：原文 / AI 摘要 / 占位符 / 不可读取。
   *
   * @param {object} forward ChatStore.attachForwardCards 造成的卡片元信息
   * @param {object} [options]
   * @param {boolean} [options.inlineFits] inlineText 是否在 token 预算内
   */
  function forwardCardProvenance(forward = {}, { inlineFits = true } = {}) {
    if (String(forward.fetchStatus ?? '') === 'failed') {
      return { level: 'missing', label: `[内容不可读取（${platform} 未提供）]` };
    }
    if (forward.inlineText && inlineFits) {
      return { level: 'inline', label: '[以下为已保存的完整原文]' };
    }
    if (forward.summaryStatus === 'done' && forward.summaryText) {
      // 覆盖数必须取摘要真正处理的节点数（summary_json.coverage.processedNodes），
      // 不能用快照节点数冒充：摘要输入受字符预算截断时两者会差很多。
      const coverage = forward.summaryCoverage;
      const processed = Math.max(0, Number(coverage?.processed) || 0);
      const source = Math.max(0, Number(coverage?.source) || 0) || (Number(forward.total) || 0);
      const stored = Number(forward.stored) || 0;
      const total = source || Number(forward.total) || 0;
      const covered = processed > 0 ? processed : Math.min(stored, total);
      const coverageText = total > 0 && covered > 0 ? `，覆盖 ${covered}/${total} 条` : '';
      return { level: 'summary', label: `[AI 摘要，不是原文${coverageText}；引用前用 read_forward 核对]` };
    }
    if (String(forward.fetchStatus ?? '') === 'pending' || !forward.snapshotStatus || forward.snapshotStatus === 'none') {
      return { level: 'placeholder', label: '[原文尚未读取（入站时未展开/未保存快照）；用 read_forward 按 #mid 读取]' };
    }
    if (forward.snapshotStatus === 'empty') {
      return { level: 'placeholder', label: '[快照为空；用 read_forward 按 #mid 读取]' };
    }
    return { level: 'placeholder', label: '[原文已保存但未内联（较长）；用 read_forward 按 #mid 读取]' };
  }

  return {
    MEDIA_STATES,
    GIF_UNVERIFIED,
    FORWARD_SOURCES,
    describePreparedMedia,
    summarizeMediaStates,
    describeImagePlan,
    describePreparedResults,
    describeSubmittedMedia,
    describeForwardRead,
    forwardCardProvenance
  };
}
