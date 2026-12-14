import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../server.mjs';
import {openWatchlist} from '../watchlist.mjs';
import {createLibria} from '../libria.mjs';

async function temporary(t){
  const dir=await mkdtemp(path.join(os.tmpdir(),'together-watchlist-'));
  const old=process.env.DATA_DIR;
  process.env.DATA_DIR=dir;
  t.after(async()=>{
    if(old===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=old;
    await rm(dir,{recursive:true,force:true});
  });
  return dir;
}

test('plans keep provider IDs, deduplicate links and titles, and survive reopening',async t=>{
  const dir=await temporary(t);
  const {request}=openWatchlist(dir);
  const add=title=>request({action:'add',title});
  add('   Планета   Земля ');
  assert.deepEqual(add('планета земля'),{duplicate:true});
  add('https://youtu.be/YE7VzlLtp-4?si=secret');
  assert.deepEqual(add('youtube.com/watch?v=YE7VzlLtp-4'),{duplicate:true});
  assert.throws(()=>add('https://youtu.be/no'),{status:400});
  request({action:'add',kind:'anime',source:'libria',showId:123,title:'Пример',poster:'https://example.org/a'});
  const plans=request({action:'list'}).plans;
  assert.equal(plans.length,3);
  assert.equal(plans[0].poster,null);
  assert.equal(plans[1].videoId,'YE7VzlLtp-4');
  assert.equal(plans[2].title,'Планета Земля');
  request({action:'done',id:plans[2].id,done:true});
  request({action:'remove',id:plans[0].id});
  const saved=openWatchlist(dir).request({action:'list'});
  assert.equal(saved.plans.length,2);
  assert.equal(saved.plans[1].done,true);
  assert(!JSON.stringify(saved).includes('secret'));
  assert.deepEqual(add('Планета Земля'),{ok:true});
  const restored=request({action:'list'}).plans;
  assert.equal(restored.length,2);
  assert.equal(restored[0].done,false);
  assert.equal(restored[0].id,plans[2].id);
});

test('bad storage cannot be silently overwritten',async t=>{
  const dir=await temporary(t),file=path.join(dir,'watchlist.json');
  await writeFile(file,'unfinished');
  const list=openWatchlist(dir);
  assert.throws(()=>list.request({action:'add',title:'Пример'}),{status:503});
  assert.equal(await readFile(file,'utf8'),'unfinished');
});

test('Aksor stores separate episodes, skips remote hosts and does not restore a finished episode',async t=>{
  const list=openWatchlist(await temporary(t));
  const owner={local:false};
  const room={host:1,members:new Map([[1,owner]]),playback:{phase:'paused',paused:true,position:23.4},
    video:{duration:120,anime:{id:123,title:'Anime',videoId:15,number:'2',dub:'Dub',url:'private'}}};
  list.record(room);
  assert.deepEqual(list.request({action:'list'}).history,[]);
  owner.local=true;list.record(room);
  assert.equal(list.position('aksor',123,15),23.4);
  assert.equal(list.position('libria',123,15),0);
  assert.equal(list.position('aksor',123,16),0);
  list.record(room,{ended:true});
  list.record(room);
  assert.equal(list.position('aksor',123,15),0);
  assert.equal(list.request({action:'list'}).history[0].finished,true);
  assert(!JSON.stringify(list.request({action:'list'})).includes('private'));
});

async function start(dir){
  const libria=createLibria(path.join(dir,'cache'),async url=>{
    if(url.endsWith('/releases/8'))return Response.json({id:8,name:{main:'Сериал'},episodes:[1,2].map(ordinal=>({
      ordinal,id:'xyz'+ordinal,hls_480:'https://cache.libria.fun/media/index.m3u8'}))});
    if(url.endsWith('index.m3u8'))return new Response('#EXTM3U\n'+'#EXTINF:10,\n0.ts?secret=1\n'.repeat(12)+'#EXT-X-ENDLIST\n');
    return new Response(new Uint8Array(188).fill(0x47));
  });
  const server=await createApp({libria});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const events=new AbortController();
  const base='http://127.0.0.1:'+server.address().port+'/api/rooms';
  const owner=await fetch(base,{method:'POST',body:'{}'}).then(r=>r.json());
  const url=base+'/'+owner.room+'/';
  const headers=m=>({Authorization:'Bearer '+m.token,...m===owner?{}:{'X-Forwarded-For':'tuna'}});
  const post=async(action,input,member=owner,status=200)=>{
    const res=await fetch(url+action,{method:'POST',headers:headers(member),body:JSON.stringify(input)});
    const result=await res.json();
    assert.equal(res.status,status,action+' '+JSON.stringify(result));
    return result;
  };
  const guest=await post('join',{name:'Друг'});
  for(const member of [owner,guest])await fetch(url+'events?page=here',{headers:headers(member),signal:events.signal});
  return {guest,post,state:async()=>(await post('watch',{sequence:-1})).playback,close:async()=>{
    events.abort();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  }};
}

test('resume in a new room after server restart, local history and write-only guest suggestions',async t=>{
  const dir=await temporary(t);
  const pick={source:'libria',action:'select',id:8,videoId:2,version:null};
  const list={action:'list'};
  const first=await start(dir);
  try{
    const {post,guest}=first;
    await post('watchlist',list,guest,403);
    await post('watchlist',{action:'remove',id:'1'},guest,403);
    assert.deepEqual(await post('watchlist',{action:'add',title:'Кино'},guest),{ok:true});
    await post('watchlist',{action:'add',title:'Другое'},guest,429);
    await post('anime',pick);
    const {version}=await first.state();
    await post('playback',{action:'seek',version,position:46.5});
    await post('playback',{action:'pause',version});
    const {plans,history}=await post('watchlist',list);
    assert.equal(plans[0].author,'Друг');
    assert.equal(history[0].position,46.5);
    assert.equal(history[0].duration,120);
    assert.equal(history[0].number,'2');
    assert(!JSON.stringify(history).includes('secret'));
    await post('anime',{...pick,version,videoId:1});
  }finally{await first.close();}
  const second=await start(dir);
  try{
    const {post}=second;
    const {history,plans}=await post('watchlist',list);
    assert.equal(history[0].number,'1');
    assert.equal(plans[0].title,'Кино');
    const data=await post('anime',{...pick,action:'episodes',withProgress:true});
    assert.deepEqual(data.positions,{1:0,2:46.5});
    const result=await post('anime',{...pick,resume:true});
    assert.equal(result.position,46.5);
    const state=await second.state();
    assert.equal(state.phase,'buffering');
    assert.equal(state.position,46.5);
    await post('anime',{...pick,version:state.version,resume:false});
    assert.equal((await second.state()).position,0);
  }finally{await second.close();}
});
