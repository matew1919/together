'use strict';
// Only media fragments are shared. Session credentials and playlists never
// enter a data channel or a persistent cache key.
const delivery={direct:0,http:0,disk:0,pending:new Map(),next:1};
const cacheName='together-fragments-v1';
const fragmentPattern=/^(source|\d{1,4}(?:-a\d{1,2})?)\/(part-\d{6,9}\.(?:m4s|ts)|init\.mp4)$/;
const chunkBytes=16384-4,maxFragment=12*1024*1024;
let cacheJob,preloadJob,preloadPlan,cacheWrites=0,cacheGeneration=0;
const foreground=new Set(),cacheSizes=new Map();
// No browser persistence for expiring YouTube downloads. Retain these blobs
// across seeks in the same source, and release them on a source change.
const sessionParts=new Map();
let sessionBytes=0;
function forgetPart(url){
  if(sessionParts.has(url)){
    sessionBytes-=sessionParts.get(url).size;
    sessionParts.delete(url);
  }
}
function keepPart(url,blob,limit){
  forgetPart(url);
  if(blob.size>limit)throw Error('fragment too large');
  while(sessionBytes+blob.size>limit)forgetPart(sessionParts.keys().next().value);
  sessionParts.set(url,blob);
  sessionBytes+=blob.size;
}
function clearSessionParts(){
  sessionParts.clear();sessionBytes=0;
}
let warmKey,warming,stalls=0,catalogPending=false;

function diskCache(){
  if(room?.video?.temporary||!window.caches||!$('disk-cache').checked)return;
  return cacheJob??=caches.open(cacheName).catch(()=>null);
}
function cacheUrl(file,key=room?.video?.key){
  return location.origin+'/_together/'+key+'/'+file;
}
async function cacheRead(url){
  const plan=preloadPlan;
  if(plan?.pending?.url===url)await plan.pending.done.catch(()=>{});
  const blob=sessionParts.get(url);
  if(blob)return blob.arrayBuffer();
  const cache=await diskCache();
  return (await cache?.match(url))?.arrayBuffer();
}
let trimming=false;
async function trimCache(cache) {
  if(trimming)return;
  trimming=true;
  try{
    const generation=cacheGeneration;
    const entries=await cache.keys();
    const keys=new Set(entries.map(entry=>entry.url));
    for(const url of cacheSizes.keys())if(!keys.has(url))cacheSizes.delete(url);
    let used=0;
    const limit=Number($('cache-size').value)*1024**3;
    for(const entry of entries.reverse()){
      if(generation!==cacheGeneration)return;
      if(!cacheSizes.has(entry.url)){
        const response=await cache.match(entry);
        cacheSizes.set(entry.url,Number(response?.headers.get('X-Bytes')||0));
      }
      used+=cacheSizes.get(entry.url);
      if(used>limit){await cache.delete(entry);cacheSizes.delete(entry.url);}
    }
  }finally{trimming=false;}
}
async function cacheWrite(url,data){
  const generation=cacheGeneration;
  const cache=await diskCache();
  if(!cache||generation!==cacheGeneration||!data.byteLength)return;
  await cache.put(url,new Response(data,{headers:{'X-Bytes':String(data.byteLength)}}));
  if(generation!==cacheGeneration)return;
  cacheSizes.set(url,data.byteLength);
  if(++cacheWrites%32===0)trimCache(cache).catch(()=>{});
}

