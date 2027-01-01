'use strict';


import { api } from './core/api.js';
import { esc } from './core/dom.js';
import { askForConfirmation, setBoxError, setHtmlIfChanged } from './core/dom-util.js';
import { state } from './core/state.js';
import { saveMemberNote } from './pages/memory.js';
(function globalPersonMemoryConsole() {
  let people = [];
  let selectedKey = '';
  let loadSeq = 0;
  let noteConfig;
  let noteRead = 0;
  let selection = 0;
  const drafts = new Map();
  const noteReady = edit => !edit?.stale && Boolean(saveMemberNote.ready?.(edit));
  const capture = key => saveMemberNote.capture?.(noteConfig, key);
  const refreshHint = '请保留草稿并刷新后核对备注。';
  const inPage = page => page === state.memoryPageEpoch && state.tab === 'people-memory';
  function acceptConfig(config) {
    noteRead++;
    noteConfig = config;
    syncAnyButton();
  }


  const fmtTime = (ts) => {
    const n = Number(ts) || 0;
    if (!n) return '-';
    const d = new Date(n);
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };


  function viewParts() {
    const view = document.getElementById('view-people-memory');
    const list = document.getElementById('global-memory-list');
    const detail = document.getElementById('global-memory-detail');
    const items = document.getElementById('global-memory-items');
    return view && list && detail && items ? { view, list, detail, items } : null;
  }

  async function mapLimit(items, limit, worker) {
    if (!items.length) return [];
    const output = new Array(items.length);
    let cursor = 0;
    async function run() {
      while (cursor < items.length) {
        const index = cursor++;
        try { output[index] = await worker(items[index], index); }
        catch { output[index] = null; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
    return output;
  }

  function mergePerson(target, incoming) {
    if (!target) return structuredClone(incoming);
    const merged = { ...target };
    merged.name = incoming.name || merged.name;
    merged.updatedAt = Math.max(Number(merged.updatedAt) || 0, Number(incoming.updatedAt) || 0);
    merged.lastConsolidatedAt = Math.max(
      Number(merged.lastConsolidatedAt) || 0,
      Number(incoming.lastConsolidatedAt) || 0
    );
    merged.sourceChatKeys = [...new Set([
      ...(merged.sourceChatKeys || []),
      ...(incoming.sourceChatKeys || [])
    ].map(String).filter(Boolean))];

    const memoryMap = new Map();
    for (const item of [...(merged.impressions || []), ...(incoming.impressions || [])]) {
      const content = String(item?.content || '').trim();
      if (!content) continue;
      const old = memoryMap.get(content);
      if (!old) {
        memoryMap.set(content, structuredClone(item));
        continue;
      }
      old.createdAt = Math.min(Number(old.createdAt) || Infinity, Number(item.createdAt) || Infinity);
      if (!Number.isFinite(old.createdAt)) old.createdAt = 0;
      old.lastObservedAt = Math.max(Number(old.lastObservedAt) || 0, Number(item.lastObservedAt) || 0);
      old.sourceChatKeys = [...new Set([
        ...(old.sourceChatKeys || []),
        ...(item.sourceChatKeys || [])
      ].map(String).filter(Boolean))];
    }
    merged.impressions = [...memoryMap.values()].sort((a, b) =>
      (Number(b.lastObservedAt) || Number(b.createdAt) || 0)
      - (Number(a.lastObservedAt) || Number(a.createdAt) || 0));
    return merged;
  }

  async function fetchPeople(current) {
    // /api/memory-files 仍是兼容入口；每个 detail 返回的是 GlobalPersonMemoryStore
    // 在该 sourceChatKey 可见的人物。这里只按 QQ 合并，sourceChatKeys 仅保留来源。
    const summary = await api('/api/memory-files');
    if (!current()) return [];
    const stats = summary.stats;
    const statsNode = document.getElementById('gm-memory-stats');
    if (statsNode && stats) {
      const kb = Math.max(0, Math.round((Number(stats.index?.bytes) || 0) / 1024));
      statsNode.textContent = `共 ${stats.entries} 条印象 · ${stats.people} 人 · 手写 ${stats.manual} 条 · 检索索引 ${stats.index?.docs || 0} 条 / ${kb} KB · 自动印象保留 ${stats.limits?.days ? `${stats.limits.days} 天` : '不过期'} · 每人上限 ${stats.limits?.max ?? 50} 条（手写不删）`;
    }
    const files = Array.isArray(summary.files) ? summary.files : [];
    const sourceFiles = files.filter((file) => Number(file.impressionCount) > 0);
    const details = await mapLimit(sourceFiles, 6, async (file) => {
      if (!current()) return null;
      const path = String(file.chatKey || '').replace(':', '_');
      if (!/^(group|private)_\d+$/.test(path)) return null;
      return api(`/api/memory-files/${path}`);
    });

    const map = new Map();
    for (const detail of details) {
      for (const member of Array.isArray(detail?.members) ? detail.members : []) {
        const userId = String(member.userId || '').trim();
        const key = userId || `name:${String(member.name || '')}`;
        if (!key || key === 'name:') continue;
        map.set(key, mergePerson(map.get(key), member));
      }
    }
    return [...map.entries()]
      .map(([key, member]) => ({ key, ...member }))
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  }

  function renderList() {
    const box = document.getElementById('global-memory-items');
    if (!box) return;
    if (!people.length) {
      setHtmlIfChanged(box, '<div class="gm-empty">还没有人物长期记忆（名单只列有印象的人；没有印象的人用上面的「新建人物印象」补）</div>');
      return;
    }
    // setHtmlIfChanged：内容没变就不碰 DOM。这个页面每 15s 轮询一次（还有一个 focus 监听），
    // 无条件 innerHTML 会把正在读长印象的人每 15 秒弹回顶部一次（2026-10-08 审查）。
    const rendered = setHtmlIfChanged(box, people.map((person) => {
      const sources = person.sourceChatKeys || [];
      const title = person.name || person.userId || '未知人物';
      const subtitle = person.userId
        ? `QQ ${person.userId} · ${sources.length} 个来源会话`
        : `${sources.length} 个来源会话`;
      return `<button type="button" class="gm-person ${person.key === selectedKey ? 'active' : ''}" data-gm-key="${esc(person.key)}">
        <div class="gm-person-title"><strong>${esc(title)}</strong><span class="gm-count">${(person.impressions || []).length} 条</span></div>
        <div class="gm-sub">${esc(subtitle)}</div>
      </button>`;
    }).join(''));
    // 只有真的重画了才重挂监听：内容没变时 DOM 是原样复用的，再 addEventListener 会让 15s
    // 轮询把监听叠成多份——点一次等于点 N 次（2026-10-10 审查 P1；写法与 ui/pages/features.js 一致）。
    if (!rendered) return;
    box.querySelectorAll('[data-gm-key]').forEach((button) => {
      button.addEventListener('click', () => {
        if (selectedKey !== button.dataset.gmKey) selection++;
        selectedKey = button.dataset.gmKey || '';
        renderList();
        renderDetail();
      });
    });
  }

  function sourceFor(person) {
    return (person?.sourceChatKeys || [])
      .find((key) => /^(group|private):\d+$/.test(String(key))) || '';
  }

  async function consolidatePerson(person) {
    const chatKey = sourceFor(person);
    const userId = String(person?.userId || '').trim();
    if (!chatKey || !/^\d{1,15}$/.test(userId)) {
      throw new Error('缺少可用于整理的来源会话或 QQ 号');
    }
    await api('/api/memory-files/consolidate', {
      method: 'POST',
      body: JSON.stringify({ chatKey, userIds: [userId], force: true })
    });
  }

  async function deletePerson(person) {
    const userId = String(person?.userId || '').trim();
    if (!/^\d{1,15}$/.test(userId)) throw new Error('缺少可删除的 QQ 号');
    // 按钮写的是"删除全部人物记忆"：走全局删除路由（该 QQ 在所有会话的印象一起删，服务端会先留快照）。
    // ⚠️ 别改回 /api/memory-files/<chat>/members/<uid>：那条路由的语义是"只清这个来源"，
    // 跨群合并过的人物会删不干净，用户以为删了其实还在。
    await api(`/api/memory-files/global/members/${userId}`, { method: 'DELETE', body: JSON.stringify({ confirm: true }) });
  }

  function renderDetail() {
    const box = document.getElementById('global-memory-detail');
    if (!box) return;
    const person = people.find((item) => item.key === selectedKey);
    if (!person) {
      setHtmlIfChanged(box, '<div class="empty-hint">← 选择人物查看全局长期记忆</div>', { force: true });
      return;
    }

    const sourceHtml = (person.sourceChatKeys || []).length
      ? person.sourceChatKeys.map((key) => `<span class="gm-chip">${esc(key)}</span>`).join('')
      : '<span class="muted">无来源记录</span>';
    const memories = person.impressions || [];
    const memoryHtml = memories.length
      ? memories.map((item) => {
          const sources = (item.sourceChatKeys || [])
            .map((key) => `<span class="gm-chip">${esc(key)}</span>`).join('');
          const at = Number(item.lastObservedAt) || Number(item.createdAt) || 0;
          return `<div class="gm-memory">
            <div class="gm-memory-content">${esc(item.content)}</div>
            <div class="gm-memory-meta">最近确认 ${esc(fmtTime(at))}
              <button class="btn btn-small" type="button" data-gm-delete-memory="${esc(item.content)}">删除这条</button>
            </div>
            <div>${sources || '<span class="muted">无来源</span>'}</div>
          </div>`;
        }).join('')
      : '<div class="gm-empty">这个人目前没有长期印象</div>';
    const manageable = /^\d{1,15}$/.test(String(person.userId || ''))
      && Boolean(sourceFor(person));

    // 备注编辑放在人物记忆页：memberNotes 是按 QQ 全局的人物级数据，与长期印象同一层级。
    // （会话记忆页那份"拉取群成员列表（编辑备注）"按上游设计被 CSS 隐藏，见 ui/session-memory-view.js。）
    const noteKey = /^\d{1,15}$/.test(String(person.userId || '')) ? String(person.userId) : '';
    const draft = drafts.get(noteKey);
    const savedNote = String(noteConfig?.memberNotes?.[noteKey] || '');
    const noteValue = draft?.value ?? savedNote;
    // 绑定实际显示的版本。轮询拿到新配置时，焦点保护可能仍把旧输入框留在页面上。
    let displayedEdit = draft?.edit || capture(noteKey);
    const ready = noteReady(displayedEdit);
    const noteHtml = noteKey ? `
      <div class="gm-section"><h3>备注（称呼/代号）</h3>
        <div class="gm-note-field">
          <input type="text" id="gm-note-input" maxlength="200" value="${esc(noteValue)}" placeholder="留空 = 不设备注（如 老王）" />
          <button class="btn btn-small" type="button" id="gm-note-save" ${ready ? '' : 'disabled'}>保存备注</button>
          <span class="gm-status" id="gm-note-status">${ready ? '' : refreshHint}</span>
        </div>
        <div class="gm-status">备注用于聊天记录、记忆与提示词里的称呼（与“会话记忆”页共用同一份数据）；在群里让机器人"以后叫他 X"，它记的也是这一份。</div>
      </div>` : '';

    const changedPerson = box.dataset?.gmPerson !== selectedKey;
    const rendered = setHtmlIfChanged(box, `
      <div class="detail-header">
        <h2>${esc(person.name || person.userId || '未知人物')}</h2>
        <div class="sub">${person.userId ? `QQ ${esc(person.userId)} · ` : ''}${memories.length} 条全局长期印象</div>
        <div class="gm-toolbar">
          <button class="btn btn-small" type="button" id="gm-consolidate" ${manageable ? '' : 'disabled'}>重新整理人物记忆</button>
          <button class="btn btn-small btn-danger" type="button" id="gm-delete" ${manageable ? '' : 'disabled'}>删除全部人物记忆</button>
          <span class="gm-status" id="gm-action-status"></span>
        </div>
      </div>
      <div class="gm-note">
        人物长期记忆按 QQ 全局统一；来源会话只用于证据追溯，不限制这条记忆在哪个群可见。<br>
        群聊/私聊自己的 handoff 已独立到“会话记忆”页，并继续严格按 chatKey 隔离。
      </div>
      ${noteHtml}
      <div class="gm-section"><h3>来源会话</h3><div>${sourceHtml}</div></div>
      <div class="gm-section"><h3>长期印象</h3>${memoryHtml}</div>`, { force: changedPerson });
    // 同 renderList：内容没变就别重挂监听（备注保存/整理/删除点一次会变成 N 次）。
    if (!rendered) return;

    const status = box.querySelector('#gm-action-status');
    if (box.dataset) box.dataset.gmPerson = selectedKey;
    const noteInput = box.querySelector('#gm-note-input');
    // 通用渲染器按控件 id 恢复输入，人物详情的同名控件只能取本人草稿。
    if (noteInput) noteInput.value = noteValue;
    const noteStatus = box.querySelector('#gm-note-status');
    const noteSave = box.querySelector('#gm-note-save');
    function startDraft() {
      const previous = drafts.get(noteKey);
      const entry = { edit: previous?.edit || displayedEdit, value: noteInput.value };
      drafts.set(noteKey, entry);
      return entry;
    }
    noteInput?.addEventListener('input', () => {
      const entry = startDraft();
      noteSave.disabled = !noteReady(entry.edit);
      noteStatus.textContent = noteSave.disabled ? refreshHint : '尚未保存';
    });
    noteSave?.addEventListener('click', async () => {
      const page = state.memoryPageEpoch;
      const target = selection;
      const entry = startDraft();
      const current = () => inPage(page) && selection === target && selectedKey === noteKey
        && drafts.get(noteKey) === entry && document.getElementById('global-memory-detail') === box
        && box.querySelector('#gm-note-input') === noteInput && noteInput.value === entry.value;
      if (!current() || !noteReady(entry.edit)) return;
      noteSave.disabled = true;
      noteStatus.textContent = '保存中…';
      try {
        const result = await saveMemberNote(noteKey, entry.value, entry.edit);
        if (!current()) return;
        drafts.delete(noteKey);
        noteInput.value = result.note;
        noteStatus.textContent = result.note ? '已保存' : result.hadNote ? '已删除' : '本来就没有备注';
        acceptConfig(result.config);
        displayedEdit = capture(noteKey);
        box.__renderedHtml = '';
        noteSave.disabled = !noteReady(displayedEdit);
      } catch (error) {
        if (!current()) return;
        noteStatus.textContent = error.message;
        entry.edit.stale = ['CONFIG_STALE', 'CONFIG_RECEIPT'].includes(error.code);
        noteSave.disabled = entry.edit.stale;
      }
    });
    box.querySelector('#gm-consolidate')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      if (status) status.textContent = '已提交整理任务…';
      try {
        await consolidatePerson(person);
        if (status) status.textContent = '整理中，完成后会自动刷新';
        setTimeout(() => loadGlobalMemory(true), 2500);
        setTimeout(() => loadGlobalMemory(true), 7000);
      } catch (error) {
        if (status) status.textContent = `整理失败：${error?.message || error}`;
        button.disabled = false;
      }
    });
    box.querySelector('#gm-delete')?.addEventListener('click', async (event) => {
      if (!await askForConfirmation(`确定删除 ${person.name || person.userId} 的全部全局人物记忆？她在所有会话里的印象都会删掉（服务端会留一份可回滚快照），聊天记录不受影响。`)) return;
      const button = event.currentTarget;
      button.disabled = true;
      if (status) status.textContent = '正在删除…';
      try {
        await deletePerson(person);
        selectedKey = '';
        await loadGlobalMemory(true);
      } catch (error) {
        if (status) status.textContent = `删除失败：${error?.message || error}`;
        button.disabled = false;
      }
    });
    box.querySelectorAll('[data-gm-delete-memory]').forEach((button) => {
      button.addEventListener('click', async () => {
        const content = button.dataset.gmDeleteMemory || '';
        if (!content || !await askForConfirmation('删除这条长期印象？服务端会留一份可回滚快照。')) return;
        button.disabled = true;
        if (status) status.textContent = '正在删除这条印象…';
        try {
          await api(`/api/memory-files/global/members/${person.userId}`, {
            method: 'DELETE',
            body: JSON.stringify({ confirm: true, content })
          });
          await loadGlobalMemory(true);
        } catch (error) {
          if (status) status.textContent = `删除失败：${error?.message || error}`;
          button.disabled = false;
        }
      });
    });
  }

  async function loadGlobalMemory(force = false, readNotes = true) {
    const ui = viewParts();
    if (!ui || state.tab !== 'people-memory') return;
    const seq = ++loadSeq;
    const page = state.memoryPageEpoch;
    const current = () => inPage(page) && seq === loadSeq && ui.items === viewParts()?.items;
    const read = readNotes ? ++noteRead : 0;
    if (force || !people.length) {
      // 占位符必须走 setBoxError：它会把 __renderedHtml 清掉。直接写 innerHTML 的话，
      // 强制刷新时数据若没变，setHtmlIfChanged 会判成"没变化"跳过重画 —— 占位符就永远
      // 留在列表里（点「刷新」后卡在"正在读取…"，只有 F5 能救；dom-util 的注释里写过
      // 同一个坑，2026-10-12 复审）。
      setBoxError(ui.items, '<div class="gm-empty">正在读取全局人物记忆…</div>');
    }
    try {
      const [next, config] = await Promise.all([
        fetchPeople(current), readNotes && api('/api/config', { cache: 'no-store' }).catch(() => null)
      ]);
      if (!current()) return;
      if (anyDraft?.pending && anyDraft.page !== page) {
        anyDraft.pending = false;
        anyDraft.edit.stale = true;
      }
      if (read && read === noteRead) acceptConfig(config);
      people = next;
      if (selectedKey && !people.some((item) => item.key === selectedKey)) {
        selection++;
        selectedKey = '';
      }
      renderList();
      renderDetail();
    } catch (error) {
      if (!current()) return;
      setBoxError(ui.items, `<div class="gm-empty">加载失败：${esc(error?.message || error)}</div>`);
    }
  }

  function activateIfNeeded() {
    const view = document.getElementById('view-people-memory');
    if (!view?.classList.contains('active')) return;
    loadGlobalMemory(false);
  }

  async function searchMemory() {
    const input = document.getElementById('gm-search-query');
    const box = document.getElementById('gm-search-results');
    const button = document.getElementById('gm-search-btn');
    if (!input || !box || !button) return;
    const query = String(input.value || '').trim();
    if (!query) {
      box.innerHTML = '<div class="gm-empty">输入关键词或短句再搜索。</div>';
      return;
    }
    const person = people.find((item) => item.key === selectedKey);
    const chatKey = person ? sourceFor(person) : '';
    button.disabled = true;
    box.innerHTML = '<div class="gm-empty">正在检索…</div>';
    try {
      const params = new URLSearchParams({ query, limit: '8' });
      if (chatKey) params.set('chatKey', chatKey);
      const result = await api(`/api/memory/search?${params}`);
      const rows = Array.isArray(result?.results) ? result.results : [];
      box.innerHTML = rows.length ? rows.map((entry) => `
        <div class="gm-search-result">
          <strong>${esc(entry.target || entry.userId || '某人')}</strong>
          <p>${esc(entry.content || '')}</p>
          <small>${esc(fmtTime(entry.lastObservedAt || entry.createdAt))} · 相关度 ${Number(entry.score || 0).toFixed(2)}${entry.origin === 'manual' ? ' · 手写' : ''}</small>
        </div>`).join('') : '<div class="gm-empty">没有找到相关记忆；换一个更具体的关键词/人名再试。</div>';
    } catch (error) {
      box.innerHTML = `<div class="gm-empty">检索失败：${esc(error?.message || error)}</div>`;
    } finally {
      button.disabled = false;
    }
  }

  document.getElementById('gm-search-btn')?.addEventListener('click', searchMemory);
  document.getElementById('gm-search-query')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); void searchMemory(); }
  });
  document.getElementById('gm-search-clear')?.addEventListener('click', () => {
    const input = document.getElementById('gm-search-query');
    const box = document.getElementById('gm-search-results');
    if (input) input.value = '';
    if (box) box.innerHTML = '';
  });

  // 只有明确核对服务器现值，才可把被拒绝的草稿作为新编辑继续。轮询永远不换版。
  async function reviewStaleNotes() {
    const page = state.memoryPageEpoch;
    const target = selection;
    const request = loadSeq + 1;
    await loadGlobalMemory(true);
    const current = () => inPage(page) && request === loadSeq && target === selection;
    if (!current() || !noteReady(capture(''))) return;
    const config = noteConfig;
    for (const entry of [drafts.get(selectedKey), anyDraft]) {
      if (!entry || noteReady(entry.edit)) continue;
      const key = entry.edit?.key || entry.key;
      if (!/^\d{1,15}$/.test(key || '')) continue;
      const saved = config.memberNotes?.[key] || '（无）';
      const accepted = await askForConfirmation(`QQ ${key} 当前备注为“${saved}”。以此为准继续编辑保留的草稿？确认后仍需手动保存。`);
      if (!current() || config !== noteConfig) return;
      if (!accepted || (entry !== drafts.get(selectedKey) && entry !== anyDraft)) continue;
      entry.edit = capture(key);
      syncAnyButton();
      if (entry === anyDraft) anyStatus.textContent = '已核对，尚未保存';
      else renderDetail();
    }
  }
  document.getElementById('gm-refresh')?.addEventListener('click', reviewStaleNotes);

  // 按 QQ 设备注：名单里只有"进过记忆库的人"（说过话的），没说过话的群友靠这一行补上。
  const anyQQ = document.getElementById('gm-anynote-qq');
  const anyText = document.getElementById('gm-anynote-text');
  const anyButton = document.getElementById('gm-anynote-save');
  const anyStatus = document.getElementById('gm-anynote-status');
  let anyDraft;
  let anySeq = 0;
  function syncAnyButton() {
    if (!anyButton || anyDraft?.pending) return;
    anyButton.disabled = !noteReady(anyDraft ? anyDraft.edit : capture(''));
    if (anyButton.disabled) anyStatus.textContent = refreshHint;
    else if (anyStatus.textContent === refreshHint) anyStatus.textContent = '';
  }
  function captureAny() {
    const key = anyQQ.value.trim();
    // 换号甚至换回同一号码时也保留整次编辑的原版，避免借用期间轮询的结果。
    const edit = anyDraft?.edit ? { ...anyDraft.edit, key } : capture(key);
    anyDraft = { key, edit };
    anySeq++;
    const existing = edit?.config?.memberNotes?.[key];
    anyStatus.textContent = existing ? '尚未保存，原备注：' + existing : '尚未保存';
    syncAnyButton();
  }
  anyText?.addEventListener('input', captureAny);
  anyQQ?.addEventListener('input', captureAny);
  syncAnyButton();
  anyButton?.addEventListener('click', async () => {
    const status = anyStatus;
    const qq = anyQQ.value.trim();
    const value = anyText.value;
    const note = value.trim();
    if (!/^\d{1,15}$/.test(qq)) {
      status.textContent = 'QQ 号要填纯数字';
      return;
    }
    if (!anyDraft) captureAny();
    if (anyDraft.key !== qq || !noteReady(anyDraft.edit)) {
      status.textContent = refreshHint;
      anyButton.disabled = true;
      return;
    }
    const seq = ++anySeq;
    const page = state.memoryPageEpoch;
    const current = () => inPage(page) && seq === anySeq && anyQQ.value.trim() === qq && anyText.value === value
      && document.getElementById('gm-anynote-save') === anyButton;
    if (!current()) return;
    anyDraft.page = page;
    anyDraft.pending = true;
    anyButton.disabled = true;
    status.textContent = '保存中…';
    try {
      const result = await saveMemberNote(qq, note, anyDraft.edit);
      if (!current()) return;
      anyDraft = null;
      anyText.value = '';
      acceptConfig(result.config);
      // 备注（memberNotes）与长期印象是两回事：设备注不会让人进上面的名单（名单只列有印象的人）。
      // 不分开说的话，给"还没有印象"的人设完备注看起来像操作没生效（2026-10-13 反馈）。
      // 只断言按 QQ 能确定的事：名单里有没有这个 QQ。名单里可能有按名字存的旧条目（没有 QQ，
      // 那是另一个人），说"不在名单里"不算错，但也别据此断言"他没有长期印象"。
      const inRoster = people.some((person) => String(person.userId || '') === qq);
      if (status) {
        status.textContent = note
          ? (inRoster ? `已保存：${qq}` : `备注已保存：${qq}（上面的名单里没有这个 QQ —— 有长期印象的人按 QQ 列出）`)
          : (result?.hadNote ? `已删除：${qq}` : `本来就没有备注：${qq}`);
      }
      renderDetail();
    } catch (error) {
      if (!current()) return;
      anyDraft.pending = false;
      anyDraft.edit.stale = ['CONFIG_STALE', 'CONFIG_RECEIPT'].includes(error.code);
      syncAnyButton();
      status.textContent = error.message;
    }
  });
  // ── 新建人物印象 ────────────────────────────────────────────────────────
  //  长期印象按 QQ 全局存，但每条都要挂在某个来源会话上（存储层就是这么建的），所以这里
  //  必须让用户选一个来源会话。名单只列"有印象的人"，还没有印象的人从这儿补 —— 控制台
  //  别处没有可用的建印象入口（会话记忆页那两个按钮按上游设计被 CSS 隐藏了）。
  const chatLabel = (key) => {
    const [kind, id] = String(key).split(':');
    return kind === 'private' ? `私聊 ${id}` : `群 ${id}`;
  };
  async function fillNewImpressionChats() {
    const select = document.getElementById('gm-newimp-chat');
    if (!select || select.dataset.filled === '1') return;
    let cfg = state.config;
    if (!cfg?.allow) { try { cfg = await api('/api/config'); } catch { cfg = cfg || null; } }
    const keys = [
      ...((cfg?.allow?.groups || []).map((id) => `group:${String(id)}`)),
      ...((cfg?.allow?.private || []).map((id) => `private:${String(id)}`))
    ];
    if (!keys.length) {
      // 配置还没读到（或白名单本来就空）时**不**钉 filled：配置恢复后再展开要能重填。
      select.innerHTML = '<option value="">（还没读到白名单会话）</option>';
      return;
    }
    select.innerHTML = keys.map((key) => `<option value="${esc(key)}">${esc(chatLabel(key))}</option>`).join('');
    select.dataset.filled = '1';
  }

  const newImpressionDetails = document.getElementById('gm-newimp');
  newImpressionDetails?.addEventListener('toggle', (event) => {
    if (event.target?.open) fillNewImpressionChats();
  });
  // Firefox 会把 <details> 的展开态带过刷新：首次渲染就已经展开时不会再触发 toggle，
  // 不补这一下下拉就是空的（点保存只会得到"先选一个来源会话"）。
  if (newImpressionDetails?.open) fillNewImpressionChats();

  const newSave = document.getElementById('gm-newimp-save');
  const newStatus = document.getElementById('gm-newimp-status');
  const newFields = ['qq', 'chat', 'text'].map(id => document.getElementById('gm-newimp-' + id));
  let newSeq = 0;
  function editImpression() {
    newSeq++;
    newSave.disabled = false;
    newStatus.textContent = '尚未保存';
  }
  for (const node of newFields) {
    node?.addEventListener('input', editImpression);
    node?.addEventListener('change', editImpression);
  }
  document.getElementById('gm-newimp-save')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const status = document.getElementById('gm-newimp-status');
    const qq = String(document.getElementById('gm-newimp-qq')?.value || '').trim();
    const chatKey = String(document.getElementById('gm-newimp-chat')?.value || '').trim();
    const lines = String(document.getElementById('gm-newimp-text')?.value || '')
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!/^\d{1,15}$/.test(qq)) { if (status) status.textContent = 'QQ 号要填纯数字'; return; }
    if (!/^(group|private):\d+$/.test(chatKey)) { if (status) status.textContent = '先选一个来源会话'; return; }
    if (!lines.length) { if (status) status.textContent = '印象内容不能为空（一行一条）'; return; }
    const page = state.memoryPageEpoch;
    const seq = ++newSeq;
    const values = newFields.map(node => node.value);
    const current = () => inPage(page) && seq === newSeq && button === document.getElementById('gm-newimp-save')
      && newFields.every((node, i) => node.value === values[i]);
    if (!current()) return;
    button.disabled = true;
    status.textContent = '保存中…';
    try {
      // 这条接口是"整体替换"语义，基线必须取**服务端此刻**的印象 —— 不能只信页面上那份名单：
      // 用户填表这几秒里，机器人（memory_append）或自动整理都可能刚写进新印象，拿缓存的名单当基线
      // 会把那条静默删掉，页面还回报"已保存"。与 orchestrator 写回前重读现值是同一口径。
      // 详情接口给的是**该人物的全局印象**（members(chatKey) 返回的是整份成员，不只是本会话的来源）。
      const detail = await api(`/api/memory-files/${chatKey.replace(':', '_')}`).catch(() => null);
      if (!current()) return;
      if (!Array.isArray(detail?.members)) throw new Error('无法读取最新印象，已中止。');
      const serverNow = (Array.isArray(detail?.members) ? detail.members : [])
        .find((member) => String(member.userId || '') === qq);
      // 目标会话尚无此人时，保留其他会话中已知的全局印象。
      const base = serverNow ? serverNow.impressions
        : people.find((person) => String(person.userId || '') === qq)?.impressions;
      const known = (base || []).map((entry) => String(entry?.content || '').trim()).filter(Boolean);
      const merged = [...new Set([...known, ...lines])];
      const result = await api(`/api/memory-files/${chatKey.replace(':', '_')}/members/${qq}`, {
        method: 'PUT',
        body: JSON.stringify({ name: '', impressions: merged })
      });
      if (!current()) return;
      if (result?.ok !== true || result.member?.userId !== qq || !Array.isArray(result.member.impressions)) {
        throw new Error('没有收到完整印象回执，请刷新核对。');
      }
      // 服务端会截到上限（每位默认最多 50 条）且**截的是尾部**（新加的行排在最后）：不回读就会
      // "输入框清空了 + 提示已保存"，用户以为写进去了（2026-10-14 复审 P2）。
      const kept = result.member.impressions.length;
      if (kept < merged.length) {
        if (status) status.textContent = `只写进去 ${kept} 条（服务端上限 50 条）：这次要加的排在末尾被截掉了，先删几条旧的再试；输入框里还留着`;
        return;
      }
      if (status) status.textContent = `已保存：${qq}（来源 ${chatKey}）`;
      newFields[2].value = '';
      button.disabled = false;
      await loadGlobalMemory(true, false);
    } catch (error) {
      if (!current()) return;
      status.textContent = error.message;
      button.disabled = false;
    } finally {
      if (current()) button.disabled = false;
    }
  });

  document.querySelector('[data-tab="people-memory"]')?.addEventListener('click', () => {
    // app.js 的通用 tab handler 先完成视图切换；随后刷新人物全局视图。
    setTimeout(() => loadGlobalMemory(true), 0);
  });

  window.addEventListener('focus', activateIfNeeded);
  setInterval(() => {
    const view = document.getElementById('view-people-memory');
    if (view?.classList.contains('active')) loadGlobalMemory(false);
  }, 15000);
})();
