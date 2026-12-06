// conversation_threads 行 → 线程对象（从 core/store.js 机械切出，逻辑不变）。
export function threadEntry(row) {
  if (!row) return null;
  let participantIds = [];
  try {
    participantIds = JSON.parse(row.participant_ids || '[]').map(String);
  } catch { /* keep empty */ }
  return {
    chatKey: row.chat_key,
    threadId: row.thread_id,
    mode: row.mode || 'threaded',
    state: row.state,
    disposition: row.disposition || 'active',
    topic: row.topic || '',
    participantIds,
    openedAt: Number(row.opened_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    lastHumanAt: Number(row.last_human_at) || 0,
    lastAgentAt: Number(row.last_agent_at) || 0,
    engagedUntil: Number(row.engaged_until) || 0,
    idleDeadline: Number(row.idle_deadline) || 0,
    hardDeadline: Number(row.hard_deadline) || 0,
    resumeArmedUntil: Number(row.resume_armed_until) || 0,
    expiresAt: Number(row.expires_at) || 0,
    lastMessageId: Number(row.last_message_id) || 0,
    promptHash: row.prompt_hash || '',
    transcriptChars: Number(row.transcript_chars) || 0,
    promptTokens: Number(row.prompt_tokens) || 0,
    version: Number(row.version) || 1,
    closeReason: row.close_reason || ''
  };
}