function installDelivery(id,peer){
  const bind=channel=>{
    if(channel.label!=='together-hls'){channel.close();return;}
    peer.channel=channel;
    channel.binaryType='arraybuffer';
    channel.bufferedAmountLowThreshold=65536;
    const sending=new Map();
    channel.onclose=()=>{
      for(const request of sending.values())request.abort();
      for(const request of delivery.pending.values())if(request.channel===channel)request.finish(null);
    };
    channel.onmessage=event=>{
      if(peers.get(id)!==peer||!session)return;
      if(typeof event.data==='string'){
        if(event.data.length>300)return;
        let msg;
        try{msg=JSON.parse(event.data);}catch{return;}
        if(!Number.isInteger(msg?.id))return;
        if(msg.get){
          if(!config.localSourceOwner||peer.relay||peer.congested||!connected||msg.v!==version||!version||
            !room.members.some(m=>m.id===id&&m.online)||!fragmentPattern.test(msg.get)||
            sending.size>=2||sending.has(msg.id)||!$('direct-transfer').checked){
            if(channel.readyState==='open')channel.send(JSON.stringify({id:msg.id,failed:true}));
            return;
          }
          const controller=new AbortController();
          sending.set(msg.id,controller);
          sendFragment(channel,msg,controller.signal).catch(()=>{
            if(channel.readyState==='open')channel.send(JSON.stringify({id:msg.id,failed:true}));
          }).finally(()=>sending.delete(msg.id));
        }else if(msg.cancel)sending.get(msg.id)?.abort();
        else{
          const request=delivery.pending.get(msg.id);
          if(request?.channel!==channel)return;
          if(msg.failed||msg.size!==request.bytes||!request.bytes)return request.finish(null);
          const data=new Uint8Array(request.bytes);
          let start=0;
          for(const part of request.parts){data.set(part,start);start+=part.length;}
          request.finish(data.buffer);
        }
      }else{
        if(event.data.byteLength<=4||event.data.byteLength>chunkBytes+4)return;
        const request=delivery.pending.get(new DataView(event.data).getUint32(0));
        if(request?.channel!==channel)return;
        request.bytes+=event.data.byteLength-4;
        if(request.bytes>maxFragment)return request.finish(null);
        request.parts.push(new Uint8Array(event.data,4));
        request.progress();
      }
    };
  };
  if(peer.initiator)bind(peer.pc.createDataChannel('together-hls',{ordered:true}));
  else peer.pc.ondatachannel=event=>bind(event.channel);
}

// Resume on the WebRTC low-water event, including in throttled background tabs.
function waitForDrain(channel,signal){
  return new Promise(resolve=>{
    const timer=setTimeout(done,250);
    function done(){
      clearTimeout(timer);
      channel.removeEventListener('bufferedamountlow',done);
      signal.removeEventListener('abort',done);
      resolve();
    }
    channel.addEventListener('bufferedamountlow',done);
    signal.addEventListener('abort',done);
    if(channel.bufferedAmount<=channel.bufferedAmountLowThreshold||signal.aborted)done();
  });
}

