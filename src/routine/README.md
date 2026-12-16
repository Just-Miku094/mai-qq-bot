# 一次性提醒与小屋推进

所有入口均为同步函数，只作用于传入的可写 SQLite 副本。没有后台任务、网络请求、QQ 发送或主动闲聊。真实投递和启动条件由调用方另外控制。

| 接口 | 约定 |
| --- | --- |
| `planReminder(db,{room,person,key,text,due,now})` | 返回 `{task,state,created}`。用经验证的原会话、发送者和稳定请求键去重。相同键再次提交不会改写或复活原任务。 |
| `cancelReminder(db,{room,person,key})` | 只撤销本人在该会话中待处理的提醒。返回是否成功，权限被撤销后仍可取消。 |
| `takeDue(db,{now,quiet,limit})` | 原子领取并返回 `[{task,room,person,due,text}]`。私聊优先，群提醒只保留原群。默认 8 条，允许 0 到 50。 |
| `finishReminder(db,{task,sent})` | 只接受已领取任务与布尔回执。返回是否首次完成状态变更。 |
| `advanceHome(db,{now,weather})` | 返回 `{state,events}`。从迁入的 `cabin` 开始，后续保存至 `service_notes` 的 `routine:home`，不改迁入快照。天气仅接受调用方提供的样本。 |

用来自已验证事件的 `room`、`person` 和 `key`，不要让模型指定接收人。仅接受主人本人私聊、显式私聊白名单及显式群白名单，创建和领取时分别检查拒绝名单。提醒正文为最多 500 字的单行纯文本。参数或权限无效时抛错。

`now` 使用 Unix 毫秒，`due` 也可用上海当地的 `YYYY-MM-DD HH:mm`。静默参数 `quiet` 默认为 false，接受布尔值或上海时间窗口，例如 `{from:'23:00',to:'07:00'}`，含起点、不含终点。迟到超过 5 分钟即丢弃。小屋仍使用东京时间。

领取前写入 `taken` 并清空行内正文，事务提交后才把内容交给调用方。回执为真时标记 `sent`，为假时标记 `failed`。中断或送达未知时保留 `taken`，不自动重试。这样可以避免重复提醒，代价是领取后崩溃可能漏发。不要将返回的正文写入日志。

离线测试命令为 `node --test test/routine.test.mjs`。
