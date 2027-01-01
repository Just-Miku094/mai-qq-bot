// 发版版本号必须与 compose/README 的默认镜像 pin 一致：否则 tag/package 校验通过，
// `docker compose up -d` 仍拉旧版本，用户以为升级了其实没有。
import assert from 'node:assert/strict';
import test from 'node:test';
import { assetTest, readAsset } from './helpers/release-assets.mjs';

function version(t) {
  const { version } = JSON.parse(readAsset(t, 'package.json'));
  assert.match(version, /^\d+\.\d+\.\d+$/);
  return version;
}

assetTest('compose 默认 Agent 镜像 tag 与 package.json 版本一致', 'docker-compose.yml', (compose, t) => {
  const tag = /image: \$\{QQ_AGENT_IMAGE:-[^}]*\/wangxinhong\/qq-agent-plus:([^}]+)\}/.exec(compose)?.[1];
  assert.equal(tag, version(t));
});

test('Docker 手动发布也会校验版本号', (t) => {
  const docker = readAsset(t, '.github/workflows/docker.yml');
  assert.match(docker, /手动发布版本与 package\.json 一致/);
  // 只匹配中文文案会把“删掉 exit 1、只告警”的退化改动静默放过。
  assert.match(docker, /if \[ "\$VERSION" != "\$PKG_VERSION" \]; then[\s\S]*?exit 1/);
});

test('容器相关 PR 只构建冒烟，不登录也不推送', (t) => {
  const docker = readAsset(t, '.github/workflows/docker.yml');
  assert.match(docker, /pull_request:\n    paths:/, 'PR 也应触发镜像构建检查');
  assert.match(docker, /build:\n    needs: \[verify, smoke, windows\]\n    if: github\.event_name != 'pull_request'/,
    'PR 上必须跳过推送 job');
  assert.match(docker, /windows:\n    # tag 发布同样要过 Windows 门禁；PR 只做容器 smoke[\s\S]*?if: github\.event_name != 'pull_request'/,
    'PR 上不跑 Windows job（推送 build 也跳过）');
});

test('所有文档里的 Agent 镜像 tag 都与 package.json 版本一致', (t) => {
  const expected = version(t);
  for (const name of ['README.md', 'README.en.md', 'docs/DOCKER.md']) {
    const text = readAsset(t, name);
    const tags = [...text.matchAll(/qq-agent-plus:(\d[\w.-]*)/g)].map((m) => m[1]);
    assert.ok(tags.length > 0, name + ' 至少要有拉取/固定示例');
    assert.deepEqual([...new Set(tags)], [expected], name + ' 镜像 tag 与版本不一致');
  }
});

test('Node 版本 pin：.nvmrc / Dockerfile / deploy.sh / 运维文档一致', (t) => {
  const nvm = readAsset(t, '.nvmrc').trim();
  assert.match(nvm, /^22\.\d+\.\d+$/);
  const deploy = readAsset(t, 'deploy.sh');
  const deployNode = /QQ_AGENT_NODE_VERSION:-(\d+\.\d+\.\d+)\}/.exec(deploy)?.[1];
  assert.equal(deployNode, nvm, 'deploy.sh 默认 Node 版本要与 .nvmrc 一致');
  for (const doc of ['docs/BAOTA.md', 'docs/DOCKER.md']) {
    const pins = readAsset(t, doc).match(/\b22\.\d+\.\d+\b/g) || [];
    assert.deepEqual([...new Set(pins)], [nvm], doc + ' Node 版本要与 .nvmrc 一致');
  }
  const dockerfile = readAsset(t, 'Dockerfile');
  if (dockerfile !== null) {
    const dockerNode = /^ARG NODE_IMAGE=.*node:(\d+\.\d+\.\d+)-bookworm-slim\b/m.exec(dockerfile)?.[1];
    assert.equal(dockerNode, nvm, 'Dockerfile 基础镜像 Node 版本要与 .nvmrc 一致');
  }
});
