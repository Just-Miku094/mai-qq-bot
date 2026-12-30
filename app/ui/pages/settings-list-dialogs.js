// 名单选择界面与屏蔽名单的独立编辑副本。
import { api } from '../core/api.js';
import { $, $$, esc } from '../core/dom.js';

function mountWhitelistPicker({ isGroups, list, resultEl, prevLabel, parseList, context }) {
  // 兼容仍从缓存加载的旧入口。旧入口没有请求代次，最早只能核对挂载时的原控件。
  const selector = isGroups ? '#cfg-allowgroups' : '#cfg-allowprivate';
  const inputEl = context?.inputEl || $(selector);
  if (!inputEl || (resultEl && $('#pick-result') !== resultEl)) return;
  const initial = inputEl.value;
  const original = parseList(initial);
  const selected = new Set(original);
  const visible = new Set();
  const rows = [];
  for (const entry of list) {
    const id = String(entry?.id ?? '');
    const parts = parseList(id);
    if (parts.length !== 1 || parts[0] !== id || visible.has(id)) continue;
    visible.add(id);
    rows.push({ id, name: entry.name });
  }
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal-head">选择${isGroups ? '群' : '好友'}（已选 ${selected.size} 个）</div>
      <div class="modal-list">
        ${rows.map((g) => `
          <label class="pick-item">
            <input type="checkbox" value="${esc(g.id)}" ${selected.has(g.id) ? 'checked' : ''} />
            <span>${esc(g.name)}</span>
            <span class="muted">${esc(g.id)}</span>
          </label>`).join('')}
      </div>
      <div class="modal-foot">
        <button class="btn btn-primary" id="pick-apply">确定</button>
        <button class="btn" id="pick-cancel">取消</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const current = context?.current || (() => $(selector) === inputEl && inputEl.value === initial);
  const finish = context?.finish || ((label = prevLabel) => {
    if (!overlay.isConnected) return;
    overlay.remove();
    if (resultEl && resultEl.textContent === '拉取中…') resultEl.textContent = label;
  });
  const cancel = () => finish();
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) cancel();
  });
  $('#pick-cancel', overlay).addEventListener('click', cancel);
  $('#pick-apply', overlay).addEventListener('click', () => {
    if (!current() || !overlay.isConnected) return cancel();
    // 只改本次实际列出的项。原有顺序、重复项和未拉到的条目原样保留。
    const picked = new Set($$('input[type=checkbox]:checked', overlay).map(el => el.value));
    const kept = original.filter(id => !visible.has(id) || picked.has(id));
    const added = [...visible].filter(id => !selected.has(id) && picked.has(id));
    if (kept.length === original.length && !added.length) return cancel();
    const next = kept.concat(added);
    finish(`已选 ${new Set(next).size} 个${isGroups ? '群' : '好友'}，记得点"保存设置"`);
    inputEl.value = next.join(',');
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return overlay;
}

// ── 屏蔽名单 ──
// 左栏选白名单群聊，右栏拉取群成员逐个勾选；勾选 = 屏蔽。
// 弹窗内的改动只落在 pending 工作副本上，点「保存设置」才一次性 POST。
function showBlocklist({ state, closeModelModal, modelModalShell }) {
  const cfg = state.config || {};
  const allowIds = (cfg.allow?.groups || []).map(String);
  if (!allowIds.length) {
    modelModalShell({
      head: '屏蔽名单',
      body: '<div class="empty-hint">白名单为空——先去「白名单」页签添加群聊，再来屏蔽群员。</div>'
    });
    return;
  }
  const pending = structuredClone(cfg.blocklist || {});
  const selfId = String(cfg.onebot?.selfId || '');
  let activeGid = allowIds[0];
  let members = [];       // 当前群成员缓存（{userId, nickname, card}）
  let kw = '';

  const overlay = modelModalShell({
    head: '屏蔽名单',
    body: `
      <div class="ma-body dual">
        <div class="model-modal-left" id="bl-left"></div>
        <div class="model-modal-right" id="bl-right"></div>
      </div>
      <div class="muted u-small-fixed">
        勾选 = 屏蔽：被屏蔽群员的消息不存档、不触发回复、不进提示词背景。
      </div>`,
    foot: `<span class="muted settings-field-help" id="bl-status"></span>
           <button class="btn" id="bl-cancel">取消</button>
           <button class="btn btn-primary" id="bl-save">保存设置</button>`
  });
  const left = overlay.querySelector('#bl-left');
  const right = overlay.querySelector('#bl-right');
  const statusEl = overlay.querySelector('#bl-status');

  const groupNames = new Map();   // 异步补群名
  function renderLeft() {
    left.innerHTML = allowIds.map((id) =>
      `<div class="mm-prov ${id === activeGid ? 'active' : ''}" data-gid="${esc(id)}">${esc(groupNames.get(id) || id)}<div class="muted u-xs">${esc(id)}</div></div>`).join('');
    left.querySelectorAll('.mm-prov').forEach((el) => {
      el.addEventListener('click', () => { activeGid = el.dataset.gid; renderLeft(); loadMembers(); });
    });
  }
  api('/api/onebot/groups').then((d) => {
    for (const g of (d.groups || [])) groupNames.set(String(g.id), g.name);
    renderLeft();
  }).catch(() => {});

  function isBlocked(uid) { return (pending[activeGid] || []).map(String).includes(String(uid)); }

  // 只重画列表：搜索框（工具栏）留在重绘区之外 —— 输入时它不会被重建、焦点不丢。
  // 原来输入回调直接调 renderRight()，而它把含搜索框自己的整栏都 innerHTML 重画了，
  // 每敲一个字输入框就被换掉一次，表现就是"只能输一个字"（2026-10-02 用户反馈）。
  function renderList() {
    const listEl = right.querySelector('#bl-list');
    if (!listEl) return;
    const filtered = kw
      ? members.filter((m) => `${m.card} ${m.nickname} ${m.userId}`.toLowerCase().includes(kw))
      : members;
    const rows = filtered.map((m) => {
      const label = m.card || m.nickname || m.userId;
      return `<label class="bl-member">
        <input type="checkbox" class="bl-chk" data-uid="${esc(m.userId)}" ${isBlocked(m.userId) ? 'checked' : ''} />
        <span class="bl-name">${esc(label)}</span>
        <span class="muted u-xs">${esc(m.userId)}</span>
      </label>`;
    }).join('');
    listEl.innerHTML = rows || '<div class="empty-hint u-p-18">没有匹配的群员</div>';
    listEl.querySelectorAll('.bl-chk').forEach((chkEl) => {
      chkEl.addEventListener('change', () => {
        const uid = chkEl.dataset.uid;
        const set = new Set((pending[activeGid] || []).map(String));
        if (chkEl.checked) set.add(uid); else set.delete(uid);
        if (set.size) pending[activeGid] = [...set]; else delete pending[activeGid];
        const n = (pending[activeGid] || []).length;
        statusEl.textContent = n ? `当前群已屏蔽 ${n} 人` : '';
      });
    });
  }

  // 整栏初始化（首次进入 / 切群后）：工具栏只在这里渲染一次，之后输入只走 renderList()
  function renderRight() {
    right.innerHTML = `
      <div class="ma-toolbar">
        <input type="text" id="bl-search" placeholder="搜索群员（昵称 / 群名片 / QQ 号）…" autocomplete="off" value="${esc(kw)}" />
      </div>
      <div id="bl-list"></div>`;
    right.querySelector('#bl-search').addEventListener('input', (e) => { kw = e.target.value.trim().toLowerCase(); renderList(); });
    renderList();
  }

  async function loadMembers() {
    // 快速切群时先发后到的响应会把 A 群成员画到 B 群下，勾选后写进 B 群的屏蔽名单
    // （2026-10-30 全项目审查）。用请求发出时的群号做守卫。
    const gid = activeGid;
    right.innerHTML = '<div class="empty-hint u-p-18">正在拉取群成员…</div>';
    try {
      const d = await api(`/api/groups/${gid}/members`);
      if (gid !== activeGid) return;
      // 机器人自己列出来也没意义（自己的消息本来就不走这条管道）
      members = (d.members || []).filter((m) => String(m.userId) !== selfId);
      kw = '';
      renderRight();
      const n = (pending[gid] || []).length;
      statusEl.textContent = n ? `当前群已屏蔽 ${n} 人` : '';
    } catch (e) {
      if (gid !== activeGid) return;
      right.innerHTML = `<div class="empty-hint u-p-18">拉取失败：${esc(e.message)}（OneBot 在线才能拿到群成员列表）</div>`;
    }
  }

  overlay.querySelector('#bl-cancel').addEventListener('click', () => closeModelModal(overlay));
  overlay.querySelector('#bl-save').addEventListener('click', async () => {
    const saveBtn = overlay.querySelector('#bl-save');
    saveBtn.disabled = true;
    statusEl.textContent = '保存中…';
    try {
      // __replace__：清空的群要从配置里真删掉，深合并做不到
      const data = await api('/api/config', { method: 'POST', body: JSON.stringify({ blocklist: { __replace__: pending } }) });
      state.config = data.config;
      closeModelModal(overlay);
    } catch (e) {
      statusEl.textContent = `保存失败：${e.message}`;
      saveBtn.disabled = false;
    }
  });

  renderLeft();
  loadMembers();
}

export { mountWhitelistPicker, showBlocklist };
