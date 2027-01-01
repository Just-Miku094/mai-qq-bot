// ───────────────────────────────── 帮助 ─────────────────────────────────

const HELP = {
  'snowluma-version': `用法: node src/ops.js snowluma-version [--root-dir 目录]
看协议端（SnowLuma）当前镜像与版本、项目基线版本、是否落后。
读数来自 <root-dir>/snowluma/.env 与 docker inspect（不需要停服务）。`,
  'snowluma-update': `用法: node src/ops.js snowluma-update [--to 镜像] [--dry-run]
把协议端镜像更新到项目基线（或 --to 指定的镜像）：备份 .env/compose → 改 SNOWLUMA_IMAGE
→ docker compose pull → up -d → 等就绪。拉取失败只还原 .env；起不来会自动回滚到旧镜像。
数据卷不动，所以 QQ 登录态保留。--dry-run 只打印计划。`,
  'health-check': `用法: node src/ops.js health-check [--confirm | --databases-only | --media-dry-run]

一次性健康巡检并输出 JSON（退出码 0=健康 / 1=有失败项）。检查：控制台 /healthz、
OneBot get_status、协议端版本、Docker 套接字可读写性、
入站处理水位（到期未处理/重试耗尽的入站消息；observe / 暂停 /
预算降级自动跳过）、磁盘余量、自动更新状态、部署中断标记、七库完整性。
结果落到 data/health.json。

  --media-dry-run  只读预演媒体临时目录清理，输出匿名统计，不创建目录、不删除、不通知。
  --databases-only  仅执行数据库只读快检并刷新匿名摘要。缺失或空白的可选库单独列出，不计为通过。该模式不使用网络且不发送通知。
  --confirm  允许在"连续 3 次失败"或"恢复"时给 admin.ownerUin 发 QQ 私聊
             （不加只巡检、不发通知；状态仍会记录）。qq-agent-health.timer 用 --confirm。

  环境变量: QQ_AGENT_DATA_DIR / QQ_AGENT_ONEBOT_HTTP_PORT`,

  effects: `用法: node src/ops.js effects list [--state unknown] [--limit 30] [--data DIR]
       node src/ops.js effects resolve <id> --sent|--failed --confirm [--data DIR]

出站副作用账本（docs/EFFECT-LEDGER.md）的人工核对入口：
  list     列出最近记录（默认 unknown），带 id/动作/会话/时间/错误摘要；
  resolve  把一条 unknown 改判为 sent 或 failed（写入 resolvedBy=manual），
           必须显式 --confirm。只改账本，不会补发/撤回任何消息。

账本在 data/messages.sqlite 的 effects 表；服务运行时可安全读写（WAL）。
只读子命令 list 不写业务数据；resolve 是受控写入。`,

  doctor: `用法: node src/ops.js doctor [--out 文件] [--no-health]

生成排障用的诊断包：巡检结果 + 脱敏配置 + 存储占用（含会话留档/压缩归档）+
插件清单 + 异常台账 + 出站副作用账本状态 + 最近 3 小时日志（先 journalctl --user，
再系统 journal，取不到则 data/logs 最新文件）。
配置走 sanitizeConfigSecrets + redactSecretFields，MCP env/args 与插件设置的敏感键整段掩码；
日志走 redactText（常见 Key/Token/查询串/Cookie 形态）。第三方插件自己打印的内容无法保证。

  --out <文件>   输出路径（默认 ./qq-agent-diagnose-<时间戳>.tar.gz；
                 tar 不可用时退化为同名 .d 目录）
  --no-health    跳过巡检（不探测控制台/协议端/磁盘，包更小也更快）

只读：不改配置、不重启服务、不写 data/health.json。
退出码：0=健康且已生成 / 1=有失败项或包没生成。`,

  plugins: `用法: node src/ops.js plugins <子命令> [--data=目录]

  list                              列出已装插件（版本/能力/来源）与已授权清单
  install <文件.tar.gz>             从**本地文件**装一个插件（别人发你的包、或你自己打的包）
  uninstall <id> [--purge-data]     卸载插件；授权/凭据/开关总会清理，--purge-data 连数据与设置一起删

本地文件安装不需要你提供 sha256 —— 装完会打印算出来的值供核对；来源记录里写"本地文件：<文件名>"。
卸载会移走代码目录（留一份 .removed-* 便于巡检），必须加 --confirm；--dry-run 只预览。
装上不等于授权：要让它跑，还得在控制台点启用（或写进 plugins.enabledIds）。`,
  audit: `用法: node src/ops.js audit [--app=目录] [--data=目录] [--dir=部署根目录]

服务 + 代码 + 数据体检（只读，不会改配置或重启服务）：
  systemd user 服务与定时器、启动补丁链、src/ 和 ui/ 的 .js/.mjs 语法、src/ 的未定义调用扫描、
  关键补丁标记、config.json 关键项（密钥只报有/无）、sqlite 完整性、
  控制台/OneBot 运行态、最近日志、主机资源与定时器。

环境变量: QQ_AGENT_DIR / QQ_AGENT_APP_DIR / QQ_AGENT_DATA_DIR / QQ_AGENT_NODE /
          QQ_AGENT_SERVICE / QQ_AGENT_UPDATE_TIMER / QQ_AGENT_GUARD_TIMER /
          QQ_AGENT_OVERRIDE_CONF / QQ_AGENT_CONSOLE_PORT / QQ_AGENT_ONEBOT_HTTP_PORT /
          QQ_AGENT_CONSOLE_TOKEN / QQ_AGENT_ONEBOT_TOKEN / QQ_AGENT_USER`,

  'audit-host': `用法: node src/ops.js audit-host [--dir=部署根目录] [--data=数据目录]

主机只读体检：失败单元、内存/磁盘/journald、docker 容器与重启次数、监听端口、
SSH 配置、防火墙、定时任务、可升级包、TLS 证书到期、备份现状。

环境变量: QQ_AGENT_DIR / QQ_AGENT_DATA_DIR / QQ_AGENT_USER

外部命令（systemctl/free/df/journalctl/docker/ss/...）缺失时对应段落打印跳过。`,

  'audit-prune': `用法: node src/ops.js audit-prune --confirm [--keep-months=N] [--data=目录]
       node src/ops.js audit-prune --dry-run

删除 data/audit-log/ 下超过保留月数的 audit-YYYYMM.jsonl（控制台写操作的审计留痕，改进方案 #5）。
按自然月切文件，默认保留 6 个月；qq-agent-audit-prune.timer 每月 1 日 04:20 自动跑。

--confirm       实际删除（必需；没有它会打印提醒后退出 1）
--dry-run       只列出将删除的文件
--keep-months=N 保留月数（默认 6）

环境变量: QQ_AGENT_DATA_DIR`,

  backup: `用法: node src/ops.js backup --confirm [--keep=N] [--data=目录] [--backup-dir=目录]
       [--service=服务名] [--include-stack-creds] [--no-encrypt] [--key-file=文件]
       node src/ops.js backup --dry-run
       node src/ops.js backup --drill [--from=备份文件] [--key-file=文件]

停服务几秒 -> tar.gz 打包数据目录 -> 起服务 -> 加密 -> 只留最近 N 份。
任何失败路径都会把服务拉起来；tar 或加密失败时本次备份作废。
默认 AES-256-GCM 加密；密钥来自 QQ_AGENT_BACKUP_KEY 或
~/.config/qq-agent/backup.key（首次备份自动生成，务必与备份分开保管）。

--confirm     实际执行（必需；没有它会打印提醒后退出 1）
--dry-run     只打印将要做什么
--keep=N      保留份数（默认 QQ_AGENT_KEEP=4）
--service     要停/启的 systemd 用户服务名（自定义部署时必须与 deploy.sh --service 一致）
--include-stack-creds  把 .env / .deployment.json / deployment-access.txt 放进归档顶层
              stack-credentials/（默认不含；恢复时不会自动写回，需人工取用）
--no-encrypt  不加密（仅在明确知道备份不会离开主机时使用）
--key-file    指定密钥文件
--drill       在私有临时目录检查最近一份归档的结构、配置、SQLite 完整性及业务表，
              不碰生产数据；定时演练要求密钥在文件里（unit 不带环境变量）。

环境变量: QQ_AGENT_DATA_DIR / QQ_AGENT_BACKUP_DIR / QQ_AGENT_SERVICE /
          QQ_AGENT_KEEP / QQ_AGENT_BACKUP_KEY / QQ_AGENT_BACKUP_KEY_FILE`,

  restore: `用法: node src/ops.js restore --from <备份文件> [--data=目录] [--service=服务名] [--dry-run]
       [--confirm] [--key-file=文件] [--no-encrypt]

私有目录解密及完整检查 -> 同盘预备 -> 复核 -> 停服 -> 旧数据留档 -> 切换与启动检查。
服务起不来时自动回滚到恢复前的数据（留在 data.pre-restore-*）。

--from        备份文件（.tar.gz.enc 或 .tar.gz）
--data        目标数据目录（默认沿用配置）
--service     要停/启的 systemd 用户服务名（自定义部署时必须与 deploy.sh --service 一致）
--dry-run     在私有临时目录完整检查，不写目标目录、不停服（优先于 --confirm）
--confirm     实际执行（必需）
--key-file    指定密钥文件
--no-encrypt  归档未加密时使用`,

  prune: `用法: node src/ops.js prune --days=N [--data=目录] [--dry-run] [--confirm]

只删除 state='acked' 且早于 N 天的消息；pending / leased / failed / held 永远不删。
--days 省略时读 config.json 的 store.retentionDays（0 = 不删）。
--dry-run 预览条数；--confirm 实际执行。`,

  scan: `用法: node src/ops.js scan [目录] [--ignore=名1,名2] [--no-ignore] [--log=文件] [--strict]

扫描"调用了但本文件既没定义也没 import"的函数名（把注释/字符串/正则/模板串抹白后匹配）。
默认只报告、不阻断，退出码恒为 0（挂在服务启动链上时不能拦住服务）。
递归扫描指定目录的 .js 和 .mjs，默认仅 src/。发布门禁另扫 scripts/。

--strict     有可疑调用、无目标文件、读取不全或跳过链接时以退出码 1 结束（CI 把关用）
--ignore=a,b 忽略名单（默认内置项目已知误报表；传空 --ignore= 可关闭默认值）
--no-ignore  不使用任何忽略名单
--log=文件    有可疑调用时追加记录（对应原启动自检；服务启动时可用它挂 ExecStartPost）

环境变量: QQ_AGENT_LOG（仅文档用途，--log 未指定时不写日志）`,

  'watch-send': `用法: node src/ops.js watch-send [--minutes=N] [--interval=秒] [--data=目录]

盯 outbox 表的 rowid 水位线：基线之后新增的行若为 failed 就报 SEND_FAIL；
若出现新的未定义函数事故也报 SEND_FAIL；成功通过工具层发消息报 SEND_OK。
默认每 30 秒查一次，默认最多盯 240 分钟。

退出码: 0 = 工具层成功发出消息；1 = 发送失败 / 又出现未定义函数；2 = 超时。

环境变量: QQ_AGENT_DATA_DIR`,

  'watch-login': `用法: node src/ops.js watch-login [--timeout=N] [--interval=秒]

每 15 秒轮询一次协议端 HTTP 端口，直到 QQ 登录成功（响应里含 online），
然后打印 get_status / get_login_info / 控制台状态 / 最近日志。
--timeout=N 是最长等待分钟数（默认 25）。

退出码: 0 = 已登录；1 = 超时或缺少令牌。

环境变量: QQ_AGENT_ONEBOT_TOKEN（必填，或 config.json 里的 OneBot 令牌）、
          QQ_AGENT_ONEBOT_HTTP_PORT / QQ_AGENT_CONSOLE_PORT / QQ_AGENT_CONSOLE_TOKEN /
          QQ_AGENT_SERVICE / QQ_AGENT_DATA_DIR`,

  guard: `用法: node src/ops.js guard --dry-run [--threshold=N]
       node src/ops.js guard --confirm [--threshold=N] [--log=文件]

进程看门狗（仅 Linux）：某用户进程数超过阈值时，清理失控的 bash/grep/tr/sh/sleep
进程树并记录现场。默认阈值 800。

--threshold=N 进程数阈值（默认 QQ_AGENT_PROC_LIMIT=800）
--dry-run     只列出将清理的进程，不杀、不写日志
--confirm     真实清理（必需）

环境变量: QQ_AGENT_GUARD_USER / QQ_AGENT_PROC_LIMIT / QQ_AGENT_GUARD_LOG`,

  'face-names': `用法: node src/ops.js face-names [--print] [--data=目录] [--container=容器名]
       node src/ops.js face-names --catalog=sys-face.json [--qq-config=face_config.json]

合并 SnowLuma 目录 / QQ 客户端配置 / 手工补充表（data/face-names-extra.json），
导出 data/face-names.json（onebot.js 的表情名补丁读取它，改完需重启服务）。

--print / --dry-run  只打印结果 JSON，不写文件
--catalog=文件       跳过 docker cp，直接用本地 sys-face-catalog.json

环境变量: QQ_AGENT_DATA_DIR / QQ_AGENT_SNOWLUMA_CONTAINER`,

  deploy: `用法: node src/ops.js deploy --confirm [--dir=源码目录] [--root-dir=部署根目录]
       node src/ops.js deploy --dry-run

非交互部署：调用源码目录里的 deploy-all.sh -y，凭据只从环境变量传入。

--dir=目录        已 clone 的源码目录（默认 QQ_AGENT_SRC_DIR 或 ~/qq-agent-src）
--root-dir=目录   部署根目录（默认 QQ_AGENT_DIR；QQ_AGENT_ROOT_DIR 已废弃、不生效）
--confirm         实际执行（必需）
--dry-run         只打印将执行的命令

环境变量: QQ_AGENT_MODEL_API_KEY 或 QQ_AGENT_MODEL_KEY_FILE（必填其一）、
          QQ_AGENT_MODEL_BASE_URL / QQ_AGENT_MODEL（必填）、
          SNOWLUMA_IMAGE /
          QQ_AGENT_ONEBOT_HTTP_PORT / QQ_AGENT_ONEBOT_WS_PORT`,

  console: `用法: node src/ops.js console [--open] [--print] [--timeout=秒]

用系统 ssh 建立到服务器的隧道（控制台 / SnowLuma WebUI / QQ 远程桌面三个端口），
等控制台就绪后提示访问地址；--open 会同时用默认浏览器打开控制台。
需要本机已配置到服务器的 SSH 免密登录（密钥）。

--print       只打印 ssh 命令与访问地址，不连接
--open        就绪后自动打开浏览器
--timeout=秒  等待控制台就绪的秒数（默认 45）

环境变量: SSHHOST（或 QQ_AGENT_SSH=user@host）、SSHUSER（默认 ubuntu）、SSHPORT（22）、
          QQ_AGENT_CONSOLE_PORT（3210）/ QQ_AGENT_WEBUI_PORT（5099）/ QQ_AGENT_VNC_PORT（6081）、
          QQ_AGENT_CONSOLE_TOKEN（可选，带上则免登录）`,

  'install-timers': `用法: node src/ops.js install-timers --print
       node src/ops.js install-timers --confirm

安装 systemd user 定时器：
  qq-agent-backup.timer（每周日 04:10 备份，Persistent=true）
  qq-agent-backup-drill.timer（每月 1 日 05:10 验证备份可解密/可恢复）
  process-guard.timer（每 10 分钟进程看门狗）
  qq-agent-health.timer（每 5 分钟健康巡检）
  qq-agent-audit-prune.timer（每月 1 日 04:20 清理审计日志）

--print    只打印单元内容，不写盘
--confirm  写入并执行 systemctl --user daemon-reload / enable --now

环境变量: QQ_AGENT_SYSTEMD_DIR（默认 ~/.config/systemd/user）及所有路径变量`
};

export {
  HELP
};
