import { archivedSpeech, archivedMeaning } from '../src/dialogue/expression.mjs';

// Only called for a visible single recording sent by the bot. The descriptor
// before the ASCII separator can include an entire discussion and addresses.
// Do not guess where the speech starts if there is more than one separator.
const shortTag=/^\[语音(?:\d{1,3}(?:\.\d{1,2})?秒)?:(.+)\]$/u;
const detailedTag=/^\[语音\d{1,3}秒·我（\d{1,20}）[^\[\]:<>{}]{1,300}:([^\[\]:]+)\]$/u;
const direction=/^\[(?:playful|sigh|laughs?|laughing|happy|excited|calm|sad|whisper|soft voice|sleepy|pouting|shy|smiling)\] +/iu;

export function readLegacySpeech(raw) {
  if(typeof raw!=='string'||raw.length>650||/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(raw))return {};
  const text=raw.trim();
  if(!text.startsWith('['))return archivedSpeech(text)?{japanese:text}:{};
  const detailed=detailedTag.exec(text);
  const label=(detailed||shortTag.exec(text))?.[1];
  if(!label||label.includes(':')||label.length>=220||(!detailed&&label.length===120))return {};
  // A former format capped acting-tagged lines at 40 UTF-16 code units.
  // Never fill in a missing ending, or interpret an unknown directive.
  if(!detailed&&(label.length===40||label.trimStart().startsWith('[')&&label.length>40))return {};
  const value=label.replace(direction,'').trim();
  if(/[\[\]<>{}]/u.test(value))return {};
  const open=value.indexOf('（');
  const japanese=(open<0?value:value.slice(0,open)).trim();
  if(!archivedSpeech(japanese))return {};
  if(open<0)return detailed?{}:{japanese};
  if(!value.endsWith('）'))return {};
  const note=value.slice(open+1,-1);
  const named=/^(台词大意|大意)：(.+)$/u.exec(note);
  if(detailed&&named?.[1]!=='台词大意')return {};
  if(!named){
    // Unmarked parentheses may contain a stage direction. Never translate
    // from them, and reject a second line or a break in the spoken material.
    return /[（）\p{Script=Hiragana}\p{Script=Katakana}]/u.test(note)?{}:{japanese};
  }
  // A balanced numeric aside in the gloss does not invalidate the spoken
  // line. It is never part of the automatic text reply.
  if(/[（）\p{Script=Hiragana}\p{Script=Katakana}]/u.test(named[2].replace(/（\d{1,3}）/gu,'')))return {};
  const chinese=named[2].trim();
  return archivedMeaning(chinese)?{japanese,chinese}:{japanese};
}
