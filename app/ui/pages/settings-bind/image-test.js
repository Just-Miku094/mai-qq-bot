'use strict';

function bindImageGenerationTest({ api, $, state }) {
  // 图片生成：Key 提示（写清"不同域不复用模型 Key"这条守卫）+「显示」+「试画一张」
  {
    const keyHint = $('#cfg-img-key-hint');
    if (keyHint) {
      const g = state.config?.imageGen || {};
      const host = (u) => { try { return new URL(String(u || '')).host.toLowerCase(); } catch { return ''; } };
      const aHost = host(g.baseUrl || state.config?.api?.baseUrl);
      const bHost = host(state.config?.api?.baseUrl);
      const sameHost = Boolean(aHost && bHost && aHost === bHost);
      const hasOwnKey = Boolean(g.hasApiKey);
      // 存过的 Key 记着"是给哪家的地址存的"（imageGen.apiKeyHost）：换地址后它不再被使用，
      // 这里如实说明"要重填"，别让用户以为留空就还是它在生效（2026-10-01 审查 P1）。
      keyHint.textContent = g.keyStale === true
        ? `存过的 Key 是给 ${g.keyHost || '另一个地址'} 的，当前地址要重新填一次才生效（不会把旧 Key 发给新地址）。`
        : hasOwnKey
        ? '已存过 Key（留空 = 保持不变）。'
        : (sameHost
          ? '地址与聊天模型同域：留空就会复用模型那把 Key。想用别的账号或别的网关就单独填一把。'
          : '地址与聊天模型不同域：必须单独填 Key —— 不会把模型那把 Key 发到这里（防串用）。');
    }
    const button = $('#img-test-btn');
    const out = $('#img-test-result');
    if (button && out) bindMediaPreview({ api, $, state, button, out });
    // The voice binder also needs this handler. Reuse the existing module
    // export so a cached older module can fall back to a refresh hint.
    return bindMediaPreview;
  }
}

