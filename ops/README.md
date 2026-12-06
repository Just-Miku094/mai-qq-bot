# Mai-QQ-Bot 运维与插件中枢（`ops/`）

本目录收录 Mai-QQ-Bot 的自研离线插件源码、外围守护脚本、离线目录索引与 Linux 用户态 `systemd` 服务模板，支持完全脱离外部更新源独立自托管运行。

## 目录结构

- `plugins-src/`：自研插件源码（共享微内核 `_sdk/sdk.mjs`、`diary` 私密日记插件、`hot-trends` 热点聚合插件及 `*.test.mjs`）。
- `sidecars/`：外围定时与守护脚本（`verified-backup.py` 压缩热备与 SQLite 恢复演练、`meme-wiki-sync.py` 梗库增量同步、`profile-like-back.py` 夜间静默互赞）。
- `catalog/`：纯本地离线插件/技能目录索引（`plugins-index.json`、`skills-index.json`）。
- `systemd-units/`：Linux 用户态 `systemd` 服务与定时器模板（部署时请将路径替换为你的实际安装目录）。

## 插件校验与单测

```bash
node ../app/scripts/plugin-validate.mjs ./plugins-src/diary
node --test ./plugins-src/*/*.test.mjs
```
