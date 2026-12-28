import { iconSvg } from '../core/icons.js';

// 「发布插件」里那三条路的地址：**一处定义**（页面与用例引用同一份，改仓库名不会两边对不上）。
// 只放稳定的仓库地址，不放带锚点的深链 —— 中文锚点在 GitHub 上是转义过的，改一次标题就死。
const PUBLISH = {
  docs: 'https://github.com/sakurawwwxh/qq-agent-plus/blob/main/docs/PLUGINS.md',
  indexRepo: 'https://github.com/sakurawwwxh/qq-agent-plugins',
  examples: 'https://github.com/sakurawwwxh/qq-agent-plus/tree/main/examples/plugins'
};

/**
 * 页面正文（由 loadPluginsPage 写进 index.html 里的 #plugins-page）。
 * 骨架在这里、容器在 index.html：容器是**静态节点**，事件委托才只绑一次
 *（与 #asset-page / #usage-page 同一套做法）。
 */
function pluginPageHtml() {
  return `
    <div class="pane-head plugin-page-head">
      <div>
        <h2 id="plugins-head">插件</h2>
        <p class="plugin-claim">
          插件给机器人加上新能力：<b>给模型加工具</b>、<b>看群消息</b>、<b>定时跑任务</b>。
          它们跑在独立进程里，读不到你的配置。 <b>但插件是第三方代码</b> —— 装上等于让作者在这台服务器上跑代码，只装你信得过的。
        </p>
      </div>
      <div class="plugin-master">
        <div class="checkbox-row"><input type="checkbox" id="cfg-plugins-enabled" /><label for="cfg-plugins-enabled">启用插件功能</label></div>
        <div class="hint" id="plugins-isolation"></div>
        <!-- 索引状态：页头一行说清"这份目录从哪来、几条"（任何面都在，包括详情与发布页）。
             页脚还有一段更详细的（带失败原因）—— 两处分工：这里回答"数据可信吗"，
             那里回答"哪个源出问题了"。用户 2026-10-17 反馈"索引都没了"，就是它被挪到列表底部后
             第一眼看不到。 -->
        <div class="hint plugin-source-chip" id="plugins-source-chip"></div>
      </div>
    </div>

    <div class="plugin-pending-banner" id="plugins-pending-banner" hidden></div>

    <div class="plugin-tabs" role="tablist">
      <button type="button" class="plugin-tab is-on" data-plugin-pane="catalog" role="tab" aria-selected="true">目录<span class="plugin-tab-n" id="plugins-tab-catalog"></span></button>
      <button type="button" class="plugin-tab" data-plugin-pane="installed" role="tab" aria-selected="false">已装<span class="plugin-tab-n" id="plugins-tab-installed"></span></button>
      <button type="button" class="plugin-tab" data-plugin-pane="manual" role="tab" aria-selected="false">手动安装</button>
      <!-- 作者入口：做成按钮，而不是第四个页签。页签是"切换视图"，它的样式必须同一；
           而这一条是"换一件完全不同的做事"（读指南 + 去提交），混在页签里会被当成第四个筛选面
           （第一版就是这么做的，用户反馈"不够显眼"）。做成右侧的强调按钮：能点、有色、
           与左边的页签一眼分得开，点了仍然进同一个面。 -->
      <button type="button" class="plugin-publish-cta" data-plugin-pane="publish" role="tab" aria-selected="false">
        ${iconSvg('upload', { size: 13 })}<span>发布插件</span>
      </button>
    </div>

    <div class="plugin-layout" data-plugin-pane-body="catalog">
      <aside class="plugin-facets" id="plugins-facets"></aside>
      <div class="plugin-main">
        <div class="plugin-toolbar">
          <input type="text" id="plugins-search" placeholder="搜名字 / id / 描述 / 标签" aria-label="搜索插件" />
          <!-- 窄屏才有：分面栏在 ≤900px 时收起，靠这个按钮展开。否则整条筛选（范围/分类/标签/其他）
               会堆在卡片上方，把插件列表推到屏幕外（用户："标签放在插件上面对吗"）。 -->
          <button type="button" class="btn btn-small plugin-filter-toggle" data-plugin-filters="1">
            ${iconSvg('filter', { size: 13 })}<span>筛选</span>
          </button>
          <div class="plugin-viewtoggle" role="group" aria-label="视图">
            <button type="button" class="plugin-view is-on" data-plugin-view="grid" title="卡片">${iconSvg('layout', { size: 14 })}</button>
            <button type="button" class="plugin-view" data-plugin-view="list" title="列表">${iconSvg('layers', { size: 14 })}</button>
          </div>
          <select id="plugins-sort" class="plugin-sort" aria-label="插件排序">
            <option value="updated">按最近更新</option>
            <option value="downloads">按下载量</option>
            <option value="name">按名字</option>
          </select>
        </div>
        <!-- 索引拉取失败的告警留在顶部：它说明的是"你看到的整份目录不可信"，
             压到列表底部会被错过。正常状态的来源说明挪到列表尾部（见下面的 .plugin-index-foot）。 -->
        <div class="plugin-index-warn" id="plugins-index-warn" hidden></div>
        <div id="plugins-index" class="plugin-grid"><div class="plugin-empty">正在读取…</div></div>
        <div class="plugin-index-foot" id="plugins-sources"></div>
      </div>
    </div>

    <div data-plugin-pane-body="installed" hidden>
      <div class="plugin-pane-head">
        <span class="plugin-sec-sub" id="plugins-installed-sub"></span>
        <button class="btn btn-small" type="button" id="plugins-upgrade-all">全部更新</button>
      </div>
      <div id="plugins-installed" class="plugin-ledger"><div class="plugin-empty">正在读取…</div></div>
      <div id="plugins-trust" class="plugin-trust"></div>
    </div>

    <div data-plugin-pane-body="manual" hidden>
      <div class="hint plugin-source-hint">填包地址与它的 <code>sha256</code>（打包脚本会打印）。
        只填地址不行 —— 装的是要执行的代码，至少得有个可核对的内容锚点。</div>
      <div class="gm-row">
        <input type="text" id="plugins-manual-url" placeholder="https://…/my-plugin-1.0.0.tar.gz" aria-label="插件包地址" />
        <input type="text" id="plugins-manual-sha" placeholder="sha256（64 位十六进制）" aria-label="插件包 sha256" />
        <button class="btn btn-small" id="plugins-manual-install" data-plugin-action="install-url">安装</button>
      </div>
      <div class="hint plugin-file-hint">或者直接给一个<b>文件</b>（别人发的包、你自己刚打的包）：</div>
      <div class="gm-row" id="plugins-file-drop">
        <input type="file" id="plugins-file" accept=".tar.gz,.tgz,application/gzip,application/x-gzip" aria-label="选择插件包文件" />
        <button class="btn btn-small" id="plugins-file-install" data-plugin-action="install-file" disabled>装这个文件</button>
        <span class="hint" id="plugins-file-name"></span>
      </div>
      <div class="plugin-publish-bridge">
        自己写了一个？<button type="button" class="plugin-linkbtn" data-plugin-pane="publish">看怎么打包、怎么上架 →</button>
      </div>
    </div>

    <!-- 作者向：命令 + 三条分发渠道。措辞按"你已经会写 Node"来写，不解释 JS 基础 →
         这份页面的读者是能看懂 stdin/stdout 的人，其余的人都去装插件了。
         版式是一张卡片里的三段：带图标的抬头（这是哪一页）、三步命令（编号 + 命令行）、
         三条渠道（图标 + 公开程度徽标 + 一句怎么做）、底部的注意条。
         之前是一整段大段文字直接铺在页面背景上，没有边界也没有层次，用户说"太难看了"。 -->
    <div data-plugin-pane-body="publish" hidden>
      <div class="plugin-publish">
        <header class="plugin-publish-hero">
          <span class="plugin-publish-ico">${iconSvg('upload', { size: 20 })}</span>
          <div class="plugin-publish-hero-txt">
            <h3>发布你的插件</h3>
            <p>插件就是一个 <b>Node 进程</b>：从 stdin 读一行行 JSON、按方法名回一行行 JSON。
              <b>零依赖、单文件</b>，三步就能进市场。</p>
          </div>
        </header>

        <div class="plugin-publish-grid">
          <ol class="plugin-steps">
            <li class="plugin-step">
              <span class="plugin-step-n">1</span>
              <div class="plugin-step-body">
                <div class="plugin-step-t">生成骨架</div>
                <pre class="plugin-cmd"><code>node scripts/plugin-create.mjs my-plugin --name "我的插件" --author 你的名字</code></pre>
                <div class="plugin-step-hint">出来一个可以直接跑的目录（右边就是它）。</div>
              </div>
            </li>
            <li class="plugin-step">
              <span class="plugin-step-n">2</span>
              <div class="plugin-step-body">
                <div class="plugin-step-t">真跑一遍：真协议 + 真隔离 + 假 QQ</div>
                <pre class="plugin-cmd"><code>node scripts/plugin-dev.mjs ./my-plugin --call hello --args '{"text":"你好"}'</code></pre>
                <div class="plugin-step-hint">不带参数进交互模式：<code>t</code> 调工具、<code>o</code> 投消息、<code>s</code> 触发周期、<code>l</code> 看日志。
                  它用的就是线上那套 manifest 校验与隔离参数。</div>
              </div>
            </li>
            <li class="plugin-step">
              <span class="plugin-step-n">3</span>
              <div class="plugin-step-body">
                <div class="plugin-step-t">打包 + 自测</div>
                <pre class="plugin-cmd"><code>node scripts/plugin-pack.mjs ./my-plugin --base-url https://github.com/你/my-plugin --tag v0.1.0</code></pre>
                <div class="plugin-step-hint">拿宿主自己的安装器在临时目录里真装一遍，打印的 <code>sha256</code> 就是使用者那边认的那个。
                  <b>自测不过别往外提。</b></div>
              </div>
            </li>
          </ol>

          <!-- 右栏：把"你能得到什么"摆出来，别让三段命令孤零零占满整张卡（宽屏右侧原来一大片空） -->
          <aside class="plugin-publish-side">
            <div class="plugin-publish-side-label">生成的结构</div>
            <pre class="plugin-tree"><code>my-plugin/
├ plugin.json
├ index.mjs
└ README.md</code></pre>
            <div class="plugin-publish-side-label">规矩只有两条</div>
            <ul class="plugin-publish-side-list">
              <li><code>apiVersion: 1</code>，只依赖协议、不 import 宿主内部模块</li>
              <li>零依赖单文件 —— 装的时候不会在用户机器上跑 npm</li>
            </ul>
            <a class="plugin-publish-side-link" href="${PUBLISH.examples}" target="_blank" rel="noopener noreferrer">
              先看 7 个官方示例 →</a>
          </aside>
        </div>

        <div class="plugin-publish-sec">
          <h4>放到别人的目录里</h4>
          <span>按公开程度从高到低，挑一条就行</span>
        </div>
        <div class="plugin-channels">
          <div class="plugin-channel">
            <div class="plugin-channel-head">
              <span class="plugin-channel-ico">${iconSvg('globe', { size: 15 })}</span>
              <b>官方索引</b>
              <span class="plugin-channel-badge">公开</span>
            </div>
            <p>包放 <code>plugins/packages/</code>、挂一个 Release、在 <code>index.json</code> 加一条，然后提 PR
              （模板会问权限、是否签名、源码在哪）。CI 会体检，还每天真下载核对一次 —— 所以别把 Release 删了。</p>
            <a class="plugin-channel-link" href="${PUBLISH.indexRepo}" target="_blank" rel="noopener noreferrer">
              sakurawwwxh/qq-agent-plugins →</a>
          </div>
          <div class="plugin-channel">
            <div class="plugin-channel-head">
              <span class="plugin-channel-ico">${iconSvg('link', { size: 15 })}</span>
              <b>自己的索引</b>
              <span class="plugin-channel-badge">团队内部</span>
            </div>
            <p>把一份同形状的 <code>index.json</code> 挂到任意 HTTPS 地址，在配置里把
              <code>plugins.indexUrls</code> 指向它 —— 私有插件不用公开，装的人照样有一键安装。</p>
          </div>
          <div class="plugin-channel">
            <div class="plugin-channel-head">
              <span class="plugin-channel-ico">${iconSvg('download', { size: 15 })}</span>
              <b>直接给包</b>
              <span class="plugin-channel-badge">不公开</span>
            </div>
            <p>把打好的 <code>.tar.gz</code> 与它的 <code>sha256</code> 一起发给使用者，他在「手动安装」里填进去就行。
              小团队内部用这一条最省事。</p>
          </div>
        </div>

        <p class="plugin-publish-foot">
          <b>装你的插件 = 让你的代码跑在他的服务器上。</b>
          <code>capabilities</code> 写准 —— 这一栏会原样展示给使用者，那是他判断要不要信你的主要依据。
          <a href="${PUBLISH.docs}" target="_blank" rel="noopener noreferrer">协议、字段与能力边界见作者文档 →</a>
        </p>
      </div>
    </div>
    <div class="gm-status plugins-status-bar" id="plugins-status"></div>`;
}

export { pluginPageHtml };
