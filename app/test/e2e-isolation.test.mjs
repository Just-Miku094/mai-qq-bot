import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { isolateOneBot, restrictFixtureNetwork } from '../scripts/e2e-isolation.mjs';

test('浏览器服务只放行自身技能市场的回环端口，其他地址和端口一律拒绝', t => {
  // 底层连接替身防止任何失败用例真的连出。
  const original = t.mock.method(Socket.prototype, 'connect', function () { return this; });
  const address = { address: '127.0.0.1', port: 45231 };
  const market = { address: () => address };
  const release = restrictFixtureNetwork(market);
  try {
    const s = new Socket();
    const allowed = { host: address.address, port: String(address.port) };
    assert.equal(s.connect(allowed), s);
    assert.equal(s.connect([allowed]), s);
    assert.equal(s.connect(address.port, address.address), s);
    for (const args of [
      [{ host: address.address, port: 3000 }], [3001, address.address],
      [{ host: 'localhost', port: address.port }], [address.port],
      [{ path: 'fixture.sock', ...allowed }], [{ host: address.address, port: 0 }]
    ]) assert.throws(() => s.connect(...args), { code: 'E2E_NETWORK_DISABLED' });
    market.address = () => null;
    assert.throws(() => s.connect(allowed), { code: 'E2E_NETWORK_DISABLED' });
    assert.equal(original.mock.callCount(), 3);
    s.destroy();
  } finally { release(); }
  assert.equal(Socket.prototype.connect, original);
});

test('浏览器 OneBot 启动与重连保持离线，HTTP 和 WebSocket 均拒绝所有非桩动作', async t => {
  const raw = t.mock.method(Socket.prototype, 'connect', () => assert.fail('不能建连'));
  const request = t.mock.method(globalThis, 'fetch', () => assert.fail('不能请求'));
  const { OneBotClient } = await import('../src/onebot/onebot.js');
  const client = new OneBotClient({});
  const original = OneBotClient.prototype.call;
  isolateOneBot(client);
  t.after(() => client.close());
  await client.connect();
  await client.reconnect();
  assert.equal(client.connected, false);
  assert.equal(client.socket, null);
  assert.ok(!client.reconnectTimer);
  assert.equal(OneBotClient.prototype.call, original);
  assert.deepEqual(await client.getGroupInfo(7), { group_name: '测试群' });
  assert.deepEqual(await client.getAiCharacters(7), []);
  for (const via of ['call', 'callViaWs']) {
    for (const action of ['get_group_list', 'get_friend_list', 'get_group_member_list']) {
      assert.deepEqual(await client[via](action), []);
    }
    for (const action of ['send_group_msg', 'send_private_msg', 'delete_msg', 'get_msg', 'unknown']) {
      await assert.rejects(client[via](action), { code: 'E2E_ONEBOT_DISABLED', outcome: 'failed' });
    }
  }
  await assert.rejects(client.sendText('group', '7', 'fixture'), { code: 'E2E_ONEBOT_DISABLED' });
  assert.equal(client.wsPending.size, 0);
  assert.equal(raw.mock.callCount(), 0);
  assert.equal(request.mock.callCount(), 0);
});

test('独立浏览器入口在加载应用前限制出站，在启动服务前隔离实际协议实例', () => {
  // 不运行一个可能已丢失隔离措施的入口来检查接线，避免回归时误连宿主协议。
  const source = readFileSync(new URL('../scripts/e2e-server.mjs', import.meta.url), 'utf8');
  const lines = source.split('\n').map(line => line.trim());
  const network = lines.indexOf('restrictFixtureNetwork(marketFixture.server);');
  const firstImport = lines.findIndex(line => line.includes("import('../src/"));
  const instance = lines.findIndex(line => line.startsWith('const app = createApp('));
  const isolate = lines.indexOf('isolateOneBot(app.onebot);');
  const start = lines.findIndex(line => line.includes('await app.start('));
  assert.ok(network >= 0 && network < firstImport && firstImport < instance);
  assert.ok(instance < isolate && isolate < start);
  assert.ok(source.includes("wsUrl: 'ws://127.0.0.1:0'"));
  assert.ok(source.includes("httpUrl: 'http://127.0.0.1:0'"));
  assert.match(source, /process\.env\.QQ_AGENT_SKIP_NETWORK_PROBES = '1'/);
});
