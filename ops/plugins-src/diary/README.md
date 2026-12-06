# diary v2.0.0（私密日记本与虚拟小窝联动）

- 基于统一 `_sdk/sdk.mjs`（超时自动回收、NDJSON 缓冲保护、可独立单元测试）。
- 100% 兼容现有 `data/plugin-data/diary/storage.json` 存储结构（`days` / `d:YYYY-MM-DD` / `dorm_wish`）。
- 工具：`diary_write`、`diary_recent`（新增 `tag` 分类筛选）、`dorm_shift`（严格按需静默联动）。
