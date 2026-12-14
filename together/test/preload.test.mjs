import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const delivery=await readFile(new URL('../public/delivery.js',import.meta.url),'utf8');

function setup({temporary=false,format='m4s',live=false}={}){
  const files=new Map(),calls=[];
  const cache={
    match:async key=>files.get(key)?.clone(),
    put:async (key,response)=>files.set(key,response),
    keys:async ()=>[...files.keys()].map(url=>({url})),
    delete:async entry=>files.delete(entry.url)
  };
  const caches={open:async()=>cache};
  const items={'preload':{checked:true},'disk-cache':{checked:true},'cache-size':{value:'1'},'preload-state':{}};
  const part=n=>({start:n*4,duration:4,url:'/720/part-'+String(n).padStart(6,'0')+'.'+format+'?token=private'});
  const details={live,fragments:Array.from({length:10},(_,i)=>part(i))};
  const ctx=vm.createContext({
    session:{},room:{video:{temporary,key:'film'},playback:{phase:'playing'}},config:{localSourceOwner:true},peers:new Map(),
    connected:true,version:'v',streamCatalog:null,streamPlayer:{currentLevel:0,levels:[{url:['/720/index.m3u8'],details}]},
    sourceLoading:false,sourceFailed:false,navigator:{connection:{}},movie:{duration:40,currentTime:0},
    window:{caches},caches,location:{origin:'https://test',href:'https://test/'},matchMedia:()=>({matches:false}),
    $:key=>items[key],setInterval(){},time:String,mediaUrl:String,bufferedAhead:()=>16,
    Response,AbortSignal,AbortController,URL,Blob,fetch:async(url,{priority})=>{
      assert.equal(priority,'low');calls.push(url);return new Response('test');
    }
  });
  vm.runInContext(delivery,ctx);
  return {ctx,items,files,calls,details,part,run:()=>ctx.preloadRemaining(),read:code=>vm.runInContext(code,ctx)};
}

test('loads beyond playable buffer during playback, extends a growing playlist on pause without duplicates',async()=>{
  const {ctx,run,calls,files,details,part,items}=setup({live:true,format:'ts'});
  await run();
  assert.equal(calls.length,6);
  assert.equal(calls[0],'hls/v/720/part-000004.ts');
  assert.equal(files.size,6);
  assert([...files.keys()].every(key=>!key.includes('token')));
  assert(!items['preload-state'].textContent.includes('100%'));
  ctx.room.playback.phase='paused';
  details.fragments.push(part(10));details.live=false;ctx.movie.duration=44;
  await run();await run();
  assert.equal(calls.length,7);
  assert.match(items['preload-state'].textContent,/100%/);
  ctx.stopPreload();await run();
  assert.equal(calls.length,7);
});

test('seeking aborts the old request and never wraps around to the skipped prefix',async()=>{
  const {ctx,calls,run}=setup();
  const original=ctx.fetch;
  let previous;
  ctx.fetch=async (url,{signal})=>new Promise((resolve,reject)=>{
    previous=signal;
    signal.addEventListener('abort',()=>reject(signal.reason));
  });
  const pending=run();
  await new Promise(resolve=>setImmediate(resolve));
  ctx.stopPreload();
  assert(previous.aborted);
  ctx.movie.currentTime=16;ctx.fetch=original;
  await Promise.all([pending,run()]);
  assert.deepEqual(calls,['hls/v/720/part-000008.m4s','hls/v/720/part-000009.m4s']);
});

test('temporary media uses a rolling session buffer, survives seeks and clears on replacement',async()=>{
  const {ctx,run,read,calls,files}=setup({temporary:true});
  ctx.room.video.offset=120;
  ctx.room.video.youtubeDuration=200;
  await run();
  assert.equal(files.size,0);
  assert.equal(read('sessionBytes'),24);
  ctx.stopPreload();
  assert.equal((await ctx.cacheRead(ctx.cacheUrl('720/part-000004.m4s'))).byteLength,4);
  await run();
  assert.equal(calls.length,6);
  ctx.movie.currentTime=8;await run();
  assert.equal(read('sessionBytes'),16);
  ctx.stopDelivery();
  assert.equal(read('sessionBytes'),0);
});

test('defer prefetch for low buffer, active downloads, group waits, congestion or data saver',async()=>{
  const {ctx,run,read,calls,items}=setup();
  ctx.bufferedAhead=()=>3;await run();
  ctx.bufferedAhead=()=>16;
  read('foreground.add(1)');await run();read('foreground.clear()');
  ctx.room.playback.phase='buffering';await run();
  ctx.room.playback.phase='paused';
  ctx.config.localSourceOwner=false;ctx.peers.set('host',{congested:true});await run();
  ctx.peers.clear();
  ctx.navigator.connection.saveData=true;await run();
  ctx.navigator.connection.saveData=false;items.preload.checked=false;await run();
  assert.equal(calls.length,0);
  items.preload.checked=true;ctx.config.localSourceOwner=true;
  await run();assert.equal(calls.length,6);
});
