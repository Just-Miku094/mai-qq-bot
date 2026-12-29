'use strict';

function collectStickerDraft({
  patch, c, val, chk, $, normalizeStickerCollectMax, normalizeStickerMax, intKeepPositive
}) {
  // 收藏总闸（2026-10-02 用户反馈"乱收藏"）：界面是**一个开关** = collectEnabled 与
  // autoCollect 一起开/一起关（自动收与主动收都归它管，两个名字太像、分开摆会造成误解）。
  // 两个键在配置里仍独立，手改可以只关"自动扫图"那条；手改出的混合状态在界面上显示为"关"，
  // 保存时按"一起关"落盘（控件缺失的旧页面按已保存值回退，不会误抹）。
  const stickerCollectOn = chk('#cfg-sticker-collect',
    c.sticker?.collectEnabled !== false && c.sticker?.autoCollect !== false);
  patch.sticker = {
    ...c.sticker,
    enabled: chk('#cfg-sticker', c.sticker?.enabled !== false),
    collectEnabled: stickerCollectOn,
    autoCollect: stickerCollectOn,
    // 输入框口径与"每小时最多转写"一致：清空保持原值、0/负数回默认、超出按 1~60 收口
    maxCollectPerHour: normalizeStickerCollectMax(
      val('#cfg-sticker-collect-max', '').trim() || c.sticker?.maxCollectPerHour
    ),
    maxCollectPerHourPerChat: intKeepPositive(
      val('#cfg-sticker-collect-max-perchat', c.sticker?.maxCollectPerHourPerChat ?? 3),
      c.sticker?.maxCollectPerHourPerChat, 1, 60, 3
    ),
    // 判定标准（v0.8.4 的配置面补上界面）：空白存成空串 = 内置默认。空串是合法值，
    // 不能套上面"清空保持原值"的口径；控件缺失的旧页面按已保存值回退。
    collectCriteria: (() => {
      const el = $('#cfg-sticker-collect-criteria');
      if (!el) return String(c.sticker?.collectCriteria || '');
      return String(el.value ?? '').trim();
    })(),
    // 先取界面实时值（没这个控件时才退回已保存配置），再钳到 0~3
    encourage: Math.min(3, Math.max(0, Number(
      $('#cfg-sticker-encourage') ? $('#cfg-sticker-encourage').value : (c.sticker?.encourage ?? 1)
    ) || 0)),
    // 输入框：清空保持原值、0/负数回默认、超出按 1~60 收口（与"每小时最多转写"同一口径）
    promptMaxStickers: normalizeStickerMax(
      val('#cfg-sticker-max', '').trim() || c.sticker?.promptMaxStickers
    )
  };
}

export { collectStickerDraft };
