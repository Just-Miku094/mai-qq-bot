import { checkServiceCredentials } from './service-credentials.js';
import { asrApiKey, asrCredentials, asrProvider } from '../../core/config.js';
import { asrCredentialForSlot, imageGenKeyOwnedBy } from '../../core/config-credentials.js';
import { normalizeMagpieConfig } from '../../core/magpie-provider.js';
import {
  credentialTarget, sameCredentialTarget, imageCredentialTarget, asrTarget, speechTarget, pinnedTarget, ASR_ALIYUN_DEFAULT
} from '../../core/credential-target.js';
import { ttsKeyFor, ttsServiceOf } from '../../llm/tts-presets.js';
import { sectionBody } from './form-fields.js';

const text = value => typeof value === 'string' ? value.trim() : '';
const entered = value => text(value) && text(value) !== '******' ? text(value) : '';

function refuse() {
  throw Object.assign(new Error('凭据与目标服务不匹配，请重新填写'), {
    httpStatus: 400, code: 'INVALID_PROVIDER_KEY'
  });
}

function endpoint(value) {
  const target = credentialTarget(value);
  if (!target) refuse();
  return new URL(target);
}

// A revealed field may round-trip as plaintext. Equal values are not proof
// of a fresh grant for a different service. Check the source map before the
// planner adds (or replaces) the destination slot.
function knownValue(before, input, field = 'apiKey') {
  return Boolean(input) && (input === entered(before?.[field])
    || Object.values(before?.keys || {}).some(slot =>
      input === entered(typeof slot === 'string' ? slot : slot?.[field])));
}

// Match the effective path (and adapter), including when returning to an
// inactive slot. An arbitrary custom host cannot stand in for a preset.
function speech(before, after, fields) {
  const service = ttsServiceOf(after);
  const previous = ttsServiceOf(before);
  const input = entered(fields.apiKeyInput);
  const key = entered(after.keys?.[service.id]) || ttsKeyFor(after);
  const target = speechTarget(after.baseUrl, service);
  const source = speechTarget(before.baseUrl, previous);
  if (input && (after.apiKeyService !== service.id || key !== input)) refuse();
  if (entered(fields.apiKey)) refuse();
  if (!key) return;
  const fresh = input && !knownValue(before, input);
  if (!target) refuse();
  if (fresh) return;
  const pin = pinnedTarget(before, service.id);
  if (pin !== null && (!pin || pin !== target)) refuse();
  if (ttsKeyFor(before, service.id) !== key) refuse();
  if (service.id === previous.id && target === source) return;
  if (service.id === previous.id || (pin === null && (!service.baseUrl
    || speechTarget(service.baseUrl, service) !== target))) refuse();
}

function recognition(current, planned, fields) {
  const provider = asrProvider(planned);
  const credentials = asrCredentials(planned);
  const previous = asrCredentials(current);
  const same = provider === asrProvider(current);
  const input = entered(fields.apiKey);
  for (const field of ['apiKey', 'secretId', 'secretKey']) {
    const value = entered(fields[field]);
    const prior = asrCredentialForSlot(current.asr, field, credentials.slot).value;
    if (!same && credentials[field] && credentials[field] === entered(current.asr?.[field])
      && prior !== credentials[field]) refuse();
    if (!value) continue;
    if (provider === 'local' || credentials[field] !== value) refuse();
    if (knownValue(current.asr, value, field)
      && (previous.slot !== credentials.slot || previous[field] !== value) && prior !== value) refuse();
    for (const other of ['apiKey', 'secretId', 'secretKey']) {
      if (field !== other && knownValue(current.asr, value, other) && prior !== value) refuse();
    }
  }
  if (provider === 'local') return;
  const key = asrApiKey(planned);
  if (!same && key && !credentials.apiKey) refuse();
  if (!['openai', 'aliyun'].includes(provider)) return;
  const from = asrTarget(current.asr);
  const to = asrTarget(planned.asr);
  const owned = asrCredentialForSlot(current.asr, 'apiKey', credentials.slot).value;
  if (!input && !key && !owned) return;
  if (!to) refuse();
  if (input) {
    if (key !== input || planned.asr.apiKeyProvider !== provider
      || (provider === 'openai' && planned.asr.apiKeyHost !== endpoint(to).host)) refuse();
    if (!knownValue(current.asr, input) && input !== entered(process.env.ASR_API_KEY)) return;
  }
  const pin = pinnedTarget(current.asr, credentials.slot);
  if (pin !== null && pin !== to) refuse();
  if (same && from === to) return;
  if (!credentials.apiKey || key !== owned) refuse();
  if (provider === 'openai' && !current.asr?.keys?.[credentials.slot]?.apiKey
    && text(current.asr?.apiKeyHost).toLowerCase() !== endpoint(to).host) refuse();
  // Only an explicitly recorded endpoint or the exact built-in native
  // preset can authorize an inactive slot. Host-only custom slots cannot.
  if (!pin && (same || provider !== 'aliyun' || to !== ASR_ALIYUN_DEFAULT)) refuse();
}

