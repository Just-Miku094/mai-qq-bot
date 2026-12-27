import assert from 'node:assert/strict';
import { once, getEventListeners } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import tls from 'node:tls';
import { readMediaBody } from '../src/llm/media-body-stream.js';
import { closeServer, rmDirBestEffort } from './helpers/cleanup.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-fetch-'));
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => rmDirBestEffort(dir));
const { safeFetchBinary } = await import('../src/llm/safe-fetch.js');
const tlsDir = path.join(import.meta.dirname, 'fixtures', 'tls');
const cert = fs.readFileSync(path.join(tlsDir, 'localhost-cert.pem'));
const key = fs.readFileSync(path.join(tlsDir, 'localhost-key.pem'));
const defaults = tls.getCACertificates('default');
tls.setDefaultCACertificates([...defaults, cert.toString()]);
after(() => tls.setDefaultCACertificates(defaults));

async function serve(t, version, respond) {
  const server = version === 1 ? http.createServer() : http2.createSecureServer({ key, cert });
  t.after(() => closeServer(server));
  server.on('request', (req, res) => {
    assert.equal(req.httpVersionMajor, version);
    res.on('error', () => {});
    respond(res, req);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (version === 1 ? 'http' : 'https') + '://127.0.0.1:' + server.address().port;
}

function options(data, patch) {
  return {
    allowPrivate: true,
    reserveBytes(total) { data.reserved = total; },
    createSink(meta) {
      data.opened = meta;
      data.n++;
      return {
        async write(bytes) {
          assert.ok(bytes.length <= 64 * 1024);
          assert.ok(data.bytes + bytes.length <= data.reserved);
          assert.equal(data.writing, undefined);
          data.writing = true;
          await tick();
          data.bytes += bytes.length;
          delete data.writing;
        },
        async finish() { return { length: data.bytes, opaque: true }; },
        async abort() { assert.equal(data.writing, undefined); await tick(); data.aborted++; },
        ...patch
      };
    }
  };
}

const fresh = () => ({ n: 0, bytes: 0, aborted: 0 });

for (const v of [1, 2]) {
  test('HTTP/' + v + ' streaming enforces budgets, hands off opaque files, and skips rejected bodies', async t => {
    const size = 192 * 1024 + 3;
    const url = await serve(t, v, (res, req) => {
      if (req.url === '/redirect') return res.writeHead(302, { location: '/known' }).end('not an input');
      if (req.url === '/reject') return res.writeHead(206).end('partial');
      if (req.url === '/known') res.setHeader('content-length', size);
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.write(Buffer.alloc(size));
      res.end();
    });
    for (const suffix of ['/redirect', '/unknown']) {
      const data = fresh();
      const { signal } = new AbortController();
      const item = await safeFetchBinary(url + suffix, size, signal, options(data));
      assert.deepEqual(item.buffer, { length: size, opaque: true });
      assert.deepEqual(data.opened, { length: suffix === '/redirect' ? size : null, contentType: 'video/mp4' });
      assert.equal(data.n, 1);
      assert.equal(data.aborted, 0);
      assert.equal(data.reserved, size);
      await tick();
      assert.equal(getEventListeners(signal, 'abort').length, 0);
    }
    const skip = fresh();
    await assert.rejects(safeFetchBinary(url + '/reject', size, null, options(skip)), /206/);
    await assert.rejects(safeFetchBinary(url + '/known', size - 1, null, options(skip)), /超过/);
    assert.equal(skip.n, 0);
    const oversize = fresh();
    await assert.rejects(safeFetchBinary(url + '/unknown', size - 1, null, options(oversize)), /超过/);
    assert.equal(oversize.aborted, 1);
    assert.ok(oversize.bytes < size);
  });

  test('HTTP/' + v + ' abort waits for in-flight sink writes and cleanup before rejection', { timeout: 12000 }, async t => {
    const url = await serve(t, v, res => res.write('partial'));
    const ac = new AbortController();
    const ready = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const reason = Object.assign(new Error('withdrawn'), { code: 'DELIVERY_CANCELLED' });
    const events = [];
    const pending = safeFetchBinary(url, 100, ac.signal, options(fresh(), {
      async write() { ready.resolve(); await gate.promise; events.push('write'); },
      async abort() { await tick(); events.push('abort'); }
    }));
    const rejected = assert.rejects(pending, e => { events.push('reject'); return e === reason; });
    await ready.promise;
    ac.abort(reason);
    await tick();
    await tick();
    assert.deepEqual(events, []);
    gate.resolve();
    await rejected;
    assert.deepEqual(events, ['write', 'abort', 'reject']);
    await tick();
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
  });

  test('HTTP/' + v + ' sink failures preserve mediaReason and never retry a started body', async t => {
    let calls = 0;
    const url = await serve(t, v, res => { calls++; res.end('payload'); });
    const error = Object.assign(new Error('quota'), { code: 'E_HTTP2_FALLBACK', mediaReason: 'capacity' });
    const data = fresh();
    await assert.rejects(safeFetchBinary(url, 16, null, options(data, { async write() { throw error; } })), e => e === error);
    assert.equal(data.aborted, 1);
    assert.equal(calls, 1);
  });
}

test('streaming refuses malformed declarations, premature EOF, trailing bytes and mismatched handoff', async () => {
  for (const length of ['+3', '3,3', ['3'], '0', '4', '2', '3']) {
    const data = fresh();
    const opts = options(data, { async finish() { return { length: 2 }; } });
    const res = Readable.from([Buffer.from('abc')]);
    await assert.rejects(readMediaBody(res, { ...opts, contentLength: length, maxBytes: 16 }).promise);
    assert.ok(res.destroyed);
    if (['2', '3', '4'].includes(length)) assert.equal(data.aborted, 1);
    else assert.equal(data.n, 0);
  }
});

test('a disconnected media server never returns a partial file', async t => {
  const server = net.createServer(socket => {
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\nshort'));
  });
  t.after(() => closeServer(server));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const data = fresh();
  await assert.rejects(safeFetchBinary('http://127.0.0.1:' + server.address().port, 16, null, options(data)));
  assert.equal(data.aborted, 1);
});

test('a redirect cannot pass credentials across origins, bypass allowlists or start the sink early', async t => {
  const target = await serve(t, 1, (res, req) => {
    assert.equal(req.headers.authorization, undefined);
    res.end('abc');
  });
  const source = await serve(t, 1, res => res.writeHead(302, { location: target }).end('ignored'));
  const data = fresh();
  const opts = { ...options(data), headers: { authorization: 'synthetic' } };
  await assert.rejects(safeFetchBinary(source, 16, null, { ...opts, allowPrivate: false }));
  await assert.rejects(safeFetchBinary(source, 16, null, { ...opts, allowedDomains: ['localhost'] }));
  assert.equal(data.n, 0);
  assert.equal((await safeFetchBinary(source, 16, null, opts)).buffer.length, 3);
  assert.equal(data.n, 1);
});

test('HTTP/1 rejects bytes following a declared payload in the same response', async t => {
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nabc'));
  });
  t.after(() => closeServer(server));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const data = fresh();
  await assert.rejects(safeFetchBinary('http://127.0.0.1:' + server.address().port, 16, null, options(data)));
  assert.equal(data.aborted, data.n);
});

