// 会话详情里的“最近决策记录”：读取 /api/chats/decisions 的历史，而不是只看内存里的最后一条。
import { api } from '../core/api.js';
import { esc } from '../core/dom.js';
import { fmtTime } from '../core/format.js';
import { state } from '../core/state.js';

function decisionOutcomeLabel({ outcome, waterfall }) {
  if (waterfall?.expression?.paused === true) return '按要求暂停';
  if (outcome === 'skipped') return '未回复';
  if (outcome === 'replied') return '已回复';
  if (outcome === 'interaction') return '已互动';
  if (outcome === 'noreply') return '运行了但未发言';
  return outcome || '已处理';
}

function expressionDetails(entry) {
  if (!entry || entry.paused) return '';
  const voiceLabels = {
    discussion: '转述或讨论语音，本轮用文字',
    balance: '近期发过语音，先聊几轮文字', writing: '本轮适合打字', limited: '语音额度受限或合成中，暂用文字',
    text: '按对方偏好暂停语音', cooldown: '语音冷却中', off: '语音不可用',
    available: '语音可用', native: '仅 QQ 语音可用', hint: '已给语音提示'
  };
  const labels = Object.hasOwn(voiceLabels, entry.voice) ? [voiceLabels[entry.voice]] : [];
  if (entry.voiceSent) labels.push('已发语音');
  if (entry.followIncomplete) labels.push('附言未完整确认');
  if (entry.textFallback) labels.push(entry.fallbackPartial ? '改发文字仅部分成功' : '合成失败后已改发文字');
  if (entry.stickers) {
    if ([1, 2].includes(entry.candidates)) labels.push(`推荐表情 ${entry.candidates} 张`);
    else labels.push('无本轮专门推荐');
    if (entry.stickerSent) labels.push(entry.matched ? '已发推荐表情' : '已发其他表情');
  }
  return labels.length ? '<span>' + labels.join(' · ') + '</span>' : '';
}

function expressionSummary(items) {
  const rows = items.map(item => item.waterfall?.expression).filter(entry => entry && !entry.paused);
  if (!rows.length) return '';
  const recommended = rows.filter(row => row.candidates > 0);
  const adopted = recommended.filter(row => row.matched && row.stickerSent).length;
  const sent = rows.filter(row => row.voiceSent).length;
  const hints = rows.filter(row => row.voice === 'hint').length;
  const fallback = rows.filter(row => row.textFallback).length;
  return `<div class="chat-decision decision-summary"><strong>最近 ${items.length} 轮中有 ${rows.length} 轮记录了表达方式</strong>
    <span>语音提示 ${hints} 轮 · 发出语音 ${sent} 轮 · 改发文字 ${fallback} 轮</span>
    <span>推荐表情 ${recommended.length} 轮 · 采用推荐 ${adopted} 轮</span></div>`;
}

function renderDecisionTrace(w) {
  if (!w || !Array.isArray(w.spans)) return '';
  const phases = { debounce: '合并等待', decision: '唤醒判定', model: '模型请求', tool: '工具调用', text: '文字发送', voice: '语音工具', image: '图片发送' };
  const labels = { base: '基础概率', focus: '专注度', multiplier: '心流倍率', fatigue: '疲劳扣分', flow: '心流概率',
    signal: '信号倍率', quota: '额度倍率', hook: '话题加分', drought: '沉默补偿', quiet: '静默时段倍率', probability: '最终概率' };
  const weights = Object.entries(labels).filter(([key]) => Number.isFinite(w.weights?.[key]))
    .map(([key, label]) => label + ' ' + w.weights[key]).join(' · ');
  const caches = [['pool', 'ACP 温驻'], ['session', '会话复用']].filter(([key]) => w[key]?.[1] > 0)
    .map(([key, title]) => title + ' ' + Number(w[key][0]) + '/' + Number(w[key][1]) + ' 命中').join(' · ');
  const total = Math.max(0.01, Number(w.total) || 0);
  const bars = w.spans.slice(0, 48).map((row) => {
    const x = Math.min(100, Math.max(0, 100 * row.offset / total));
    const width = Math.min(100 - x, Math.max(0.5, 100 * row.ms / total));
    return '<div class="decision-span' + (row.failed ? ' failed' : '') + '"><span>' + esc(phases[row.phase] || '其他')
      + (row.failed ? ' 失败' : '') + '</span><svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">'
      + '<rect x="' + x + '" width="' + width + '" height="8" rx="1"></rect></svg>'
      + '<span>' + esc(row.ms) + ' ms</span></div>';
  }).join('');
  return '<details class="decision-trace"><summary>决策瀑布图 · ' + esc(w.total) + ' ms</summary>'
    + (weights ? '<p>心流与活力参考值 · ' + weights + '</p>' : '')
    + (caches ? '<p>' + caches + '</p>' : '') + bars
    + (w.dropped ? '<small>另有 ' + esc(w.dropped) + ' 段未展开</small>' : '')
    + '<small>本轮 ' + esc(w.id) + ' · 发送耗时截至工具返回，空白为其他处理时间</small></details>';
}

function itemHtml(decision) {
  const hits = [];
  if (decision.hits?.atMe) hits.push('@我');
  if (decision.hits?.pokeMe) hits.push('拍一拍');
  if (decision.hits?.replyToMe) hits.push('引用我');
  if (decision.hits?.keyword) hits.push('关键词');
  if (decision.hits?.probability) hits.push('概率');
  const burst = decision.burst?.burstGroups ? ` · 合并 ${esc(decision.burst.burstMessages)} 条连发` : '';
  return `<div class="chat-decision"><strong>${esc(fmtTime(decision.at))} · ${esc(decisionOutcomeLabel(decision))}</strong>
    <span>${esc(decision.reason || '未触发')} · 档位 ${esc(decision.tier ?? '-')} · 基础概率 ${esc(decision.percent ?? 0)}% · 待处理 ${esc(decision.pendingCount ?? 0)} 条${hits.length ? ` · 命中 ${esc(hits.join('/'))}` : ''}${burst}</span>${expressionDetails(decision.waterfall?.expression)}${renderDecisionTrace(decision.waterfall)}</div>`;
}

async function loadChatDecisionHistory(key) {
  const host = document.querySelector('#chat-decision-history');
  if (!host || !key) return;
  try {
    const data = await api(`/api/chats/decisions?chatKey=${encodeURIComponent(key)}&limit=10`);
    if (state.currentChatKey !== key) return;
    const items = Array.isArray(data.decisions) ? data.decisions : [];
    const body = host.querySelector('[data-chat-decisions]');
    if (body) body.innerHTML = items.length ? expressionSummary(items) + items.map(itemHtml).join('') : '<div class="hint">暂无决策记录</div>';
  } catch (error) {
    if (state.currentChatKey !== key) return;
    const body = host.querySelector('[data-chat-decisions]');
    if (body) body.innerHTML = `<div class="hint">读取最近决策失败：${esc(error.message)}</div>`;
  }
}

export { decisionOutcomeLabel, loadChatDecisionHistory };

// <details> 的 toggle 不冒泡，用捕获阶段监听；展开时补一次最新历史。
document.addEventListener('toggle', (event) => {
  const details = event.target;
  if (details?.id !== 'chat-decision-history' || !details.open) return;
  void loadChatDecisionHistory(state.currentChatKey);
}, true);
