# 原话凭据采集体检与合成回归

只读体检与离线研究工具。不会向应用安装补丁。实验定位器仅接受极窄的列表项，无法处理大部分真实会话。不能用来给旧卡补证、替代线上采集或开放投影。所有试验须在无网络、无令牌的隔离环境执行，使用同版本受信的应用源码及依赖。已验证 Linux、Node.js 22 和 Python 3.12。

## 仅使用合成题

保留父目录的 `offline.cjs`。从此目录运行，APP 为测试用应用副本的绝对规范路径。工作区位于 Git 仓库外，且与应用目录互不包含。

```sh
umask 077
WORK=$(mktemp -d)
python3 -IB run.py --app "$APP" --work-root "$WORK" > "$WORK/forward.json"
python3 -IB run.py --app "$APP" --work-root "$WORK" --reverse > "$WORK/reverse.json"
cmp "$WORK/forward.json" "$WORK/reverse.json"
```

两轮反转脚本次序，支持题序切换的脚本也反转题序。固定时序的事务、触发策略、输入校验和边界测试保留内部顺序。通过只代表复现了约定的机械检查。请同时检查 contextRisk。它计量人为构造的上下文反例有多少次进入记忆提示，非零表示风险。

- audit-test 以虚构数据覆盖旧回合缺失、管理版本、签名、排除区间、权限和链接拒绝。write-test 用内存响应替身测试采集、写入、撤回、重试和重启，不调用实际模型。单独加 --bench 在临时库复测性能，时间和页数不参与正逆逐字节比较。
- trigger-test 在模拟触发式配置下对照空提炼、改写、原句与未开放私聊，手动触发刷新，只刻画可观察状态，无法用它倒推某次真实模型输出。
- anchor 和 anchor-test 研究一条带列表标记的肯定偏好。仅当省略项目符号后整句逐字一致才考虑增量定位。封闭词表、会话最多 32 条、同人其他发言及上下文限制都会误伤。定位仅在内存里有效，不能授予普通或数字事实展示资格。
- probe-cases 与 probe-test 包含独立编写并提前固定的 168 个合成例，已知问题包括漏掉词表外偏好和无关邻句。probe-edge 另查角色语境、历史长度与确认时机。ack-test 用原始行和完整凭据验证一次等确认的定位实验。使用模拟时钟，不能防御两次检查之间改动后完全恢复的情形，不能跨重启。
- probe-literal 和 probe-recall 使用相同的 62 个派生对照，只记一套题。前者假定选中，后者走应用的实际检索和提示构建，模拟提炼且每会话仅一张卡。私聊开关仅在合成配置开启。该结果不能用来推断模型说了什么或线上出错频率。

```sh
HOME="$WORK" TMPDIR="$WORK" QQ_AGENT_DATA_DIR="$WORK/empty" node --no-warnings --require ../offline.cjs write-test.mjs "$APP" --bench
```

## 可选的原主机只读统计

只接收同一冻结点的可信、脱离在线库的独立副本。调用者在主机上用 SQLite 一致性备份取得 SNAP，勿直接复制未合并日志的主文件。只含 messages.sqlite 与 living-memory.sqlite。POLICY 为独立精简策略目录，包含 config.json 的 livingMemory、blocklist 和 store.blacklistKeywords 及完整 history-exclusions.json。目录均为本人所有、权限 0700，普通文件 0600，禁止软硬链接、子目录和 SQLite 旁文件。CUT、AT 为审计起始和冻结时的毫秒时间戳。仅向可信操作者显示匿名计数，请勿分享小组级细分或任何输入。

```sh
HOME="$WORK" TMPDIR="$WORK" QQ_AGENT_DATA_DIR="$WORK/empty" node --no-warnings --require ../offline.cjs audit.mjs "$APP" "$POLICY" "$SNAP" "$CUT" "$AT"
```

- current 单列状态、到期和版本。changes 的版本数只反映库中留存版本。turnUnion 是相邻版本回合引用扩大的信号，不能据此确定是自动合卡还是人工编辑。oldVersionsWithoutBindings 按最新版本序号减一累计，不能当作留存版本数。旧版本原始凭据旁表不可复原。
- recent 用当前策略回看，不推断某条消息当时是否已触发采集。引用数按卡去重后相加，另报全库独立回合数。旧回合行仅以同会话、稳定作者、时间、昵称和一致的非引用正文做唯一候选试算。缺失、冲突、跨域、撤回及现有策略限制不得作为凭据。不会把回合重建为正式写入凭据。
- legacy 的 usable 统计当前有效、单人、能重建合格来源的卡，包含来源部分可用项，usableFull 更要求整批引用回合存在且结构合格，仍不保证逐行还原。普通句按卡内去重，排除标签、问句及数字或清洗项。普通句分母在安全检查前计数，exactOrdinary 还要求字面命中和安全检查通过。连续片段仅用于定位漏失原因。managed 必须复核版本、签名、快照、原行与切片。字段匹配仅表示有来源，不表示事实无争议。数字候选和逐字含数字项不算问答级数字核验，后者须针对具体提问独立判定。
