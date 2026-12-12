'use strict';
// Only media fragments are shared. Session credentials and playlists never
// enter a data channel or a persistent cache key.
const delivery={direct:0,http:0,disk:0,pending:new Map(),next:1};
const cacheName='together-fragments-v1';
const fragmentPattern=/^(source|\d{1,4}(?:-a\d{1,2})?)\/(part-\d{6,9}\.m4s|init\.mp4)$/;
const chunkBytes=16384-4,maxFragment=12*1024*1024;
let cacheJob,preloadJob,preloadKey,cacheWrites=0,cacheGeneration=0;
let warmKey,warming,stalls=0,catalogPending=false;
const sleepFor=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function diskCache(){
  if(!window.caches||!$('disk-cache').checked)return;
  return cacheJob??=caches.open(cacheName).catch(()=>null);
}
function cacheUrl(file,key=room?.video?.key){
  return location.origin+'/_together/'+key+'/'+file;
}
async function cacheRead(url){
  const cache=await diskCache();
  return (await cache?.match(url))?.arrayBuffer();
}
let trimming=false;
async function trimCache(cache) {
  if(trimming)return;
  trimming=true;
  try{
    const entries=await cache.keys();
    let used=0;
    const limit=Number($('cache-size').value)*1024**3;
    for(const entry of entries.reverse()){
      const response=await cache.match(entry);
      used+=Number(response?.headers.get('X-Bytes')||0);
      if(used>limit)await cache.delete(entry);
    }
  }finally{trimming=false;}
}
async function cacheWrite(url,data){
  const generation=cacheGeneration;
  const cache=await diskCache();
  if(!cache||generation!==cacheGeneration||!data.byteLength)return;
  await cache.put(url,new Response(data,{headers:{'X-Bytes':String(data.byteLength)}}));
  if(++cacheWrites%80===0)await trimCache(cache);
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

async function sendFragment(channel,msg,signal){
  const response=await fetch(mediaUrl('hls/'+version+'/'+msg.get),{signal});
  const size=Number(response.headers.get('Content-Length'));
  if(!response.ok||!size||size>maxFragment){await response.body?.cancel();throw Error('fragment unavailable');}
  const data=new Uint8Array(await response.arrayBuffer());
  for(let start=0;start<data.length;start+=chunkBytes){
    while(channel.bufferedAmount>192*1024&&channel.readyState==='open'&&!signal.aborted)await sleepFor(16);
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
      const fallback=()=>{
        if(signal.aborted)return;
        this.http.load(context,options,{...callbacks,onSuccess:(response,...args)=>{
          delivery.http++;
          if(!signal.aborted&&fragmentPattern.test(file)&&response.data instanceof ArrayBuffer&&$('disk-cache').checked){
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
          if($('disk-cache').checked)cacheWrite(url,data.slice(0)).catch(()=>{});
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
function stopDelivery(){
  warming?.abort();warming=null;
  stalls=0;
  preloadJob?.abort();preloadJob=null;preloadKey=null;
  for(const req of delivery.pending.values())req.finish(null);
  $('preload-state').textContent='';
}
async function preloadRemaining(){
  if(!version||!connected||!streamPlayer||!$('preload').checked||!$('disk-cache').checked||
     room.video.live||room.playback.phase!=='paused'||movie.seeking||sourceLoading||!await diskCache())return;
  if(!room?.video||preloadJob||!connected)return;
  const quality=actualQuality();
  const track=streamCatalog?.variants.find(v=>v.id===quality&&v.ready);
  if(!track||!room?.video)return;
  const expected=version;
  const name=version+'/'+quality;
  if(name===preloadKey)return;
  preloadJob?.abort();
  preloadKey=name;
  const controller=preloadJob=new AbortController();
  const {signal}=controller;
  const base='hls/'+expected+'/'+quality+'/';
  try{
    const request=path=>fetch(mediaUrl(base+path),{priority:'low',signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])});
    const response=await request('index.m3u8');
    if(!response.ok)throw Error();
    const parts=(await response.text()).split(/\r?\n/).map(p=>p.split('?')[0]).filter(p=>/^part-\d+\.m4s$/.test(p));
    if(!parts.length)throw Error();
    const offset=Math.floor(parts.length*movie.currentTime/streamCatalog.duration)||0;
    let n=0,bytes=0;
    for(const part of ['init.mp4',...parts.slice(offset),...parts.slice(0,offset)]){
      if(signal.aborted)return;
      if(version!==expected||room?.playback.phase!=='paused'||movie.seeking||!connected){
        preloadKey=null;preloadJob=null;$('preload-state').textContent='';
        return;
      }
      const url=cacheUrl(quality+'/'+part);
      let data=await cacheRead(url);
      if(!data){
        data=await directRead(quality+'/'+part,signal);
        if(!data){
          const result=await request(part);
          if(!result.ok)throw Error();
          data=await result.arrayBuffer();
        }
        if(signal.aborted)return;
        await cacheWrite(url,data);
      }
      bytes+=data.byteLength;
      if(signal.aborted)return;
      $('preload-state').textContent='На диске · '+Math.floor(++n*100/(parts.length+1))+'%';
      if(bytes>Number($('cache-size').value)*1024**3)throw Error();
    }
    await trimCache(await diskCache());
    if(!signal.aborted)preloadJob=null;
  }catch{
    if(!signal.aborted){
      preloadJob=null;
      $('preload-state').textContent='Загрузка остановлена. Проверь сеть и лимит кэша.';
      setTimeout(()=>{if(preloadKey===name&&!preloadJob)preloadKey=null;},30000);
    }
  }
}
setInterval(()=>{
  if(!session||!version)return;
  if(room.playback.phase!=='paused'||movie.seeking||!connected){
    if(preloadJob){preloadJob.abort();preloadKey=null;preloadJob=null;$('preload-state').textContent='';}
  }else if(bufferedAhead(movie)>=Math.min(12,movie.duration-movie.currentTime))preloadRemaining().catch(()=>{});
  // A dropped initial GET can miss the last media event for a cached film.
  if(connected&&!streamCatalog&&!catalogPending){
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
  if(!key||warming||key===warmKey||!session||!connected||!$('disk-cache').checked||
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
