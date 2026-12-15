import { imageType } from '../core/image-type.js';
import { ZONE_OFFSET_MS, sanitizeUserText } from '../core/util.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function dayStartFromKey(dayKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || ''));
  if (!match) throw new Error(`Invalid Shanghai day: ${dayKey}`);
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) - ZONE_OFFSET_MS;
}

function cleanText(value, max = 500) {
  // 过 sanitizeUserText：这里处理的全是**外部文本**（群友消息、群名、昵称、印象），而它们最终进的是
  // 带段头结构的提示词（【群聊材料】【总结日期】…）。伪造段头就能冒充系统段 —— sanitizeUserText 的
  // 关键词表里本来就收录了 daily-moments 的段头，说明本应洗，只是漏了这条路径（2026-10-01 审查；
  // 聊天侧 tools-core 的同通道已经洗了，这里是绕过去的第二入口）。
  return sanitizeUserText(String(value ?? '').replace(/\0/g, '').replace(/[ \t]+/g, ' ').trim()).slice(0, max);
}

function momentError(code, message, httpStatus = 409) {
  return Object.assign(new Error(message), { code, httpStatus });
}

function redactPublicContent(value, snapshot) {
  // 用**数字边界**而不是 \b：`QQ12345678`、`id1234567` 这类紧贴字母的号码，\b 匹配不到会原样外发（2026-10-13 审查 P3）。
  // 先把链接摘出来：源头链接里带一串数字很常见（`/p/12345`），连它一起换掉会把正文里唯一
  // 可核实的东西弄成 `[号码已隐藏]`（2026-10-14 复审）。占位符用 \0 包住，号码替换必然穿不过去。
  const urls = [];
  let text = cleanText(value, 1000).replace(/https?:\/\/[^\s，。！？；、"'”）)】]+/g, (url) => `\0${urls.push(url) - 1}\0`);
  text = text.replace(/(?<!\d)[1-9]\d{4,14}(?!\d)/g, '[号码已隐藏]');
  text = text.replace(/\0(\d+)\0/g, (_m, index) => urls[Number(index)] ?? '');
  for (const group of snapshot.groups) {
    const groupName = cleanText(group.groupName, 100);
    if (groupName.length >= 2) text = text.split(groupName).join('某个群');
    const names = new Set([
      ...(group.memories || []).map((member) => member.name),
      ...(group.messages || []).filter((message) => !message.self).map((message) => message.sender)
    ]);
    for (const rawName of names) {
      const name = cleanText(rawName, 60);
      if ((snapshot.selfNames || []).includes(name)) continue;
      if (name.length >= 2) text = text.split(name).join('有人');
    }
  }
  return text;
}

function imageMime(buffer, contentType = '') {
  // 魔数优先（服务端给的 Content-Type 常是 application/octet-stream）；
  // 认不出才回退到它，最后兜一个 jpeg —— 视觉接口只认这几家的 MIME。
  return imageType(buffer) || String(contentType || 'image/jpeg').split(';')[0];
}

export {
  DAY_MS, cleanText, dayStartFromKey, imageMime, momentError, redactPublicContent
};
