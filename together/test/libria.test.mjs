import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {createLibria,restoreLibria} from '../libria.mjs';
import {createApp} from '../server.mjs';

const manifest='#EXTM3U\n#EXTINF:9.8,\n0.ts?secret=a\n#EXTINF:10.2,\n1.ts?secret=b\n#EXT-X-ENDLIST\n';
const release={id:8,name:{main:'Пример'},episodes:[{ordinal:2,id:'xyz',hls_480:'https://cache.libria.fun/media/index.m3u8'}]};
async function fixture(t,options={}){
  const dir=await mkdtemp(path.join(os.tmpdir(),'together-cache-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const calls=[];
  const request=async url=>{
    calls.push(url);
    if(url.endsWith('/releases/8'))return Response.json(release);
    if(url.endsWith('index.m3u8'))return new Response(options.manifest??manifest);
    if(url.includes('cache.libria.fun'))return Response.redirect(options.to||'https://cache-cloud17.libria.fun/video');
    if(url.includes('cache-cloud17.libria.fun'))return new Response(options.invalid?'not TS':new Uint8Array(188).fill(0x47));
    throw Error('unexpected URL');
  };
  return {dir,calls,libria:createLibria(path.join(dir,'cache'),request,options)};
}

test('AniLibria sends only local HLS URLs and one copy per simultaneous fragment request',async t=>{
  const {dir,calls,libria}=await fixture(t);
  assert.deepEqual((await libria.episodes(8)).episodes,[{number:'2',videoId:2,dub:'AniLibria'}]);
  const v=await libria.select(8,2),a=v.libria;
  assert.deepEqual(restoreLibria(v),v);
  assert.equal(v.duration,20);
  assert.equal(calls.length,4);
  const {playlist}=await libria.asset(a,'480','index.m3u8','viewer');
  assert.doesNotMatch(playlist,/http|secret/);
  assert.match(playlist,/#EXT-X-TARGETDURATION:11/);
  assert.match(playlist,/part-000001.ts\?token=viewer/);
  const first=await libria.asset(a,'480','part-000000.ts');
  assert.equal(first.bytes.length,188);assert.equal(calls.length,4);
  await Promise.all(Array.from({length:5},()=>libria.asset(a,'480','part-000001.ts')));
  assert.equal(calls.length,6);
  const offline=createLibria(path.join(dir,'cache'),()=>{throw Error('offline');});
  assert.deepEqual(await offline.asset(a,'480','part-000000.ts'),first);
  await assert.rejects(libria.asset(a,'720','part-000000.ts'),{status:404});
  await assert.rejects(libria.asset(a,'480','part-000020.ts'),{status:404});
});
test('host cache evicts old segments and never follows a redirect to another host',async t=>{
  const {dir,libria}=await fixture(t,{maxBytes:188});
  const v=await libria.select(8,2);
  await libria.asset(v.libria,'480','part-000001.ts');
  assert.equal((await readdir(path.join(dir,'cache'))).length,1);
  for(const options of [{to:'https://example.com/file'},{manifest:manifest.replace('0.ts','https://example.com/blob')},
    {manifest:manifest.replace('#EXTM3U','#EXTM3U\n#EXT-X-KEY:METHOD=AES-128')},{invalid:true}]){
    const f=await fixture(t,options);
    await assert.rejects(f.libria.select(8,2),{status:502});
    assert.equal(f.calls.some(u=>u.includes('example.com')),false);
  }
});

test('room API serves host segments, limits guest commands, ignores late departures and revokes kicked sessions',async t=>{
  const {dir,libria}=await fixture(t);
  const old=process.env.DATA_DIR;process.env.DATA_DIR=dir;
  const server=await createApp({libria});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const events=new AbortController();
  t.after(async()=>{
    events.abort();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    if(old===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=old;
  });
  const base='http://127.0.0.1:'+server.address().port+'/api/rooms';
  const owner=await fetch(base,{method:'POST',body:'{}'}).then(r=>r.json());
  const url=base+'/'+owner.room+'/';
  const headers=m=>({Authorization:'Bearer '+m.token});
  const post=async(action,data,m=owner,status=200)=>{
    const r=await fetch(url+action,{method:'POST',headers:headers(m),body:JSON.stringify(data)});
    assert.equal(r.status,status,action);return r.json();
  };
  const friend=await post('join',{name:'Друг'});
  for(const m of [owner,friend])await fetch(url+'events?page=here',{headers:headers(m),signal:events.signal});
  const pick={source:'libria',action:'select',id:8,videoId:2,version:null};
  await post('anime',pick,friend,403);
  await post('anime',pick);
  const state=async()=>(await post('watch',{sequence:-1})).playback;
  const {version,sequence}=await state();
  await post('anime',{...pick,version,videoId:77},owner,404);
  assert.equal((await state()).version,version);
  const file=url+'hls/'+version+'/480/part-000000.ts';
  assert.equal((await fetch(file)).status,401);
  const r=await fetch(file,{headers:headers(friend)});
  assert.equal(r.headers.get('content-type'),'video/mp2t');assert.equal((await r.arrayBuffer()).byteLength,188);
  await post('depart',{page:'old-tab'},friend);
  const pause={action:'pause',version,sequence};
  for(const cmd of [{action:'seek',position:0},{action:'rate',rate:2},{action:'ended'},{action:'play',position:10}]){
    await post('playback',{...pause,...cmd},friend,403);
  }
  const paused=await post('playback',pause,friend);
  assert.equal(paused.phase,'paused');
  assert.equal((await post('playback',{...pause,action:'play'},friend)).phase,'paused');
  assert.equal((await post('playback',{...pause,action:'play',sequence:paused.sequence},friend)).phase,'buffering');
  await post('kick',{id:owner.id},friend,403);await post('kick',{id:owner.id},owner,409);
  await post('kick',{id:friend.id});
  await post('join',{token:friend.token},friend,410);
  assert.equal((await fetch(url+'session',{method:'HEAD',headers:headers(friend)})).status,410);
  assert.equal((await fetch(file,{headers:headers(friend)})).status,410);
});

