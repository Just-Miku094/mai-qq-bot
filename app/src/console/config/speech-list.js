import { asrApiKey, asrProvider, getConfigGeneration } from '../../core/config.js';
import { credentialTarget, sameCredentialTarget } from '../../core/credential-target.js';
import { fetchProviderModels } from '../../core/providers.js';
import { ttsKeyFor } from '../../llm/tts-presets.js';

// A model list uses the OpenAI-compatible endpoint. Never lend it another
// protocol's credential, even when a previous gateway URL is still visible.
export function speechUpload(req, res) {
  const generation = getConfigGeneration();
  return () => generation === getConfigGeneration() && !req.aborted && !res.destroyed;
}

export function speechModels(cfg, channel, body) {
  const settings = cfg[channel] || {};
  const base = credentialTarget(body.baseUrl ?? settings.baseUrl);
  if (!base || (body.apiKey != null && typeof body.apiKey !== 'string')) throw new Error('invalid settings');
  const input = body.apiKey?.trim();
  const requested = input && input !== '******' ? input : '';
  const key = channel === 'asr' ? asrApiKey(cfg) : ttsKeyFor(settings);
  const compatible = channel === 'asr' ? asrProvider(cfg) === 'openai'
    : ['openai', 'custom'].includes(settings.provider || 'openai');
  const owned = compatible && sameCredentialTarget(base, settings.baseUrl);
  if (requested && (!owned || requested !== key)) {
    const known = [key, settings.apiKey, settings.secretId, settings.secretKey,
      ...Object.values(settings.keys || {}).flatMap(row => typeof row === 'string'
        ? [row] : [row?.apiKey, row?.secretId, row?.secretKey])];
    if (known.some(k => typeof k === 'string' && requested === k.trim())) throw new Error('invalid owner');
  }
  return fetchProviderModels(base, requested || (owned ? key : ''));
}