// Both controls use only saved targets. Test text and emotion are local inputs,
// so capture the edit epoch at click time, not when the form was rendered.
function bindMediaPreview({ api, $, state, button, out, player, ttsEmotionSamples }) {
  if (button.dataset.previewBound) return;
  button.dataset.previewBound = '1';
  const stale = '配置或页面已变化，请保留草稿并刷新核对。';
  const switched = '模型替换配置已更新，请保留草稿并刷新核对。';
  const voice = Boolean(player);
  const form = state.credentialForm;
  const configSnapshot = form?.config;
  const box = $('#settings-form');
  const textField = $('#tts-test-text');
  const emotionField = $('#tts-test-emotion');
  const prefix = voice ? 'tts' : 'img';
  const busy = voice ? '合成中…' : '画图要十几秒到一分钟，稍等…';
  const fields = Array.from(box?.querySelectorAll?.('[id^="cfg-' + prefix + '-"]') || [])
    .filter(el => el.matches('input,select,textarea'));
  if (voice) fields.push(textField, emotionField);
  const draft = () => fields.map(el => [el, el?.value, el?.checked]);
  const mounted = () => button.isConnected && $('#' + button.id) === button && $('#' + out.id) === out
    && $('#settings-form') === box && (!voice || $('#tts-test-player') === player);
  const ready = () => mounted() && box && (!voice || textField && emotionField)
    && state.tab === 'settings' && state.settingsSection === 'asr'
    && form && form === state.credentialForm && form.epoch === state.settingsFormEpoch
    && form.section === 'asr' && configSnapshot === state.config && form.revision
    && form.revision === api.configRevision?.(configSnapshot) && state.settingsScope
    && api.deviceReady?.(configSnapshot, 'preview') === true;
  let pending;

  function clearAudio() {
    if (!player) return;
    player.pause();
    player.removeAttribute('src');
    player.load();
    player.hidden = true;
  }
  function hide() {
    if (document.hidden) pending?.cancel();
  }

  button.addEventListener('click', async () => {
    if (pending) {
      if (voice) pending.cancel('已取消试听');
      return;
    }
    if (!mounted() || document.hidden || !button.getClientRects().length) return;
    if (!ready()) { out.textContent = stale; return; }
    if (state.settingsSaving?.()) { out.textContent = '请等待保存完成后再试。'; return; }
    const scope = state.settingsScope();
    const saved = draft();
    const controller = new AbortController();
    const { signal } = controller;
    const attempt = { cancel };
    const current = () => pending === attempt && !signal.aborted && ready() && scope.current()
      && !document.hidden && button.getClientRects().length
      && saved.every(([el, value, checked]) => el && $('#' + el.id) === el
        && el.value === value && el.checked === checked);
    const observer = new MutationObserver(() => { if (!current()) cancel(); });
    function finish() {
      if (pending !== attempt) return;
      pending = null;
      observer.disconnect();
      box.removeEventListener('input', edited, true);
      box.removeEventListener('change', edited, true);
      window.removeEventListener('pagehide', cancel);
      document.removeEventListener('visibilitychange', hide);
      if (voice) button.textContent = '试听';
      else button.disabled = false;
    }
    function cancel(message) {
      if (pending !== attempt) return;
      finish();
      controller.abort();
      clearAudio();
      if (mounted() && out.textContent === busy) out.textContent = typeof message === 'string' ? message : '';
    }
    function edited() { cancel('输入已变化，已停止等待。'); }

    pending = attempt;
    box.addEventListener('input', edited, true);
    box.addEventListener('change', edited, true);
    window.addEventListener('pagehide', cancel);
    document.addEventListener('visibilitychange', hide);
    observer.observe(document.body, { childList: true, subtree: true });
    for (let el = button; el && el !== document.body; el = el.parentElement) {
      observer.observe(el, { attributes: true, attributeFilter: ['class', 'hidden', 'style', 'data-section'] });
    }
    clearAudio();
    const body = {};
    out.textContent = busy;
    if (voice) {
      body.emotion = String(emotionField?.value || '').trim();
      body.text = String(textField?.value || '').trim() || ttsEmotionSamples[body.emotion] || ttsEmotionSamples[''];
      button.textContent = '取消试听';
    } else {
      button.disabled = true;
    }
    try {
      if (!current()) return;
      const result = await api(voice ? '/api/tts/test' : '/api/imagegen/test', {
        configSnapshot, method: 'POST', signal, body: JSON.stringify(body)
      });
      if (!current()) return;
      if (!result.ok) throw new Error();
      const notice = result.configChanged ? ' ' + switched : '';
      if (voice) {
        if (!result.audio) throw new Error();
        const mime = ['wav', 'flac', 'ogg', 'aac'].includes(result.format) ? result.format : 'mpeg';
        player.src = 'data:audio/' + mime + ';base64,' + result.audio;
        player.hidden = false;
        try {
          await player.play();
          if (current()) out.textContent = '已合成并播放' + notice;
        } catch {
          if (current()) out.textContent = '已合成，请点播放' + notice;
        }
      } else {
        if (!/^data:image\/(?:jpeg|png|gif|webp);base64,/.test(result.image)) throw new Error();
        const image = document.createElement('img');
        image.src = result.image;
        image.alt = '试画结果';
        image.className = 'voice-preview';
        out.textContent = '画好了（' + Math.round((result.bytes || 0) / 1024) + ' KB，按张计费）' + notice;
        out.append(document.createElement('br'), image);
      }
    } catch (error) {
      if (!current()) return;
      const messages = { 409: stale, 429: '请求较多，请稍后再试', 503: '服务正在停止',
        504: voice ? '试听超时' : '试画超时' };
      const failure = voice ? '试听失败，请确认已启用并保存语音设置' : '试画失败，请检查已保存的图片模型配置';
      const notice = error.data?.configChanged ? ' ' + switched : '';
      const unknown = '结果未确认，服务商可能已收到请求，请先核对用量。';
      out.textContent = (messages[error.status] || (error.status ? failure : unknown)) + notice;
    } finally {
      if (current()) finish();
      else cancel();
    }
  });
}

export { bindImageGenerationTest };
