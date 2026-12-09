# 液态玻璃壁纸的来源

`liquid-wallpaper.png` 取自 [Kyant0/AndroidLiquidGlass](https://github.com/Kyant0/AndroidLiquidGlass)
的演示应用（`app/src/commonMain/composeResources/drawable/wallpaper_light.webp`），
该仓库以 Apache License 2.0 发布。

用途：液态玻璃材质需要一个「有内容可透」的衬底 —— 参考实现的玻璃就是浮在这张壁纸上。
本仓库只在「材质 = 液态玻璃」且「背景 = 无」时把它铺在 `html` 上，并在 `body` 上压一层
半透明暗角/白纱保证控制台文字的可读性；用户显式选择纯色/渐变背景时不会启用它。

改动说明：原图（1179×2556）等比缩到宽 1000px 并转成 PNG，以匹配本仓库静态服务的
`Content-Type` 表（只列了 png/svg/css/js/html，png 同时会走内容哈希长缓存）。

# AI 娘主题素材来源与署名声明

`ai-chan/*.png` 下的角色表情与立绘缩略图整理自社区 AI 娘设定集仓库：
- [lmy414/ai-chan-sheets](https://github.com/lmy414/ai-chan-sheets)（设定板补全工作依 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans) 协议授权：署名、非商业性使用、相同方式共享）
- [shuaizenge/ai-girls](https://github.com/shuaizenge/ai-girls)（社区公开索引与来源核验仓库）

原始角色形象与设计版权归各位原作者所有，仅作个人非商业控制台界面展示用途：
- **Gemini 娘 / Claude 娘 / Kimi 娘 / Grok 娘 / Qwen 娘 / GLM 娘 / GPT 娘**：原始角色设计署名 **ZipZipPipe**（[Bilibili](https://space.bilibili.com/4168597) / [Pixiv](https://www.pixiv.net/users/18604994)）。
- **DeepSeek 娘（鲸鱼女仆 / 冬装小肥鱼）**：完整创作链署名 **上善无形**（[Bilibili](https://space.bilibili.com/4456176) 原始鲸鱼娘） → **ZipZipPipe**（二次设计，CC BY-NC-SA 4.0）。
- **MiniMax 娘（科幻导播形态）**：原作署名 **@甶丶**（Pixiv 72492206，CC BY-NC-SA 4.0）。

改动说明：各角色表情与立绘从原始设定切片按索引裁切、白底去背并等比缩至 128px–340px 轻量 PNG，供本地控制台离线高速加载。
