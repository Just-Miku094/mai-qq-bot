'use strict';

function collectLifeFeedDraft({ patch, c, val, chk, $, pickedSessionValues, intKeep, intKeepPositive }) {
  const splitKeywords = (selector) => String(val(selector, '') || '')
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 200);
  const lifeNum = (selector, fallback) => {
    const number = Number(val(selector, fallback));
    return Number.isFinite(number) ? number : fallback;
  };
  const shareGroups = pickedSessionValues('cfg-lifefeed-sharegroups-box');
  const interestGroups = pickedSessionValues('cfg-lifefeed-groups-box');
  patch.lifeFeed = {
    ...(c.lifeFeed || {}),
    enabled: chk('#cfg-lifefeed-enabled', c.lifeFeed?.enabled === true),
    sources: ['bilibili', 'plugin', 'rss'].filter((id) =>
      chk(`#cfg-lifefeed-src-${id}`, (c.lifeFeed?.sources || ['bilibili', 'plugin']).includes(id))),
    shareMode: String(val('#cfg-lifefeed-sharemode', c.lifeFeed?.shareMode || 'auto')) === 'manual' ? 'manual' : 'auto',
    ...(shareGroups ? { shareGroups } : {}),
    // 控件缺失（旧页面/部分渲染）时不能把 RSS 地址写成空数组。
    ...($('#cfg-lifefeed-rss-urls') ? { rssUrls: splitKeywords('#cfg-lifefeed-rss-urls') } : {}),
    rssPerForage: intKeepPositive(val('#cfg-lifefeed-rss-per-forage', c.lifeFeed?.rssPerForage ?? 10), c.lifeFeed?.rssPerForage, 1, 50, 10),
    forageIntervalMinutes: lifeNum('#cfg-lifefeed-interval', c.lifeFeed?.forageIntervalMinutes ?? 360),
    maxCandidates: lifeNum('#cfg-lifefeed-max-candidates', c.lifeFeed?.maxCandidates ?? 200),
    maxPerForage: lifeNum('#cfg-lifefeed-max-per-forage', c.lifeFeed?.maxPerForage ?? 30),
    maxOffersPerDay: lifeNum('#cfg-lifefeed-offers', c.lifeFeed?.maxOffersPerDay ?? 2),
    maxPicksPerDay: lifeNum('#cfg-lifefeed-picks', c.lifeFeed?.maxPicksPerDay ?? 10),
    cooldownDays: intKeep(val('#cfg-lifefeed-cooldown', c.lifeFeed?.cooldownDays ?? 7), c.lifeFeed?.cooldownDays, 1, 30, 7),
    minDurationSec: lifeNum('#cfg-lifefeed-min-duration', c.lifeFeed?.minDurationSec ?? 60),
    maxDurationSec: lifeNum('#cfg-lifefeed-max-duration', c.lifeFeed?.maxDurationSec ?? 3600),
    extraKeywords: splitKeywords('#cfg-lifefeed-extra'),
    excludeKeywords: splitKeywords('#cfg-lifefeed-exclude'),
    ...(interestGroups ? { groups: interestGroups } : {})
  };
}

export { collectLifeFeedDraft };
