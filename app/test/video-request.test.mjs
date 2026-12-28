import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseVideoRequest } from '../src/video/request.js';
import { formatQuoteRef } from '../src/core/util.js';

const bv = 'BVxYz0123Aab';
const direct = 'https://www.bilibili.com/video/' + bv;
const short = 'https://b23.tv/XmF123';
const row = (text, extra = {}) => ({
  id: 2, mid: '-41', senderId: '7', text, eventKind: 'message',
  mentionsSelf: true, media: [], self: false, ...extra
});
const choose = (triggerEntries, options = {}) => chooseVideoRequest({
  kind: 'group', selfId: '12', triggerEntries, ...options
});
const ask = (text, extra, options) => choose([row(text, extra)], options);

test('one explicitly requested video retains exact author row, casing and nothing else', () => {
  for (const [text,input] of [
    ['@助手 帮我看看这个视频 ' + direct + '/?p=1&share_source=qq',bv],
    ['@12请看 '+short+'！',short],
    ['@12帮我看下' + bv + '，讲的什么？',bv],
    ['@助手，可以帮忙看看吗？\n' + short + '?share_medium=android&from=qq',short],
    ['帮我看看：' + direct + '。',bv],
    ['麻烦你总结一下 ' + direct.replace('www.','m.') + '/',bv],
    ['请看 ' + direct.replace('https://www.','http://'),bv],
    ['这段视频讲了什么？ ' + bv.toLowerCase(),'BV' + bv.slice(2).toLowerCase()],
    [short + ' 里面说了啥',short],
    ['看看这个 ' + direct + '，最后那个动作是什么？',bv],
    ['帮我分析一下 https://b23.tv/' + bv,bv],
    ['听听这里 ' + short + '/',short],
    ['帮我看看 ' + direct + '?p=1&share_session_id=demo-13&t=35',bv],
    ['视频里说了些什么？帮我看一下！（' + bv + '）',bv]
  ]) {
    const entry = Object.freeze(row(text));
    const result = choose([entry]);
    assert.deepEqual(result, {entry,input},text);
    assert.equal(result.entry,entry);
  }
});

test('private messages need no mention; an apparent name is not an authenticated group mention', () => {
  const message = '@助手 请看一下 ' + bv;
  for (const mentionsSelf of [false, 1, 'true', undefined]) {
    assert.equal(ask(message, {mentionsSelf}),null);
  }
  assert.equal(ask('请看看 '+bv,{mentionsSelf:false},{kind:'private'}).input,bv);
  assert.equal(ask('我看看 '+bv,{}, {kind:'private'}),null);
});

test('never authorize on missing identities, own messages, non-message events or automated runs', () => {
  const text = '请看看 ' + bv;
  for (const extra of [
    {self:true},{senderId:'12'},{senderId:0},{senderId:'system'},{senderId:null},
    {mid:''},{mid:'0'},{mid:'-0'},{mid:NaN},{mid:{}},{mid:'#12'},{mid:[]},
    {id:0},{id:-7},{id:Infinity},{id:Number.MAX_SAFE_INTEGER+1},
    {eventKind:'recalled'},{eventKind:'poke'},{event_kind:'recalled'},{media:[{kind:'forward'}]}
  ]) assert.equal(ask(text,extra), null,JSON.stringify(extra));
  for (const overrides of [{proactive:true},{manual:true},{paced:true},{kind:'channel'},{triggerEntries:null}])
    assert.equal(ask(text,{},overrides),null);
  assert.equal(chooseVideoRequest(),null);
});

test('ignore link drops, negation, send requests, quoted text, cards and forwarded content', () => {
  for (const context of [
    '', '转发', '请帮我看看截图', '帮我看看然后发群里', '看看封面', '帮我点歌',
    '@助手别看 帮忙看看', '@助手截图 帮我看看', '@12不要看 帮我看看',
    '不要帮忙看看', '帮我看看，算了', '不用看', '别看', '只想知道怎么看这个教程',
    '看看然后给我下载', '帮我看看第二P', '看看 p2', '帮我看完后点赞', '帮我看看再发给他',
    '他说：帮我看看','“请看一下”','有人说：看看','[合并转发 共1条] 小组：帮我看看',
    '[卡片 标题：请看一下]', '[文件请看完]', '[引用消息] 你看', '[视频分享]帮我看看',
    'a'.repeat(1900)+'帮我看看'
  ]) assert.equal(ask(context+' '+bv),null,context);
  const reply={messageId:'87',sender:'user',senderId:'9',text:'请看看 '+short};
  const prefix=formatQuoteRef(reply);
  assert.equal(ask(prefix+' 请看看',{reply}),null);
  assert.equal(ask(prefix+' '+bv,{reply}),null);
  assert.equal(ask(prefix+' 帮我看一下 '+bv,{reply}).input,bv);
  assert.equal(ask('请看看 '+prefix+' '+bv,{reply}),null);
});

test('only one exact locator, no embedded URL, spoofing or partition stripping', () => {
  for (const input of [
    bv+' '+bv, short+' '+bv, direct+' '+direct, direct+' https://example.invalid',
    'https://invalid.example/video/'+bv, 'https://www.bilibili.com.evil.example/video/'+bv,
    'https://user@www.bilibili.com/video/'+bv,'https://www.bilibili.com:443/video/'+bv,
    'https://www.bilibili.com/path/../video/'+bv, 'file:///'+bv, '//bilibili.com/video/'+bv,
    'https://localhost/?data='+bv, 'https://b23.tv/abc', short+'/xx', short+'?p=3',
    short+'?target='+direct,short+'?to='+encodeURIComponent(direct),direct+'?from='+bv,
    direct+'?p=2', direct+'?p=1&p=3', direct+'?%70=2',direct+'#p=2',direct+'?p=01',
    direct+'?P=2',direct+'/p2',direct+'?p=1;p=2', 'foo/'+bv,'a'+bv,bv+'Z',bv+'?p=2',bv+'#other',
    'https://b23.tv/'+ 'a'.repeat(33), 'https://b23.tv@host.invalid/'+bv, 'test.invalid '+bv
  ]) assert.equal(ask('请看看 '+input),null,input);
});

test('never borrow from a batch, mix senders or guess between simultaneous requests', () => {
  const watch=row('帮我看看');
  const link=row(bv,{id:9,mid:'32',mentionsSelf:false});
  const other=row('请看看 '+short,{id:3,mid:'31',senderId:'8'});
  assert.equal(choose([watch,link]),null);
  assert.equal(choose([watch,{...link,senderId:'8'}]),null);
  assert.equal(choose([watch,{...other,mentionsSelf:false}]),null);
  assert.equal(choose([row('请看一下 '+bv),other]),null);
  assert.equal(choose([other,row('先别看',{senderId:'8',mentionsSelf:false})]),null);
  assert.equal(choose([row('我刚下课'),other,row('算了',{mentionsSelf:false})]).entry,other);
});


test('recognize text touching the verified bot name without borrowing mention text',()=>{
  const o={selfNickname:'助手'};
  assert.equal(ask('@助手帮我看看 '+bv,{},o)?.input,bv);
  assert.equal(ask('@助手别看 '+bv,{},o),null);
  assert.equal(ask('@助手帮我看看 '+bv,{mentionsSelf:false},o),null);
  assert.equal(ask('@助手帮我看看 '+bv,{}, {selfNickname:'其他名字'}),null);
  assert.equal(ask('@帮我看看 '+bv,{}, {selfNickname:'帮我看看'}),null);
});
