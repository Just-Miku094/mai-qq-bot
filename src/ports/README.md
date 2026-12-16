# 外部接口

模块只使用 Node.js 标准库。导入不会打开监听端口、读取环境变量或发起请求。只读预览无需凭据，不应为它注入网络实现。运行 `node --test test/ports.test.mjs` 可离线验证接口，测试不会连接外部账号。

## 收取 OneBot v11 事件

通过 [OneBot HTTP POST](https://github.com/botuniverse/onebot-11/blob/master/communication/http-post.md) 接收上报。上层先按 `MAX_WEBHOOK_BYTES`（1 MiB）限制实际读取字节数，然后向 `decodeWebhook(bytes, signature, secret, { selfId, now, maxAgeMs })` 传入原始字节、`X-Signature`、上报密钥、绑定账号和可选时钟。上报密钥与发送令牌应独立保管。

- `verifyWebhook` 按协议对完整原始正文验证 HMAC-SHA1。使用单独的 `normalizeEvent` 前须先确认验签成功。无效、未绑定、超前 5 秒或超过默认 120 秒窗口的事件返回 `null`。时间戳上报单位为秒，模块输出和窗口设置使用毫秒。
- 支持[消息段](https://github.com/botuniverse/onebot-11/blob/master/message/segment.md)数组和 [CQ 字符串](https://github.com/botuniverse/onebot-11/blob/master/message/string.md)。保留自身被提及的标记，引用只保留 `replyTo`。应通过同会话的上游消息号确认引用对象。匿名或无法安全解释的消息、没有指向本账号的戳一戳会被忽略。
- [撤回](https://github.com/botuniverse/onebot-11/blob/master/event/notice.md)使用 `kind=recall`，`upstream` 为目标消息号。外层应用要在匹配的会话和作者范围内处理撤回。事件 `key` 供外层去重。没有消息号的戳一戳以发送人及秒级时间为标识，同人同秒的重复戳合并。
- `imageKey(segment)` 对非闪照的 `file`、`file_id`、`md5` 中第一个非空字段取 SHA-256。仅有 URL 时该函数返回空串，事件以消息及位置生成备用键。键只标识引用，不证明实际图像内容相同。
- 单独开启本地审核时，网关在验签后用 `normalizeFriend` 校验申请类型、目标账号、申请人、时间及操作标识。只将去重摘要、申请人和时间交给本地表。申请人只保存带本库密钥的摘要，不保留备注、操作标识或可执行请求。

## 显式客户端

`createPorts(config, { fetchImpl, resolveImage, resolveSticker, now })` 接受标准 Fetch 实现。未提供时所有网络操作返回 `denied`。可选 `now` 是返回毫秒的时钟函数或测试时间。应用从仓库外单独提供配置，密钥不得写进源代码、导出文件或前端。

| 配置字段 | 约束 |
| --- | --- |
| `onebot.baseUrl`、`onebot.token` | 本机 HTTP 服务使用显式端口，地址限定为 IPv4 或 IPv6 回环字面量。按 [OneBot 鉴权文档](https://github.com/botuniverse/onebot-11/blob/master/communication/authorization.md)在请求头携带登录令牌 |
| `gemini.key`、`gemini.model` | 独立 Gemini API 密钥与可用的 `gemini-*` 模型标识。使用 [generateContent](https://aistudio.google.com/api-reference/generate-content/generate-content)，不会读取桌面客户端凭据、尝试其他模型或查询额度 |
| `fish.key`、`fish.referenceId`、`fish.model` | [Fish Audio TTS](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech) 的独立密钥、已授权声音标识、明确选定的 `s3-pro-free` 或 `s3-pro`。缺失或未知型号会直接拒绝 |

`images(event)` 调用受信任的本地资源库 `resolveImage({ room, sender, key, upstream })`，每条至多四个不同引用。资源库返回 `{ mimeType, bytes }`，无授权或无素材时返回空值。只能根据已认证的房间、作者、消息号和摘要键匹配已授权图像。禁止直接使用消息段中的文件名、URL 或路径打开资源。未提供解析器时返回空数组。

`generate({ system, input, images })` 可选地附带上述图片，每张不超过 3 MiB，支持 JPEG、PNG、WebP。请求指定 JSON 响应，返回 `{ text, japanese, sticker, observation? }`，图像观察仅在有图片时可返回。空输出、越权内容、角色规则、隐私与可见性的最终判断由对话层负责。接口不执行模型的工具调用。

`speak(japanese)` 仅接受包含假名且在字符范围内的短句，返回不超过 4 MiB 的 MP3 字节。字符检查不能代替日语语义核验。语音意愿、冷却和共享额度须在调用前由上层处理。

`send({ room, text, audio, sticker })` 每次只接受一类内容，按 [OneBot API](https://github.com/botuniverse/onebot-11/blob/master/api/public.md) 分段发送。文字保持字面量，`audio` 为 MP3 字节，`sticker` 为受信资源库的短标识。标识限字母、数字、下划线和连字符，以字母或数字开头，不超过 128 字符。`resolveSticker(token)` 返回与图片相同的结构，也可使用 GIF。只做基础媒体格式检查，不做解码或转码。正式切换前需另行确认桥接端支持 MP3 的 Base64 语音段和图片段，历史资源标识不能直接当作可发送的图片。

## 失败处理

错误只包含固定的 `service`、`code` 与 `retryAt`，不会拼入响应正文、凭据或验证链接。未获知等待时限时 `retryAt` 为 0。组件不会自动重试、发探活、改请求目标或跟随重定向。

- `verification`、`denied` 应停止调用并由账号管理者确认。
- `limited` 应遵守服务端给出的更长等待时间，配合本地限流规则。
- `timeout`、`unavailable`、`invalid` 表示调用超时、服务错误或数据不可用。
- `ambiguous` 表示无法确认送达。超时、网关错误、异步受理或没有明确消息号的发送都要留待核查，不能自动重发。只有同步明确成功时才返回 `{ id }`。