function gateway(current, planned, fields) {
  const before = normalizeMagpieConfig(current.magpie);
  const after = normalizeMagpieConfig(planned.magpie);
  const key = after.apiKey || entered(planned.providerKeys?.magpie);
  if (!key) return;
  const input = entered(fields.apiKey);
  if (input && input !== after.apiKey) refuse();
  const to = endpoint(after.baseUrl);
  if (input && fields.baseUrl) endpoint(fields.baseUrl);
  const fresh = input && input !== before.apiKey && input !== entered(current.providerKeys?.magpie);
  if (!fresh && !sameCredentialTarget(before.baseUrl, to.href)) refuse();
  // A selected Magpie model also reads this key at its own saved endpoint.
  if (planned.api?.provider === 'magpie' && (input || after.baseUrl !== before.baseUrl)
    && !sameCredentialTarget(planned.api.baseUrl, to.href)) refuse();
}

function image(current, planned, fields) {
  const before = current.imageGen || {};
  const after = planned.imageGen || {};
  const source = imageCredentialTarget(before, current.api);
  const target = imageCredentialTarget(after, planned.api);
  const input = entered(fields.apiKey);
  if (!input && source === target && (target || text(before.baseUrl) === text(after.baseUrl))) return;
  if (!target) {
    if (input || entered(after.apiKey) || text(after.baseUrl)) refuse();
    return;
  }
  const host = endpoint(target).host;
  const key = entered(after.apiKey);
  const previous = imageGenKeyOwnedBy(before, host);
  if (input) {
    if (after.apiKeyHost !== host || key !== input) refuse();
    if (!knownValue(before, input)) return;
    if (previous !== key) refuse();
  }
  if (key && !after.apiKeyHost) refuse();
  if (source === target) return;
  if (previous && pinnedTarget(before, host) !== target) refuse();
  if (!previous && planned.api?.baseUrl && credentialTarget(planned.api.baseUrl)
    && endpoint(planned.api.baseUrl).host === host && !sameCredentialTarget(target, planned.api.baseUrl)) refuse();
}

function checkFallback(current, planned, fields) {
  const before = current.api?.fallback || {};
  const after = planned.api?.fallback;
  if (!after) return;
  if (after.enabled !== undefined && typeof after.enabled !== 'boolean') refuse();
  const target = text(after.baseUrl) || text(planned.api.baseUrl);
  const source = text(before.baseUrl) || text(current.api?.baseUrl);
  const input = entered(fields?.apiKey);
  const fresh = input && input !== entered(before.apiKey);
  if (!input && source === target && (after.enabled === false || before.enabled !== false)
    && text(current.api?.baseUrl) === text(planned.api?.baseUrl)) return;
  if (after.enabled === false && !input && !entered(after.apiKey)) return;
  const to = endpoint(target);
  if (input && (input !== entered(after.apiKey) || after.apiKeyHost !== to.host)) refuse();
  if (fresh) return;
  if (!entered(after.apiKey)) {
    if (!sameCredentialTarget(planned.api.baseUrl, target)) refuse();
    return;
  }
  // A disabled cross-host fallback can retain a dormant key. It cannot
  // establish a new path by saving once while disabled, then re-enabling.
  const host = text(before.apiKeyHost).toLowerCase();
  if (after.enabled === false && !input && host && host !== to.host) return;
  if (host && host !== to.host) refuse();
  const owner = Object.hasOwn(before, 'apiKeyTarget') ? before.apiKeyTarget : source;
  if (!sameCredentialTarget(owner, target)) refuse();
}

export function checkCredentialScope(current, planned, rawPatch) {
  // The adapters convert values to strings. Reject non-string inputs before
  // comparing origins so a singleton array cannot masquerade as an empty URL.
  checkServiceCredentials(current, planned, rawPatch, refuse);
  const primary = sectionBody(rawPatch.api);
  const fallback = sectionBody(primary?.fallback);
  for (const section of [primary, fallback, ...['tts', 'asr', 'magpie', 'imageGen'].map(k => sectionBody(rawPatch[k]))]) {
    if (!section) continue;
    for (const k of ['baseUrl', 'provider', 'service', 'apiKey', 'apiKeyInput', 'secretId', 'secretKey']) {
      if (Object.hasOwn(section, k) && typeof section[k] !== 'string') refuse();
    }
  }
  if (rawPatch.tts) speech(current.tts || {}, planned.tts, sectionBody(rawPatch.tts));
  if (rawPatch.asr) recognition(current, planned, sectionBody(rawPatch.asr));
  if (rawPatch.magpie) gateway(current, planned, sectionBody(rawPatch.magpie));
  if (rawPatch.imageGen || rawPatch.api) image(current, planned, sectionBody(rawPatch.imageGen) || {});
  if (rawPatch.api) checkFallback(current, planned, fallback);
}
