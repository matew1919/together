import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {roomPosition,setPlayback,updateGroupPlayback} from '../playback.mjs';
import {createApp} from '../server.mjs';
import {waitForStreams} from '../video-streams.mjs';

test('при обрыве у конца фильма позиция не уходит за последний кадр',()=>{
  const room={video:{duration:10},members:new Map([['host',{present:true,stream:null}]])};
  setPlayback(room,'playing',8,1000,1.5);
  assert.equal(roomPosition(room,7650),10);
  assert.equal(updateGroupPlayback(room,7650),true);
  assert.equal(room.playback.phase,'buffering');
  assert.equal(room.playback.position,10);
  room.video.growing=true;
  setPlayback(room,'playing',8,1000,1.5);
  assert.equal(roomPosition(room,7650),17);
});

test('watch восстанавливает потерянный ended и не переключает очередь дважды',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'together-ending-'));
  const previousDir=process.env.DATA_DIR;
  process.env.DATA_DIR=dir;
  let server;
  const streams=new AbortController();
  try{
    server=await createApp();
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const base='http://127.0.0.1:'+server.address().port+'/api/rooms';
    const host=await fetch(base,{method:'POST',body:'{}'}).then(r=>r.json());
    const room=base+'/'+host.room+'/';
    const headers=member=>({Authorization:'Bearer '+member.token});
    async function post(action,body,member=host){
      const response=await fetch(room+action,{method:'POST',headers:headers(member),body:JSON.stringify(body)});
      assert.equal(response.status,200,action);
      return response.json();
    }
    const guest=await post('join',{name:'Зритель'});
    for(const member of [host,guest]){
      const response=await fetch(room+'events',{headers:headers(member),signal:streams.signal});
      assert.equal(response.status,200);
    }
    const upload=await fetch(room+'upload',{method:'POST',headers:{...headers(host),'X-File-Name':'clip.mp4'},body:'fixture'});
    assert.equal(upload.status,200);
    const library=await fetch(room+'library',{headers:headers(host)}).then(r=>r.json());
    const current=async()=>(await post('watch',{sequence:-1})).playback;
    const {version}=await current();
    await post('queue',{action:'add',id:library.videos[0].id});
    async function ready({sequence,version}){
      const watch={sequence,version,quality:'original',position:8,duration:10,bufferAhead:2,
        paused:true,blocked:false,waiting:false};
      await post('watch',watch);
      await post('watch',watch,guest);
      const playback=await current();
      assert.equal(playback.phase,'playing');
      return {...watch,sequence:playback.sequence,ended:true,position:10,bufferAhead:0};
    }
    const stale=await ready(await post('playback',{action:'play',version,position:8}));
    const end=await ready(await post('playback',{action:'seek',version,position:8}));
    await post('watch',stale);
    await post('playback',{...stale,action:'ended'});
    await post('watch',end,guest);
    await post('watch',{...end,seeking:true});
    assert.equal((await current()).sequence,end.sequence);
    // No POST ended for this file until after the host's periodic watch.
    await post('watch',end);
    const next=await current();
    assert.notEqual(next.version,version);
    assert.equal(next.phase,'buffering');
    assert.equal(next.position,0);
    await post('playback',{...end,action:'ended'});
    await post('watch',end);
    assert.deepEqual(await current(),next);
    const last=await ready(await post('playback',{action:'seek',version:next.version,position:8}));
    await post('watch',last);
    const final=await current();
    assert.equal(final.phase,'paused');
    assert.equal(final.position,10);
    await post('playback',{...last,action:'ended'});
    assert.deepEqual(await current(),final);
  }finally{
    streams.abort();
    if(server){
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
    }
    await waitForStreams();
    if(previousDir===undefined)delete process.env.DATA_DIR;
    else process.env.DATA_DIR=previousDir;
    await rm(dir,{recursive:true,force:true});
  }
});
