// 新浏览器直接通过 CSS attr() 使用进度、色相和色板值。
// 旧版浏览器只同步这些数值，不把任意属性文本当作样式解析。
function initStyleValues(doc = document) {
  const view = doc.defaultView;
  const css = view?.CSS;
  if (!css?.supports || !view.MutationObserver) return;
  if (css.supports('width', 'calc(attr(data-n type(<number>), 0) * 1%)')
      && css.supports('color', 'attr(data-c type(<color>), transparent)')) return;

  const bindings = {
    'data-meter-pct': '--meter-pct',
    'data-meter-height': '--meter-height',
    'data-meter-offset': '--meter-offset',
    'data-tile-hue': '--tile-h',
    'data-mcp-hue': '--mcp-h',
    'data-persona-swatch': '--ac-swatch',
    'data-paint': '--swatch-color'
  };
  const keys = Object.keys(bindings);
  const selector = keys.map((key) => '[' + key + ']').join(',');
  function update(node, key) {
    const value = node.getAttribute(key);
    const color = key === 'data-persona-swatch' || key === 'data-paint';
    if (!value || !(color ? /^#[0-9a-f]{6}$/i.test(value) : Number.isFinite(Number(value)))) {
      node.style.removeProperty(bindings[key]);
      return;
    }
    node.style.setProperty(bindings[key], color ? value : String(Number(value)));
  }
  function apply(node) {
    for (const key of keys) if (node.hasAttribute(key)) update(node, key);
  }
  function visit(node) {
    if (node.nodeType !== 1) return;
    if (node.matches(selector)) apply(node);
    node.querySelectorAll(selector).forEach(apply);
  }
  visit(doc.body);
  const observer = new view.MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') update(record.target, record.attributeName);
      else record.addedNodes.forEach(visit);
    }
  });
  observer.observe(doc.body, { subtree: true, childList: true, attributeFilter: keys });
  return () => observer.disconnect();
}

export { initStyleValues };
