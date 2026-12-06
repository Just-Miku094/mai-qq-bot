// 审计与 Token 估算用的消息浅拷贝（从 core/orchestrator.js 切出并去掉 structuredClone）。
// 多模态内联图片 base64 可达数 MB；只浅拷需要替换 URL 的数组/对象，避免每轮深拷贝大字符串。

function imagePartCount(messages) {
  return (messages || []).reduce((total, message) => total + (
    Array.isArray(message?.content)
      ? message.content.filter((part) => part?.type === 'image_url').length
      : 0
  ), 0);
}

export function modelMessagesForAudit(messages) {
  let omittedInlineChars = 0;
  const auditMessages = (messages || []).map((message) => {
    if (!message || typeof message !== 'object' || !Array.isArray(message.content)) return message;
    let changed = false;
    const nextContent = message.content.map((part) => {
      const url = String(part?.image_url?.url || '');
      if (part?.type !== 'image_url' || !url.startsWith('data:')) return part;
      changed = true;
      const mime = /^data:([^;,]+)/.exec(url)?.[1] || 'application/octet-stream';
      const placeholder = `[inline ${mime} omitted from audit snapshot; ${url.length} chars]`;
      omittedInlineChars += Math.max(0, url.length - placeholder.length);
      return {
        ...part,
        image_url: {
          ...part.image_url,
          url: placeholder
        }
      };
    });
    return changed ? { ...message, content: nextContent } : message;
  });
  auditMessages._omittedInlineChars = omittedInlineChars;
  return auditMessages;
}

export function estimateNextPromptTokens({
  messages,
  tools,
  toolsJsonLength = 0,
  previousPromptTokens = 0,
  previousEstimateChars = 0,
  previousImageCount = 0
}) {
  const auditMessages = modelMessagesForAudit(messages);
  const omittedInlineChars = Number(auditMessages._omittedInlineChars) || 0;
  delete auditMessages._omittedInlineChars;
  const estimateChars = toolsJsonLength > 0
    ? JSON.stringify(auditMessages).length + toolsJsonLength + 24
    : JSON.stringify({ messages: auditMessages, tools }).length;
  const imageCount = imagePartCount(messages);
  const textTokens = previousPromptTokens > 0 && previousEstimateChars > 0
    ? Math.ceil(estimateChars * previousPromptTokens / previousEstimateChars * 1.08)
    : Math.ceil(estimateChars * 0.55);
  // 图片的 base64 字节不是文本 Token。只为本轮新加入的图片预留视觉编码预算；
  // 已存在图片的成本已经包含在上一轮真实 prompt_tokens 比例里。
  const newImages = Math.max(0, imageCount - Math.max(0, Number(previousImageCount) || 0));
  return {
    estimatedPromptTokens: textTokens + newImages * 4096,
    estimateChars,
    omittedInlineChars,
    imageCount,
    auditMessages
  };
}
