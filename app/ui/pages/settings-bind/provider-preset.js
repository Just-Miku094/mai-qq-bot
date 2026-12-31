'use strict';

function bindProviderPreset({ MODEL_SERVICES_UI, $, hostOfUrl, syncThinkingUi }) {
  const newServicePreset = $('#new-service-preset');
  if (newServicePreset) newServicePreset.addEventListener('change', () => {
    const svc = MODEL_SERVICES_UI.find((x) => x.id === newServicePreset.value);
    const note = $('#new-service-note');
    const input = $('#cfg-baseurl');
    const oldHost = hostOfUrl(input?.value || '');
    if (svc && svc.id === 'custom' && input) {
      // 选「自定义」= 我要填自己的地址：清空地址框，思考区随之切到"未识别"的说明，
      // 而不是继续显示上一家的档位与提示（2026-09-28 实测反馈）。
      input.value = '';
    } else if (svc && svc.baseUrl && input) {
      input.value = svc.baseUrl;
    }
    const newHost = hostOfUrl(input?.value || '');
    if (note) note.textContent = svc ? svc.note : '';
    // 换了主机：Key 框里的掩码属于旧服务，清掉并提示——否则会拿旧 Key 去请求新服务，
    // 表现为"获取列表失败/401"，用户会误以为"这家拉不到列表"（2026-09-27 实测反馈）。
    const keyBox = $('#cfg-apikey');
    const hostChanged = oldHost !== newHost;
    if (keyBox && keyBox.value === '******' && oldHost && hostChanged) {
      keyBox.value = '';
      if (note) {
        note.textContent = newHost
          ? `${svc ? svc.note : ''}（换了服务：请填这家的 API Key）`
          : `${svc ? svc.note : ''}（请填你的服务地址与 API Key）`;
      }
    }
    keyBox?.providerOwner?.reconcile();
    syncThinkingUi(input?.value || '');
  });
}

export { bindProviderPreset };
