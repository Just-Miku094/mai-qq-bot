/** 真对象判定（排除 null / 数组 / 标量）——人设段这类"必须是对象"的字段用它兜底。 */
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function deepMerge(base, override) {
  if (override === null || override === undefined) return structuredClone(base);
  if (typeof base !== 'object' || base === null || Array.isArray(base)) return structuredClone(override);
  // 必须深拷贝：未命中 patch 的分支若与 base 共享引用，migrateConfig/归一化会在
  // 写盘前就地改写它们；写盘失败回滚 previousConfig 时，内存配置已被污染（2026-10-31 审查 P2）。
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    // 整体替换约定：{ __replace__: X } → 该键直接用 X，不做递归合并。
    // 用于映射型字段（如 api.modelPrices）需要"删掉旧键"的场景 ——
    // 普通深合并传 {} 是删不掉已有键的。
    // ⚠️ X 必须是**对象**。X 是 null / 标量 / 数组时，整键**忽略**（当作"这一项没给"）：
    // 替换会把整个键变成那种值，凭据段于是被清成 null/""—— 一次 `{"asr":{"__replace__":null}}`
    // 就静默清空整段（keys 映射 + 单槽 Key + 归属钉一起没了），而 HTTP 仍返回 200。
    // 与其默默毁掉一整段凭据，不如什么都不做（2026-10-04 复审 P3）。
    // ⚠️ 必须 continue 而不是落回下面的合并分支：落回去会把 `__replace__` 当普通键合进去，
    // 于是 `{keys:{__replace__:'sk-leaked'}}` 变成 `{keys:{__replace__:'sk-leaked'}}` ——
    // 那个密钥字符串反而**留在配置里**了（config.test.mjs 钉的就是这一条）。
    if (value && typeof value === 'object' && !Array.isArray(value) && '__replace__' in value) {
      if (!isPlainObject(value.__replace__)) continue;
      out[key] = structuredClone(value.__replace__);
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      out[key] = deepMerge(base[key], value);
    } else if (value !== undefined) {
      out[key] = structuredClone(value);
    }
  }
  return out;
}

export {
  deepMerge, isPlainObject
};
