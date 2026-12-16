# 江之岛小屋

只读预览只需传入迁入的 `cabin` 和当前毫秒时间。核心没有网络、数据库、定时任务或消息发送能力。调用方决定是否保存结果，预览时不要回写原快照。

```js
import { advanceCabin, createEnoshimaWeather } from './src/life/index.mjs'

const { state, events } = advanceCabin(previous, { now, weather, seed: 'cabin' })
```

- 没有旧状态时传 `null`。传入的 `now` 为 Unix 毫秒。小屋使用东京当地时间，不改聊天或调度时区。固定 `seed` 后作息可重现，换种子会改变起居时间、活动及其时长。
- `state` 保留 `activity, energy, hunger, cleanliness, mood, at, started, ends, paused, events`，新增 `phase, daylight, weather`。四项数值限定在 0 到 100，饥饿值越低越饱。`phase` 取 morning、afternoon、evening、night。晴朗适温时可能出门，天气未知时留在屋内。缺少新鲜天气时用当地 6 点至 18 点估算白昼。
- 重复或倒退的时间不触发活动。暂停时更新时钟，平移起止时间，不消耗体力。恢复前先以暂停状态推进至恢复时刻，再清除 `paused`。调用跨度超过 24 小时只模拟最后 24 小时。
- 顶层 `events` 只包含本次变化，每条为 `{at, kind, activity}`。活动切换使用 `activity`，长时间离线只返回一条 `catchup`。状态中的 `state.events` 仍为累计条数。调用方应将状态和事件一起提交，避免重复处理。事件仅供小屋记录，不触发聊天。

## 可选天气

按需创建一次 `const getWeather = createEnoshimaWeather({fetchImpl})`，复用此实例的缓存。显式调用 `await getWeather()` 才会发起请求，未注入 `fetchImpl` 时始终离线。可选注入 `now` 时钟函数和 `timeoutMs`，默认超时 4 秒。在线结果直接传给 `advanceCabin` 的 `weather` 参数。

固定查询江之岛附近的 [Open-Meteo 当前天气](https://open-meteo.com/en/docs)，使用模型估计值。返回 `{status, at, code, temperature, wind, isDay}`，时间为毫秒，天气码为 WMO，温度为摄氏度，风速为米每秒。并发查询合并，默认间隔 30 分钟，遵守更长的 Retry-After。读取失败或样本超过 1 小时降为 `stale`，满 3 小时清空为 `unavailable`，缺失值为 null。只有 `fresh` 会影响外出。错误响应和诊断不进入状态。

无密钥端点限非商业用途，详见 [Open-Meteo 使用条款](https://open-meteo.com/en/terms)。展示天气时请就近附上 [天气数据由 Open-Meteo 提供](https://open-meteo.com/) 和 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)，说明自行换算或归纳的内容。

用 `node --test test/life.test.mjs` 运行完全离线的合成数据测试。
