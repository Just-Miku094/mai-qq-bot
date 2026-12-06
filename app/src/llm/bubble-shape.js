// 拟人气泡整形：模型最好主动传数组，但不能指望它每次都这样。
// 这里把一段长回复按标点拆成 1–3 条气泡，保护代码块、URL、行内代码和常见颜文字；
// 已经分好的数组只做长度合并，不改变原有顺序。
const PLACEHOLDER = /\u0000(\d+)\u0000/g;
const HAS_PLACEHOLDER = /\u0000\d+\u0000/;

function protect(text) {
  const parts = [];
  const stash = (value) => `\u0000${parts.push(value) - 1}\u0000`;
  let out = String(text ?? '');
  out = out.replace(/```[\s\S]*?```/g, (match) => stash(match));
  out = out.replace(/`[^`\n]+`/g, (match) => stash(match));
  out = out.replace(/https?:\/\/[^\s，。！？；、"')】]+/gi, (match) => stash(match));
  // 常见颜文字：括号内部不拆开（只保护短片段，避免把正常括号内容也吞掉）。
  out = out.replace(/[（(][^（）()\n\u0000]{1,16}[）)]/g, (match) => stash(match));
  return { text: out, parts };
}

function restore(text, parts) {
  return String(text ?? '').replace(PLACEHOLDER, (_match, index) => parts[Number(index)] ?? '');
}

function joinChunks(left, right, separator = '') {
  const a = String(left || '').trim();
  const b = String(right || '').trim();
  if (!a) return b;
  if (!b) return a;
  // 中文/标点结尾直接拼；英文单词之间补一个空格。
  const glue = separator || (/[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b) ? ' ' : '');
  return `${a}${glue}${b}`;
}

/** 把一条消息拆成待打包的片段。含代码/链接/颜文字的段落整段保留。 */
function chunksOf(message, charLimit) {
  const { text: guarded, parts } = protect(message);
  const out = [];
  /* multiline-newline-preserve-v1 */
  const paragraphs = guarded.split(/\n+/).map((part) => part.trim()).filter(Boolean);
  for (const [pIdx, paragraph] of paragraphs.entries()) {
    let lineBreakPending = pIdx > 0;
    // 占位符说明这段里有代码块、行内代码、URL 或短括号：整段发，不再按句子切。
    if (HAS_PLACEHOLDER.test(paragraph)) {
      out.push({ text: restore(paragraph, parts), keepAlone: true, fromNewline: lineBreakPending });
      continue;
    }
    const sentences = paragraph.split(/(?<=[。！？!?；;…])\s*/).map((piece) => piece.trim()).filter(Boolean);
    for (const sentence of sentences) {
      if (sentence.length <= charLimit) {
        out.push({ text: sentence, keepAlone: false, fromNewline: lineBreakPending });
        lineBreakPending = false;
      } else {
        let rest = sentence;
        const minSplit = Math.max(8, Math.floor(charLimit * 0.55));
        while (rest.length > charLimit + 6) {
          let splitAt = -1;
          for (let i = Math.min(charLimit, rest.length - 1); i >= minSplit; i -= 1) {
            if ('，,、；; \t'.includes(rest[i])) {
              splitAt = i + 1;
              break;
            }
          }
          if (splitAt < minSplit) splitAt = charLimit;
          const headPiece = rest.slice(0, splitAt).replace(/[，,；;]+$/, '').trim();
          if (headPiece) {
            out.push({ text: headPiece, keepAlone: false, fromNewline: lineBreakPending });
            lineBreakPending = false;
          }
          rest = rest.slice(splitAt).trim();
        }
        if (rest) {
          out.push({ text: rest, keepAlone: false, fromNewline: lineBreakPending });
          lineBreakPending = false;
        }
      }
    }
  }
  return out;
}

/**
 * @param {string|string[]} messages 模型给的文本或数组
 * @param {{maxBubbles?: number, minBubbles?: number, maxChars?: number, preserveCode?: boolean}} options
 * @returns {string[]} 1–maxBubbles 条气泡
 */
// 下限用的补拆：只在"整条回复确实够长、而且有句读可切"时才把一条掰成两条。
// "嗯""好呀""哈哈哈"这种短回复不硬拆 —— 拆了比只发一条更像机器人。
const FLOOR_MIN_CHARS = 16;
function splitForFloor(bubbles) {
  if (bubbles.length !== 1) return null;
  const only = bubbles[0];
  const text = String(only?.text || '');
  if (!text || only.keepAlone || text.includes('\n') || text.length < FLOOR_MIN_CHARS) return null;
  const middle = text.length / 2;
  let cut = -1;
  let best = Infinity;
  const consider = (idx) => {
    if (idx < 4 || idx > text.length - 4) return;
    const distance = Math.abs(idx + 1 - middle);
    if (distance < best) { best = distance; cut = idx + 1; }
  };
  for (let i = 0; i < text.length; i += 1) {
    if ('。！？；!?;'.includes(text[i])) consider(i);
  }
  if (cut < 0) {
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '，' || text[i] === ',') consider(i);
    }
  }
  if (cut < 0) return null;
  const head = text.slice(0, cut).replace(/[，,；;]+$/, '').trim();
  const tail = text.slice(cut).trim();
  if (!head || !tail) return null;
  return [{ text: head, keepAlone: false }, { text: tail, keepAlone: false }];
}

export function shapeBubbles(messages, { maxBubbles = 3, minBubbles = 1, maxChars = 60 } = {}) {
  const list = (Array.isArray(messages) ? messages : [messages])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);
  if (!list.length) return [];
  const bubbleLimit = Math.max(1, Math.min(8, Math.round(Number(maxBubbles) || 3)));
  const charLimit = Math.max(10, Math.min(2000, Math.round(Number(maxChars) || 60)));
  // 模型已经主动分好条、且每条都不超长时，尊重它的分条，不再按短句重新打包。
  if (list.length > 1 && list.every((item) => item.length <= charLimit)) {
    if (list.length <= bubbleLimit) return list.slice(0, bubbleLimit);
    return [...list.slice(0, bubbleLimit - 1), joinChunks(list[bubbleLimit - 1], list.slice(bubbleLimit).join(''))];
  }

  const chunks = [];
  for (const [mIdx, message] of list.entries()) {
    const pieceChunks = chunksOf(message, charLimit);
    if (mIdx > 0 && pieceChunks.length) {
      pieceChunks[0] = { ...pieceChunks[0], fromNewline: true };
    }
    chunks.push(...pieceChunks);
  }
  if (!chunks.length) return list.slice(0, bubbleLimit);

  let bubbles = [];
  for (const chunk of chunks) {
    const last = bubbles[bubbles.length - 1];
    const sep = chunk.fromNewline ? '\n' : '';
    const mergeable = last && !last.keepAlone && !chunk.keepAlone
      && joinChunks(last.text, chunk.text, sep).length <= charLimit;
    if (mergeable) {
      bubbles[bubbles.length - 1] = { text: joinChunks(last.text, chunk.text, sep), keepAlone: false };
    } else if (bubbles.length < bubbleLimit) {
      bubbles.push({ ...chunk });
    } else {
      // 上限优先：把剩余内容并进最后一条，宁可长一点，也不刷屏。
      // 代码块或原本换行分段的内容用换行隔开，避免歌词/答案粘成一行看不出边界。
      const previous = bubbles[bubbles.length - 1];
      bubbles[bubbles.length - 1] = {
        text: joinChunks(previous.text, chunk.text, previous.keepAlone || chunk.keepAlone || chunk.fromNewline ? '\n' : ''),
        keepAlone: previous.keepAlone || chunk.keepAlone
      };
    }
  }
  // 下限：聊天型人设"只丢一句就消失"很像机器人。够长、可切就补一条，短回复不动。
  const floor = Math.max(1, Math.min(bubbleLimit, Math.round(Number(minBubbles) || 1)));
  if (bubbles.length < floor) {
    const split = splitForFloor(bubbles);
    if (split) bubbles = split;
  }
  return bubbles.map((bubble) => bubble.text.trim()).filter(Boolean).slice(0, bubbleLimit);
}
