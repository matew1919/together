import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm,readFile,writeFile,stat} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {createApp} from '../server.mjs';
import {waitForStreams} from '../video-streams.mjs';
import {setPlayback,updateGroupPlayback,playbackPosition,readiness,RECONNECT_WAIT_MS} from '../playback.mjs';

function fixture(){
  const host={stream:true,present:true},friend={stream:true,present:true};
  const room={members:new Map([['a',host],['b',friend]]),host:'a'};
  function report(member,at,extra={}){
    member.watch={at,sequence:room.playback.sequence,position:playbackPosition(room.playback,at),duration:200,
      bufferAhead:12,paused:room.playback.paused,...extra};
  }
  return {host,friend,room,report};
}

test('пропавший зритель не держит общий старт пять минут, вернувшийся снова участвует',()=>{
  const {room,friend,host,report}=fixture();
  setPlayback(room,'buffering',22,1000);
  friend.stream=null;
  friend.disconnectedAt=1000;
  report(host,RECONNECT_WAIT_MS);
  assert.equal(updateGroupPlayback(room,RECONNECT_WAIT_MS),false);
  assert.equal(updateGroupPlayback(room,RECONNECT_WAIT_MS+1000),true);
  assert.equal(room.members.size,2);
  friend.stream=true;
  setPlayback(room,'buffering',25,26000);
  report(host,26000);report(friend,26000,{bufferAhead:.1});
  assert.equal(updateGroupPlayback(room,26000),false);
  report(friend,27000);
  assert.equal(updateGroupPlayback(room,27000),true);
});
test('выбор качества не сбрасывает комнату на ноль, даже если локальное время сбросилось',()=>{
  const {room,friend,host,report}=fixture();
  for(const switching of [true,false]){
    setPlayback(room,'playing',0,1000);
    report(host,119650);report(friend,119650,{position:0,waiting:true,switching});
    assert.equal(updateGroupPlayback(room,119650),true);
    assert.equal(room.playback.position,118);
  }
});
test('скорость влияет на общий таймер, остаток и порог готовности',()=>{
  const {room,friend,host,report}=fixture();
  setPlayback(room,'buffering',50,1000,2);
  report(host,1200);report(friend,1200,{bufferAhead:6});
  assert.equal(readiness(room.playback,friend.watch,1200),'loading');
  assert.equal(updateGroupPlayback(room,1200),false);
  report(friend,1350);
  assert.equal(updateGroupPlayback(room,1350),true);
  assert.equal(playbackPosition(room.playback,3000),52);
  setPlayback(room,'buffering',197,4000);
  report(friend,4000,{bufferAhead:3});
  assert.equal(readiness(room.playback,friend.watch,4000),'ready');
  assert.equal(readiness(room.playback,friend.watch,4000,true),'loading');
});
test('причины ожидания различают запрет браузера, смену источника и перемотку',()=>{
  const {room,friend,report}=fixture();
  setPlayback(room,'buffering',0,1000);
  for(const reason of ['switching','blocked','seeking']){
    report(friend,1500,{[reason]:true});
    assert.equal(readiness(room.playback,friend.watch,1500),reason);
  }
  assert.equal(readiness(room.playback,friend.watch,11000),'report');
});

test('очередь, доступ к копиям, дорожки и удаление только неиспользуемого файла',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'together-library-test-'));
  process.env.DATA_DIR=directory;
  const server=await createApp();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  const post=(url,payload,headers={})=>fetch(url,{method:'POST',headers,body:JSON.stringify(payload)});
  try{
    const a=await post(base+'/api/rooms',{name:'A'}).then(r=>r.json()),url=base+'/api/rooms/'+a.room+'/';
    const b=await post(url+'join',{name:'B'}).then(r=>r.json());
    const headers={Authorization:'Bearer '+a.token};
    const guest={Authorization:'Bearer '+b.token};
    const clip=path.join(directory,'sample.mp4'),captions=path.join(directory,'sample.srt');
    await writeFile(captions,'1\n00:00:00,200 --> 00:00:01,800\nПривет\n');
    execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','color=blue:size=640x360:rate=12',
      '-f','lavfi','-i','sine=frequency=300','-f','lavfi','-i','sine=frequency=600',
      '-i',captions,'-map','0','-map','1','-map','2','-map','3','-t','9','-g','24','-c:v','libx264',
      '-threads','1','-c:a','aac','-c:s','mov_text',clip]);
    const upload=body=>fetch(url+'upload',{method:'POST',headers:{...headers,'X-File-Name':'sample.mp4'},body});
    assert.equal((await upload(await readFile(clip))).status,200);
    await waitForStreams();
    const info=await fetch(url+'media?quality=360-a1',{headers}).then(r=>r.json());
    await waitForStreams();
    assert.equal(info.audio.length,2);
    assert.equal(info.subtitles.length,1);
    const v=info.version;
    assert.equal((await fetch(url+'hls/'+v+'/360-a1/part-000000.m4s',{headers:guest})).status,200);
    const sub=await fetch(url+'captions?v='+v+'&index='+info.subtitles[0].index,{headers:guest});
    assert.match(await sub.text(),/Привет/);
    const preview=await fetch(url+'preview?v='+v,{headers});
    assert.equal(preview.status,200);
    assert.equal((await post(url+'playback',{action:'rate',rate:3,version:v},headers)).status,400);
    assert.equal((await post(url+'playback',{action:'rate',rate:2,version:v},guest)).status,403);
    assert.equal((await post(url+'skip',{id:a.id},guest)).status,403);
    assert.equal((await post(url+'claimhost',{},guest)).status,409);
    const {videos:[item]}=await fetch(url+'library',{headers}).then(r=>r.json());
    assert.ok(item.cache>0);
    const action={id:item.id,action:'delete'};
    assert.equal((await post(url+'storage',action,guest)).status,403);
    assert.equal((await post(url+'storage',action,{...headers,'X-Forwarded-For':'10.0.0.1'})).status,403);
    assert.equal((await post(url+'storage',action,headers)).status,409);
    assert.equal((await post(url+'queue',{action:'add',id:item.id},headers)).status,200);
    assert.equal((await upload('another asset')).status,200);
    await waitForStreams();
    const warm=url+'upnext?key='+item.key+'&quality=360&file=';
    assert.equal((await fetch(warm+'init.mp4',{headers:guest})).status,200);
    assert.equal((await fetch(warm+'part-000002.m4s',{headers:guest})).status,404);
    assert.equal((await post(url+'storage',action,headers)).status,409);
    assert.equal((await post(url+'queue',{action:'remove',index:0,key:item.key},headers)).status,200);
    assert.equal((await post(url+'storage',{action:'clear',id:item.id},headers)).status,200);
    const original=path.join(directory,'videos',item.id+'.video');
    assert.ok((await stat(original)).size>0);
    await assert.rejects(stat(original+'.hls'),{code:'ENOENT'});
    assert.equal((await post(url+'storage',action,headers)).status,200);
    await assert.rejects(stat(original),{code:'ENOENT'});
  }finally{
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await waitForStreams();
    await rm(directory,{recursive:true,force:true});
  }
});
