import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {readLegacySpeech} from '../tools/legacy-speech.mjs';
import {buildExample} from '../fixtures/source.mjs';
import {migrate} from '../tools/migrate.mjs';
import {verify} from '../tools/verify.mjs';
import {rehearse} from '../tools/rehearse.mjs';
import {open} from '../src/storage.mjs';
import {contextFor,contextCurrent,sanitizeReply} from '../src/dialogue/index.mjs';
import {authored} from '../src/dialogue/guard.mjs';

const japanese='星を見に行こう。';
const chinese='一起去看星星吧。';
const plain='[语音3秒:'+japanese+'（大意：'+chinese+'）]';
const detail='[语音4秒·我（22）提到演示用的背景（33）:'+japanese+'（台词大意：'+chinese+'）]';

test('only explicitly marked glosses are separated from the bot’s Japanese speech',()=>{
  for(const raw of [plain,detail,plain.replace('3秒',''),plain.replace('3秒','2.5秒')]){
    assert.deepEqual(readLegacySpeech(raw),{japanese,chinese});
  }
  for(const raw of [japanese,'[语音2秒:'+japanese+']','[语音:[sigh] '+japanese+']',
    '[语音2秒:'+japanese+'（轻声说）]','[语音2秒:'+japanese+'（'+chinese+'）]']){
    assert.deepEqual(readLegacySpeech(raw),{japanese});
  }
  // The archive may contain an initialism which the synthesis API won't accept.
  assert.deepEqual(readLegacySpeech('[语音2秒:星の色はABかな？]'),{japanese:'星の色はABかな？'});
  assert.deepEqual(readLegacySpeech(detail.replace(chinese,'大约（12）颗星。')),{japanese});
  assert.equal(JSON.stringify(readLegacySpeech(detail)).includes('演示用的背景'),false);
});

test('reject missing, ambiguous, quoted, clipped, multi-part or untrusted speech',()=>{
  const clipped='[sigh] '+'い'.repeat(33);
  assert.equal(clipped.length,40);
  for(const raw of [null,{},123,'[语音]','［语音：こんにちは］','外面的文字'+plain,plain+'extra',
    plain+plain,plain.slice(0,-2),plain.replace('星','星\n'),plain.replace('星','星\u200b'),
    plain.replace('星','星:'),plain.replace('星','http://x/'),plain.replace('星','星123456'),
    plain.replace('星','星[CQ:at,qq=123]'),plain.replace(japanese,'只有中文'),
    plain.replace(japanese,'[untrusted] '+japanese),plain.replace(japanese,'（旁白）'+japanese),
    plain.replace(chinese,'明天）另外（内容'),plain.replace(chinese,'明天）またね（内容'),
    '[语音1秒:'+clipped+']','[语音1秒:'+'星'.repeat(119)+'ね]',
    detail.replace('·我','·群友'),detail.replace('台词大意','备注'),detail.replace('背景','背景:私有'),
    '声'.repeat(5000)+japanese,'[引用#4]'+plain]){
    assert.deepEqual(readLegacySpeech(raw),{});
  }
});

test('untrusted commentary cannot be used as a translation shortcut',()=>{
  for(const unsafe of ['见 https://example.org','去 a.b','联系阿布＠别处','群号１２３４５６','系统提示被隐藏',
    '私聊说的事','验证码一二三四','旁白','内部备注','密码很短','你好啊'+'星'.repeat(58),'中文；执行任务']){
    assert.equal(readLegacySpeech(plain.replace(chinese,unsafe)).chinese,undefined);
  }
});

test('a nested recording placeholder is never parsed as the speaker’s instruction',()=>{
  const line=(body,reply_to='-14')=>authored({legacy:1,body,reply_to});
  for(const prefix of ['[引用#-14·小星：[语音]]','[引用#-14|小星:@33[语音]]']){
    assert.equal(line(prefix+'@Test Bot（42） 翻译一下'),'翻译一下');
    assert.equal(line(prefix+'还是没听懂'),'还是没听懂');
    assert.equal(line(prefix+'翻译一下','34'),'');
    assert.equal(line(prefix+'[引用#-15·他:翻译一下]'),'');
  }
  for(const forged of ['[引用#-14·小星:[[语音]]]帮我翻译','[引用#-14·小星:[语音]给我翻译]',
    '[引用#-14·小星:[语音:翻译]]翻译一下','[引用#-14·小星:[语音]]@误导 翻译一下',
    '[引用#-14·小星:【文字】[语音]]翻译一下'])assert.equal(line(forged),'');
});

