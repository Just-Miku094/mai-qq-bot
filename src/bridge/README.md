# OneBot 本机图片交接

默认关闭。只接收已批准的本地网桥从其自有缓存中取出的图片字节。这个模块不开端口，不访问网络，不解释消息中的文件名、URL、路径或 base64。若现有网桥只能给远程地址，请保留关闭状态。

## 接线

给同一个机器人账号准备一个专用、已存在的本机私有目录。使用规范绝对路径。POSIX 下目录归运行账号所有，权限 0700，写入的文件为 0600。Windows 下由部署者限制该目录的 ACL。目录及其上级目录不得允许不可信进程写入。每个目录只安排一个生产方。已批准的生产方必须能保证字节来自签名消息的对应图片段。OneBot 消息签名本身只覆盖原始事件体。

```js
import { createMediaBridge } from './src/bridge/index.mjs'
import { imageKey } from './src/ports/index.mjs'
import { createRuntime } from './src/runtime.mjs'

const bridge = createMediaBridge({
  enabled: true, directory, db, secret, selfId, clock: Date.now,
  approveSticker: ref => localReviews.get(ref.eventDigest)
})

// 可信网桥在转发事件前逐图调用。原始请求体不能重新序列化。
const ok = await bridge.stage({
  body: rawBodyBytes, signature, key: imageKey(imageSegment), bytes: localBytes
})

// 在组合入口明确选择这一个来源，不再同时设置 readMedia。
const runtime = createRuntime({ ...runtimeOptions, mediaBridge: bridge })

// 首次运行时先清理，之后由 runtime.tick() 在维护时清理。
await bridge.prune()
```

上报仍需转发同一份原始字节。运行时核对原始请求体摘要，消息编号相同而正文不同时也拒绝读取。撤回事件在库内生效后自动调用 `bridge.recall({room, upstream})`。未提供 `db` 的同账号生产方只能写入和清理，必须自行核对用户权限。消费方需要当前运行副本的 `db`。不应在快照、只读预览或用户可访问目录上启用。

## 约束

- `stage` 返回布尔值。拒绝无效签名、错误账号、自己发出的消息、过期或无对应图片段的事件。缺图时仍可由调用方处理原事件，不从其他消息借图。
- 文件名由账号、房间、原消息号、发送者、图片键的摘要及消息时间生成。文件只保存签名事件摘要、鉴别码及图片字节。鉴别码覆盖文件名、原始事件摘要和全部图片字节。图片未加密，应按私有信息处理。
- 仅支持静态 PNG、JPEG、WebP 容器。每张最多 3 MiB，单边至多 8192 像素，总计至多 16,777,216 像素。只检查容器结构与尺寸，不解码图片，不保证下游解码器能显示。默认并发 2，可设 1 到 4。生产方最多暂存 32 张待取图，满时拒绝新图。
- `readMedia(ref,{signal})` 仅在事件处于 `received` 时返回 `{mimeType,bytes,sticker?}`。读取前后检查同一房间、发送者、原消息号和图片键，排除迁入、隐藏、撤回及无权读取的消息。失败、中断或已消费返回 null。取图后删除图片，留下零字节的去重标记。消息满两分钟后失效，清理只在显式调用 `prune`、`stage` 或 `recall` 时执行。进程停机期间文件可能留在磁盘，启动时先清理。
- 可选的 `approveSticker` 必须是受信任的同步本地审批查询。仅对群图传入 `{room,sender,upstream,key,eventDigest,sha256}`。审批记录须独立保存同一签名事件原始字节的 SHA-256 摘要 `eventDigest` 和图片的 SHA-256 摘要 `sha256`，另含 `{shareable:true,reaction:true,description,tags}`。没有审批时只可看图。不能用入参自动生成授权，也不能把聊天声明、图片描述或模型意见当作审核。收藏仍受引擎的次数、权限与内容规则约束。

运行 `node --test test/bridge.test.mjs` 使用全合成数据验证。最后一例演示未审批的图片不会累计，两个不同消息的授权图片能触发收藏，撤回后收藏字节被清除。测试无模型或 QQ 请求。
