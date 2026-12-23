# 占位与隐私规则

文档、示例、测试与源码默认值统一使用占位符或合成数据。公开仓库不得包含真实隐私内容、真实 Prompt 或真实凭据。

## 禁止出现在公开树中的内容

- 真实平台账号、群组标识、昵称、消息 ID、聊天摘要、提醒与备注；
- 真实 API Key、Token、Cookie、账号凭据、密钥文件与配置备份；
- 本机路径、用户名、机器名、内部仓库或内部证据链接；
- 真实人设、真实系统 Prompt、私人语料、角色卡、提示词模板原文；
- 日志、运行数据、验证证据、个人环境配置；
- 第三方协议端二进制、安装包、下载/部署/补丁脚本及其配置。

## 占位符约定

| 类别 | 占位写法示例 |
|---|---|
| 身份 / 会话 / 消息 | `<OWNER_ID>`、`<CHAT_ID>`、`<USER_NICKNAME>`、`<MESSAGE_ID>` |
| 聊天内容 | `<CHAT_EXCERPT>`、`<MODEL_REPLY>` |
| 凭据 | `<API_KEY>`、`<ACCESS_TOKEN>`、`<WEBUI_PASSWORD>` |
| 路径 | `<LOCAL_PATH>`、`<DATA_DIR>` |
| Prompt / 人设 | `<PERSONA_PROMPT>`、`<SYSTEM_PROMPT>`、`<ROLE_CARD>`、`<CORPUS_TEXT>` |
| 其他 | `<PERSONA_NAME>`、`<PROJECT_NAME>` |

## 示例

```text
PERSONA_NAME=<PERSONA_NAME>
PERSONA_PROMPT=<PERSONA_PROMPT>
SYSTEM_PROMPT=<SYSTEM_PROMPT>
```

```json
{
  "chatKey": "local:<OWNER_ID>",
  "sender": "<USER_NICKNAME>",
  "text": "<CHAT_EXCERPT>"
}
```

身份 / 记忆 / 演化示例：

```json
{
  "platform": "<PLATFORM>",
  "platformUid": "<PLATFORM_UID>",
  "personId": "<PERSON_ID>",
  "materialId": "<MATERIAL_ID>",
  "insightId": "<INSIGHT_ID>",
  "personaVersion": "<PERSONA_VERSION>"
}
```

通用占位 Prompt 生成器见 `src/bot/prompt/placeholders.js`（`PLACEHOLDER_TOKENS` / `placeholderPromptLayers()` / `renderPlaceholderPrompt()`），只输出占位符，不包含真实 Prompt 文案。

## 源码与测试要求

- 不在源码默认值、注释示例、测试夹具中写入真实 Prompt 或真实身份；
- 测试需要上下文时使用合成 fixture 与占位值；
- 导出前执行静态扫描：隐私模式、凭据模式、内部路径与真实 Prompt 标记；
- 新增模块必须通过占位与隐私检查才能进入公开仓库。

详细结构规则见 [Prompt 分层契约](design/prompt-layers.md)。
