import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const code=source.slice(source.indexOf('function startPlayback('),source.indexOf('function receivePlayback('));

function setup(offset,rate=1,iphone=false){
  let now=10000,position=30-offset,seeks=0;
  const playback={phase:'playing',at:0,position:30,sequence:1,rate};
  const movie={
    get currentTime(){return position;},
    set currentTime(t){seeks++;position=t;},
    playbackRate:rate,defaultPlaybackRate:rate,paused:false,readyState:4,duration:200,
    pause(){this.paused=true;},play(){this.paused=false;return Promise.resolve();}
  };
  const ctx=vm.createContext({
    iphone,movie,room:{video:{libria:{}},playback},version:'clip',connected:true,streamCatalog:null,
    serverNow:()=>now,performance:{now:()=>now},targetPosition:()=>playback.position,
    startTimer:null,autoplayBlocked:false,heldPlayback:null,playAttempt:null,viewChange:null,
    sourceLoading:false,unlocking:false,clearTimeout,updateTime(){},$:()=>({})
  });
  vm.runInContext(code,ctx);
  return {ctx,movie,playback,seeks:()=>seeks,sync:ctx.syncPlayback,step(lag=0){
    now+=1000;
    playback.position+=playback.rate;
    position+=movie.playbackRate-lag;
  }};
}

test('iPhone keeps room speed for small drift in either direction, including at a custom speed',()=>{
  for(const rate of [.5,1,1.25,2])for(const offset of [-.39,.39]){
    const f=setup(offset*rate,rate,true);
    for(let i=0;i<30;i++){
      f.sync();
      assert.equal(f.movie.playbackRate,rate);
      f.step();
    }
    assert.equal(f.seeks(),0);
  }
});

test('iPhone seeks after three sustained samples, ignoring event bursts and changes of direction',()=>{
  for(const sign of [-1,1]){
    const f=setup(.45*sign,1,true);
    for(const delta of [.45,.45,.2,.45,.45,-.45,-.45]){
      f.playback.position=f.movie.currentTime+delta*sign;
      for(let i=0;i<5;i++)f.sync();
      assert.equal(f.movie.playbackRate,1);
      assert.equal(f.seeks(),0);
      f.step();
    }
    f.sync();
    assert.equal(f.seeks(),1);
    assert.equal(f.movie.currentTime,f.playback.position);
    for(let i=0;i<5;i++){
      f.step(i===0 ? .55 : 0);
      f.sync();
      assert.equal(f.seeks(),1);
      assert.equal(f.movie.playbackRate,1);
    }
  }
});

test('iPhone discards stale drift after a gap or buffering and applies explicit commands immediately',()=>{
  const f=setup(.6,1,true);
  f.sync();f.step();f.sync();
  f.step();f.step();f.step();
  f.sync();f.step();f.sync();
  f.movie.readyState=2;
  f.sync();f.step();
  f.movie.readyState=4;
  f.sync();f.step();f.sync();
  assert.equal(f.seeks(),0);
  Object.assign(f.playback,{position:12,rate:1.5,sequence:2});
  f.sync(true);
  assert.equal(f.movie.playbackRate,1.5);
  assert.equal(f.movie.currentTime,12);
  Object.assign(f.playback,{phase:'paused',position:12.3,sequence:3});
  f.sync(true);
  assert.equal(f.movie.paused,true);
  assert.equal(f.movie.currentTime,12.3);
});

test('iPhone briefly defers reports during a buffered correction, never for a real stall or a pause',async()=>{
  const f=setup(.5,1,true);
  const reports=[];
  let ahead=4,retries=0;
  Object.assign(f.ctx,{
    watchBusy:false,watchAgain:false,session:{},events:{},sourceFailed:false,frameRecovery:null,
    changingView:()=>false,filmEnded:()=>false,recoverBufferedFrame(){},inFilmPip:()=>false,
    needsFrameClick:()=>false,actualQuality:()=>'auto',streamPlayer:null,bufferedAhead:()=>ahead,
    scheduleWatch(){retries++;},command:async(_,report)=>{reports.push(report);return {};}
  });
  vm.runInContext(source.slice(source.indexOf('async function shareWatchPosition('),source.indexOf('function removedFromRoom(')),f.ctx);
  f.sync();f.step();f.sync();f.step();f.sync();
  assert.equal(f.seeks(),1);
  f.movie.seeking=true;
  await f.ctx.shareWatchPosition();
  assert.equal(retries,1);
  assert.equal(reports.length,0);
  ahead=0;
  await f.ctx.shareWatchPosition();
  assert.equal(reports.at(-1).waiting,true);
  ahead=4;f.movie.paused=true;
  await f.ctx.shareWatchPosition();
  assert.equal(reports.at(-1).paused,true);
  f.movie.paused=false;f.step();
  await f.ctx.shareWatchPosition();
  assert.equal(reports.length,3);
  assert.equal(reports.at(-1).waiting,true);
});

test('with buffered frames a delayed decoder must not get stuck seeking every second',()=>{
  const f=setup(.42);
  for(let i=0;i<24;i++){
    const before=f.seeks();
    f.sync();
    // With expensive keyframes, decoding after each seek costs another 420 ms.
    f.step(f.seeks()>before ? .42 : 0);
  }
  assert.equal(f.seeks(),0);
  assert.ok(Math.abs(f.movie.currentTime-f.playback.position)<.1);
  assert.equal(f.movie.playbackRate,1);
});

test('small drift in both directions converges at the selected room speed',()=>{
  for(const rate of [.5,1,1.25,2])for(const offset of [-.38,.38]){
    const f=setup(offset,rate);
    for(let i=0;i<30;i++){
      f.sync();
      assert.ok(Math.abs(f.movie.playbackRate/rate-1)<.051);
      f.step();
    }
    assert.equal(f.seeks(),0);
    assert.ok(Math.abs(f.movie.currentTime-f.playback.position)<.1);
    assert.equal(f.movie.playbackRate,rate);
  }
});

test('a large jump can seek once, a new room seek or pause takes effect immediately',()=>{
  const f=setup(5);
  f.sync();
  assert.equal(f.seeks(),1);
  f.step(2);
  f.sync();
  assert.equal(f.seeks(),1);
  Object.assign(f.playback,{phase:'buffering',position:5,sequence:2});
  f.sync(true);
  assert.equal(f.movie.currentTime,5);
  assert.equal(f.movie.paused,true);
  assert.equal(f.movie.playbackRate,1);
  Object.assign(f.playback,{phase:'paused',position:4.7,sequence:3});
  f.sync(true);
  assert.equal(f.movie.currentTime,4.7);
});
