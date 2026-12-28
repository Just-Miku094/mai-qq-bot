import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';

// The nonce separates identical reads. No server-side draft cache or plaintext
// configuration fingerprint. The signing key belongs to this console instance.
export function createRevisions(now = () => performance.now()) {
  const key = randomBytes(32);
  const ttl = 10 * 60 * 1000;
  function tag(publicPart, snapshot, draft) {
    return createHmac('sha256', key).update(publicPart)
      .update(JSON.stringify([snapshot.generation, snapshot.diskText, snapshot.config, draft]))
      .digest();
  }
  function issue(snapshot, draft = null) {
    const prefix = randomBytes(24);
    prefix.writeDoubleBE(now() + ttl);
    return Buffer.concat([prefix, tag(prefix, snapshot, draft)]).toString('base64url');
  }
  function matches(token, snapshot, draft = null) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{75}$/.test(token)) return false;
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.toString('base64url') !== token || !(now() < bytes.readDoubleBE())) return false;
    return timingSafeEqual(bytes.subarray(24), tag(bytes.subarray(0, 24), snapshot, draft));
  }
  return { issue, matches };
}
