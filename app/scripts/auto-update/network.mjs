import { setTimeout as delay } from 'node:timers/promises';
import { isRetryableUpdateNetworkError, retryUpdateOperation } from '../../src/update-network.js';
import { githubApiBase } from '../../src/update-notice.js';

export function invalid(reason = 'Invalid source') {
  throw Object.assign(new Error(reason), { retryable: false });
}
export function validateTag(tag) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,62}$/.test(tag)
      || tag.includes('..') || tag.endsWith('.') || tag.endsWith('.lock')) invalid();
}
export function transient(error) {
  if (error?.retryable === false || error?.name === 'AbortError') return false;
  if (/certificate|redirect|authenticat|access denied|permission denied|not found|invalid ref|HTTP (?:401|403|404)\b/i.test(
    [error?.message, error?.stderr, error?.cause?.code, error?.cause?.message].join(' ')
  )) return false;
  return error?.name === 'TimeoutError' || isRetryableUpdateNetworkError(error);
}
export function attempt(ctx, scope, operation) {
  const { networkRetries, retryBaseMs, retryMaxMs } = ctx.networkSettings;
  return retryUpdateOperation(async () => {
    ctx.signal.throwIfAborted();
    return operation();
  }, {
    retries: networkRetries, baseDelayMs: retryBaseMs, maxDelayMs: retryMaxMs,
    isRetryable: error => !ctx.signal.aborted && transient(error),
    sleep: ms => delay(ms, undefined, { signal: ctx.signal }),
    onRetry: ({ nextAttempt, delayMs }) => console.warn(
      '[auto-update] ' + scope + ' failed; retry ' + nextAttempt + '/' + (networkRetries + 1) + ' in ' + delayMs + 'ms'
    )
  });
}
export function endpoint(archive = false) {
  const host = archive ? 'https://codeload.github.com' : 'https://api.github.com';
  const base = archive ? (process.env.QQ_AGENT_CODELOAD || host).replace(/\/+$/, '') : githubApiBase();
  // Only local fixtures can replace the fixed upstream origins.
  if (base !== host && !(/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base)
      && (!archive || process.env.QQ_AGENT_CODELOAD_ALLOW_INSECURE === '1'))) invalid();
  return base;
}
export async function request(url, opts) {
  opts.signal.throwIfAborted();
  const response = await fetch(url, { ...opts, redirect: 'manual' });
  if (response.redirected || (response.url && response.url !== url)
      || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    invalid();
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error('HTTP ' + response.status), {
      retryable: response.status >= 500 || response.status === 429, status: response.status
    });
  }
  return response;
}
export function noticeOptions(ctx) {
  const origin = endpoint();
  return {
    force: true,
    fetchImpl: async (url, opts) => {
      if (!url.startsWith(origin + '/repos/')) invalid();
      const signal = AbortSignal.any([ctx.signal, opts.signal]);
      try { return await request(url, { ...opts, signal }); }
      catch (err) {
        if (err.status === 404) return new Response(null, { status: 404 });
        throw new Error('Release metadata unavailable');
      }
    }
  };
}
