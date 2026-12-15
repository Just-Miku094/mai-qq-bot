function normalizeUin(value) {
  const uin = String(value ?? '').trim();
  return /^\d{1,15}$/.test(uin) && Number(uin) > 0 ? uin : '';
}

function cleanName(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function cleanMemory(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

function proposalView(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    userId: String(row.uin),
    primaryName: String(row.primary_name || ''),
    sourceChatKey: String(row.source_chat_key || ''),
    reasonCode: String(row.reason_code || ''),
    reason: String(row.reason || ''),
    verificationMessage: String(row.verification_message || ''),
    status: String(row.status || ''),
    createdAt: Number(row.created_at) || 0,
    decidedAt: Number(row.decided_at) || 0,
    decidedBy: String(row.decided_by || ''),
    notifiedAt: Number(row.notified_at) || 0,
    notifyError: String(row.notify_error || ''),
    cooldownUntil: Number(row.cooldown_until) || 0,
    dispatchAttemptId: String(row.dispatch_attempt_id || ''),
    dispatchStartedAt: Number(row.dispatch_started_at) || 0,
    dispatchedAt: Number(row.dispatched_at) || 0,
    dispatchError: String(row.dispatch_error || ''),
    opportunityId: String(row.opportunity_id || ''),
    updatedAt: Number(row.updated_at) || 0
  };
}

function incomingRequestView(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    userId: String(row.uin),
    primaryName: String(row.primary_name || ''),
    comment: String(row.comment || ''),
    status: String(row.status || ''),
    decision: String(row.decision || ''),
    cancelReason: String(row.cancel_reason || ''),
    createdAt: Number(row.created_at) || 0,
    decidedAt: Number(row.decided_at) || 0,
    decidedBy: String(row.decided_by || ''),
    notifiedAt: Number(row.notified_at) || 0,
    notifyError: String(row.notify_error || ''),
    actionAttemptId: String(row.action_attempt_id || ''),
    actionStartedAt: Number(row.action_started_at) || 0,
    actionCompletedAt: Number(row.action_completed_at) || 0,
    actionError: String(row.action_error || ''),
    whitelistApplied: Boolean(row.whitelist_applied),
    whitelistError: String(row.whitelist_error || ''),
    updatedAt: Number(row.updated_at) || 0
  };
}

function parseJsonObject(value, fallback = {}) {
  try {
    const parsed = JSON.parse(String(value || ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : fallback;
  } catch {
    return fallback;
  }
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(String(value || ''));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function friendOpportunityView(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    accountUin: String(row.account_uin || ''),
    userId: String(row.uin),
    primaryName: String(row.primary_name || ''),
    sourceChatKey: String(row.source_chat_key || ''),
    parentSessionId: String(row.parent_session_id || ''),
    triggerKey: String(row.trigger_key || ''),
    triggerMessageIds: parseJsonArray(row.trigger_message_ids),
    triggerReason: String(row.trigger_reason || ''),
    status: String(row.status || ''),
    reason: String(row.reason || ''),
    probability: Number(row.probability) || 0,
    randomValue: Number(row.random_value) || 0,
    eligibility: parseJsonObject(row.eligibility_json),
    config: parseJsonObject(row.config_json),
    review: parseJsonObject(row.review_json),
    usage: parseJsonObject(row.usage_json),
    model: String(row.model || ''),
    proposalId: String(row.proposal_id || ''),
    createdAt: Number(row.created_at) || 0,
    startedAt: Number(row.started_at) || 0,
    completedAt: Number(row.completed_at) || 0,
    updatedAt: Number(row.updated_at) || 0
  };
}

function identityPersonView(row, aliases = []) {
  if (!row) return null;
  let profile = {};
  try {
    const value = JSON.parse(row.profile_json || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) profile = value;
  } catch { /* keep empty */ }
  return {
    userId: String(row.uin),
    primaryName: String(row.primary_name || ''),
    firstSeenAt: Number(row.first_seen_at) || 0,
    lastSeenAt: Number(row.last_seen_at) || 0,
    messageCount: Number(row.message_count) || 0,
    chatCount: Number(row.chat_count) || 0,
    isFriend: Boolean(row.is_friend),
    manuallyManaged: Boolean(row.manually_managed),
    sourceChatKey: String(row.manual_source_chat_key || ''),
    legacyMemoryCount: Number(row.legacy_memory_count) || 0,
    safeProfile: profile,
    aliases: aliases.map((alias) => ({
      ...alias,
      seenCount: Number(alias.seenCount) || 0,
      firstSeenAt: Number(alias.firstSeenAt) || 0,
      lastSeenAt: Number(alias.lastSeenAt) || 0
    }))
  };
}

export {
  cleanMemory, cleanName, friendOpportunityView, identityPersonView, incomingRequestView, normalizeUin,
  parseJsonObject, proposalView
};
