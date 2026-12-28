// 收发范围、类型与禁言控件。
import { esc } from '../core/dom.js';

function renderAllowSection(c) {
  return `
    <h3 id="settings-allow">聊天白名单</h3>
    <div class="hint u-mb-10">白名单为空时机器人不会在任何群聊/私聊内运行。</div>
    <div class="field"><label>从 QQ 账号直接勾选</label>
      <div class="u-row">
        <button class="btn btn-small" id="pick-groups-btn">选择群</button>
        <button class="btn btn-small" id="pick-friends-btn">选择好友</button>
        <span id="pick-result" class="muted u-self-center"></span>
      </div></div>
    <div class="field-row">
      <div class="field"><label>允许的群号（逗号分隔）</label><input type="text" id="cfg-allowgroups" value="${esc((c.allow.groups || []).join(','))}" /></div>
      <div class="field"><label>允许的 QQ（逗号分隔）</label><input type="text" id="cfg-allowprivate" value="${esc((c.allow.private || []).join(','))}" /></div>
    </div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-allowallwhenempty" ${c.allowAllWhenEmpty === true ? 'checked' : ''} />
      <label for="cfg-allowallwhenempty">白名单留空时允许所有会话</label></div>
    <div class="settings-divider"></div>
    <h3>屏蔽名单（deny，优先于白名单）</h3>
    <div class="field-row">
      <div class="field"><label>屏蔽的群号（逗号分隔）</label><input type="text" id="cfg-denygroups" value="${esc((c.deny?.groups || []).join(','))}" placeholder="留空 = 不屏蔽整个群" /></div>
      <div class="field"><label>屏蔽的 QQ（逗号分隔）</label><input type="text" id="cfg-denyprivate" value="${esc((c.deny?.private || []).join(','))}" placeholder="留空 = 不屏蔽私聊用户" /></div>
    </div>
    <div class="hint">命中这里的群/QQ 即使在白名单里也不会运行、不会收发消息。<b>deny 优先于 allow</b>；只想屏蔽群内个别人，请用「聊天设置 → 屏蔽名单」。</div>`;
}

// 消息类型：按类型决定机器人读不读这类内容。关掉只是不让内容进提示词/不进模型 ——
// 消息本身照常进聊天记录，存档、检索、金句墙都不受影响（2026-10-15 issue #34）。
function renderMessageTypesSection(c) {
  const mt = c.messageTypes || {};
  const visionOn = c.api?.vision !== false;
  return `
    <h3 id="settings-message-types">消息类型</h3>
    <div class="hint u-mb-8">按类型决定机器人<b>读不读</b>这类内容。关掉不影响消息进聊天记录，
      只是不让它进提示词、不进模型 —— 省的是 token 与上下文窗口。
      （合并转发那条要注意：<b>展开后的文本就是存档里的那一行</b>，关掉后存档与控制台里留的是占位符，
      等内容被按需读取时才补上。）</div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-expand-forward" ${mt.expandForward !== false ? 'checked' : ''} />
      <label for="cfg-expand-forward">自动展开合并转发 / 聊天记录卡片</label></div>
    <div class="hint settings-indent">关掉后正文只留一行占位符，模型需要时自己调 read_forward 展开；
      <b>被 @ 的那条仍会自动展开</b>。一条 20 条的记录展开后是几千字符，还会跟着进存档和之后每一轮的上下文。</div>
    <div class="checkbox-row u-mt-8"><input type="checkbox" id="cfg-mt-images" ${mt.images !== false ? 'checked' : ''} />
      <label for="cfg-mt-images">查看消息里的图片与表情包</label></div>
    <div class="hint settings-indent">关掉后看图工具（get_message_images）从工具表摘掉，提示词改成"看不到图片内容"；
      消息本身照常存档。<b>视频画面也依赖这个工具</b>，关掉后视频只保留声音。
      表情包的<b>自动收藏</b>由「聊天设置 → 表情包」里的收藏开关单独控制，不受这里影响。</div>
    <div class="checkbox-row u-mt-8"><input type="checkbox" id="cfg-mt-stickers" ${mt.stickers !== false ? 'checked' : ''} />
      <label for="cfg-mt-stickers">查看表情库里没备注的图</label></div>
    <div class="hint settings-indent">只影响"看"：按备注名发送表情（send_sticker）不受影响；
      关掉后 get_sticker_image 从工具表摘掉，模型只能按备注名挑选。</div>
    <div class="hint u-mt-8">以上两项叠加在「模型 API」页的「图片输入」开关之上 —— 当前<b>${visionOn ? '开' : '关'}</b>
      （关掉时看图工具会一律摘掉，这里的两项不起作用）。</div>
    <div class="checkbox-row u-mt-8"><input type="checkbox" id="cfg-video-frames" ${mt.videoFrames !== false ? 'checked' : ''} />
      <label for="cfg-video-frames">查看视频画面（抽 4 帧拼 2×2）</label></div>
    <div class="hint settings-indent">关掉后视频只剩声音（get_message_audio 转写），
      省一次抽帧和一次视觉调用；提示词会同步改成"你只能拿到声音"。</div>
    <div class="field u-mt-8"><label for="cfg-mt-enrich-timeout">入站富化等待上限（毫秒）</label>
      <input type="number" id="cfg-mt-enrich-timeout" min="200" max="15000" step="100" value="${esc(Number(mt.enrichTimeoutMs) > 0 ? Number(mt.enrichTimeoutMs) : 5000)}" />
      <div class="hint">解析引用、@昵称、合并转发等后台处理的总预算，默认 5000。弱网/慢下载时调大，但会延后该会话后续消息的放行。</div></div>`;
}

