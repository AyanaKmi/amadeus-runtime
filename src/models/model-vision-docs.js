// 内置「模型图片输入能力」官方资料表（仅图片，不含视频/音频）。
//
// 设计目标：
//   - 用户添加的模型 ID 只要与主流厂商官方模型 ID 对上（大小写/分隔符不敏感），
//     就无需在线探测，直接显示/判定“支持图片输入”或“不支持图片输入”。
//   - 静态默认分为两层：模型级 MODEL_DOCS（官方能力）与 provider-catalog 中
//     稀疏的提供商级 visionOverrides（某条中转链路实际是否透传图片）。
//   - 与 scripts/apply-vision-docs.mjs 的区别：本表是运行时代码内置的默认知识；
//     脚本/在线探测写入 config.modelVision 的结论与显式 provider 声明优先于本表。
//
// 维护方式：新增模型时在 MODEL_DOCS 里加一行；仅当 provider 链路有差异时才在
// provider-catalog.js 增加 provider 描述符。字段：verdict: 'vision' | 'no-vision'。
import { modelIdKeys, declaredProviderVisionVerdict } from './model-capabilities.js';
import { PROVIDER_VISION_OVERRIDES, providerVisionDocOverride } from './provider-catalog.js';

export const PROVIDER_DOCS = PROVIDER_VISION_OVERRIDES;

