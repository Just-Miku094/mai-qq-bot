// Only the current author's own text can authorize a paid read. Do not
// concatenate a batch, consult prior chat, resolve a URL or infer an @ here.
import { authoredMessageText } from '../core/util.js';

const id = (value, signed = false) =>
  (typeof value === 'string' || Number.isSafeInteger(value)) &&
  (signed ? /^-?[1-9]\d{0,19}$/u : /^[1-9]\d{0,19}$/u).test(String(value));

const BV = /^bv([a-z0-9]{10})$/i;
const direct = /^https?:\/\/(?:(?:www|m)\.)?bilibili\.com\/video\/(bv[a-z0-9]{10})\/?$/i;
const short = /^https?:\/\/b23\.tv\/([a-z0-9]{4,32})\/?$/i;
const candidate = /https?:\/\/[^\s\u3400-\u9fff，。！？；、（）【】<>《》“”「」]+|bv[a-z0-9]{10}/gi;
const otherAddress = /:\/\/|www\.|(?:bilibili\.com|b23\.tv)\b|(?:bv[a-z0-9]{10}|av\d{4,})|[a-z0-9-]+\.[a-z]{2,}\b/i;

function parse(raw) {
  const [path, query, extra] = raw.split('?');
  if (extra !== undefined || raw.includes('#')) return null;
  const bv = BV.exec(path);
  if (bv) return query === undefined ? 'BV' + bv[1] : null;
  const longLink = direct.exec(path);
  const shortLink = short.exec(path);
  if (!longLink && !shortLink) return null;
  // Strip tracking in its entirety. A partition change or another locator
  // must never be silently turned into a request for part one.
  if (query !== undefined) {
    if (!query || query.includes(';')) return null;
    for (const [key, value] of new URLSearchParams(query)) {
      if (!/^[a-z0-9_-]+$/i.test(key) || !/^[a-z0-9._~= -]*$/i.test(value)
          || (key.toLowerCase() === 'p' && value !== '1') || otherAddress.test(value)) return null;
    }
  }
  if (longLink) return 'BV' + longLink[1].slice(2);
  const code = shortLink[1];
  return BV.test(code) ? 'BV' + code.slice(2) : 'https://b23.tv/' + code;
}

// A later cancellation from the same person also vetoes the request.
// Partition words cover a pasted BV followed by a separate "P2".
const cancel = /(?:别|不要|不用|不必|不准|不想|不许|不需要|不可以|不能).{0,6}(?:看|读|播|打开|分析|总结|听)|不看|先等等|算了|发错了|取消|撤销/u;
const otherAction = /截图|截屏|截一|截个|抽帧|封面|点歌|发送|发群|发我|发给|发到|发来|发下|发个|发一|分享给|转载|转发|下载|收藏|点赞|投币|评论区|教程|怎么(?:看|打开)|如何(?:看|打开)/u;
const indirect = /^(?:我|等我|让我|自己)(?:来|给你|去)?看|我看完|给你看|让我看|看过了|(?:他|她|别人|有人|群友)说[：:]|如果|假如|举例|示例|测试一下链接|第[二三四五六七八九十\d]+[pP集段]|[pP](?:[2-9]|\d{2})/u;
const imperative = /^(?:请|请你|帮我|帮忙|麻烦|麻烦你)?(?:总结|分析|解读|描述|看看|讲讲|说说|听听|看)[吧呀啊呗哦嘛吗，。！？,!?]*$/u;
const view = /帮(?:我|忙)?看|看(?:看|一看|一下|下|完|这个|这条|这段|这部|这支|这期|这视频|一眼|一遍)|请(?:你)?看|你看(?:$|[，。！？,!?])|打开(?:这个|视频)/u;
const describe = /(?:总结|描述|分析|解读|讲讲|说说|听听)(?:一下|下|这个|这条|这段|这部|这支|这期|这里|视频|内容|$)/u;
const question = /(?:^|[，,]|(?:视频|这段|这条|这里|里面|他|她).{0,8})(?:讲|说|演|唱|发生)(?:的是|的|了|了点|了些)?(?:什么|啥)|(?:内容|台词|对白|画面|结局|动作)是(?:什么|啥)/u;

function requestText(text, selfId, selfNickname) {
  if (!text || text.length > 1800 || /[\p{Cf}\p{Cs}\\[\]<>“”「」『』"’‘\x60]|【(?:视频分享|分享|转发|引用|卡片)/u.test(text)) return null;
  const matches = [...text.matchAll(candidate)];
  if (matches.length !== 1) return null;
  const [{0: token, index}] = matches;
  const raw = token.replace(/[),.!?]+$/u, '');
  const before = text.slice(0, index);
  const after = text.slice(index + raw.length);
  if (/[a-z0-9_%@/.=#-]$|[a-z0-9./_-]:$/iu.test(before)
      || /^[a-z0-9_%@/.:=#?&-]/iu.test(after.replace(/^[.!?]+(?=$|\s)/u, ''))) return null;
  const input = parse(raw);
  const remainder = before + ' ' + after;
  const rest = id(selfId) ? remainder.replace(new RegExp('@' + selfId + '(?!\\d)', 'gu'), ' ') : remainder;
  if (!input || otherAddress.test(rest)) return null;
  // A mention can touch the very next word. Never let stripping an
  // ambiguous display name swallow a cancellation or a different action.
  const compact = rest.replace(/\s+/gu,'');
  if ((text.match(/@/gu) || []).length > 1 || cancel.test(compact) || otherAction.test(compact)) return null;
  // A rendered @name can touch the request with no separator. Only strip an
  // exact known bot name on a protocol-confirmed group mention.
  const prefix = typeof selfNickname === 'string' && selfNickname.trim() ? '@'+selfNickname.trim() : '';
  const body = prefix && rest.trimStart().startsWith(prefix) ? rest.trimStart().slice(prefix.length) : rest;
  const words = body.replace(/@[^\s，。！？,!?]{1,40}(?=\s|[，。！？,!?]|$)/gu,'').replace(/\s+/gu,'');
  if (!words || words.length > 180 || cancel.test(words) || otherAction.test(words) || indirect.test(words)) return null;
  return [imperative, view, describe, question].some(pattern => pattern.test(words)) ? input : null;
}

export function chooseVideoRequest({kind,triggerEntries,proactive,manual,paced,selfId,selfNickname} = {}) {
  if (!['group','private'].includes(kind) || proactive || manual || paced || !Array.isArray(triggerEntries)) return null;
  let selected = null;
  for (const entry of triggerEntries) {
    if (!entry || entry.self || (entry.eventKind ?? 'message') !== 'message' ||
        (entry.event_kind ?? 'message') !== 'message' || typeof entry.text !== 'string' ||
        !id(entry.id) || !id(entry.mid,true) || !id(entry.senderId) ||
        String(entry.senderId) === String(selfId) || entry.media?.length) continue;
    const text = authoredMessageText(entry);
    if (selected && String(entry.senderId) === String(selected.entry.senderId) && cancel.test(text.replace(/\s+/gu,''))) return null;
    if (kind === 'group' && entry.mentionsSelf !== true) continue;
    const input = requestText(text, selfId, kind === 'group' ? selfNickname : '');
    if (!input) continue;
    if (selected) return null;
    selected = {entry,input};
  }
  return selected;
}
