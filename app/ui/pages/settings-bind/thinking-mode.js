'use strict';

/** 是否"聊天单独设档"（配置里该供应商存的是按用途对象）。 */
function usesSeparateThinking(c, currentThinkingRaw) {
  const raw = currentThinkingRaw(c);
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
}

export { usesSeparateThinking };
