// Preserve the original ESM dependency order, including module-level initializers.
export { timedPhase, traceExpression } from './decision-trace.js';
export { default as crypto } from 'node:crypto';
export { buildSlangContextForChat } from '../console/asset-observer.js';
export { knowledgeEnabled } from '../knowledge/store.js';
export { recentContextFor } from '../living-memory/util.js';
export { estimateNextPromptTokens, modelMessagesForAudit } from '../llm/audit-estimate.js';
export { buildMultimodalInitialContent } from '../llm/gemini-media-inline.js';
export { memeDensityPrompt } from '../llm/humanize.js';
export {
  addUsage, buildCallUsageEntry, chatCompletionWithRetry as completeChat, effectiveRunBudgetTokens, estimateNextBudgetIncrement,
  isSharedGenerationDrainUsage
} from '../llm/llm.js';
export { briefReplyHint } from '../llm/brief-reply.js';
export { createReadEvidenceHint } from '../llm/read-evidence.js';
export { burstEvidence } from '../llm/supplemental-recall.js';
export { createMidRunGuard } from '../llm/midrun-inbox.js';
export { buildSystemPrompt, buildUserPrompt } from '../llm/prompt.js';
export { ttsConfigured } from '../llm/tts-openai.js';
export { visionEnabled } from '../llm/vision-scan.js';
export { dormLifeContext } from '../local/life-context.js';
export { voiceTurnPlan } from '../maibot/voice-resonance.js';
export { memesForPrompt } from '../memes/store.js';
export { resolvePersona, voiceForPersona } from '../personas.js';
export { vendorOfBaseUrl, vendorOfConfig } from '../pricing/model-prices.js';
export { skillGateMessage } from '../skills/registry.js';
export { getActiveSocialTopology } from '../social/social-topology.js';
export { transcribeMessageAudio } from '../tools/audio-transcribe.js';
export { parseInlineToolCalls } from '../tools/inline-tools.js';
export { checkVoiceQuota } from '../tools/tool-quotas.js';
export { buildToolDefs, executeTool as invokeTool, platformToolAllowed, toOpenAiTools } from '../tools/tools.js';
export { canRun } from './access.js';
export { recallRevision } from './media-reads.js';
export { withProjectionRequest } from './projection-guard.js';
export { createDeliveryGuard } from './delivery-guard.js';
export {
  asrAvailable, conversationConfigForChat, friendProposalEnabled, getConfig, identityPilotEnabled,
  imageGenAvailable, promptFriendProposalEnabled, slangPilotEnabled
} from './config.js';
export { requestedPause } from '../llm/turn-continuity.js';
export { isDirectedAtBot } from './directed-at-bot.js';
export { idList } from './list.js';
export { burstMeta } from './message-burst.js';
export { notePersonaInteraction } from './persona-state.js';
export { redactText } from './redact.js';
export { effectiveRunLimits } from './token-saver.js';
export { handoffParticipantIds } from './turn-commit.js';
export { hasInlineImage, lastSentText, log } from './turn-policy.js';
export { safeSlice } from './util.js';
