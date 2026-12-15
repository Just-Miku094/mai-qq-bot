import {
  cancelOpenFriendArtifacts, isIdentityAssetDeleted as hasIdentityAssetTombstone
} from './identity-asset-deletion.js';
import { cleanMemory, cleanName, identityPersonView, normalizeUin } from './identity-views.js';

function upsertIdentityAsset(db, {
  userId,
  primaryName = '',
  chatKey = '',
  isFriend = false,
  profileNote = '',
  now = Date.now()
}) {
  const uin = normalizeUin(userId);
  const name = cleanName(primaryName);
  if (!uin) throw new Error('人物 QQ 号必须为正整数');
  if (!name) throw new Error('人物名称不能为空');
  if (hasIdentityAssetTombstone(db, uin)) throw new Error('这个人物已被管理员删除，不能再编辑或重建');
  const existing = db.prepare(
    'SELECT profile_json FROM people WHERE uin=?'
  ).get(uin);
  const existingSource = db.prepare(`
      SELECT chat_key FROM identity_sources
      WHERE uin=? ORDER BY last_seen_at DESC LIMIT 1
    `).get(uin);
  const source = String(chatKey || existingSource?.chat_key || '').trim();
  if (source && !/^(group|private):\d+$/.test(source)) {
    throw new Error('来源会话格式必须为 group:<群号> 或 private:<QQ号>');
  }
  if (!existing && !source) throw new Error('新增人物必须指定来源会话');
  let profile = {};
  try {
    const parsed = JSON.parse(existing?.profile_json || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) profile = parsed;
  } catch { /* replace malformed profile with a clean object */ }
  const note = cleanMemory(profileNote);
  if (note) profile.note = note;
  else delete profile.note;
  const profileJson = JSON.stringify(profile);

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
        INSERT INTO identity_asset_overrides (
          uin, primary_name, profile_json, is_friend, source_chat_key,
          deleted, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(uin) DO UPDATE SET
          primary_name=excluded.primary_name,
          profile_json=excluded.profile_json,
          is_friend=excluded.is_friend,
          source_chat_key=excluded.source_chat_key,
          deleted=0,
          updated_at=excluded.updated_at
      `).run(uin, name, profileJson, isFriend ? 1 : 0, source, now, now);
    db.prepare(`
        INSERT INTO people (
          uin, primary_name, first_seen_at, last_seen_at, message_count, chat_count,
          is_friend, legacy_memory_count, profile_json, profile_updated_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, 0, 0, ?, 0, ?, ?, ?, ?)
        ON CONFLICT(uin) DO UPDATE SET
          primary_name=excluded.primary_name,
          is_friend=excluded.is_friend,
          profile_json=excluded.profile_json,
          profile_updated_at=excluded.profile_updated_at,
          updated_at=excluded.updated_at
      `).run(uin, name, now, now, isFriend ? 1 : 0, profileJson, now, now, now);
    if (source) {
      db.prepare(`
          INSERT INTO identity_sources (
            uin, chat_key, message_count, first_seen_at, last_seen_at
          ) VALUES (?, ?, 0, ?, ?)
          ON CONFLICT(uin, chat_key) DO NOTHING
        `).run(uin, source, now, now);
      db.prepare(`
          UPDATE people SET chat_count=(
            SELECT COUNT(*) FROM identity_sources WHERE identity_sources.uin=people.uin
          ) WHERE uin=?
        `).run(uin);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const row = db.prepare(`
      SELECT p.*,
        1 AS manually_managed,
        COALESCE(o.source_chat_key, '') AS manual_source_chat_key
      FROM people p
      JOIN identity_asset_overrides o ON o.uin=p.uin AND o.deleted=0
      WHERE p.uin=?
    `).get(uin);
  const aliases = db.prepare(`
      SELECT alias, chat_key AS chatKey, seen_count AS seenCount,
        first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt
      FROM identity_aliases WHERE uin=?
      ORDER BY last_seen_at DESC, seen_count DESC
    `).all(uin);
  return identityPersonView(row, aliases);
}

function isIdentityAssetDeleted(db, userId) {
  const uin = normalizeUin(userId);
  return uin ? hasIdentityAssetTombstone(db, uin) : false;
}

function deleteIdentityAsset(db, userId, now = Date.now()) {
  const uin = normalizeUin(userId);
  if (!uin) throw new Error('人物 QQ 号必须为正整数');
  const existing = db.prepare('SELECT 1 FROM people WHERE uin=?').get(uin);
  if (!existing) return false;
  db.exec('BEGIN IMMEDIATE');
  try {
    // 墓碑先落库：同一个事务里后续的取消/删除都基于它，避免并发链路
    // （friend_add 事件、启动重排）在事务提交前又把人加回白名单。
    db.prepare(`
        INSERT INTO identity_asset_overrides (
          uin, primary_name, profile_json, is_friend, source_chat_key,
          deleted, created_at, updated_at
        ) VALUES (?, '', '{}', NULL, '', 1, ?, ?)
        ON CONFLICT(uin) DO UPDATE SET
          deleted=1,
          updated_at=excluded.updated_at
      `).run(uin, now, now);
    // 留下现有 allow.private（删人物 ≠ 拉黑），但终止待批请求，防止批准后又被自动加白。
    cancelOpenFriendArtifacts(db, uin, now);
    db.prepare('DELETE FROM friend_proposals WHERE uin=?').run(uin);
    db.prepare('DELETE FROM people WHERE uin=?').run(uin);
    db.exec('COMMIT');
    return true;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export {
  deleteIdentityAsset, isIdentityAssetDeleted, upsertIdentityAsset
};
