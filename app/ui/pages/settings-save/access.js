'use strict';

function collectModerationDraft({ patch, c, val, chk, parseList }) {
  patch.moderation = {
    ...(c.moderation || {}),
    enabled: chk('#cfg-moderation-enabled', c.moderation?.enabled !== false),
    actions: {
      ban: chk('#cfg-moderation-ban', c.moderation?.actions?.ban !== false),
      kick: chk('#cfg-moderation-kick', c.moderation?.actions?.kick !== false),
      recall: chk('#cfg-moderation-recall', c.moderation?.actions?.recall !== false),
      admin: chk('#cfg-moderation-admin', c.moderation?.actions?.admin !== false)
    },
    groups: parseList(val('#cfg-moderation-groups', (c.moderation?.groups || []).join(',')))
  };
  patch.admin = {
    ...(c.admin || {}),
    groupCommands: {
      enabled: chk('#cfg-admin-group-commands', c.admin?.groupCommands?.enabled === true),
      chats: parseList(val('#cfg-admin-group-chats', (c.admin?.groupCommands?.chats || []).join(',')))
    }
  };
}

function collectAccessListsDraft({ patch, c, val, $, parseList }) {
  patch.allow = {
    groups: parseList(val('#cfg-allowgroups', (c.allow?.groups || []).join(','))),
    private: parseList(val('#cfg-allowprivate', (c.allow?.private || []).join(',')))
  };
  // deny 现在有独立控件。控件缺失（旧页面/渲染失败）时**不能**写空数组：
  // updateConfig 对数组是整体替换，会把 --import-bridge / 手改 config.json 配的屏蔽名单清空。
  const denyGroupsBox = $('#cfg-denygroups');
  const denyPrivateBox = $('#cfg-denyprivate');
  if (denyGroupsBox || denyPrivateBox) {
    patch.deny = {
      groups: denyGroupsBox
        ? parseList(val('#cfg-denygroups', (c.deny?.groups || []).join(',')))
        : (c.deny?.groups || []),
      private: denyPrivateBox
        ? parseList(val('#cfg-denyprivate', (c.deny?.private || []).join(',')))
        : (c.deny?.private || [])
    };
  }
  // 原先这里硬编码 false：只要点过保存就把该开关永久重置，
  // 而 UI 里根本没有输入控件 —— 只能手改 JSON，改完一保存就丢。改为读取复选框。
  const allowAllBox = $('#cfg-allowallwhenempty');
  patch.allowAllWhenEmpty = allowAllBox ? !!allowAllBox.checked : (c.allowAllWhenEmpty === true);
}

export { collectModerationDraft, collectAccessListsDraft };
