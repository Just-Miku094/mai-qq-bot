import assert from 'node:assert/strict';

// An isolated client must acquire a current form before a protected request.
// Race tests hold and reuse the original token instead of calling this helper.
export async function formHeaders(port, token = '') {
  const response = await fetch('http://127.0.0.1:' + port + '/api/config', {
    headers: token ? { 'x-console-token': token } : {}
  });
  try {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-config-protection'), 'scoped-v1');
    const value = response.headers.get('x-config-revision');
    assert.ok(value);
    return { 'x-config-revision': value };
  } finally {
    await response.body?.cancel();
  }
}