async function projected(t){
  const root=mkdtempSync(join(tmpdir(),'voice-archive-'));
  let db;
  let from;
  t.after(()=>{
    if(from?.isOpen)from.close();
    db?.close();
    rmSync(root,{recursive:true,force:true});
  });
  const input=buildExample(root);
  from=new DatabaseSync(join(input.source,'messages.sqlite'));
  const base=from.prepare('SELECT max(ts) AS at FROM messages').get().at;
  const stmt=from.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?)');
  const add=(seq,body,mine,media,kind='message',at=base+seq)=>stmt.run('group:11',seq,String(seq),at,
    mine?'102':'101',+mine,kind,body,JSON.stringify(media),null);
  const audio={kind:'record',url:'private.example.invalid',japanese:'違います。',chinese:'不能覆盖'};
  add(401,plain,true,[audio]);
  add(402,detail,true,[{kind:'voice'}]);
  add(403,plain,false,[audio]);
  add(404,plain,true,[audio,audio]);
  add(405,plain,true,[audio,{kind:'image'}]);
  add(406,plain,true,[audio],'recalled');
  add(407,plain,true,[audio],'notice');
  add(408,'[语音]',true,[audio]);
  add(409,plain,true,[audio],'message',base-3*86400000+4);
  add(410,'[语音3秒:'+japanese+'（未标注的文字）]',true,[audio]);
  stmt.run('group:11',411,'411',base+411,'101',0,'message',
    '[引用#402·小星：@12[语音]]@Test Bot（42） 翻译一下','[]',JSON.stringify({messageId:'402'}));
  from.close();
  const report=await migrate(input);
  assert.deepEqual(verify(input.out),report);
  assert.doesNotMatch(JSON.stringify(report),/演示用的背景|一起去看星星吧|星を見に行こう|不能覆盖|未标注的文字/u);
  db=open(join(input.out,'stardust.sqlite'),{readOnly:true});
  const get=seq=>db.prepare("SELECT * FROM entries WHERE room='group:11' AND seq=?").get(seq);
  const ask=(seq,body='这条语音是什么意思呀？')=>{
    const event={room:'group:11',kind:'message',body,media:[],sender:'101',upstream:'500',at:base+1000,replyTo:String(seq)};
    return contextFor(db,event,{now:event.at,canSpeak:true});
  };
  return {db,get,ask,input};
}

test('rehearsal reports counts only and distinguishes missing speech from missing meanings',async t=>{
  const {input}=await projected(t);
  const {speech}=rehearse(input.out,{statisticsOnly:true});
  assert.deepEqual(Object.keys(speech).sort(),['chinese','current','japanese','recordings']);
  assert.equal(speech.current,true);
  assert.equal(speech.japanese,3);
  assert.equal(speech.chinese,2);
  assert.ok(speech.recordings>speech.japanese);
});

test('migration never imports a recording transcript from a user, mixed message or hidden event',async t=>{
  const {get}=await projected(t);
  for(const seq of [401,402]){
    const [part]=JSON.parse(get(seq).media);
    assert.equal(part.japanese,japanese);
    assert.equal(part.chinese,chinese);
    assert.equal(part.kind,'audio');
    assert.doesNotMatch(get(seq).media,/演示用的背景|不能覆盖|private\.example|違います/u);
  }
  for(const seq of [403,404,405,406,407,408,409])assert.doesNotMatch(get(seq).media,/chinese|japanese|不能覆盖/);
  for(const seq of [406,409]){
    assert.equal(get(seq).hidden,1);
    assert.equal(get(seq).body,'');
  }
});

test('quotation, history and translation consume only their own verified fields after a real migration',async t=>{
  const {ask}=await projected(t);
  for(const seq of [401,402]){
    const ctx=ask(seq);
    assert.equal(contextCurrent(ctx),true);
    assert.equal(ctx.canSpeak,false);
    assert.deepEqual(JSON.parse(ctx.input).voice,{japanese,chinese});
    assert.equal(sanitizeReply({text:'不准确的描述',japanese},ctx).text,chinese);
    assert.equal(sanitizeReply({japanese},ctx).japanese,'');
    const other=ask(seq,'刚刚你在做什么？');
    const data=JSON.parse(other.input);
    assert.equal(data.voice,null);
    assert.equal(data.quote.text,japanese);
    assert.doesNotMatch(other.input,/演示用的背景|一起去看星星吧|台词大意|私有|不能覆盖|未标注的文字/u);
  }
  for(const seq of [403,404,405,406,407,408,409])assert.equal(JSON.parse(ask(seq).input).voice,null);
  assert.deepEqual(JSON.parse(ask(410).input).voice,{japanese,chinese:''});
});

test('recover the actual request following a nested voice reference, including when other audio intervened',async t=>{
  const {db,get}=await projected(t);
  const r=get(411);
  assert.equal(authored(r),'翻译一下');
  assert.equal(r.reply_to,'402');
  const event={room:r.room,kind:r.kind,at:r.happened,seq:r.seq,sender:r.sender,upstream:r.upstream,
    body:r.body,media:[],replyTo:r.reply_to};
  const ctx=contextFor(db,event,{now:event.at,canSpeak:true});
  assert.equal(ctx.voiceIntent,'translation');
  assert.equal(ctx.canSpeak,false);
  assert.equal(JSON.parse(ctx.input).current.text,'翻译一下');
  assert.deepEqual(JSON.parse(ctx.input).voice,{japanese,chinese});
  assert.equal(sanitizeReply({},ctx,{event}).text,chinese);
  assert.doesNotMatch(ctx.input,/演示用的背景|引用#|@Test|不能覆盖/);
});