// ── 模型级结论（官方能力，OpenAI 兼容 image_url 输入） ────────────────────
export const MODEL_DOCS = {
  // DeepSeek
  'deepseek-chat': {
    verdict: 'vision',
    note: 'deepseek-chat 为 deepseek-v4-flash 的滚动别名，自 2026-09 起随主模型支持图片输入。来源：api-docs.deepseek.com'
  },
  'deepseek-reasoner': {
    verdict: 'no-vision',
    note: 'DeepSeek 推理模型，无图片输入。来源：api-docs.deepseek.com'
  },
  'deepseek-v4-flash': {
    verdict: 'vision',
    note: 'DeepSeek-V4-Flash 自 2026-09 起支持图片输入（官方视觉能力并入主模型）。来源：api-docs.deepseek.com/zh-cn/guides/vision + 官方 API 实测（2026-09-10，文档滞后：文档仍写仅 vision-exp 收图）'
  },
  'deepseek-flash': {
    verdict: 'vision',
    note: '中转站别名（指向 deepseek-v4-flash），随主模型支持图片输入。来源：官方 API 实测 2026-09-10'
  },
  'deepseek-v4-flash-0731': {
    verdict: 'no-vision',
    note: '日期快照能力冻结在 07-31：不支持图片输入。主模型 deepseek-v4-flash 自 2026-09 起已支持图片。来源：api-docs.deepseek.com'
  },
  'deepseek-v4-flash-vision-exp': {
    verdict: 'vision',
    note: 'DeepSeek 官方视觉模型，支持图片输入（URL/base64）。来源：api-docs.deepseek.com/zh-cn/news/news260821'
  },
  'deepseek-v4-pro': {
    verdict: 'no-vision',
    note: 'DeepSeek V4 Pro 官方能力清单未包含图片输入；V4 系列首个官方视觉模型是 deepseek-v4-flash-vision-exp。来源：api-docs.deepseek.com、36kr.com/p/3949138682379651'
  },
  'deepseek-v4-pro-0813': {
    verdict: 'no-vision',
    note: 'DeepSeek V4 Pro 正式版（0813）官方能力清单未包含图片输入；看图请用 deepseek-v4-flash-vision-exp。来源：api-docs.deepseek.com'
  },

  // OpenAI
  'gpt-5.6-sol': {
    verdict: 'vision',
    note: 'GPT-5.6 Sol 支持文本+图片输入（多模态）。来源：openai.com/index/previewing-gpt-5-6-sol'
  },
  'gpt-5.6-terra': {
    verdict: 'vision',
    note: 'GPT-5.6 系列为多模态模型，支持图片输入。来源：openai.com/index/previewing-gpt-5-6-sol'
  },
  'gpt-5.6-luna': {
    verdict: 'vision',
    note: 'GPT-5.6 系列为多模态模型，支持图片输入。来源：openai.com/index/previewing-gpt-5-6-sol'
  },
  'gpt-4-vision-preview': {
    verdict: 'vision',
    note: 'OpenAI 视觉模型。来源：platform.openai.com/docs'
  },
  'gpt-4o': {
    verdict: 'vision',
    note: 'GPT-4o 原生多模态，支持图片输入。来源：platform.openai.com/docs'
  },
  'gpt-4o-mini': {
    verdict: 'vision',
    note: 'GPT-4o mini 原生多模态，支持图片输入。来源：platform.openai.com/docs'
  },

  // Anthropic（OpenAI 兼容中转常用模型 ID）
  'claude-fable-5': {
    verdict: 'vision',
    note: 'Claude Fable 5 为视觉模型，支持图片/图表/PDF 理解。来源：anthropic.com/claude/fable'
  },
  'claude-opus-4-8': {
    verdict: 'vision',
    note: 'Claude Opus 4.8 支持图片输入。来源：platform.claude.com/docs'
  },

  // 智谱 GLM
  'glm-5.3-flash': {
    verdict: 'vision',
    note: 'GLM-5.3-Flash 为 GLM-5 系列首个原生多模态模型，支持图片/视频输入。来源：docs.bigmodel.cn/cn/guide/models/vlm/glm-5.3-flash'
  },
  'glm-4.6v-flash': {
    verdict: 'vision',
    note: 'GLM-4.6V-Flash 为视觉语言模型，支持图片输入。来源：docs.bigmodel.cn'
  },
  'glm-4.6v-flash-web': {
    verdict: 'vision',
    note: 'GLM-4.6V-Flash-WEB 为视觉语言模型，支持图文混合输入。来源：docs.bigmodel.cn'
  },
  'glm-4v': {
    verdict: 'vision',
    note: 'GLM-4V 系列为视觉语言模型。来源：docs.bigmodel.cn'
  },

  // 阿里千问
  'qwen3.8-max': {
    verdict: 'vision',
    note: 'Qwen3.8-Max 为多模态旗舰，支持图片/视频输入。来源：platform.qianwenai.com、help.aliyun.com/zh/model-studio/vision'
  },
  'qwen-vl-max': {
    verdict: 'vision',
    note: 'Qwen-VL 系列为视觉语言模型。来源：help.aliyun.com/zh/model-studio/vision'
  },
  'qwen-vl-plus': {
    verdict: 'vision',
    note: 'Qwen-VL 系列为视觉语言模型。来源：help.aliyun.com/zh/model-studio/vision'
  },
  'qwen2.5-vl-72b-instruct': {
    verdict: 'vision',
    note: 'Qwen2.5-VL 为视觉语言模型。来源：help.aliyun.com/zh/model-studio/vision'
  },

  // 腾讯混元
  'hunyuan-turbo-vision': {
    verdict: 'vision',
    note: '混元新一代视觉语言旗舰大模型，支持图片输入。来源：cloud.tencent.com/product/hunyuan'
  },
  'hunyuan-vision': {
    verdict: 'vision',
    note: '混元多模态模型，支持图片输入。来源：cloud.tencent.com/product/hunyuan'
  },
  'hunyuan-turbos': {
    verdict: 'no-vision',
    note: '混元 TurboS 为文本模型。来源：cloud.tencent.com/product/hunyuan'
  },
  'hunyuan-turbo-latest': {
    verdict: 'no-vision',
    note: '混元 Turbo 最新版为文本模型；看图请用 hunyuan-turbo-vision。来源：cloud.tencent.com/product/hunyuan'
  },
  'hunyuan-large-longcontext': {
    verdict: 'no-vision',
    note: '混元 Large LongContext 为文本模型。来源：cloud.tencent.com/product/hunyuan'
  },
  'hy4-preview': {
    verdict: 'no-vision',
    note: '混元 Hy4 preview 为语言模型，无原生视觉。来源：凤凰网 Hy4 preview 报道'
  },
  'hy4-preview-x': {
    verdict: 'no-vision',
    note: '混元 Hy4 preview 系列为语言模型，无原生视觉。来源：凤凰网 Hy4 preview 报道'
  },

  // Kimi / Moonshot
  'kimi-k3': {
    verdict: 'vision',
    note: 'Kimi K3 原生支持图片理解。来源：Moonshot AI 官方开源公告'
  },
  'kimi-k2.5': {
    verdict: 'no-vision',
    note: 'Kimi K2.5 为文本模型；K3 起原生支持图片理解。来源：Moonshot AI 官方公告'
  },
  'kimi-k2.7-code': {
    verdict: 'no-vision',
    note: 'Kimi K2.7 Code 为代码文本模型。来源：Moonshot AI 官方公告'
  },

  // MiniMax
  'minimax-m2': {
    verdict: 'no-vision',
    note: 'MiniMax M2 为编程/智能体文本模型，无原生视觉；看图用 MiniMax-VL-01 或 M2.1 系列。来源：MiniMax 开发者文档'
  },
  'minimax-m2.1': {
    verdict: 'vision',
    note: 'MiniMax M2.1 系列支持图像理解。来源：MiniMax 开发者文档'
  },
  'minimax-vl-01': {
    verdict: 'vision',
    note: 'MiniMax-VL-01 为官方视觉语言模型。来源：MiniMax 开发者文档'
  },
  'abab6.5s': {
    verdict: 'no-vision',
    note: 'MiniMax abab6.5s 为纯文本模型。来源：MiniMax 开发者文档'
  },
  'abab6.5s-chat': {
    verdict: 'no-vision',
    note: 'MiniMax abab6.5s 为纯文本模型。来源：MiniMax 开发者文档'
  },
  'm2.7': {
    verdict: 'no-vision',
    note: 'MiniMax M2.7 为纯文本模型。来源：MiniMax 开发者文档'
  },
  'embo-01': {
    verdict: 'no-vision',
    note: 'MiniMax embo-01 为纯文本模型。来源：MiniMax 开发者文档'
  },

  // xAI
  'grok-4.6': {
    verdict: 'vision',
    note: 'Grok 4.6 支持 text and image input。来源：x.ai/news/grok-4-6'
  },
  'grok-4': {
    verdict: 'vision',
    note: 'Grok 4 支持图片输入。来源：x.ai'
  },
  'grok-4.1': {
    verdict: 'vision',
    note: 'Grok 4.1 支持图片输入。来源：x.ai'
  },

  // Google
  'gemini-3.7-flash': {
    verdict: 'vision',
    note: 'Gemini 3.7 Flash 原生多模态：文本/图片/视频/音频/PDF。来源：ai.google.dev/gemini-api/docs/models/gemini-3.7-flash'
  },
  'gemini-3-pro': {
    verdict: 'vision',
    note: 'Gemini 3 Pro 原生多模态，支持图片输入。来源：ai.google.dev'
  },
  'gemini-2.5-flash': {
    verdict: 'vision',
    note: 'Gemini 2.5 Flash 原生多模态。来源：ai.google.dev'
  },
  'gemini-2.5-pro': {
    verdict: 'vision',
    note: 'Gemini 2.5 Pro 原生多模态。来源：ai.google.dev'
  },

  // 小米 MiMo
  'mimo-v2.5-pro-ultraspeed': {
    verdict: 'vision',
    note: 'MiMo-V2.5 基座为原生全模态，官方提供图片理解 API。来源：mimo.xiaomi.com/mimo-v2-5、mimo.mi.com/docs'
  },
  'mimo-v2.5-pro': {
    verdict: 'no-vision',
    note: 'MiMo-V2.5-Pro 无原生视觉（GitHub XiaomiMiMo/MiMo-Code#309）。来源：github.com/XiaomiMiMo/MiMo-Code/issues/309'
  }
};

