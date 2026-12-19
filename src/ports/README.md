# 外部接口

模块只使用 Node.js 标准库。导入不会打开监听端口、读取环境变量或发起请求。只读预览无需凭据，不应为它注入网络实现。运行 `node --test test/ports.test.mjs` 可离线验证接口，测试不会连接外部账号。

## 收取 OneBot v11 事件

通过 [OneBot HTTP POST](https://github.com/botuniverse/onebot-11/blob/master/communication/http-post.md) 接收上报。上层先按 `MAX_WEBHOOK_BYTES`（1 MiB）限制实际读取字节数，然后向 `decodeWebhook(bytes, signature, secret, { selfId, now, maxAgeMs })` 传入原始字节、`X-Signature`、上报密钥、绑定账号和可选时钟。上报密钥与发送令牌应独立保管。

- `verifyWebhook` 按协议对完整原始正文验证 HMAC-SHA1。使用单独的 `normalizeEvent` 前须先确认验签成功。无效、未绑定、超前 5 秒或超过默认 120 秒窗口的事件返回 `null`。时间戳上报单位为秒，模块输出和窗口设置使用毫秒。
- 支持[消息段](https://github.com/botuniverse/onebot-11/blob/master/message/segment.md)数组和 [CQ 字符串](https://github.com/botuniverse/onebot-11/blob/master/message/string.md)。保留自身被提及的标记，引用只保留 `replyTo`。应通过同会话的上游消息号确认引用对象。匿名或无法安全解释的消息、没有指向本账号的戳一戳会被忽略。
- [撤回](https://github.com/botuniverse/onebot-11/blob/master/event/notice.md)使用 `kind=recall`，`upstream` 为目标消息号。外层应用要在匹配的会话和作者范围内处理撤回。事件 `key` 供外层去重。没有消息号的戳一戳以发送人及秒级时间为标识，同人同秒的重复戳合并。
- `imageKey(segment)` 对非闪照的 `file`、`file_id`、`md5` 中第一个非空字段取 SHA-256。仅有 URL 时该函数返回空串，事件以消息及位置生成备用键。键只标识引用，不证明实际图像内容相同。
- 单独开启本地审核时，网关在确认入口后用 `normalizeFriend` 校验申请类型、目标账号、申请人、时间及操作标识。只将去重摘要、申请人和时间交给本地表。申请人只保存带本库密钥的摘要，不保留备注、操作标识或可执行请求。

## 正向 WebSocket

适用于同一台可信主机上提供 [OneBot v11 正向事件流](https://github.com/botuniverse/onebot-11/blob/master/communication/ws.md) 和 HTTP API 的协议端。需要管理员确保两个本机端口属于正确的协议服务，并且只运行一个机器人。仅绑定到回环接口，拒绝远程主机、查询参数、路径跳转和 HTTP 重定向。按[协议鉴权](https://github.com/botuniverse/onebot-11/blob/master/communication/authorization.md)在请求头传令牌。两个端口分别提供凭据，令牌不要写入地址、日志或浏览器。

- 向 `createRuntime` 传入 `eventSocket: {url, token}`，保留 `services.onebot: {baseUrl, token}` 作为 HTTP 操作端。URL 只接受带显式端口的 `ws://127.0.0.1` 或 `ws://[::1]`，路径仅限根路径或 `/event`。WebSocket 只接收事件及处理控制帧，业务请求走 HTTP。创建实例不建立连接。明确获准接入后用 `await runtime.connect()` 连接，再检查 `runtime.connection().state`。
- 每次连接前只读核对登录账号及[运行状态](https://github.com/botuniverse/onebot-11/blob/master/api/public.md#get_status-获取运行状态)。升级握手后等待本账号的[连接或心跳事件](https://github.com/botuniverse/onebot-11/blob/master/event/meta.md)。每条事件复核账号及时间。无账户确认时拒绝消息，账号冲突、存储故障或协议错误停止本次接入。身份验证和限流暂停由同一服务数据库保存。状态接口只返回阶段、原因代号、重连次数和最近心跳时间。
- `ready` 表示入口可工作，其他业务权限仍独立生效。报告离线或状态异常时进入 `degraded`，允许的历史和撤回继续写入。暂停回复、偏好和记忆指令、好友申请和提醒调度。撤回已入库消息时核对会话、原作者及消息号。接收流没有 HTTP 逐条签名，当前只处理文字、消息段和摘要，禁止同时传入 `secret`、`mediaBridge` 或 `readMedia`。不读取消息中的图片地址。
- 某些协议端在长时间未收到数据后会报告 `online=true, good=false`。身份已确认、启动空闲或同一条连接此前健康时，允许已获准的新私聊、群内点名或对机器人发言的直接回复触发一次本机只读复核。登录失败、明确离线、历史补录、普通群聊或识别出的操作指令都不触发。复核不查询模型服务，也不连接第二个接收端。
- 候选必须晚于异常心跳，文字最多 500 个 UTF-16 单元，到达时不超过三秒。默认只接受纯文字。开启看图后允许私聊或群内点名携带一至四份不同的图片、表情或视频，可不带正文。检查原始消息段，拒绝转发、引用附图、闪照、混入其他媒体和未知段。每个会话最多等一条，至多八个会话共享一次检查。两秒内须重新确认账号相同、在线且状态明确为好。十秒内不重复检查，没有后台轮询。复核不延长心跳超时。记入缺口后使用新的连接信号，重新核对权限和撤回，排队超过消息时间五秒的候选不开始读取或拟稿。
- 复核时出现新的心跳、断开连接或关机都会取消本次等待。没有通过复核时保留历史，后续恢复不补发。验证挑战、拒绝或限流会停止连接并保留对应暂停。账号变更要求人工核实。仅通过消息触发检查无法直接取得发送权限。
- [帧解析](ws-frames.mjs)按 [RFC 6455](https://www.rfc-editor.org/rfc/rfc6455#section-5) 限制单条 JSON 为 1 MiB 和 1024 个分片，支持分段 UTF-8 和交错控制帧。拒绝压缩扩展、二进制及带掩码的服务端帧。超时或普通掉线先作废原连接的工作，再按 1、2、4、8、16 秒间隔尝试重连。连接持续一分钟后重新计算次数。收不到回应时可进入 `blocked`，关闭前不会无限重试。
- 未发出的旧回复在重连后保持取消，已发出但未确认的投递保留待核对状态。[断线历史核对](../../HANDOVER.md#断线历史核对)可检查缺口，允许在本机审批一批普通群聊文本作为上下文。不会自动取历史或重放。关闭时等待 `await runtime.close()`，禁止同时连接原服务和新服务。

运行 `node --test test/websocket.test.mjs test/runtime.test.mjs test/ports.test.mjs` 使用虚构回环服务验证连接、鉴权、会话中断、重连去重和收发边界。它不会连接真实账号、调用供应商或验证真实投递。

## 新图复核

正向连接由部署者显式开启 `receivePictures`。只对进入回复流程、仍然可见、30 秒内的本轮附件使用本机 `get_msg` 复核。比对账号、时间、会话、消息号、发送者、点名与引用、正文、附件类型和顺序。仅允许复核结果中匹配会话类型的固定 QQ 下载地址。拒绝跳转，不发送凭据或来源头。传入模型的单张图片不超过 3 MiB，检查文件类型、尺寸和内容摘要。详见[解码、资源上限与部署](../../deploy/media.md)。

连接正常时最多处理前四份。部分附件验证失败，保留可见项及其原序号。全部失败时仅可使用文字和已知线索。空闲后的第一条候选必须全部通过，普通单图在消息时间五秒内完成验证，视频、表情和多图最多 25 秒。验证失败只记历史，后续不补发。此流程不采集表情，也不读取历史附件。

同一连接内，同一人刚发的附件可在[限定窗口](../../deploy/media.md#先发附件再提问)内接续一次。两条消息都须通过权限和可见性检查，原件仍须执行 `get_msg`。正常连接允许附带 QQ 系统表情。启用 `enableFaces` 时通过回环接口 `fetch_sys_faces` 读取短名称，不加载外部文件。名称仅作语气提示和控制台搜索用，无法识别时显示通用表情标记。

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
