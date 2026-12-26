// 仅在 Playwright 独立服务进程启用。浏览器从外部连接控制台，服务端只需访问本地技能市场。
import { Socket } from 'node:net';

export function restrictFixtureNetwork(market) {
  const connect = Socket.prototype.connect;
  Socket.prototype.connect = function (...args) {
    // net.connect 内部传入规范化的 [options, callback]，直接调用则也支持 (port, host)。
    const target = Array.isArray(args[0]) ? args[0][0] : args[0];
    const opts = typeof target === 'number' ? { port: target, host: args[1] } : target;
    const address = market.address();
    if (!address || address.address !== '127.0.0.1' || opts?.host !== address.address
        || opts.path != null || Number(opts.port) !== address.port) {
      throw Object.assign(new Error('浏览器测试禁止访问其他服务'), { code: 'E2E_NETWORK_DISABLED' });
    }
    return connect.apply(this, args);
  };
  return () => { Socket.prototype.connect = connect; };
}

export function isolateOneBot(client) {
  // 仅替换当前实例，不建立连接、不生成重连计时器，也不伪造写入成功回执。
  client.connect = client.reconnect = async () => {};
  client.call = client.callViaWs = async (action) => {
    if (action === 'get_group_info') return { group_name: '测试群' };
    if (['get_group_member_list', 'get_friend_list', 'get_group_list', 'get_ai_characters'].includes(action)) return [];
    throw Object.assign(new Error('浏览器测试未开放该协议动作'), {
      code: 'E2E_ONEBOT_DISABLED', outcome: 'failed'
    });
  };
}
