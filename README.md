# 星尘 · Stardust

从空仓库编写的中文对话机器人。运行时使用 Node.js 标准库、内置 SQLite 和浏览器原生界面。这个分支采用独立的根提交，迁移工具只读数据格式，应用无需旧项目、旧插件或旧数据库就能运行。

当前发布阶段为**只读预览与迁移演练**。默认入口只展示经过字段核验的汇总。真实消息投递、模型调用、语音合成、天气查询和定时任务均未启用。

## 先看界面

准备带有 `node:sqlite` 和 FTS5 的 Node.js 22.19+ 或 24。项目没有 npm 依赖，下载源码后可直接运行。

```sh
npm test
npm run demo
npm start
```

打开 [本机只读预览](http://127.0.0.1:3202/)。可浏览总览、会话统计、记忆与关系、表达与语音、江之岛小屋、迁移核对和只读说明。用 `Ctrl / ⌘ + K` 找页面。图表可以选时间范围，海景可切换时段，界面跟随系统的减弱动效设置。

单文件离线版用 `npm run pack` 生成，默认位置为 `state/demo/stardust.html`。生成器只写新文件。已有文件时请提供另一个输出路径，例如 `node tools/pack.mjs state/demo/overview.json state/demo/second.html`。浏览器内容安全策略禁止离线页面发出网络请求。

示例数据全部虚构。请勿把自己的真实快照、截图、配置或未脱敏日志提交到仓库。

## 代码导览

| 部分 | 设计 |
| --- | --- |
| [事件处理](src/engine.mjs) | 验签后的事件先落库，按会话排队，限制并行度和积压。相邻短消息可合并。每次异步返回都复查撤回、权限和暂停状态。 |
| [对话与记忆](src/dialogue/README.md) | 区分正文、引用和转述。按房间和发言者选择记忆。显式更正、撤回和忘记联动检索。旧图标记、作者解释和已点评内容分别管理。 |
| [表达控制](src/limits.mjs) | 默认文字。邀请、玩笑和普通接话分别判断。日语语音保留中文原意以便失败回退或应邀翻译。按滚动时窗、会话冷却和服务暂停约束调用。 |
| [图片与表情](src/library.mjs) | 只接受可信本地字节。图片缓存绑定房间、作者、消息和摘要。群里明确可分享的反应图需重复出现，另有相似度、隐私和收藏预算检查。 |
| [接口适配](src/ports/README.md) | 仅使用显式注入的 QQ 协议、官方模型接口和 Fish Audio。没有个人客户端会话、自动换号、验证重试或额度探测。 |
| [日常与提醒](src/routine/README.md) | 聊天和提醒按上海时间。江之岛小屋独立使用东京时间。[天气](src/life/README.md)可选，缺失时按离线状态推进。提醒只接受显式请求，主动联系只给出本地判断。 |
| [用量](src/usage.mjs) | 只计本服务实际发起的请求和随响应返回的用量。无法取得的供应商余额保持未知。 |
| [只读控制台](preview/) | 独立进程只加载四个界面文件、匿名汇总与本机预览凭据。没有指令接口、原文检索或外发入口。 |

## 一次性迁移与核对

仅在可信数据所在的主机执行。在源目录和小屋目录之外准备新路径，设置仅当前用户可读的权限。SQLite 文件使用只读连接和在线备份。各库和 JSON 文件按序读取，活跃系统上得到的是演练快照。正式接管前还需在旧端停止写入后做最终迁移。

```sh
node tools/migrate.mjs /path/to/old-data /path/to/new-snapshot /path/to/old-life
node tools/verify.mjs /path/to/new-snapshot
node tools/rehearse.mjs /path/to/new-snapshot
```

没有小屋数据时第三个参数可传 `-`。如需用旧记录核对保留期以外的来源，可以在最后列出可信 SQLite 文件。程序只从 `turns` 表读取 `id`、`scope_key`、`created_at`、`session_id`，不从这些文件恢复正文。来源时段被排除、归属不清、会话冲突或编号缺失的记忆留待复核。已归档条目保持归档。

- [转换器](tools/legacy.mjs)读取聊天、身份、关系、长期记忆、印象索引、事件和语音预算七个库，另读必要的角色、规则、历史排除和目录数据。拒绝原位迁移。缺少必需输入会中止。
- 校验以转换后的字段为准，逐表比对条数与 SHA-256，并检查 SQLite、外键、历史排除、撤回、待发队列和重建的检索投影。完整文件摘要覆盖表结构和触发器。收据用于发现意外改动，不提供外部签名或来源认证。
- 正式印象文件优先，旧索引只比对。旧操作和发送状态仅存归档摘要，旧端的待发送任务、插件、账号登录状态、服务凭据和附件链接不会变成新的可执行工作。表情目录与可用图片分开，缺少真实字节时无法发送。
- 迁移目录中的 `stardust.sqlite` 为敏感数据。仅 `overview.json` 通过闭合字段检查后可交给预览。演练只处理内部结构，临时工作库无 QQ 绑定，结束后移除。它不能证明真实模型语气、语音质量或投递可靠性。

[部署与交接](HANDOVER.md)记录了预览部署、核对步骤和后续切换条件。协议细节参考 [OneBot v11 HTTP 上报](https://github.com/botuniverse/onebot-11/blob/master/communication/http-post.md)、[Gemini 结构化输出](https://ai.google.dev/gemini-api/docs/structured-output)、[Fish Audio TTS](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech)。
