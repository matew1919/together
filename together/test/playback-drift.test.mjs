import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const code=source.slice(source.indexOf('function startPlayback('),source.indexOf('function receivePlayback('));

function setup(offset,rate=1){
  let now=10000,position=30-offset,seeks=0;
  const playback={phase:'playing',at:0,position:30,sequence:1,rate};
  const movie={
    get currentTime(){return position;},
    set currentTime(t){seeks++;position=t;},
    playbackRate:rate,defaultPlaybackRate:rate,paused:false,readyState:4,duration:200,
    pause(){this.paused=true;},play(){this.paused=false;return Promise.resolve();}
  };
  const ctx=vm.createContext({
    movie,room:{video:{libria:{}},playback},version:'clip',connected:true,streamCatalog:null,
    serverNow:()=>now,performance:{now:()=>now},targetPosition:()=>playback.position,
    startTimer:null,autoplayBlocked:false,heldPlayback:null,playAttempt:null,viewChange:null,
    sourceLoading:false,unlocking:false,clearTimeout,updateTime(){},$:()=>({})
  });
  vm.runInContext(code,ctx);
  return {movie,playback,seeks:()=>seeks,sync:ctx.syncPlayback,step(lag=0){
    now+=1000;
    playback.position+=rate;
    position+=movie.playbackRate-lag;
  }};
}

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
