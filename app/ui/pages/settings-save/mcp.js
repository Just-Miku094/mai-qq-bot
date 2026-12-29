'use strict';

function collectMcpDraft({ patch, c, chk, $$, clampInt, parseJsonField }) {
  const servers = $$('#mcp-servers .mcp-server').map((row) => {
    const read = (sel) => String(row.querySelector(sel)?.value ?? '').trim();
    const id = read('.mcp-id');
    const originalId = String(row.dataset?.id || id);
    const args = parseJsonField(read('.mcp-args'), [], '参数');
    const env = parseJsonField(read('.mcp-env'), {}, '环境变量');
    if (!Array.isArray(args)) throw new Error('MCP 参数必须是 JSON 数组');
    if (!env || typeof env !== 'object' || Array.isArray(env)) throw new Error('MCP 环境变量必须是 JSON 对象');
    // 未渲染可写目录控件的旧页面/旧快照不能把已配置的路径清空。
    const previous = (Array.isArray(c.mcp?.servers) ? c.mcp.servers : [])
      .find((item) => String(item?.id || '') === originalId);
    const sandboxBase = previous?.sandbox && typeof previous.sandbox === 'object' ? previous.sandbox : {};
    const writableField = row.querySelector('.mcp-writable-paths');
    const writablePaths = writableField
      ? parseJsonField(writableField.value, [], '可写目录')
      : (Array.isArray(sandboxBase.writablePaths) ? sandboxBase.writablePaths : []);
    if (!Array.isArray(writablePaths) || writablePaths.some((item) => typeof item !== 'string')) {
      throw new Error('MCP 可写目录必须是字符串 JSON 数组');
    }
    const networkIsolation = row.querySelector('.mcp-network-isolation')?.checked === true;
    const permissionIsolation = row.querySelector('.mcp-permission-isolation')?.checked === true;
    const sandboxMode = ['off', 'auto', 'required'].includes(read('.mcp-sandbox-mode'))
      ? read('.mcp-sandbox-mode')
      : 'off';
    const sandboxNetwork = ['none', 'loopback', 'host'].includes(read('.mcp-sandbox-network'))
      ? read('.mcp-sandbox-network')
      : 'host';
    return {
      id,
      enabled: row.querySelector('.mcp-enabled')?.checked !== false,
      transport: 'stdio',
      command: read('.mcp-command'),
      args,
      env,
      cwd: read('.mcp-cwd'),
      timeoutMs: clampInt(read('.mcp-timeout'), 1000, 300000, 30000),
      maxCallsPerMinute: clampInt(read('.mcp-maxcalls'), 1, 600, 30),
      toolMounting: read('.mcp-mounting') === 'meta' ? 'meta' : 'direct',
      networkIsolation,
      permissionIsolation,
      sandbox: {
        // 保留 kind 等未在表单里的已有字段，避免一次保存把手工配置抹掉。
        ...sandboxBase,
        // 旧开关是硬要求：勾了网络隔离/权限隔离却留着 mode=off 会写出自相矛盾的配置。
        mode: (networkIsolation || permissionIsolation) && sandboxMode === 'off' ? 'required' : sandboxMode,
        network: networkIsolation ? 'none' : sandboxNetwork,
        writablePaths
      },
      allowUnsandboxed: row.querySelector('.mcp-allow-unsandboxed')?.checked === true,
      memoryMb: clampInt(read('.mcp-memory'), 0, 4096, 0)
    };
  }).filter((server) => server.id && server.command);
  patch.mcp = { __replace__: { enabled: chk('#cfg-mcp-enabled', c.mcp?.enabled === true), servers } };
}

export { collectMcpDraft };
