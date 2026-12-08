(() => {
  const nav = document.querySelector('footer nav') || document.querySelector('.top-links');
  if (!nav || document.getElementById('cabinVoiceBtn')) return;

  const btn = document.createElement('button');
  btn.id = 'cabinVoiceBtn';
  btn.type = 'button';
  btn.textContent = '🎙 听她说一句';
  btn.style.cssText = 'background:#ba8093;border-color:#e9b7cd;color:#fff;font-weight:600';
  nav.prepend(btn);

  const toast = document.createElement('div');
  toast.id = 'cabinVoiceToast';
  toast.hidden = true;
  toast.style.cssText = [
    'position:fixed;left:50%;bottom:88px;transform:translateX(-50%);z-index:40;',
    'max-width:min(90vw,460px);padding:10px 16px;border-radius:999px;',
    'background:rgba(22,37,58,.92);border:1px solid rgba(233,183,205,.55);',
    'color:#f8fafc;font-size:13px;line-height:1.45;backdrop-filter:blur(12px);',
    'box-shadow:0 8px 28px rgba(0,0,0,.35);pointer-events:none;text-align:center'
  ].join('');
  document.body.appendChild(toast);

  let hideTimer = null;
  let activeAudio = null;

  const showToast = (msg, ms = 6500) => {
    clearTimeout(hideTimer);
    toast.textContent = msg;
    toast.hidden = false;
    hideTimer = setTimeout(() => { toast.hidden = true; }, ms);
  };

  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    const prevLabel = btn.textContent;
    btn.textContent = '🎙 合成中…';
    try {
      const r = await fetch('/api/voice', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const d = await r.json();
      if (!r.ok || !d.ok || !d.audio) {
        showToast(d.error || '暂时说不了话，稍后再试试吧', 4000);
        return;
      }
      showToast(`「${d.line}」`, 7500);
      if (activeAudio) {
        try { activeAudio.pause(); } catch { /* ignore pause */ }
      }
      activeAudio = new Audio(`data:audio/${d.format === 'wav' ? 'wav' : 'mpeg'};base64,${d.audio}`);
      await activeAudio.play().catch(() => { /* ignore autoplay */ });
    } catch {
      showToast('语音连接波动，稍后再戳她吧', 3500);
    } finally {
      btn.disabled = false;
      btn.textContent = prevLabel;
    }
  });
})();