async function sendFragment(channel,msg,signal){
  const response=await fetch(mediaUrl('hls/'+version+'/'+msg.get),{signal});
  const size=Number(response.headers.get('Content-Length'));
  if(!response.ok||!size||size>maxFragment){await response.body?.cancel();throw Error('fragment unavailable');}
  const data=new Uint8Array(await response.arrayBuffer());
  for(let start=0;start<data.length;start+=chunkBytes){
    while(channel.bufferedAmount>192*1024&&channel.readyState==='open'&&!signal.aborted)await waitForDrain(channel,signal);
    if(signal.aborted||msg.v!==version||channel.readyState!=='open')return;
    const part=data.subarray(start,start+chunkBytes);
    const packet=new Uint8Array(part.byteLength+4);
    new DataView(packet.buffer).setUint32(0,msg.id);
    packet.set(part,4);
    channel.send(packet);
  }
  channel.send(JSON.stringify({id:msg.id,size}));
}
function directRead(file,signal){
  if(config.localSourceOwner||!$('direct-transfer').checked||!connected||signal.aborted)return null;
  // Film controls can move to a different host without moving the file.
  const peer=[...peers.values()].find(p=>p.canShare&&!p.congested&&!p.relay&&
    p.channel?.readyState==='open'&&!(p.retryAfter>Date.now()));
  const channel=peer?.channel;
  if(!channel)return null;
  return new Promise(resolve=>{
    let timer;
    const id=delivery.next++;
    function finish(data){
      if(!delivery.pending.delete(id))return;
      clearTimeout(timer);clearTimeout(deadline);
      signal.removeEventListener('abort',cancel);
      if(!data&&channel.readyState==='open'){
        try{channel.send(JSON.stringify({cancel:true,id}));}catch{}
        if(!signal.aborted)peer.retryAfter=Date.now()+15000;
      }
      resolve(data);
    }
    const cancel=()=>finish(null);
    const deadline=setTimeout(cancel,10000);
    const progress=()=>{clearTimeout(timer);timer=setTimeout(cancel,1800);};
    signal.addEventListener('abort',cancel,{once:true});
    delivery.pending.set(id,{finish,progress,channel,parts:[],bytes:0});
    progress();
    try{channel.send(JSON.stringify({get:file,id,v:version}));}catch{cancel();}
  });
}
function fragmentLoader(){
  const Http=Hls.DefaultConfig.loader;
  return class {
    constructor(options){
      this.http=new Http(options);
      this.stats=this.http.stats;
      this.abortController=new AbortController();
    }
    load(context,options,callbacks){
      this.context=context;
      const path=new URL(context.url,location.href).pathname;
      const file=path.split('/').slice(-2).join('/');
      const url=cacheUrl(file);
      const signal=this.abortController.signal;
      foreground.add(this);
      signal.addEventListener('abort',()=>foreground.delete(this),{once:true});
      const original=callbacks;
      callbacks={...original};
      for(const event of ['onSuccess','onError','onTimeout','onAbort']){
        callbacks[event]=(...args)=>{foreground.delete(this);original[event]?.(...args);};
      }
      const fallback=()=>{
        if(signal.aborted)return;
        this.http.load(context,options,{...callbacks,onSuccess:(response,...args)=>{
          delivery.http++;
          if(!signal.aborted&&!room?.video?.temporary&&fragmentPattern.test(file)&&response.data instanceof ArrayBuffer&&$('disk-cache').checked){
            cacheWrite(url,response.data.slice(0)).catch(()=>{});
          }
          callbacks.onSuccess(response,...args);
        }});
      };
      if(!fragmentPattern.test(file)||context.rangeEnd)return fallback();
      const start=performance.now();
      const read=async()=>{
        let data=await cacheRead(url).catch(()=>null);
        if(signal.aborted)return;
        if(data)delivery.disk++;
        else{
          data=await directRead(file,signal);
          if(signal.aborted)return;
          if(!data)return fallback();
          delivery.direct++;
          if(!room?.video?.temporary&&$('disk-cache').checked)cacheWrite(url,data.slice(0)).catch(()=>{});
        }
        const stats=this.stats;
        const end=performance.now();
        stats.loaded=stats.total=data.byteLength;
        Object.assign(stats.loading,{start,first:start,end});
        callbacks.onSuccess({url:context.url,data,code:200},stats,context,null);
      };
      read().catch(error=>{if(!signal.aborted)callbacks.onError({code:0,text:error.message},context,null,this.stats);});
    }
    abort(){this.abortController.abort();this.http.abort();}
    destroy(){this.abortController.abort();this.http.destroy();this.context=null;}
  };
}
function actualQuality(){
  const level=streamPlayer?.levels?.[streamPlayer.currentLevel>=0?streamPlayer.currentLevel:0];
  const url=level?.url?.[0];
  return url?new URL(url,location.href).pathname.split('/').at(-2):currentStream?.startsWith('auto:')?currentStream.slice(5).split(',')[0]:currentStream;
}
function stopPreload(){
  preloadJob?.abort();
  preloadJob=null;preloadPlan=null;
  $('preload-state').textContent='';
}
function stopDelivery(){
  warming?.abort();warming=null;
  stalls=0;
  stopPreload();clearSessionParts();
  for(const req of delivery.pending.values())req.finish(null);
}

