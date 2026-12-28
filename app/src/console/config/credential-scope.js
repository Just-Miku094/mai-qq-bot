import { asrApiKey, asrCredentials, asrProvider } from '../../core/config.js';
import { asrCredentialForSlot, imageGenKeyOwnedBy } from '../../core/config-credentials.js';
import { normalizeMagpieConfig } from '../../core/magpie-provider.js';
import { DASHSCOPE_BASE_URL } from '../../llm/asr-dashscope.js';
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
  let url;
  try { url = new URL(value); } catch { refuse(); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) refuse();
  return url;
}

// A revealed field may round-trip as plaintext. Equal values are not proof
// of a fresh grant for a different service. Check the source map before the
// planner adds (or replaces) the destination slot.
function knownValue(before, input, field = 'apiKey') {
  return Boolean(input) && (input === entered(before?.[field])
    || Object.values(before?.keys || {}).some(slot =>
      input === entered(typeof slot === 'string' ? slot : slot?.[field])));
}

// A custom TTS gateway shares one service id with every other custom gateway.
// An id alone cannot authorize reuse. Known presets have an independent origin.
function speech(before, after, fields) {
  const service = ttsServiceOf(after);
  const previous = ttsServiceOf(before);
  const input = entered(fields.apiKeyInput);
  const key = ttsKeyFor(after);
  const target = text(after.baseUrl) || service.baseUrl;
  const source = text(before.baseUrl) || previous.baseUrl;
  if (input && (after.apiKeyService !== service.id || key !== input)) refuse();
  if (entered(fields.apiKey)) refuse();
  if (!input && source === target && service.id === previous.id) return;
  if (!key) return;
  const to = endpoint(target);
  if (input && !knownValue(before, input)) return;
  if (input && ttsKeyFor(before, service.id) !== key) refuse();
  if (source && service.id === previous.id && endpoint(source).origin === to.origin) return;
  if (service.id === previous.id || !service.baseUrl || endpoint(service.baseUrl).origin !== to.origin
    || ttsKeyFor(before, service.id) !== key) refuse();
}

function recognition(current, planned, fields) {
  const provider = asrProvider(planned);
  const credentials = asrCredentials(planned);
  const previous = asrCredentials(current);
  for (const field of ['apiKey', 'secretId', 'secretKey']) {
    const value = entered(fields[field]);
    if (!value) continue;
    if (provider === 'local' || credentials[field] !== value) refuse();
    if (knownValue(current.asr, value, field)
      && (previous.slot !== credentials.slot || previous[field] !== value)
      && asrCredentialForSlot(current.asr, field, credentials.slot).value !== value) refuse();
  }
  if (!['openai', 'aliyun'].includes(provider)) return;
  const base = cfg => text(cfg.asr?.baseUrl) || (asrProvider(cfg) === 'aliyun' ? DASHSCOPE_BASE_URL : '');
  const same = provider === asrProvider(current);
  const key = asrApiKey(planned);
  const input = entered(fields.apiKey);
  if (!key || (!input && same && base(current) === base(planned))) return;
  const to = endpoint(base(planned));
  if (input) {
    if (key !== input || planned.asr.apiKeyProvider !== provider
      || (provider === 'openai' && planned.asr.apiKeyHost !== to.host)) refuse();
    if (!knownValue(current.asr, input) && input !== asrApiKey(current)) return;
  }
  if (same && base(current) && endpoint(base(current)).origin === to.origin) return;
  // Never transport a deployment-wide fallback or an unbound legacy key to a
  // newly selected address. Aliyun's slot is provider-only, not per gateway.
  if (!credentials.apiKey || to.protocol !== 'https:'
    || asrCredentialForSlot(current.asr, 'apiKey', credentials.slot).value !== key) refuse();
  if (provider === 'openai' && text(current.asr?.apiKeyHost).toLowerCase() !== to.host
    && text(current.asr?.keys?.[credentials.slot]?.apiKey) !== key) refuse();
  if (provider === 'aliyun' && (same || to.origin !== endpoint(DASHSCOPE_BASE_URL).origin)) refuse();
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
  if (!fresh && endpoint(before.baseUrl).origin !== to.origin) refuse();
  // A selected Magpie model also reads this key at its own saved endpoint.
  if (planned.api?.provider === 'magpie' && (input || after.baseUrl !== before.baseUrl)
    && endpoint(planned.api.baseUrl).origin !== to.origin) refuse();
}

function image(current, planned, fields) {
  const base = cfg => text(cfg.imageGen?.baseUrl) || text(cfg.api?.baseUrl);
  if (base(current) === base(planned) && !entered(fields.apiKey)) return;
  if (!base(planned)) {
    if (entered(fields.apiKey)) refuse();
    return;
  }
  const to = endpoint(base(planned));
  const key = entered(planned.imageGen?.apiKey);
  if (entered(fields.apiKey)) {
    if (planned.imageGen.apiKeyHost !== to.host || key !== entered(fields.apiKey)) refuse();
    if (!knownValue(current.imageGen, key)) return;
    if (imageGenKeyOwnedBy(current.imageGen, to.host) !== key) refuse();
  }
  if (base(current) && endpoint(base(current)).origin === to.origin) return;
  if (key && !planned.imageGen.apiKeyHost) refuse();
  if (imageGenKeyOwnedBy(current.imageGen, to.host) && to.protocol !== 'https:') refuse();
  if (planned.api?.baseUrl) {
    const api = endpoint(planned.api.baseUrl);
    if (api.host === to.host && api.origin !== to.origin) refuse();
  }
}

function checkFallback(current, planned, fields) {
  const before = current.api?.fallback || {};
  const after = planned.api?.fallback;
  if (!fields && (!after || text(after.baseUrl)
    || text(current.api?.baseUrl) === text(planned.api?.baseUrl))) return;
  if (!after || (after.enabled !== undefined && typeof after.enabled !== 'boolean')) refuse();
  const target = text(after.baseUrl) || text(planned.api.baseUrl);
  const source = text(before.baseUrl) || text(current.api?.baseUrl);
  const input = entered(fields?.apiKey);
  const fresh = input && input !== entered(before.apiKey);
  const changed = source !== target;
  if (!input && !changed && (after.enabled === false || before.enabled !== false)) return;
  if (after.enabled === false && !input && !entered(after.apiKey)) return;
  const to = endpoint(target);
  if (input && (input !== entered(after.apiKey) || after.apiKeyHost !== to.host)) refuse();
  if (fresh) return;
  // A disabled destination can be edited before it is re-enabled. Never let
  // that intermediate save become the apparent origin of a downgraded key.
  const origin = entered(after.apiKey) ? source : planned.api.baseUrl;
  if (input && text(before.apiKeyHost) && text(before.apiKeyHost).toLowerCase() !== to.host) refuse();
  if ((input || to.protocol === 'http:') && (!origin || endpoint(origin).origin !== to.origin)) refuse();
}

export function checkCredentialScope(current, planned, rawPatch) {
  // The adapters convert values to strings. Reject non-string inputs before
  // comparing origins so a singleton array cannot masquerade as an empty URL.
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
  if (rawPatch.imageGen) image(current, planned, sectionBody(rawPatch.imageGen));
  if (rawPatch.api) checkFallback(current, planned, fallback);
}
