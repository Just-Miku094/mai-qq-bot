// These fields are private server metadata. Never accept pins supplied by
// an HTTP client, deep-merge them, or infer inactive tenants from a host.
import { asrEndpointHost, asrCredentialSlot, imageGenKeyResolve } from './config-credentials.js';
import { ttsServiceOf, ttsKeyFor } from '../llm/tts-presets.js';
import { credentialTarget, imageCredentialTarget, speechTarget, asrTarget } from './credential-target.js';

const text = v => typeof v === 'string' && v.trim() !== '******' ? v.trim() : '';

function identity(cfg, name) {
  const s = cfg[name] || {};
  if (name === 'imageGen') {
    const target = imageCredentialTarget(s, cfg.api);
    const slot = asrEndpointHost(target);
    const resolved = imageGenKeyResolve(s, slot);
    const value = resolved.owned ? text(resolved.value) : '';
    return { slot, target, value, mapped: text(s.keys?.[slot]) };
  }
  if (name === 'tts') {
    const service = ttsServiceOf(s);
    const slot = service.id;
    const mapped = text(s.keys?.[slot]);
    const value = mapped || (s.apiKeyService === slot ? text(ttsKeyFor(s)) : '');
    return { slot, target: speechTarget(s.baseUrl, service), value, mapped };
  }
  const slot = asrCredentialSlot(s.provider, s.baseUrl);
  const target = asrTarget(s);
  const mapped = text(s.keys?.[slot]?.apiKey);
  const bound = s.apiKeyProvider === s.provider && (s.provider !== 'openai' || asrEndpointHost(target) === s.apiKeyHost);
  return { slot, target, value: (bound && text(s.apiKey)) || mapped, mapped };
}

export function planCredentialPins(current, next, patch) {
  for (const name of ['asr', 'tts', 'imageGen']) {
    if (!patch[name] && !(name === 'imageGen' && patch.api && !next.imageGen?.baseUrl)) continue;
    const before = current[name] || {};
    const after = next[name];
    if (!after) continue;
    const from = identity(current, name);
    const to = identity(next, name);
    const pins = { ...before.apiKeyTargets };
    delete after.apiKeyTargets;
    // A currently active, previously bound key can be archived with its
    // observed exact endpoint. A different dormant key is not that key.
    if (from.value && from.target && (from.target !== to.target || from.slot !== to.slot)
      && (!from.mapped || from.value === from.mapped) && !Object.hasOwn(pins, from.slot)) {
      pins[from.slot] = from.target;
    }
    // A legacy unbound key may stay usable at its last proven address only.
    // Mark the starting slot once, never promote an intermediate stop.
    if (name === 'imageGen' && !before.apiKeyHost && !from.mapped && text(before.apiKey)
      && text(before.apiKey) === text(after.apiKey) && from.target && from.slot
      && from.target !== to.target && !Object.hasOwn(pins, from.slot)) {
      pins[from.slot] = from.target;
    }
    // A model switch may change the effective image destination without
    // touching the image section at all. Do not activate a dormant host-only
    // key or an unbound single-slot value on the newly selected tenant.
    if (name === 'imageGen' && from.target !== to.target && to.slot && !Object.hasOwn(pins, to.slot)
      && (to.value || (!after.apiKeyHost && text(after.apiKey)))) {
      pins[to.slot] = '';
    }
    const value = text(after.apiKey);
    if (value && value !== text(before.apiKey) && to.target && to.value === value) {
      const previous = before.keys?.[to.slot];
      const remembered = text(name === 'asr' ? previous?.apiKey : previous);
      if (value !== remembered) pins[to.slot] = to.target;
    }
    if (Object.keys(pins).length) after.apiKeyTargets = pins;
  }
}

export function planFallbackPin(current, next, keyChanged) {
  const fb = next.api.fallback;
  const before = current.api?.fallback || {};
  const target = credentialTarget(text(fb.baseUrl) || next.api.baseUrl);
  const prior = credentialTarget(text(before.baseUrl) || current.api?.baseUrl);
  delete fb.apiKeyTarget;
  if (!text(fb.apiKey)) return;
  if (keyChanged && text(fb.apiKey) !== text(before.apiKey)) {
    fb.apiKeyTarget = target;
  } else if (Object.hasOwn(before, 'apiKeyTarget')) {
    fb.apiKeyTarget = before.apiKeyTarget;
  } else if (target !== prior && (!before.apiKeyHost || before.apiKeyHost === asrEndpointHost(prior))) {
    fb.apiKeyTarget = prior;
  }
}