test('HTTP/2 rejects invalid framing and lost sessions without resending a response', async t => {
  let calls = 0;
  const server = http2.createSecureServer({ key, cert });
  server.on('stream', stream => {
    stream.on('error', () => {});
    calls++;
    if (calls >= 3) {
      stream.respond({ ':status': 200 });
      stream.write('abc', () => {
        if (calls === 3) stream.session?.destroy();
        else stream.destroy(new Error('synthetic reset'));
      });
    } else {
      stream.respond({ ':status': 200, 'content-length': calls === 1 ? 2 : 7 });
      stream.end('abc');
    }
  });
  t.after(() => closeServer(server));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'https://127.0.0.1:' + server.address().port;
  for (let i = 1; i <= 4; i++) {
    const data = fresh();
    await assert.rejects(safeFetchBinary(url, 16, null, options(data)));
    assert.equal(data.aborted, data.n);
    assert.equal(calls, i);
  }
});

test('large upstream chunks are split and the source stays paused until each block settles', async () => {
  const first = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const data = fresh();
  const sizes = [];
  const stream = Readable.from([Buffer.alloc(192 * 1024 + 1)]);
  const opts = options(data, {
    async write(chunk) {
      sizes.push(chunk.length);
      first.resolve();
      await gate.promise;
    },
    async finish() { return { length: data.reserved }; }
  });
  const { promise } = readMediaBody(stream, { ...opts, maxBytes: 256 * 1024 });
  await first.promise;
  await tick();
  assert.deepEqual(sizes, [65536]);
  assert.equal(data.reserved, 65536);
  gate.resolve();
  const { body } = await promise;
  assert.equal(body.length, 192 * 1024 + 1);
  assert.deepEqual(sizes, [65536, 65536, 65536, 1]);
});
