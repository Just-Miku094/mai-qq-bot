import { activateView, syncSideNav } from '../core/side-nav.js';
import { loadSocialTopologyPage } from './social-topology.js';

function activateConsoleTab(name, {
  hasUnsavedModelReplacement, askForConfirmation, state, loadChats, loadOverview, loadAssetObservatory,
  loadSlangFeaturePage, loadMemoryView, loadLivingMemoryPage, loadPluginsPage, stopQrPoll, refreshPendingBadge,
  loadSkillsPage, leaveSessionView, loadSessions, resetMenuReveal, loadUsageView, loadFriendFeaturePage,
  switchTab, loadControlHub, loadSettings, loadIdentityFeaturePage, loadIncidentFeaturePage
}) {
  // 点击当前已激活的**设置**页签时不要 loadSettings()：那会重建表单，把用户刚改、
  // 尚未保存的输入静默冲掉（2026-10-31 盲审 P2）。其它页签保持原有刷新语义，
  // 首屏/测试也可能需要靠 switchTab 初始化侧栏滑块。
  if (state.tab === name && name === 'settings' && (state.settingsDirty || hasUnsavedModelReplacement())) return;
  // 统一守卫：所有入口（页签点击、待批徽标、实验页跳转）都经过这里，
  // 不能只挂在 .tab 的 click 上，否则别的入口会静默丢掉未保存的设置。
  if (state.tab === 'settings' && name !== 'settings' && (state.settingsDirty || hasUnsavedModelReplacement()) && !state.switchTabBypass) {
    void askForConfirmation('设置页有未保存的改动，离开后会丢失。确定离开？').then((ok) => {
      if (!ok) return;
      state.switchTabBypass = true;
      try { switchTab(name); } finally { state.switchTabBypass = false; }
    });
    return;
  }
  // 离开插件页时停掉扫码轮询：设置块会随着页面切换消失，但定时器原本会继续
  // 每 3 秒打一次 /api/plugins/call，最长打到二维码过期。
  if (state.tab === 'plugins' && name !== 'plugins') stopQrPoll();
  if (state.tab === 'sessions' && name !== 'sessions') leaveSessionView();
  if (state.tab !== name && ['memory', 'people-memory'].includes(state.tab)) {
    state.memoryPageEpoch = (state.memoryPageEpoch || 0) + 1;
  }
  activateView(name, state.tab);
  if (state.tab === 'settings' && name !== 'settings') state.settingsFormEpoch++;
  state.tab = name;
  // 侧栏：把"会滑动的选中块"挪到新页签上，并同步 aria-current（都按 .active 现推，见 core/side-nav.js）
  syncSideNav();
  if (name === 'overview') loadOverview();
  if (name === 'control') loadControlHub();
  if (name === 'sessions') loadSessions();
  if (name === 'chats') loadChats();
  if (name === 'memory') loadMemoryView();
  if (name === 'living-memory') loadLivingMemoryPage({ force: true });
  if (name === 'identity') loadIdentityFeaturePage();
  if (name === 'friends') loadFriendFeaturePage();
  if (name === 'social') loadSocialTopologyPage();
  if (name === 'slang') loadSlangFeaturePage();
  if (name === 'incidents') loadIncidentFeaturePage();
  if (name === 'assets') loadAssetObservatory();
  if (name === 'skills') loadSkillsPage();
  if (name === 'plugins') loadPluginsPage({ force: true });
  void refreshPendingBadge();
  if (name === 'usage') loadUsageView({ force: true });
  if (name === 'settings') {
    // 进设置页时忘掉"这个分区已经露过脸"：用户可能手动把菜单滚走了，当前项得再带进视野一次
    resetMenuReveal();
    return loadSettings();
  }
}

export { activateConsoleTab };