// HLS keeps the playable window in MediaSource. Only fetch beyond its edge
// when the primary loader is idle. Cache bytes never enter the room barrier.
function canPreload(){
  return session&&connected&&version&&streamPlayer&&!sourceLoading&&!sourceFailed&&
    !navigator.connection?.saveData&&$('preload').checked&&$('disk-cache').checked&&
    !movie.seeking&&!movie.ended&&room.playback.phase!=='buffering'&&
    (config.localSourceOwner||![...peers.values()].some(p=>p.congested));
}
function firstAfter(parts,position){
  let low=0,high=parts.length;
  while(low<high){
    const mid=(low+high)>>>1,part=parts[mid];
    if(part.start+part.duration<=position+.1)low=mid+1;
    else high=mid;
  }
  return low;
}
async function loadAhead(plan,file,url,signal){
  const held=sessionParts.get(url);
  if(held){
    keepPart(url,held,plan.limit);
    return held.size;
  }
  const cached=await plan.cache?.match(url);
  if(cached)return Number(cached.headers.get('X-Bytes'))||0;
  signal.throwIfAborted();
  let data=await directRead(file,signal);
  signal.throwIfAborted();
  if(!data){
    const response=await fetch(mediaUrl('hls/'+plan.version+'/'+file),{signal,priority:'low'});
    if(!response.ok)throw Error('fragment unavailable');
    data=await response.arrayBuffer();
  }
  signal.throwIfAborted();
  if(!data.byteLength)throw Error('empty fragment');
  if(plan.cache)await cacheWrite(url,data);
  else keepPart(url,new Blob([data]),plan.limit);
  return data.byteLength;
}
function showPreload(plan,details){
  const offset=room.video.offset||0;
  const total=streamCatalog?.duration||room.video.youtubeDuration||movie.duration;
  const edge=plan.end+offset;
  const percent=total>0&&Number.isFinite(total)?' · '+Math.min(details.live?99:100,Math.floor(100*edge/total))+'%':'';
  $('preload-state').textContent='До '+time(edge)+percent;
}
async function preloadRemaining(){
  if(!canPreload()||preloadJob||foreground.size)return;
  const player=streamPlayer;
  const level=player.levels[player.currentLevel];
  const details=level?.details,parts=details?.fragments;
  if(!parts?.length)return;
  const quality=actualQuality(),ahead=bufferedAhead(movie);
  if(ahead<Math.min(15,movie.duration-movie.currentTime-.15))return;
  const edge=movie.currentTime+ahead;
  if(preloadPlan&&(preloadPlan.quality!==quality||preloadPlan.version!==version))stopPreload();
  const controller=preloadJob=new AbortController();
  const {signal}=controller;
  try{
    if(!preloadPlan){
      const cache=await diskCache();
      if(signal.aborted)return;
      // Temporary YouTube media stays confined to this playback session.
      let limit;
      if(cache){
        limit=Number($('cache-size').value)*1024**3;
        const space=await navigator.storage?.estimate?.().catch(()=>null);
        if(signal.aborted)return;
        if(space?.quota&&Number.isFinite(space.usage)){
          limit=Math.min(limit,Math.max(0,space.quota-space.usage-32*1024**2));
        }
      }else limit=(matchMedia('(pointer: coarse)').matches?48:128)*1024**2;
      preloadPlan={quality,version,cache,limit,queue:[],bytes:0,end:edge,retry:0};
    }
    const plan=preloadPlan;
    if(plan.retry>Date.now())return;
    while(plan.queue.length&&plan.queue[0].end<=edge+.1){
      const item=plan.queue.shift();
      plan.bytes-=item.size;
      forgetPart(item.url);
    }
    plan.end=Math.max(edge,plan.end);
    showPreload(plan,details);
    if(!plan.limit){$('preload-state').textContent='Мало места в браузере';return;}
    for(let i=firstAfter(parts,plan.end);i<parts.length;i++){
      if(signal.aborted||!canPreload()||foreground.size||actualQuality()!==quality||
         plan.bytes>=plan.limit*.9||bufferedAhead(movie)<12)return;
      const part=parts[i];
      const file=new URL(part.url,location.href).pathname.split('/').slice(-2).join('/');
      if(!fragmentPattern.test(file)||!file.startsWith(quality+'/')||part.start>plan.end+.3)return;
      const url=cacheUrl(file);
      const timeout=AbortSignal.any([signal,AbortSignal.timeout(20000)]);
      // A foreground request for this exact fragment can join our transfer.
      const done=loadAhead(plan,file,url,timeout);
      plan.pending={url,done};
      const size=await done;
      if(signal.aborted)return;
      plan.pending=null;
      plan.end=part.start+part.duration;
      plan.bytes+=size;
      plan.queue.push({url,size,end:plan.end});
      showPreload(plan,details);
    }
  }catch(error){
    if(signal.aborted)return;
    if(preloadPlan){
      preloadPlan.pending=null;
      preloadPlan.retry=Date.now()+(error.name==='QuotaExceededError'?30000:4000);
    }
    $('preload-state').textContent=error.name==='QuotaExceededError'?'Мало места в браузере':'Повторим подгрузку';
  }finally{
    if(preloadJob===controller){
      preloadJob=null;
      if(preloadPlan)preloadPlan.pending=null;
    }
  }
}
setInterval(()=>{
  if(!session||!version)return;
  if(!canPreload()){
    preloadJob?.abort();preloadJob=null;
  }else if(!preloadJob)preloadRemaining().catch(()=>{});
},750);
setInterval(()=>{
  if(!session||!version)return;
  // A dropped initial GET can miss the last media event for a cached film.
  if(connected&&(!streamCatalog||!currentStream&&!room.video.live)&&!room.video.anime&&!catalogPending){
    catalogPending=true;
    loadCatalog().catch(()=>{}).finally(()=>{catalogPending=false;});
  }
  adjustQuality();
  if(streamPlayer){
    const bps=streamPlayer.bandwidthEstimate||0;
    const rate=streamPlayer.levels?.[streamPlayer.currentLevel]?.bitrate||1000000;
    streamPlayer.config.maxBufferLength=room.playback.phase==='paused'?240:bps>2*rate?180:90;
  }
},2000);


