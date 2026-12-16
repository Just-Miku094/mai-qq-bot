# 社交审核与联系趋势

本模块只在调用方提供的 Stardust SQLite 连接内记录状态。导入模块不会建表。显式调用 `installSocial(db)` 才创建四张 STRICT 扩展表，不更改核心库的 `user_version`、好友字段、待办或发送队列。写操作可独立提交，也可加入调用方已有的事务。

## 管理台最小接线

以下例子只用虚构数据。真实使用时，`actor` 必须由已认证的管理端从当前会话构建，禁止直接信任客户端提交的角色和人员字段。若从聊天接入，`viewer` 同样取自已核验的当前发言人。

```js
import {open,setProperty} from '../storage.mjs';
import {installSocial,receiveFriend,createDraft,socialOverview,reviewSocial} from './index.mjs';

const db=open(':memory:',{create:true});
const now=Date.UTC(2026,3,12,9);
setProperty(db,'policy',{owner:'101'});
installSocial(db);
receiveFriend(db,{sender:'103',key:'fixture-once',at:now,now});
createDraft(db,{title:'午后',text:'今天换了浅蓝的窗帘。',now});
const {friends,drafts}=socialOverview(db,{now});
const actor={role:'owner',person:'101'};
const {id,revision}=friends[0];
const result=reviewSocial(db,{id,revision,op:'approve',actor,now});
reviewSocial(db,{id,revision:result.revision,op:'undo',actor,now});
db.close();
```

- `socialOverview(db,{now,limit})` 返回 `friends`、`drafts` 和 `totals`。默认各显示最多 64 条，待查和待审优先。每项都带不透明的 `id`、`revision`、`at` 和 `state`。申请只显示匿名代号，动态只显示经过检查的标题及新撰写的正文。不会从旧档案导入可执行操作。
- 申请按事件和申请人去重。申请人和上游事件键只存本库加密摘要，不保留账号、申请备注或平台授权参数。七天到期，重复回调不续期。已过期项目由读取时钟直接计算，无需定时任务。黑名单、私聊拒绝名单、时间排除在接收、展示、批准和占用前复核。
- `createDraft` 接收新撰写的标题和正文，分别最多 48 和 300 个字符。可提供幂等键 `key`。同正文沿用已有状态。检查会拦截常见联系方式、凭据、明显的历史原文和已知姓名。启发式检查无法保证识别所有改写和隐私，草稿必须经人工检查。
- `approve` 或 `ignore` 只处理待审项。处于 `idle` 时，`undo` 把决定恢复为 `pending` 或 `draft`。所有操作验证当前绑定者、版本和时钟。冲突抛出固定错误，管理台应重新读取。批准不会加好友、授权私聊或发布动态。
- `socialHistory(db,{id,revision,actor,now})` 返回操作类型、角色、时间和状态变化，不含申请原话和正文。

## 送达演练

以下接口只记录本地人工演练，均无网络能力。演练使用项目当前的 `id` 和 `revision`、绑定者 `actor` 和毫秒时钟 `now`。外部效果没有可执行适配器。

1. 批准后调用 `reserveSocial`，还须明确提供 `confirmed:true`，状态变为 `reserved`。此后禁止撤销或再次占用。
2. `settleSocial` 只识别明确回执 `outcome:'confirmed'` 或 `'failed'`，其他结果一律进入 `held`。重启演练可显式调用 `recoverSocial(db,{now})` 把未决占用标为待查。
3. `resolveSocial` 仅在人工查证后接受明确回执和 `confirmed:true`。终态不会自动重试。待查时，同一人的新申请键和同一正文的新草稿键也不能绕过去重。

## 关系与身份

`relationshipFor(db,{room,person,viewer,now})` 只对当前本人计算本房间最近七天（含今天）及此前七天的发言量、活跃天数和变化方向。日期采用上海时区，忽略被撤回、隐藏、排除和未来的记录。样本少于三条时方向为 `unknown`。只有明确获准的本人私聊可显示该私聊的安全称呼，群聊、全局开放私聊及其他用户无法获取私有称呼。

`relationshipOverview(db,{actor,now,limit})` 向已认证的绑定者返回匿名趋势，同一人在不同房间使用不同代号。数值只反映互动频次，不推断好感或关系亲密度。

执行 `node --test test/social.test.mjs` 即可运行内存结构与权限测试，不调用模型或实际消息平台。
