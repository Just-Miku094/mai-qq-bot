import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-usage-acct-test-'));
process.env.QQ_AGENT_DATA_DIR = tmpDir;
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 退出时临时目录可能仍有打开的句柄 */ } });

const {
  isSharedGenerationDrainUsage,
  effectiveRunBudgetTokens,
  estimateNextBudgetIncrement,
  buildCallUsageEntry
} = await import('../src/llm/usage-accounting.js');
const { addUsage, emptyUsage } = await import('../src/llm/llm.js');
const {
  resolveOfficialPrice,
  resolveModelPrice,
  vendorOfConfig,
  vendorOfBaseUrl
} = await import('../src/pricing/model-prices.js');
const { lookupVisionDoc } = await import('../src/llm/model-vision-docs.js');

describe('usage-accounting & Magpie parity', () => {
  it('isSharedGenerationDrainUsage 精准识别 agy_same_generation 占位响应并放行真实调用', () => {
    assert.equal(isSharedGenerationDrainUsage({
      prompt_tokens: 44533,
      completion_tokens: 0,
      total_tokens: 44533,
      prompt_tokens_details: { cached_tokens: 44533 }
    }), true);

    assert.equal(isSharedGenerationDrainUsage({
      prompt_tokens: 44533,
      completion_tokens: 0,
      total_tokens: 44533,
      prompt_tokens_details: { cached_tokens: 30000 }
    }), false);

    assert.equal(isSharedGenerationDrainUsage({
      prompt_tokens: 44533,
      completion_tokens: 120,
      total_tokens: 44653,
      prompt_tokens_details: { cached_tokens: 44533 }
    }), false);

    assert.equal(isSharedGenerationDrainUsage({
      prompt_tokens: 1000,
      completion_tokens: 0,
      total_tokens: 1000
    }), false);
  });

  it('accumulateUsage / addUsage 跳过同代排空占位并累计真实缓存命中', () => {
    const u = emptyUsage();
    addUsage(u, {
      prompt_tokens: 32000,
      completion_tokens: 400,
      total_tokens: 32400,
      prompt_tokens_details: { cached_tokens: 28000 }
    });
    // agy_same_generation drain
    addUsage(u, {
      prompt_tokens: 32000,
      completion_tokens: 0,
      total_tokens: 32000,
      prompt_tokens_details: { cached_tokens: 32000 }
    });
    assert.equal(u.promptTokens, 32000);
    assert.equal(u.completionTokens, 400);
    assert.equal(u.totalTokens, 32400);
    assert.equal(u.cachedTokens, 28000);

    const drainEntry = buildCallUsageEntry(2, {
      prompt_tokens: 32000,
      completion_tokens: 0,
      total_tokens: 32000,
      prompt_tokens_details: { cached_tokens: 32000 }
    });
    assert.equal(drainEntry.sharedGeneration, true);
    assert.equal(drainEntry.cacheHitRate, 1);

    const corrEntry = buildCallUsageEntry(3, {
      prompt_tokens: 50000,
      completion_tokens: 200,
      total_tokens: 50200,
      prompt_tokens_details: { cached_tokens: 40000 }
    }, { correction: true });
    assert.equal(corrEntry.correction, true);
    assert.equal(corrEntry.cachedTokens, 40000);
    assert.equal(corrEntry.cacheHitRate, 0.8);
  });

  it('effectiveRunBudgetTokens 与 estimateNextBudgetIncrement 无缓存保持等价，有缓存按 0.2x 折算', () => {
    assert.equal(
      effectiveRunBudgetTokens({ promptTokens: 120000, cachedTokens: 0, completionTokens: 4711, totalTokens: 124711 }),
      124711
    );
    assert.equal(
      effectiveRunBudgetTokens({ promptTokens: 100000, cachedTokens: 80000, completionTokens: 1000, totalTokens: 101000 }),
      20000 + 16000 + 1000
    );

    assert.equal(
      estimateNextBudgetIncrement(45000, { promptTokens: 42000, cachedTokens: 0 }, 2048),
      45000 + 2048
    );
    assert.equal(
      estimateNextBudgetIncrement(45000, { promptTokens: 40000, cachedTokens: 35000 }, 2048),
      5000 + 8000 + 2048
    );
  });

  it('Magpie 网关渠道归属、官方参考定价与内置视觉档案生效', () => {
    const cfg = {
      magpie: { enabled: true, baseUrl: 'http://127.0.0.1:3425/v1' },
      api: { provider: 'magpie', baseUrl: 'http://127.0.0.1:3425/v1', model: 'agy-cli/gemini-4-hydrogen' },
      providers: []
    };
    assert.equal(vendorOfConfig(cfg), 'Magpie 网关');
    assert.equal(vendorOfBaseUrl(cfg, 'http://127.0.0.1:3425/v1/'), 'Magpie 网关');

    const p = resolveOfficialPrice('agy-cli/gemini-4-hydrogen');
    assert.ok(p && p.in > 0 && p.out > 0);
    assert.equal(p.matched, 'gemini-4-hydrogen');
    const mp = resolveModelPrice('agy-cli/gemini-4-hydrogen', { ...cfg, api: { ...cfg.api, useOfficialPrice: true } });
    assert.equal(mp.unpriced, false);

    const pAlias = resolveOfficialPrice('agy-cli/claude-sonnet-5-5');
    assert.ok(pAlias && pAlias.in > 0 && pAlias.out > 0);
    assert.equal(pAlias.matched, 'claude-sonnet-5.5');

    const v = lookupVisionDoc('magpie', 'agy-cli/gemini-4-hydrogen');
    assert.equal(v?.verdict, 'vision');
    const vClaude = lookupVisionDoc('magpie', 'agy-cli/claude-opus-5-5');
    assert.equal(vClaude?.verdict, 'vision');
  });
});