// A master playlist loaded before transcoding may contain only the source.
// Switch once a lower rendition has enough media for the current position.
function adjustQuality(){
  if(!connected||!version||!streamCatalog||!window.Hls?.isSupported()||qualityPreference!=='auto'||room.video.live||audioChoice)return;
  const ahead=bufferedAhead(movie);
  const level=actualQuality();
  if(level!=='source'&&level!=='original'){stalls=0;return;}
  if(ahead>=5||movie.seeking||room.playback.phase==='paused'){stalls=0;return;}
  if(++stalls<2)return;
  const light=streamCatalog.variants.find(v=>!v.audio&&v.id!=='source'&&(v.ready||v.partial&&v.through>targetPosition()+8));
  if(!light)return;
  stalls=0;
  changeSource('auto:'+light.id,mediaUrl('hls/'+version+'/'+light.id+'/index.m3u8'),true);
}

async function warmNext(){
  const key=room?.queue?.[0]?.key;
  if(room?.video?.temporary||room?.queue?.[0]?.pending||room?.queue?.[0]?.expiresAt||!key||warming||key===warmKey||!session||!connected||!$('disk-cache').checked||
     !window.caches||navigator.connection?.saveData||preloadJob||room.playback.phase==='buffering'||
     version&&bufferedAhead(movie)<Math.min(16,movie.duration-movie.currentTime))return;
  const controller=warming=new AbortController(),signal=controller.signal;
  const timeout=setTimeout(()=>controller.abort(),15000);
  const url=mediaUrl('upnext')+'&key='+key;
  try{
    const response=await fetch(url,{signal,priority:'low'});
    if(!response.ok)return;
    const {quality}=await response.json();
    if(!quality)return;
    for(const file of ['init.mp4','part-000000.m4s','part-000001.m4s']){
      if(room?.queue?.[0]?.key!==key||room.playback.phase==='buffering'||!connected||signal.aborted)return;
      const cached=cacheUrl(quality+'/'+file,key);
      if(await cacheRead(cached))continue;
      const part=await fetch(url+'&quality='+quality+'&file='+file,{signal,priority:'low'});
      if(!part.ok)return;
      await cacheWrite(cached,await part.arrayBuffer());
    }
    warmKey=key;
  }finally{
    clearTimeout(timeout);
    if(controller===warming)warming=null;
  }
}
setInterval(()=>warmNext().catch(()=>{}),8000);
