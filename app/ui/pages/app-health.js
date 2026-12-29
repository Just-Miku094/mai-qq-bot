import { api } from '../core/api.js';
import { $, esc } from '../core/dom.js';

const HEALTH_CHECK_LABELS = {
  'console-healthz': '控制台',
  'onebot-status': 'OneBot',
  'protocol-version': '协议端版本',
  'docker-socket': 'Docker 权限',
  'outbound-freshness': '入站水位',
  'disk-space': '磁盘余量',
  'auto-update': '自动更新',
  'deploy-interrupted': '部署中断',
  'sqlite-integrity': '消息库完整性',
  plugins: '插件'
};

async function runControlHealth() {
  const btn = $('#control-health-run');
  const box = $('#control-health-result');
  if (!btn || !box) return;
  btn.disabled = true;
  box.className = 'control-result muted';
  box.textContent = '正在体检…（最多十几秒）';
  try {
    const result = await api('/api/health/check', { method: 'POST', body: '{}' });
    const checks = Array.isArray(result?.checks) ? result.checks : [];
    if (result?.error) {
      box.className = 'control-result error';
      box.textContent = `体检失败：${result.error}`;
      return;
    }
    if (!checks.length) {
      box.className = 'control-result error';
      box.textContent = '体检没有返回检查项，请查看服务日志。';
      return;
    }
    const failed = checks.filter((check) => !check.ok);
    if (result.healthy) {
      box.className = 'control-result success';
      box.textContent = `体检通过：${checks.length} 项都正常。`;
      return;
    }
    box.className = 'control-result error';
    box.innerHTML = `<div>发现 ${failed.length} 项异常：</div>
      <ul class="feed">${failed.map((check) => `
        <li><span class="chip bad">异常</span><span>${esc(HEALTH_CHECK_LABELS[check.name] || check.name)}${check.detail ? `：${esc(check.detail)}` : ''}</span></li>`).join('')}</ul>`;
  } catch (error) {
    box.className = 'control-result error';
    box.textContent = `体检失败：${error.message}`;
  } finally {
    btn.disabled = false;
  }
}

async function fetchControlObservability({ fmtTime }) {
  const btn = $('#control-observability-refresh');
  const box = $('#control-observability');
  if (!btn || !box) return;
  btn.disabled = true;
  box.className = 'control-result muted';
  box.textContent = '正在读取指标与审计…';
  const mb = (n) => `${(Number(n || 0) / 1048576).toFixed(1)} MB`;
  try {
    const [metrics, audit] = await Promise.all([
      api('/api/metrics'),
      api('/api/audit?limit=20')
    ]);
    const http = metrics.http || {};
    const statuses = http.requests?.byStatus || {};
    const queues = metrics.queues?.byState || {};
    const outbox = metrics.outbox?.byState || {};
    const unknown = metrics.unknown || {};
    const mcp = metrics.mcp || {};
    const disk = metrics.host?.disk || {};
    const unknownAge = Number(unknown.oldestAgeMs) > 0
      ? `${Math.max(1, Math.floor(Number(unknown.oldestAgeMs) / 86400000))} 天` : '-';
    const entries = Array.isArray(audit.entries) ? audit.entries : [];
    box.className = 'control-result';
    box.innerHTML = `
      <div class="update-deploy-summary">
        <div><span>进程 RSS</span><strong>${esc(mb(metrics.process?.rssBytes))}</strong></div>
        <div><span>堆内存</span><strong>${esc(mb(metrics.process?.heapUsedBytes))}</strong></div>
        <div><span>HTTP 请求 / p95</span><strong>${Number(http.requests?.total) || 0} / ${Number(http.latencyMs?.p95) || 0} ms</strong></div>
        <div><span>HTTP 5xx</span><strong>${Number(statuses['5xx']) || 0}</strong></div>
        <div><span>LLM 请求 / 兜底 / 失败</span><strong>${Number(metrics.llm?.requests) || 0} / ${Number(metrics.llm?.fallbackUses) || 0} / ${Number(metrics.llm?.failures) || 0}</strong></div>
        <div><span>入站队列 pending / leased / held</span><strong>${Number(queues.pending) || 0} / ${Number(queues.leased) || 0} / ${Number(queues.held) || 0}</strong></div>
        <div><span>出站 pending / failed</span><strong>${Number(outbox.pending) || 0} / ${Number(outbox.failed) || 0}</strong></div>
        <div><span>待核对 unknown / 最老</span><strong>${Number(unknown.total) || 0} / ${esc(unknownAge)}</strong></div>
        <div><span>MCP 重启中 / 累计重试 / 隔离生效</span><strong>${Number(mcp.restarting) || 0} / ${Number(mcp.restartAttempts) || 0} / ${Number(mcp.permissionActive) || 0}</strong></div>
        <div><span>磁盘已用</span><strong>${disk.usedPercent == null ? '不可用' : `${esc(disk.usedPercent)}%`}</strong></div>
        <div><span>OneBot</span><strong>${metrics.onebot?.connected ? '已连接' : '未连接'}</strong></div>
      </div>
      <div class="table-wrap u-mt-10"><table class="usage-table">
        <thead><tr><th>时间</th><th>操作</th><th>目标</th><th>结果</th></tr></thead>
        <tbody>${entries.length ? entries.map((entry) => `<tr>
          <td>${esc(fmtTime(entry.ts))}</td>
          <td>${esc(entry.action || '-')}</td>
          <td>${esc(entry.target || '-')}</td>
          <td>${entry.ok === false ? `<span class="chip bad">失败</span> ${esc(String(entry.error || '').slice(0, 80))}` : '<span class="chip">成功</span>'}</td>
        </tr>`).join('') : '<tr><td colspan="4" class="muted">还没有审计记录</td></tr>'}</tbody>
      </table></div>`;
  } catch (error) {
    box.className = 'control-result error';
    box.textContent = `指标读取失败：${error.message}`;
  } finally {
    btn.disabled = false;
  }
}

export { runControlHealth, fetchControlObservability };
