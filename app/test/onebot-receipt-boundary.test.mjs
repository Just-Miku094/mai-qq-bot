import assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { OneBotClient } from '../src/onebot/onebot.js';

function fakeWs(send) {
  const client = new OneBotClient({});
  client.socket = { readyState: 1, send };
  client.connected = true;
  return client;
}

for (const channel of ['HTTP', 'WS']) {
  test(channel + ' 普通消息需要可信回执，兼容负数和字符串编号', async (t) => {
    let frame;
    const client = fakeWs((payload) => {
      const { echo } = JSON.parse(payload);
      const pending = client.wsPending.get(echo);
      client.wsPending.delete(echo);
      clearTimeout(pending.timer);
      pending.resolve(frame);
    });
    t.mock.method(globalThis, 'fetch', async () => Response.json(frame));
    const call = (action = 'send_group_msg') => channel === 'WS'
      ? client.callViaWs(action, { message: [] }) : client.call(action, { message: [] });
    for (const message_id of [1, -3, '4', '-9']) {
      frame = { status: 'ok', retcode: 0, data: { message_id } };
      assert.equal((await call()).message_id, message_id);
      frame = { retcode: '0', data: { message_id } };
      assert.equal((await call('send_private_msg')).message_id, message_id);
    }
    for (const message_id of [undefined, null, '', '0', 0, ' 1', false, [8], {}, 2.5, '3.0', Number.MAX_SAFE_INTEGER + 1]) {
      frame = { status: 'ok', retcode: 0, data: { message_id } };
      await assert.rejects(call(), { outcome: 'unknown' });
    }
    for (const envelope of [null, {}, { status: 'ok', retcode: 10 }, { status: 'async' },
      { status: 'failed', retcode: 100 }, { retcode: 100 }, { retcode: 1, data: null }, { retcode: '1', data: null },
      { retcode: false }, { status: 'ok', data: null }, { status: 'maybe' }]) {
      frame = envelope && { data: { message_id: 2 }, ...envelope };
      await assert.rejects(call('send_private_msg'), { outcome: 'unknown' });
    }
    frame = { status: 'failed', retcode: 100 };
    await assert.rejects(call(), { outcome: 'failed' });
    frame = { status: 'ok', retcode: 0, data: null };
    assert.equal(await call('send_group_ai_record'), null);
    assert.equal(await call('get_group_info'), null);
    frame = { status: 'async', retcode: 1 };
    await assert.rejects(call('send_group_ai_record'), { outcome: 'unknown' });
  });
}

for (const sync of [false, true]) {
  test('WS ' + (sync ? '同步抛错' : '写入回调失败') + '按发送证据判断并清理等待项', async () => {
    const c = new AbortController();
    for (const [message, outcome] of [['write EPIPE', 'unknown'], ['read ECONNRESET', 'unknown'],
      ['unexpected write failure', 'unknown'], ['WebSocket is not open: readyState 2', 'failed'],
      ['The socket was closed while data was being compressed', 'failed']]) {
      const client = fakeWs((_, callback) => {
        const error = new Error(message);
        if (sync) throw error;
        callback(error);
      });
      await assert.rejects(client.callViaWs('send_group_msg', { message: [] }, 1000, c.signal), { outcome });
      assert.equal(client.wsPending.size, 0);
      assert.equal(getEventListeners(c.signal, 'abort').length, 0);
    }
  });
}

test('WS 序列化异常在写入前失败，没有残留计时器和取消监听', async () => {
  const client = fakeWs(assert.fail);
  const c = new AbortController();
  await assert.rejects(client.callViaWs('send_private_msg', { message: 1n }, 1000, c.signal), { outcome: 'failed' });
  assert.equal(client.wsPending.size, 0);
  assert.equal(getEventListeners(c.signal, 'abort').length, 0);
});

test('WS 取消后迟到的回执不会成为入站消息或修改登录账号', async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const events = [];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'ok', data: { user_id: 7 } }));
  const client = new OneBotClient({
    wsUrl: 'ws://127.0.0.1:' + server.address().port, heartbeat: 'off', onEvent: frame => events.push(frame)
  });
  t.after(async () => {
    client.close();
    await new Promise(resolve => server.close(resolve));
  });
  const connection = once(server, 'connection');
  await client.connect();
  const [socket] = await connection;
  if (!client.connected) await once(client.socket, 'open');
  const c = new AbortController();
  const request = once(socket, 'message');
  const pending = client.callViaWs('send_group_msg', { message: [] }, 3000, c.signal);
  const [payload] = await request;
  c.abort(new Error('cancelled'));
  await assert.rejects(pending, /cancelled/);
  const { echo } = JSON.parse(String(payload));
  socket.send(JSON.stringify({ echo, self_id: 88, status: 'ok', data: { message_id: 2 } }));
  const done = once(client.socket, 'message');
  await done;
  assert.equal(client.selfId, '7');
  assert.equal(client.wsPending.size, 0);
  assert.deepEqual(events, []);
});
