import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {createApp} from '../server.mjs';
import {createYani,restoreEpisode} from '../yani.mjs';
import {setPlayback,updateGroupPlayback} from '../playback.mjs';

const title='Сериал',show={anime_id:55,title,poster:{medium:'//static.yani.tv/posters/medium/01.webp'}};
const video={video_id:23,number:'2',duration:100,data:{dubbing:'Озвучка AniLibria'},iframe_url:'https://player.aksor.tv/video/abcdefgh1234'};
const catalogue=()=>createYani(async url=>{
  const {pathname,searchParams}=new URL(url);
  if(pathname==='/search'){
    assert.equal(searchParams.get('q'),'A & Б');
    return Response.json({response:[show]});
  }
  if(pathname==='/anime/55')return Response.json({response:show});
  assert.equal(pathname,'/anime/55/videos');
  return Response.json({response:[
    {...video,video_id:24,number:10},video,
    {...video,video_id:25,iframe_url:'https://player.aksor.tv.example/video/abcde12345'}
  ]});
});

test('YummyAnime encodes search, orders episodes numerically and rejects foreign embeds',async()=>{
  const api=catalogue();
  const [found]=await api.search(' A & Б ');
  assert.equal(found.id,55);
  assert.equal(found.poster,'https://static.yani.tv/posters/medium/01.webp');
  const {episodes}=await api.episodes(55);
  assert.deepEqual(episodes,[{videoId:23,dub:'AniLibria',number:'2'},{videoId:24,dub:'AniLibria',number:'10'}]);
  await assert.rejects(api.select(55,25),{status:404});
  await assert.rejects(api.episodes('55/../../'),{status:400});
  const selected=await api.select(55,23);
  assert.equal(restoreEpisode(selected).anime.url,video.iframe_url);
  assert.equal(restoreEpisode({anime:{...selected.anime,url:'https://example.com/'}}),null);
});

test('failed requests are not cached, simultaneous calls share one request',async()=>{
  let count=0;
  const api=createYani(async()=>++count===1?new Response('',{status:429}):Response.json({response:[show]}));
  await assert.rejects(api.search('серия'),{status:429});
  const [a,b]=await Promise.all([api.search('серия'),api.search('серия')]);
  assert.deepEqual(a,b);assert.equal(a[0].title,title);assert.equal(count,2);
});

test('iframe checks and precise ranges use the same barrier, a frozen guest stops the room',()=>{
  const host={stream:true},guest={stream:true};
  const room={video:{anime:true,duration:100},host:1,members:new Map([[1,host],[2,guest]])};
  setPlayback(room,'buffering',10,1000);
  host.watch={sequence:1,position:10,at:1000,paused:true,duration:100,bufferAhead:6};
  guest.watch={...host.watch,bufferAhead:0,checkedSeconds:3};
  assert.equal(updateGroupPlayback(room,1050),false);
  guest.watch.checkedSeconds=5;
  assert.equal(updateGroupPlayback(room,1100),true);
  for(const m of [host,guest])Object.assign(m.watch,{sequence:2,at:4000,position:12.25,paused:false});
  assert.equal(updateGroupPlayback(room,4000),false);
  guest.watch.waiting=true;
  assert.equal(updateGroupPlayback(room,4100),true);
  assert.equal(room.playback.phase,'buffering');
  assert.equal(room.playback.position,12.25);
  assert.equal(updateGroupPlayback(room,4200),false);
});

test('only host selects catalogue ids, stale selections fail, shared rate requires precise playback',async()=>{
  const prior=process.env.DATA_DIR,dir=await mkdtemp(path.join(os.tmpdir(),'together-yani-'));
  process.env.DATA_DIR=dir;
  const server=await createApp({yani:catalogue()}),events=new AbortController();
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const base='http://127.0.0.1:'+server.address().port+'/api/rooms';
    const host=await fetch(base,{method:'POST',body:'{}'}).then(r=>r.json());
    const url=base+'/'+host.room+'/';
    const headers=m=>({Authorization:'Bearer '+m.token});
    async function post(action,data,m=host,status=200){
      const r=await fetch(url+action,{method:'POST',headers:headers(m),body:JSON.stringify(data)});
      assert.equal(r.status,status,action);return r.json();
    }
    const guest=await post('join',{name:'Viewer'});
    for(const m of [host,guest])await fetch(url+'events',{headers:headers(m),signal:events.signal});
    const pick={action:'select',id:55,videoId:23,version:null,url:'https://example.org/'};
    await post('anime',pick,guest,403);
    await post('anime',pick);
    await post('anime',pick,host,409);
    const current=async()=>(await post('watch',{sequence:-1})).playback;
    const {version,sequence,phase}=await current();
    assert.equal(phase,'buffering');
    assert.equal((await fetch(url+'video?v='+version,{headers:headers(host)})).status,404);
    const watch={version,sequence,position:0,paused:true,duration:100,bufferAhead:6,waiting:false,blocked:false,precise:true};
    await post('watch',watch);
    assert.equal((await current()).phase,'buffering');
    await post('watch',{...watch,precise:false,checkedSeconds:5},guest);
    assert.equal((await current()).phase,'playing');
    const rate={action:'rate',version,rate:1.25};
    await post('playback',rate,host,409);
    await post('watch',{...watch,sequence:(await current()).sequence},guest);
    assert.equal((await post('playback',rate)).rate,1.25);
    await post('watch',{...watch,sequence:(await current()).sequence,precise:false},guest);
    assert.equal((await current()).rate,1);
  }finally{
    events.abort();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    if(prior===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=prior;
    await rm(dir,{recursive:true,force:true});
  }
});