function renderMuteSection(c) {
  const m = c.mute || {};
  return `
    <h3 id="settings-mute">主动禁言</h3>
    <div class="hint u-mb-10">这是机器人自己的脾气，不是管理员命令通道：只有它觉得自己被本轮群友冒犯时才可能动手。
      默认关闭；开启后也建议先保持「试运行」，观察判断是否准确。目标必须在本轮触发消息里、只能是普通群成员，
      群主/管理员/主人和机器人都不能动；单次时长、同一人冷却、每群每日次数都在工具层硬夹。</div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-mute-enabled" ${m.enabled === true ? 'checked' : ''} />
      <label for="cfg-mute-enabled">启用主动禁言（默认关）</label></div>
    <div class="checkbox-row"><input type="checkbox" id="cfg-mute-dryrun" ${m.dryRun !== false ? 'checked' : ''} />
      <label for="cfg-mute-dryrun">试运行：只记录「本来会禁言谁」，不真正调用协议端</label></div>
    <div class="field-row">
      <div class="field"><label for="cfg-mute-max">单次最长（分钟）</label>
        <input type="number" id="cfg-mute-max" min="1" max="1440" value="${esc(Number(m.maxMinutes) > 0 ? Number(m.maxMinutes) : 60)}" /></div>
      <div class="field"><label for="cfg-mute-cooldown">同一人冷却（分钟）</label>
        <input type="number" id="cfg-mute-cooldown" min="1" max="10080" value="${esc(Number(m.cooldownMinutes) > 0 ? Number(m.cooldownMinutes) : 360)}" /></div>
      <div class="field"><label for="cfg-mute-daily">每群每天最多次数</label>
        <input type="number" id="cfg-mute-daily" min="1" max="20" value="${esc(Number(m.dailyLimit) > 0 ? Number(m.dailyLimit) : 3)}" /></div>
    </div>
    <div class="hint">超过上限会拒绝而不是截断；重启不会重置冷却/当日次数（记录在 data/mute-state.json）。</div>`;
}

function tokenSaverHtml(c, state) {
  const mode = ['off', 'balanced', 'aggressive'].includes(c.tokenSaver?.mode) ? c.tokenSaver.mode : 'off';
  const saver = state.status?.tokenSaver || null;
  const caps = saver?.capsByMode || {};
  // 档位条数按 被艾特/关键词/随机 三档说明（allCount 与被艾特档同值），数字全部来自服务端上限表
  const summarize = (m) => {
    const k = caps[m];
    if (!k) return '';
    return `档位读 ${k.atCount}/${k.keywordCount}/${k.randomCount} 条，轮数 ≤${k.maxRounds}、单次预算 ≤${Math.round(k.maxRunTokens / 10000)} 万 token，`
      + `交接 ≤${k.handoffMaxChars} 字符、印象 ≤${k.memoryBlockChars} 字符、表情清单 ≤${k.promptMaxStickers} 条`;
  };
  const rows = (saver?.rows || []).map((row) => `<tr>
      <td>${esc(row.label)}</td>
      <td class="muted">${esc(row.user)}</td>
      <td>${row.clamped
        ? `<strong>${esc(row.effective)}</strong> <span class="muted">（被夹住）</span>`
        : (row.layerLimited
          ? `<strong>${esc(row.effective)}</strong> <span class="muted">（分层上下文上限）</span>`
          : esc(row.effective))}</td>
    </tr>`).join('');
  return `
    <h3 id="settings-token-saver">Token 节省</h3>
    <div class="hint u-mb-8">开启后只给下面这些项<b>夹上限</b>，不改写你在各分区填的值 —— 关掉立刻恢复原样。
      每次模型调用的固定底（系统提示 + 工具定义，约 1.2 万-1.5 万 token）不受此影响，
      想再省就配合「聊天设置」的响应概率与「搜索服务 / 图片输入」开关。</div>
    <label class="radio-row"><input type="radio" name="token-saver-mode" value="off" ${mode === 'off' ? 'checked' : ''} />
      <span>关闭：完全按你自己的设置</span></label>
    <label class="radio-row"><input type="radio" name="token-saver-mode" value="balanced" ${mode === 'balanced' ? 'checked' : ''} />
      <span>省：${esc(summarize('balanced') || '档位条数、轮数、预算、交接/印象、表情清单都收一档')}</span></label>
    <label class="radio-row"><input type="radio" name="token-saver-mode" value="aggressive" ${mode === 'aggressive' ? 'checked' : ''} />
      <span>很省：${esc(summarize('aggressive') || '再收一档，接话更省但读的历史更少')}</span></label>
    <div class="settings-divider"></div>
    <h3>实际生效值</h3>
    ${rows
      ? `<div class="table-wrap"><table class="usage-table"><thead><tr><th>项目</th><th>你的设置</th><th>当前生效</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : '<div class="hint">正在读取生效值…（刷新页面后显示）</div>'}
    <div class="hint u-mt-8">改完点底部「保存设置」生效；效果在「用量」页按天看得到。</div>`;
}

export { renderAllowSection, renderMessageTypesSection, renderMuteSection, tokenSaverHtml };
