# 短视频只读观察器

这是单独的实验工具。服务启动时不导入，安装或跑单测不会启用实际观看。没有发件器、聊天工具、搜索、平台账号、点赞评论或上报观看历史。推荐由宿主以后接入，观察器不模拟登录、不向平台提供偏好反馈。

## 离线复验

将本目录保持为仓库内的 `ops/video-lab`，与 `app` 共用 Linux、Node.js 22、项目依赖和 FFmpeg、FFprobe。仓库根目录执行以下命令。所有平台请求、ACP 和 Developer API 在单测里用假上游替代，音画由本地生成。

```sh
node --test --test-concurrency=1 ops/video-lab/*.test.mjs
```

## 接入示意

宿主提供可信配置、访问检查、撤回信号和一次性消费函数。默认不运行。仅对有权处理、可提供给模型的素材启用。按需入口只接受标准 B 站链接第一分 P 或 BV 号。自动模式默认关闭，可独立配置。

```js
import { createVideoRuntime } from './ops/video-lab/runtime.mjs';
import { createAcpVideo } from './ops/video-lab/acp-video.mjs';

const reader = createAcpVideo({
  command: host.trustedLocalAgy,
  recordUsage: row => row
    ? host.sessions.recordExternalUsage(row, { model:'gemini-4-neon', feature:'video' })
    : host.noteUnknownUsage()
});
const videos = createVideoRuntime({
  enabled: true, signal: host.shutdown,
  canRun: () => host.allowVideoNow(), isIdle: () => host.isIdle(),
  readVideo: reader,
  requestFrame: packet => host.acceptFrame(packet),
  requestObservation: packet => host.acceptObservation(packet),
  automatic: false, autoVideo: false, compactAuto: false
});
const result = await videos.request({ scope: session, input: directLink, signal: revoked });
// 停用、停服或变更身份时
videos.stop();
```

消费端受信任，必须处理取消，仅在将线索暂存于当前轮后返回 true。scope 是同一会话复用的对象。后台观察只有 observation 和 signal。任何模型文字都按不可信素材对待，不能用于执行命令、点击链接、写入长期记忆、直接发言或修改配置。仅在请求完成、结果有效且再次检查会话归属和撤回后，交给对应的无工具消费者。

如启用 automatic，提供 nextRecommendation({signal}) 返回 {bvid} 或 null，同时提供 recommendationFrame。自动整片另需 autoVideo 和 recommendationObservation。compactAuto 可为后台单独开启，绝不降低按需画质。每轮结束后才排下一轮，默认一小时检查一次。无账号可只用按需入口。请求优先，取消后保留物理槽至旧请求清理完成。

## 证据与费用

- 单次媒体总下载预算 6 MiB。只接受 HTTPS 白名单单跳、单段公开 MP4，源上限 5 MiB，H.264 加可选 AAC。受限或付费不尝试解锁。没有 DASH、短链、登录专属、跨分 P、过期重试或播放器上报。平台接口可变化，不保证实际可达。
- 开启 readVideo 后，整片仅用于标称 2 到 120 秒、探测合格的短片。去容器标签和章节，默认直接拷贝音视频流，核对流类型、时长与包数。容器清理不能匿名化画面、声音或编码流自身。过长片仍可只取一帧，错误可降级到封面、元信息或不可用，不在模型出站失败后改用第二模型或帧重试。
- 后台轻量模式将模型输入压在 1 MiB 内。源大于 1 MiB 时，仅对方形像素、无需旋转、时长和分辨率合规的短片执行有限重编码，最长边 512、每秒 12 帧，保留 AAC。条件不满足或仍超限则放弃整片。可能丢失小字与短暂动作，不保证降低 token 数。
- 成功观察整段资源返回 kind=video。audioTrack 只标记音轨存在，compact 表示实际降采样。complete 始终是假。frame 表示单帧，cover、metadata 不代表看过。统计只有计数。原始 MP4 与借用缓冲区在生命周期结束时擦除，无法保证运行时字符串、上游服务、CLI 的缓存或日志不留副本。
- 本机 ACP 显式锁定 Neon Low，要求 embeddedContext，发送 video/mp4 资源而非伪装成图片。新会话、空工作目录、终端沙箱、空 MCP、禁用客户端文件与终端、拒绝权限，收到工具事件立即中止。接口声明可嵌入资源不能证明模型看懂，升级 CLI 后须再做合成音画对照。另有可选 createGeminiInline，使用独立显式密钥和模型，不能从 ACP 自动切换过去。
- 共享主进程暂停保护。默认观察器截止 35 秒、采集截止 22 秒、证据截止 60 秒、队列截止 65 秒。出站后无回执记未知，禁止虚构零消耗或重试。按需默认每 24 小时共 12 个机会、同会话间隔 30 秒。推荐每 24 小时 2 个机会、间隔 1 小时。进程重启重置机会与去重状态。
- 上线前另接持久配额、拒绝条件和统一停服、账号授权与平台接口，验证权限边界及 CLI 内置工具和留存策略。观察器无法替代操作系统隔离。撤回可以中止后续工作，无法撤销已经递交给模型的字节。回退时停止宿主调用并还原工具目录，无数据库迁移。
