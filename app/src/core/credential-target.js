// Compare the service root, not the entire URL lower-cased or just its host.
// Do not allow the URL parser or a downstream proxy to silently rewrite a
// different tenant into this one. Only a trailing slash is adapter-neutral.
export function credentialTarget(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!/^https?:\/\/[^/]/i.test(raw) || /[\s\\?#]|%(?:2f|5c|2e|25|00)|(?:^|\/)\.{1,2}(?:\/|$)/i.test(raw)) return '';
  if (raw.split('/')[2].includes('@')) return '';
  try {
    const url = new URL(raw);
    if (!url.host || url.username || url.password) return '';
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch { return ''; }
}

export function sameCredentialTarget(a, b) {
  const key = credentialTarget(a);
  return Boolean(key) && key === credentialTarget(b);
}

// Mirrors the image adapter: only it accepts a complete generations endpoint.
export function imageCredentialTarget(image, api) {
  const value = String(image?.baseUrl || '').trim() || String(api?.baseUrl || '').trim();
  return credentialTarget(value.replace(/\/+$/, '').replace(/\/images\/generations$/i, ''));
}

export function pinnedTarget(section, slot) {
  const map = section?.apiKeyTargets;
  if (!map || typeof map !== 'object' || !Object.hasOwn(map, slot)) return null;
  return credentialTarget(map[slot]);
}

export function usableTarget(section, slot, target) {
  const pin = pinnedTarget(section, slot);
  return pin === null || Boolean(pin && pin === target);
}

// Each speech adapter accepts a different set of equivalent URL spellings.
export function speechTarget(baseUrl, service) {
  const base = credentialTarget(String(baseUrl || '').trim() || service?.baseUrl);
  if (!base) return '';
  if (service?.id === 'fish') {
    if (/\/tts$/i.test(base)) return base;
    return /\/v1$/i.test(base) ? base + '/tts' : base + '/v1/tts';
  }
  if (service?.id === 'mimo' && !/\/chat\/completions$/i.test(base)) return base + '/chat/completions';
  return base;
}

export const ASR_ALIYUN_DEFAULT = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

export function asrTarget(asr) {
  const provider = String(asr?.provider || 'openai').trim().toLowerCase();
  if (provider !== 'openai' && provider !== 'aliyun') return '';
  return credentialTarget(String(asr?.baseUrl || '').trim() || (provider === 'aliyun' ? ASR_ALIYUN_DEFAULT : ''));
}
