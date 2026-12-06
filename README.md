<div align="center">

<img src="docs/assets/banner.svg" alt="Mai-QQ-Bot Banner" width="100%">

<br/>

[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.19-339933?style=flat-square&logo=nodedotjs&logoColor=white)](package.json)
[![Protocol](https://img.shields.io/badge/OneBot-v11%20%2F%20NapCatQQ-0ea5e9?style=flat-square)](https://github.com/botuniverse/onebot-11)
[![Agent Bridge](https://img.shields.io/badge/Bridge-ACP%20v1%20%2B%20MCP-8b5cf6?style=flat-square)](https://agentclientprotocol.com/)
[![Platform](https://img.shields.io/badge/Platform-Linux%20systemd-f59e0b?style=flat-square&logo=linux&logoColor=white)](#快速部署linux--systemd)
[![Modules](https://img.shields.io/badge/Monorepo-app%20%2B%20life--sim%20%2B%20ops-fb7185?style=flat-square)](#仓库结构)

**融合式 Linux QQ AI Agent 一体化仓库**  
将核心聊天引擎（`app/`）、2D/3D 虚拟宿舍模拟（`life-sim/`）与自治运维插件中枢（`ops/`）整合成一套高拟人、低 Token 消耗、可长期自托管运行的个人 QQ 智能体方案。

</div>

---

## ✨ 项目简介

**Mai-QQ-Bot** 是在开源项目 [`qq-agent-plus`](https://github.com/sakurawwwxh/qq-agent-plus) 的坚固工程底座之上，深度融合借鉴 [`MaiBot`](https://github.com/MaiM-with-u/MaiBot) 的核心拟人交互理念（ACP/MCP 双通道、MaiSaka 心流、表达与黑话学习、人物事实核验），并整合自研 2D/3D 虚拟宿舍（`life-sim`）与全套自托管插件/备份守护（`ops`）打造的一体化 Monorepo 项目。

> 🔒 **隐私与数据边界**：所有运行期配置、聊天数据库、记忆文件、视觉参考图与 OAuth 凭据均严格存放在仓库外的独立数据目录（`QQ_AGENT_DATA_DIR`），绝不进入 Git 版本库。

---

## 🗺️ 系统架构

```mermaid
flowchart LR
    QQ["QQ 客户端 / 群聊与私聊"] <--> NapCat["NapCatQQ (OneBot v11)"]
    NapCat <--> Core["Mai-QQ-Bot Core (app/)"]

    subgraph CoreModules["核心引擎与 MaiBot 融合模块"]
        Core --> Gateway["双协议通道<br/>OpenAI HTTP / ACP v1 + 临时 MCP"]
        Core --> Heartflow["MaiSaka 心流与注意力漂移<br/>动态调节群聊发言节奏"]
        Core --> Learners["表达学习 + 群黑话挖掘<br/>人物事实核验"]
        Core --> Memory["三层长期记忆<br/>人设规则 · FTS5 人物记忆 · Living Memory + 视觉参考图"]
        Core --> Compact["ACP Token 瘦身<br/>连发防抖合并 + 提示词/工具描述压缩"]
    end

    Core <--> Console["Web 控制台 (:3210)<br/>人设 · 记忆 · MaiBot 面板 · 审计日志"]
    Core <--> LifeSim["2D/3D 虚拟小窝 (life-sim/)<br/>Three.js + Kenney 资产 · 作息联动"]
    Ops["自治运维中枢 (ops/)<br/>Diary/Hot-Trends 插件 · 热备演练 · 梗库同步 · 定时互赞"] -. 扩展与守护 .-> Core
    Ops -. 状态同步 .-> LifeSim
```

---

## 🧩 三大核心模块一览

| 模块 | 目录 | 核心能力与融合亮点 |
|---|---|---|
| **核心引擎** | [`app/`](app/) | OneBot v11 分条拟人发言、表情包/识图/联网检索、**ACP v1 + 临时 MCP 沙箱桥接**（严格工具白名单 + 工具捕获自动取消二次推理）、**ACP Token 瘦身**（连发防抖合并 + 工具/内置段压缩）、**MaiSaka 心流**、**群黑话与表达学习**、**人物事实核验**、**视觉记忆看图/发图工具**（`view_memory_image` / `send_memory_image`）、Web 控制台 MaiBot 专属管理面板与全套风控/SSRF/脱敏加固 |
| **虚拟小窝** | [`life-sim/`](life-sim/) | 独立轻量级 **2D/3D 虚拟宿舍交互服务**（原生 ESM + Three.js + Kenney CC0 家具模型），支持流式静态资源、损坏状态自愈与低内存运行，可与 Bot 生活流及日记插件联动 |
| **运维中枢** | [`ops/`](ops/) | 离线自治插件源码（微内核 `_sdk`、`diary` 私密日记、`hot-trends` 热点聚合）、外围 Python 守护脚本（`verified-backup.py` 压缩热备+SQLite 临时恢复演练、`meme-wiki-sync.py` 梗库增量同步、`profile-like-back.py` 夜间静默互赞）、离线索引目录与用户态 `systemd` 服务单元模板 |

---

## 📁 仓库结构

```text
mai-qq-bot/
├── docs/assets/banner.svg      # 仓库顶部横幅
├── package.json                # Monorepo 顶层元信息与快捷脚本
├── LICENSE                     # MIT License（保留上游与融合版权声明）
├── .gitignore                  # 严格隔离 data/、backups/、.env、数据库与运行产物
├── app/                        # 核心 QQ Agent 主程序（含 src/maibot/ 融合模块与全套单测）
│   ├── src/maibot/             # ACP 客户端/MCP 桥接、心流、学习器、事实核验、Token 瘦身
│   ├── src/memory/             # 全局人物记忆（FTS5）与 Living Memory
│   ├── src/tools/              # 视觉记忆参考图、联网搜索、贴纸、提醒与小游戏工具
│   ├── src/console/ & ui/      # 本地 Web 控制台（含 MaiBot ACP 与实验功能面板）
│   └── test/                   # 单元测试与回归测试套件
├── life-sim/                   # 2D/3D 虚拟宿舍模拟服务与 Three.js 场景资产
└── ops/                        # 自研插件源码、守护脚本、离线目录与 systemd 模板
    ├── plugins-src/            # _sdk、diary、hot-trends
    ├── sidecars/               # verified-backup.py、meme-wiki-sync.py、profile-like-back.py
    ├── catalog/                # 离线插件/技能索引
    └── systemd-units/          # Linux 用户态 systemd 服务与定时器模板
```

---

## 🚀 快速部署（Linux / systemd）

### 1. 环境准备
- **Node.js** `>= 22.19.0`（支持原生 `node:sqlite`）
- **Python 3.10+**（可选，用于 `ops/sidecars/` 备份与辅助任务）
- 一个运行中的 **OneBot v11** 协议端（推荐 [NapCatQQ](https://github.com/NapNeko/NapCatQQ)）

### 2. 安装依赖并启动核心服务
```bash
git clone https://github.com/Just-Miku094/mai-qq-bot.git
cd mai-qq-bot

# 安装核心主程序依赖
cd app && npm ci

# 指定仓库外的独立数据目录启动（首次启动自动初始化配置）
export QQ_AGENT_DATA_DIR=/path/to/your-bot-data
npm start
```
启动后，通过本机或 SSH 端口转发访问 `http://127.0.0.1:3210` 打开 Web 控制台完成人设卡、OneBot 连接与 LLM（HTTP 或 ACP 通道）配置。

### 3. 启动 2D/3D 虚拟宿舍（可选）
```bash
node life-sim/server.mjs
```

### 4. 运行测试
```bash
npm run test:core
npm run test:ops
npm run test:life-sim
```

> 💡 生产环境长期托管可直接参考 `ops/systemd-units/` 中的服务与定时器模板，按需替换实际部署路径后放入 `~/.config/systemd/user/` 并通过 `systemctl --user enable --now` 托管。

---

## 🙏 参考项目与致谢（Credits & References）

本项目的架构与功能融合建立在以下优秀开源项目与标准协议之上，特此诚挚致谢：

| 项目 / 协议 | 协议 / 性质 | 在本项目中的角色 |
|---|---|---|
| **[sakurawwwxh/qq-agent-plus](https://github.com/sakurawwwxh/qq-agent-plus)** | MIT License (© 2026 Kondius) | **核心主程序（`app/`）的上游代码基座**，提供 OneBot v11 接入、分条发言、贴纸管理、记忆检索、安全抓取与控制台框架 |
| **[MaiM-with-u/MaiBot](https://github.com/MaiM-with-u/MaiBot)** | 开源社区项目 | **拟人交互与 Agent 融合架构的核心参考来源**，启发并指导了本项目独立实现的 ACP+MCP 通道、MaiSaka 心流与注意力漂移、表达/黑话学习器及人物事实核验机制 |
| **[NapNeko/NapCatQQ](https://github.com/NapNeko/NapCatQQ)** & **[OneBot v11](https://github.com/botuniverse/onebot-11)** | 协议端 & 开放标准 | QQ 事件收发、媒体消息、表情与空间互动底层协议支持 |
| **[Agent Client Protocol (ACP)](https://agentclientprotocol.com/)** & **[MCP](https://modelcontextprotocol.io/)** | 开放协议 | 驱动原生 Agent 会话连接、本地临时 MCP 工具桥接与严格权限白名单闸门 |
| **[Three.js](https://threejs.org/)** & **[Kenney Assets](https://kenney.nl/) & [KayKit](https://kaylousberg.com/game-assets)** | MIT / CC0 | 驱动 `life-sim/` 3D 虚拟宿舍渲染与低多边形房间家具模型资产 |

---

## 📄 开源协议

本项目沿用上游 **[MIT License](LICENSE)** 协议开源；若基于本项目进行二次开发或分发，请一并保留上游 `qq-agent-plus`（Kondius）与本仓库的版权声明及参考致谢。