/**
 * 查询静态内置资料结论（provider 稀疏覆盖 > 模型级官方资料）。
 * 返回 { verdict, note, source: 'docs' } 或 null。
 * 探测结果与显式 provider 声明由 model-capabilities.resolveVisionCapability 合并。
 */
export function lookupVisionDoc(providerId, model) {
  const m = String(model ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!m) return null;
  const override = providerVisionDocOverride(providerId, m);
  const modelDoc = modelIdKeys(m).map(key => MODEL_DOCS[key]).find(Boolean) || null;
  if (!override && !modelDoc) return null;
  const verdict = override?.verdict ?? modelDoc?.verdict;
  if (!verdict) return null;
  return { verdict, note: override?.note ?? modelDoc?.note ?? '', source: 'docs' };
}

/**
 * 为一批提供商/模型生成 key -> 静态/声明结论 的映射（不含 config.modelVision 探测结论）。
 * 显式 provider.modelCapabilities 声明优先于内置资料；调用方再合并持久化探测结果。
 */
export function builtinVisionResults(providers = []) {
  const out = {};
  for (const p of providers || []) {
    const pid = String(p.id || '');
    for (const model of p.models || []) {
      const key = `${pid}|||${model}`;
      const declared = declaredProviderVisionVerdict(p, model);
      if (declared !== 'unknown') {
        out[key] = { providerId: pid, model: String(model), verdict: declared, note: 'Provider model capability declaration.', source: 'declared' };
        continue;
      }
      const doc = lookupVisionDoc(pid, model);
      if (doc) out[key] = { providerId: pid, model: String(model), ...doc };
    }
  }
  return out;
}
