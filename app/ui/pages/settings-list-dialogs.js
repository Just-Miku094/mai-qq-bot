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
// 记录本窗实际切换过的成员，保留未列出的群、成员、原类型与顺序。
// 先取消再重新勾回也不会重排原名单。只有保存时才组装 __replace__。
function blocklistDraft(original) {
  const edits = new Map();
  const saved = gid => Array.isArray(original[gid]) ? original[gid] : [];
  function toggle(gid, uid, checked) {
    const group = edits.get(gid) || new Map();
    if (saved(gid).some(id => String(id) === uid) === checked) group.delete(uid);
    else group.set(uid, checked);
    if (group.size) edits.set(gid, group);
    else edits.delete(gid);
  }
  function list(gid) {
    const group = edits.get(gid);
    if (!group) return saved(gid);
    const rows = saved(gid).filter(id => !group.has(String(id)));
    for (const [id, blocked] of group) if (blocked) rows.push(id);
    return rows;
  }
  function replacement() {
    const table = structuredClone(original);
    for (const gid of edits.keys()) {
      const rows = list(gid);
      if (rows.length) table[gid] = rows;
      else delete table[gid];
    }
    return table;
  }
  return { edits, toggle, list, replacement };
}

function showBlocklist({ state, closeModelModal, modelModalShell }) {
  const owners = showBlocklist.owners ??= new WeakMap();
  const owner = {};
  owners.set(state, owner);
  const configSnapshot = state.config;
  const scope = state.settingsScope?.();
  const revision = api.configRevision?.(configSnapshot);
  const cfg = configSnapshot || {};
  const initial = JSON.stringify(cfg);
  const allowIds = (Array.isArray(cfg.allow?.groups) ? cfg.allow.groups : []).map(String).filter(id => /^\d+$/.test(id));
  if (!allowIds.length) {
    modelModalShell({
      head: '屏蔽名单',
      body: '<div class="empty-hint">白名单为空——先去「白名单」页签添加群聊，再来屏蔽群员。</div>'
    });
    return;
  }
  const validTable = cfg.blocklist && typeof cfg.blocklist === 'object' && !Array.isArray(cfg.blocklist)
    && Object.values(cfg.blocklist).every(Array.isArray);
  const draft = blocklistDraft(structuredClone(cfg.blocklist || {}));
  const selfId = String(cfg.onebot?.selfId || '');
  let activeGid = allowIds[0];
  let members = [];
  let kw = '';
  let memberSeq = 0;
  let editEpoch = 0;
  let saveSeq = 0;

  const overlay = modelModalShell({
    head: '屏蔽名单',
    body: `
      <div class="ma-body dual">
        <div class="model-modal-left" id="bl-left"></div>
        <div class="model-modal-right" id="bl-right"></div>
      </div>
      <details id="bl-diff" hidden>
        <summary>核对本地改动</summary>
        <div class="muted u-small-fixed" id="bl-changes"></div>
      </details>
      <div class="muted u-small-fixed">
        勾选 = 屏蔽：被屏蔽群员的消息不存档、不触发回复、不进提示词背景。
      </div>`,
    foot: `<span class="muted settings-field-help" id="bl-status" role="status"></span>
           <button class="btn" id="bl-cancel">取消</button>
           <button class="btn btn-primary" id="bl-save">保存设置</button>`
  });
  const left = overlay.querySelector('#bl-left');
  const right = overlay.querySelector('#bl-right');
  const statusEl = overlay.querySelector('#bl-status');
  const saveBtn = overlay.querySelector('#bl-save');
  const cancelBtn = overlay.querySelector('#bl-cancel');
  const live = () => owners.get(state) === owner && overlay.isConnected !== false && overlay.dataset.closing !== '1';
  const mounted = () => live() && scope?.current() && configSnapshot === state.config
    && revision === api.configRevision?.(configSnapshot);
  const ready = config => api.deviceReady?.(config, 'blocklist') === true;
  const writable = () => mounted() && state.tab === 'settings' && state.settingsSection === 'chat'
    && revision && ready(configSnapshot) && !state.settingsSaving?.() && initial === JSON.stringify(configSnapshot)
    && validTable;
  const refresh = '页面或配置已变化，请保留改动并刷新后核对。';
  function notice(text) {
    saveBtn.disabled = true;
    statusEl.textContent = text;
  }
  function countMembers() {
    if (saveSeq || saveBtn.disabled) return;
    const n = draft.list(activeGid).length;
    statusEl.textContent = n ? `当前群已屏蔽 ${n} 人` : '';
  }
  function changed() {
    editEpoch++;
    const rows = [];
    for (const [gid, group] of draft.edits) {
      for (const [uid, block] of group) rows.push(`<div>群 ${esc(gid)} · ${block ? '屏蔽' : '解除屏蔽'} ${esc(uid)}</div>`);
    }
    overlay.querySelector('#bl-diff').hidden = !rows.length;
    overlay.querySelector('#bl-changes').innerHTML = rows.join('');
    if (saveSeq) notice('提交后又有编辑，请保留改动并刷新核对。');
    else countMembers();
  }

  const groupNames = new Map();
  function renderLeft() {
    left.innerHTML = allowIds.map((id) =>
      `<div class="mm-prov ${id === activeGid ? 'active' : ''}" data-gid="${esc(id)}">${esc(groupNames.get(id) || id)}<div class="muted u-xs">${esc(id)}</div></div>`).join('');
    left.querySelectorAll('.mm-prov').forEach(el => {
      const gid = el.dataset.gid;
      el.addEventListener('click', () => {
        if (!mounted() || !left.contains(el)) return;
        activeGid = gid;
        renderLeft();
        loadMembers();
      });
    });
  }
  api('/api/onebot/groups').then(d => {
    if (!mounted()) return;
    for (const g of (d.groups || [])) groupNames.set(String(g.id), g.name);
    renderLeft();
  }).catch(() => {});

  // 输入只刷新列表，避免替换搜索框和焦点。旧行也不能再修改其他群。
  function renderList(current) {
    const listEl = right.querySelector('#bl-list');
    const filtered = kw
      ? members.filter(m => `${m.card} ${m.nickname} ${m.userId}`.toLowerCase().includes(kw))
      : members;
    const blocked = new Set(draft.list(activeGid).map(String));
    const rows = filtered.map(m => {
      const label = m.card || m.nickname || m.userId;
      return `<label class="bl-member">
        <input type="checkbox" class="bl-chk" data-uid="${esc(m.userId)}" ${blocked.has(String(m.userId)) ? 'checked' : ''} />
        <span class="bl-name">${esc(label)}</span>
        <span class="muted u-xs">${esc(m.userId)}</span>
      </label>`;
    }).join('');
    listEl.innerHTML = rows || '<div class="empty-hint u-p-18">没有匹配的群员</div>';
    listEl.querySelectorAll('.bl-chk').forEach(chkEl => {
      const uid = chkEl.dataset.uid;
      chkEl.addEventListener('change', () => {
        if (!current() || !listEl.contains(chkEl)) return;
        draft.toggle(activeGid, uid, chkEl.checked);
        changed();
      });
    });
  }

  function renderRight(current) {
    right.innerHTML = `
      <div class="ma-toolbar">
        <input type="text" id="bl-search" placeholder="搜索群员（昵称 / 群名片 / QQ 号）…" autocomplete="off" />
      </div>
      <div id="bl-list"></div>`;
    right.querySelector('#bl-search').addEventListener('input', e => {
      if (!current()) return;
      kw = e.target.value.trim().toLowerCase();
      renderList(current);
    });
    renderList(current);
  }

  async function loadMembers() {
    // 即使切回同一个群，也只有最后一次请求能填充列表或显示错误。
    const gid = activeGid;
    const seq = ++memberSeq;
    const current = () => mounted() && seq === memberSeq && gid === activeGid;
    right.innerHTML = '<div class="empty-hint u-p-18">正在拉取群成员…</div>';
    countMembers();
    try {
      const d = await api(`/api/groups/${gid}/members`);
      if (!current()) return;
      const seen = new Set(['', selfId]);
      members = (d.members || []).filter(m => {
        const uid = String(m?.userId ?? '');
        if (seen.has(uid)) return false;
        seen.add(uid);
        return true;
      });
      kw = '';
      renderRight(current);
    } catch {
      if (current()) right.innerHTML = '<div class="empty-hint u-p-18">拉取失败，请检查 OneBot 是否在线。</div>';
    }
  }

  cancelBtn.addEventListener('click', () => closeModelModal(overlay));
  saveBtn.addEventListener('click', async () => {
    if (!live() || saveSeq) return;
    if (saveBtn.disabled) return;
    if (!writable()) return notice(refresh);
    if (!draft.edits.size) return closeModelModal(overlay);
    const seq = ++saveSeq;
    const epoch = editEpoch;
    const table = draft.replacement();
    const expected = JSON.stringify({ ...cfg, blocklist: table });
    const owns = () => seq === saveSeq && epoch === editEpoch && writable();
    notice('保存中… 关闭后请刷新核对。');
    cancelBtn.textContent = '关闭';
    let receipt, failure;
    try {
      receipt = await api('/api/config', {
        configSnapshot, method: 'POST', body: JSON.stringify({ blocklist: { __replace__: table } })
      });
    } catch (error) { failure = error; }
    if (failure?.code === 'CONFIG_STALE' && owns()) return notice('配置已变化，未保存。请核对本地改动后刷新。');

    // 关窗不能取消已送达的写入。只重读，不补写，不凭两张不同的票据推断先后。
    const readback = await api('/api/config', {
      cache: 'no-store', ...(ready(receipt?.config) ? { configSnapshot: receipt.config } : {})
    }).catch(() => null);
    const verified = ready(readback) && JSON.stringify(readback) === expected;
    if (!owns()) return;
    if (failure?.code === 'CONFIG_SUPERSEDED') return notice('名单已提交，随后又有更新，请刷新核对。');
    if (failure?.data?.committed) {
      return notice(verified ? '名单已保存，运行时更新失败，请刷新核对。' : '运行时更新失败，请刷新核对最新名单。');
    }
    if (!verified || receipt?.ok !== true || !ready(receipt.config) || JSON.stringify(receipt.config) !== expected) {
      return notice(verified ? '读回的名单与提交一致，回执不完整。请刷新核对。' : '无法确认保存结果，请保留改动并刷新核对。');
    }
    state.config = readback;
    closeModelModal(overlay);
  });

  if (!writable()) notice(refresh);
  renderLeft();
  loadMembers();
}

export { mountWhitelistPicker, showBlocklist };
