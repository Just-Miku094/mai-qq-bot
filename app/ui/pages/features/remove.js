import { api } from '../../core/api.js';

async function removeAssetRecord(kind, entry, cardEl, {
  loadIdentityFeaturePage, askForConfirmation, fmtTok, state, renderAssetObservatory,
  loadAssetObservatory
}) {
  const label = kind === 'stickers'
    ? (entry.localNote || entry.desc || entry.id)
    : kind === 'slang'
      ? entry.content
      : kind === 'identities'
        ? (entry.primaryName || entry.userId)
        : (entry.name || entry.userId);
  if (!await askForConfirmation(`确定从 AI 资产中删除“${label}”？`)) return;
  let path;
  let body = { confirm: true };
  if (kind === 'stickers') path = `/api/assets/stickers/${encodeURIComponent(entry.id)}`;
  else if (kind === 'slang') path = `/api/assets/slang/${encodeURIComponent(entry.id)}`;
  else if (kind === 'identities') path = `/api/assets/identities/${encodeURIComponent(entry.userId)}`;
  else {
    path = '/api/assets/memory';
    body = { ...body, chatKey: entry.chatKey, userId: entry.userId };
  }
  // 删除在途标记：服务端是「先广播 SSE、后回 HTTP 响应」，SSE 的 delete 事件会比
  // 本响应先到 —— 若不挡住，asset-update 监听器会在这里的本地摘除完成前触发
  // 整格重渲染（缩略图全部重闪）并把概览计数减两次（2026-10-02 用户实测「等好久才消失」）。
  // 身份/记忆也一并标记：它们的删除不走就地摘除，但回声（identity-pilot-update）会在
  // 响应落地前先把身份页整页重拉一次，叠上删除收尾的重拉同样是两次（2026-10-02 复审）。
  const inFlight = { kind, id: String(entry.id ?? entry.userId ?? '') };
  state.assetDeleteInFlight = inFlight;
  try {
    const result = await api(path, { method: 'DELETE', body: JSON.stringify(body) });
      // 就地摘除（2026-10-02 用户反馈）：重拉整页会把缩略图全部重闪一遍、滚动位置被顶回去，
      // 看起来就像整页刷新。stickers 改为：本地状态摘掉这一条 + 概览计数就地减一 + 直接移除
      // 卡片节点 —— 不重拉接口、不重渲染网格，剩下的图纹丝不动；拿不到卡片节点才退回重渲染。
      // 其余类别维持重拉路径。
      const scrollY = window.scrollY ?? 0;
      if (kind === 'stickers') {
        let removed = false;
        if (state.assetDetail && Array.isArray(state.assetDetail.entries)) {
          const deletedKey = String(entry.id ?? '');
          const before = state.assetDetail.entries.length;
          state.assetDetail = {
            ...state.assetDetail,
            entries: state.assetDetail.entries.filter((item) => String(item.id ?? '') !== deletedKey),
          };
          removed = state.assetDetail.entries.length !== before;
        }
        // 只在确实从本地列表里摘掉了这条时才减计数：并发删另一张 / 中途刷新过时，条目可能
        // 已不在列表，而 SSE 的路径已经处理过计数，再减一次会少 1（2026-10-02 复审）。
        if (removed && state.assetOverview?.stickers && typeof state.assetOverview.stickers.total === 'number') {
          state.assetOverview.stickers.total = Math.max(0, state.assetOverview.stickers.total - 1);
        }
        // 卡片节点可能已被后续重渲染替换（脱离文档）——此时 remove() 只会删到旧节点、
        // 新卡片成残影；用 isConnected 判活，拿不准就退回重渲染（2026-10-02 复审）。
        if (cardEl && typeof cardEl.remove === 'function' && cardEl.isConnected !== false) {
          cardEl.remove();
          const countEl = document.querySelector('.asset-summary-item[data-asset-kind="stickers"] strong');
          if (countEl) countEl.textContent = fmtTok(state.assetOverview?.stickers?.total ?? 0);
        } else {
          renderAssetObservatory();
        }
      } else if (state.tab === 'identity') {
        state.assetOverview = null;
        state.assetDetail = null;
        await loadIdentityFeaturePage();
      } else {
        await loadAssetObservatory();
      }
      window.scrollTo?.(0, scrollY);
      if (result?.cleanupPending) {
        alert(result.warning || '资产已删除，但图片文件仍待清理');
      }
    } catch (error) {
      alert(`删除失败：${error.message}`);
    } finally {
      if (state.assetDeleteInFlight === inFlight) state.assetDeleteInFlight = null;
    }
  }

export { removeAssetRecord };
