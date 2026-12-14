import {openWatchlist} from './watchlist.mjs';
import {ponies,identity,reservedPortraits} from './ponies.mjs';
import {createYoutube,youtubeMedia} from './youtube.mjs';
import {createLibria,restoreLibria} from './libria.mjs';
import {createYani,restoreEpisode} from './yani.mjs';
import http from 'node:http';
import {createLiveSources} from './live-source.mjs';
import {localSourceControl} from './local-source-control.mjs';
import {getIceConfig} from './ice-config.mjs';
import {libraryControl} from './library-control.mjs';
import {scheduleStreams,getCaptions,prepareStreams,describeStreams,streamAsset,authenticatedPlaylist} from './video-streams.mjs';
import {createHash, randomBytes} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import { appendFileSync, createReadStream, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {openVideoLibrary,videoType} from './video-library.mjs';
import {roomPosition,setPlayback,updateGroupPlayback,isPipGuest,readiness,RECONNECT_WAIT_MS,RATES} from './playback.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const RECONNECT_GRACE_MS=5*60*1000;
const id = (bytes = 18) => randomBytes(bytes).toString('base64url');
const mime={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml'};
// Serve the interdependent client scripts in one versioned response. Slow
// connections cannot start one module's timers before its peers have loaded.
const scripts=['profiles.js','recovery.js','delivery.js','stage.js','controls.js','library.js','anime.js','youtube.js','watchlist.js','app.js'];
const publicFile=file=>readFileSync(path.join(root,'public',file));
// The picker and the room use the same portrait names and face crops.
const catalog="'use strict';\nconst avatarCatalog="+JSON.stringify([...ponies.values()])+";\n";
const staticFiles=new Map(Object.entries({'/':'index.html','/app.js':'app.js','/room.css':'room.css',
  '/hls.min.js':'hls.min.js','/style.css':'style.css','/favicon.svg':'favicon.svg'}).map(([route,file])=>{
  const bytes=file==='app.js'?Buffer.from(catalog+scripts.map(publicFile).join('\n;\n')):publicFile(file);
  const etag='W/"'+createHash('sha256').update(bytes).digest('base64url').slice(0,24)+'"';
  return [route,{bytes,gzip:gzipSync(bytes),etag,mime:mime[path.extname(file)]}];
}));
for(const pony of ponies.values()){
  const bytes=publicFile('avatars/'+pony.key);
  const etag='"'+createHash('sha256').update(bytes).digest('base64url').slice(0,24)+'"';
  staticFiles.set('/avatars/'+pony.key,{bytes,etag,mime:pony.key.endsWith('.png')?'image/png':'image/jpeg'});
}
class Fault extends Error { constructor(status, message) { super(message); this.status = status; } }
const json = (res, status, value) => { res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}); res.end(JSON.stringify(value)); };
async function body(req) {
  let text = ''; for await (const chunk of req) { text += chunk; if (text.length > 32768) throw new Fault(413, 'Слишком большой запрос'); }
  try { return JSON.parse(text || '{}'); } catch { throw new Fault(400, 'Некорректный JSON'); }
}
const visibleMember=m=>m.stream||m.present||!m.disconnectedAt;
const roster=room=>[...room.members.values()].filter(visibleMember).map(({id,name,avatar,pony,stream,present,disconnectedAt,page})=>({id,name,avatar,frame:ponies.get(avatar)?.frame,pony,page,present:!!present,online:!!stream,waitUntil:present&&disconnectedAt?disconnectedAt+RECONNECT_WAIT_MS:null}));
function mediaKey(video){
  return createHash('sha256').update(video.liveId||video.assetId||video.libria?.key||video.version).digest('hex');
}
const temporaryMedia=video=>!!(video.youtube||video.expiresAt);
const mediaCache=video=>temporaryMedia(video)?'private, no-store':'private, max-age=3600';
function snapshot(room) {
  const video=room.video;
  // A disconnected member may still reclaim their portrait during the grace period.
  const reserved=[...reservedPortraits([...room.members.values()].filter(m=>!visibleMember(m)))];
  return {host:room.host,acceptsSuggestions:!!room.members.get(room.host)?.local,youtube:room.youtube,members:roster(room),reserved,queue:(room.queue||[]).map(v=>({name:v.name,key:mediaKey(v),pending:v.pending?true:undefined,expiresAt:v.expiresAt})),video:video&&{key:mediaKey(video),offset:video.cut?.offset,youtubeDuration:video.youtubeDuration,name:video.name,temporary:temporaryMedia(video),anime:video.anime,libria:video.libria,version:video.version,size:video.size,live:!!(video.liveId||video.libria),growing:!!video.growing},playback:room.playback,messages:room.messages};
}
function send(member,type,value) {
  member.stream?.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);
}
function libraryViewer(req) {
  const key=req.headers['x-library-key'];
  const local=/^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(req.socket.remoteAddress||'')&&
    /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host||'')&&
    !req.headers.forwarded&&!req.headers['x-forwarded-for'];
  return {local,key:local?'local':/^[a-f0-9]{48}$/.test(key||'')?key:null};
}
function requireHost(room,member) {
  if(room.host!==member.id)throw new Fault(403,'Плеером управляет ведущий');
}

export async function createApp({publicOrigin=()=>process.env.PUBLIC_URL||null,sharing=false,yani=createYani(),libria,youtubeDownload,youtubeProbe,youtubeSearch,shareNotice=()=>undefined,server=http.createServer()}={}) {
  const data=path.resolve(process.env.DATA_DIR||path.join(root,'.data'));
  libria??=createLibria(path.join(data,'anime-cache'),fetch,{log});
  const maxBytes=Number(process.env.MAX_VIDEO_GB||8)*1024**3;
  const library=await openVideoLibrary(data);
  const watchlist=openWatchlist(data);
  const live=createLiveSources(path.join(data,'live'),{maxBytes});
  const describeVideo=video=>video.libria?{duration:video.duration,variants:video.libria.variants}:video.anime?{duration:video.duration,variants:[]}:video.liveId?(video.youtube?youtubeMedia(live,video):live.describe(video)):describeStreams(video);
  const rooms=new Map();
  const storage=await libraryControl(data,library,rooms);
  const youtube=createYoutube({library,live,maxBytes,download:youtubeDownload,probe:youtubeProbe,search:youtubeSearch,selectVideo,state,broadcast,log,queueChanged,busy:storage.busy,
    rollback(room,previous,position){
      if(!rooms.has(room.id))return;
      const restored=previous?.assetId?library.restore(previous):previous;
      if(restored&&!storage.busy(restored.assetId))selectVideo(room,restored,position);
      else{
        live.stop(room.video.liveId);
        room.video=null;
        setPlayback(room,'paused',0);
        state(room);
      }
    }
  });
  const logs=path.join(data,'logs');
  mkdirSync(logs,{recursive:true,mode:0o700});
  let logWarning=false;
  function log(event,details={}) {
    const at=new Date().toISOString();
    try {
      appendFileSync(path.join(logs,at.slice(0,10)+'.jsonl'),
        JSON.stringify({...details,...(details.at?{playbackAt:details.at}:{}),at,event})+'\n',{mode:0o600});
      logWarning=false;
    }catch {
      if(!logWarning)console.warn('Не удалось записать журнал Together');
      logWarning=true;
    }
  }
  log('server_started',{sharing});
  function persistRooms() {
    const now=Date.now();
    const saved=[...rooms.values()].map(room=>({
      id:room.id,host:room.host,removed:room.removed,
      queue:room.queue?.filter(v=>!v.pending).map(({assetId,name})=>({assetId,name})),
      video:room.video&&{anime:room.video.anime,libria:room.video.libria,assetId:room.video.assetId,liveId:room.video.assetId?undefined:room.video.liveId,version:room.video.version,name:room.video.name},
      playback:{...room.playback,position:roomPosition(room,now),at:now},
      messages:room.messages,touched:room.touched,
      members:[...room.members.values()].map(({id,token,name,avatar,pony})=>({id,token,name,avatar,pony}))
    }));
    try {
      const file=path.join(data,'rooms.json');
      writeFileSync(file+'.tmp',JSON.stringify({rooms:saved}),{mode:0o600});
      renameSync(file+'.tmp',file);
    }catch(error){log('rooms_save_error',{code:error.code});console.warn('Не удалось сохранить комнаты');}
  }

  function broadcast(room,type,value) {
    for(const member of room.members.values())send(member,type,value);
    if(type==='state'||type==='playback')persistRooms();
  }
  function state(room) {
    youtube.check(room);
    scheduleStreams();
    log('room_state',{room:room.id,host:room.host,version:room.video?.version,
      members:roster(room).map(({id,online})=>({id,online})),playback:room.playback});
    broadcast(room,'state',snapshot(room));
  }
  function playbackChanged(room,cause='group') {
    if(cause!=='ended')watchlist.record(room);
    log('playback',{room:room.id,version:room.video.version,cause,...room.playback});
    broadcast(room,'playback',{...room.playback,version:room.video.version});
  }
  function advance(room) {
    if(room.video&&updateGroupPlayback(room))playbackChanged(room);
  }
  function leave(room,member,expired=false) {
    if(room.host===member.id&&room.playback.phase==='playing')watchlist.record(room);
    if(!room.members.delete(member.id))return;
    log('member_left',{room:room.id,member:member.id,reason:expired?'reconnect_timeout':member.present?'left':'join_timeout'});
    clearTimeout(member.timer);clearTimeout(member.waitTimer);
    member.stream?.end();member.stream=null;
    room.touched=Date.now();
    if(room.host===member.id) {
      room.host=[...room.members.values()].find(m=>m.stream)?.id||room.members.keys().next().value||null;
      setPlayback(room,'paused',roomPosition(room));
    } else if(expired&&member.present&&room.playback.phase==='buffering') {
      setPlayback(room,'paused',room.playback.position);
    } else if(room.video)updateGroupPlayback(room);
    state(room);
  }
  function sessionData(room,{id,token,name,avatar,pony}){
    return {room:room.id,id,token,name,avatar,pony};
  }
  function profile(room,input,previous){
    if(!input||typeof input!=='object'||Array.isArray(input)||input.name!=null&&typeof input.name!=='string')
      throw new Fault(400,'Проверь имя');
    if(previous&&input.avatar!==undefined&&!ponies.has(input.avatar))
      throw new Fault(400,'Выбери аватарку из списка.');
    const profile=identity(room.members,input,previous);
    // A join may fall back to another pony. An explicit edit must match the preview.
    if(previous&&input.avatar&&profile.avatar!==input.avatar)
      throw new Fault(409,'Эта аватарка уже занята. Выбери другую.');
    if(!profile.pony&&[...room.members.values()].some(other=>other!==previous&&other.pony&&
        other.name.toLowerCase()===profile.name.toLowerCase())){
      throw new Fault(409,'Это имя уже у пони в комнате. Выбери другое имя.');
    }
    return profile;
  }
  function join(room,input) {
    if(room.members.size>=8){
      const inactive=[...room.members.values()].find(m=>m.id!==room.host&&!m.stream&&!m.present&&m.disconnectedAt);
      if(inactive)leave(room,inactive,true);
      else throw new Fault(409,'В комнате уже 8 участников');
    }
    const member={id:id(9),token:id(),...profile(room,input),stream:null};
    room.members.set(member.id,member);room.touched=Date.now();
    log('member_joined',{room:room.id,member:member.id});
    member.timer=setTimeout(()=>leave(room,member),20000);
    return member;
  }
  // Expired identities may rejoin automatically. Removed ones need a new explicit invitation visit.
  function checkRemoval(room,token){
    if(typeof token==='string'&&room.removed?.includes(createHash('sha256').update(token).digest('hex')))
      throw new Fault(410,'Ведущий удалил тебя из комнаты.');
  }
  function retirePresence(room,member){
    if(member.stream||!member.present||!room.members.has(member.id))return;
    member.present=false;
    log('member_wait_ended',{room:room.id,member:member.id});
    advance(room);state(room);
  }
  function authorize(req,url) {
    const room=rooms.get(url.pathname.split('/')[3]);if(!room)throw new Fault(404,'Комната не найдена. Создай новую.');
    const token=req.headers.authorization?.replace(/^Bearer /,'')||url.searchParams.get('token');
    checkRemoval(room,token);
    const member=[...room.members.values()].find(m=>m.token===token);
    if(!member)throw new Fault(401,'Войди в комнату заново');
    room.touched=Date.now();
    req.togetherMember=member.id;
    return {room,member};
  }
  function ensureStreams(video,quality=null) {
    if(video.pending||video.liveId||video.anime||video.libria)return;
    prepareStreams(video,media=>{
      for(const room of rooms.values()) {
        if(room.video?.path===video.path)broadcast(room,'media',{...media,version:room.video.version});
      }
    },quality,()=>{
      let priority=0;
      for(const room of rooms.values()){
        if(!room.members.size)continue;
        if(room.video?.path===video.path){
          if([...room.members.values()].some(member=>member.stream))return 3;
          priority=2;
        }else if(room.queue?.[0]?.path===video.path)priority=Math.max(priority,1);
      }
      return priority;
    });
  }
  function queueChanged(room,play=false){
    if(play&&room.queue?.length&&!room.uploading)return nextVideo(room);
    if(room.queue?.length)ensureStreams(room.queue[0]);
    state(room);
  }
  function nextVideo(room) {
    const next=room.queue?.[0];
    if(!next)throw new Fault(409,'В очереди нет видео');
    if(next.pending){
      setPlayback(room,'paused',roomPosition(room));
      room.pendingNext={job:next.pending,sequence:room.playback.sequence};
      state(room);
      return;
    }
    room.queue.shift();
    selectVideo(room,next,0,true);
  }
  // The ended command and a periodic watch can arrive in either order.
  // Advancing changes the video version, pausing changes its sequence.
  function finishVideo(room,member,{version,sequence,position,quality}) {
    const {video,playback}=room;
    if(room.host!==member.id||video.growing||video.version!==version||
       playback.phase!=='playing'||playback.sequence!==sequence)return false;
    const variant=quality||member.watch?.quality;
    if(describeVideo(video).variants.some(v=>v.id===variant&&v.partial))return false;
    watchlist.record(room,{ended:true});
    if(room.queue?.length)nextVideo(room);
    else {
      setPlayback(room,'paused',position);
      playbackChanged(room,'ended');
    }
    return true;
  }
  function selectVideo(room,video,position=0,autoplay=false) {
    if(storage.busy(video.assetId))throw new Fault(409,'Файл сейчас изменяется');
    if(room.video?.liveId)live.stop(room.video.liveId);
    if(room.playback.phase==='playing')watchlist.record(room);
    delete room.pendingNext;
    room.video={...video,version:id(9)};
    setPlayback(room,autoplay?'buffering':'paused',position,Date.now(),video.anime?1:room.playback.rate);
    watchlist.record(room);
    state(room);
    ensureStreams(room.video);
    if(room.queue?.length)ensureStreams(room.queue[0]);
  }

  try {
    const saved=JSON.parse(readFileSync(path.join(data,'rooms.json'),'utf8'));
    for(const item of saved.rooms||[]) {
      if(!/^[\w-]+$/.test(item.id))continue;
      const file=item.video?.libria?restoreLibria(item.video):item.video?.anime?restoreEpisode(item.video):item.video?.liveId?await live.restore(item.video.liveId):item.video&&library.restore(item.video);
      if(Date.now()-item.touched>86400000)continue;
      const video=file?{...file,version:item.video.version}:null;
      const room={...item,video,members:new Map(),uploading:false,
        queue:(item.queue||[]).map(v=>library.restore(v)).filter(Boolean)};
      // Resume at the last saved position. Time spent offline does not advance the film.
      setPlayback(room,'paused',video?item.playback?.position||0:0,Date.now(),video?.anime?1:room.playback?.rate);
      for(const old of item.members||[]) {
        const member={...old,...identity(room.members,old),stream:null,disconnectedAt:Date.now()-RECONNECT_WAIT_MS};
        member.timer=setTimeout(()=>{if(!member.stream)leave(room,member,true);},RECONNECT_GRACE_MS);
        room.members.set(member.id,member);
      }
      rooms.set(room.id,room);
    }
  } catch(error) {
    if(error.code!=='ENOENT')console.warn('Не удалось восстановить комнаты');
  }
  // A saved YouTube video expires even if a paused room or its queue still references it.
  function expireYoutube(now=Date.now()){
    const expired=library.expired(now);
    if(!expired.length)return;
    const ids=new Set(expired.map(video=>video.assetId));
    for(const room of rooms.values()){
      const count=room.queue?.length;
      if(count)room.queue=room.queue.filter(v=>!ids.has(v.assetId));
      if(ids.has(room.video?.assetId)){
        if(room.video.liveId)live.stop(room.video.liveId);
        const playing=room.playback.phase!=='paused';
        room.video=null;
        setPlayback(room,'paused',0);
        broadcast(room,'youtubeExpired',null);
        queueChanged(room,playing);
      }else if(count!==room.queue?.length)queueChanged(room);
    }
    return Promise.all(expired.map(video=>storage.expire(video).catch(error=>log('youtube_expiry_failed',{code:error.code}))));
  }
  await expireYoutube();

  server.on('request',async (req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    const started=performance.now();
    let route,failure;
    function record(event) {
      log(event,{method:req.method,route,member:req.togetherMember,
        status:res.headersSent?res.statusCode:null,ms:Math.round(performance.now()-started),
        declaredBytes:res.getHeader('Content-Length'),failure});
    }
    res.once('finish',()=>record('http'));
    res.once('close',()=>{if(!res.writableFinished)record('http_interrupted');});
    try {
      res.setHeader('X-Together','1');
      const url = new URL(req.url,'http://localhost');
      route=url.pathname;
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}` && req.headers.origin !== `https://${req.headers.host}` && req.headers.origin !== publicOrigin()) throw new Fault(403,'Чужой источник запроса');
      if(req.method==='GET'&&url.pathname==='/api/time')return json(res,200,{now:Date.now()});
      if(req.method==='GET'&&url.pathname==='/api/address')return json(res,200,{url:publicOrigin(),sharing,notice:shareNotice()});
      if (req.method === 'GET' && url.pathname === '/api/config') return json(res,200,{...await getIceConfig(data),maxBytes,maxMembers:8,localSourceOwner:libraryViewer(req).local,youtube:youtube.allowed(libraryViewer(req))});
      if (req.method === 'POST' && url.pathname === '/api/rooms') {
        if (rooms.size >= 100) throw new Fault(503,'Слишком много комнат');
        const input = await body(req);
        const room = {id:id(12),members:new Map(),host:null,video:null,messages:[],touched:Date.now(),uploading:false};
        const member = join(room,input); room.host = member.id;setPlayback(room,'paused',0);rooms.set(room.id,room);persistRooms();
        return json(res,201,sessionData(room,member));
      }
      const mediaMatch=url.pathname.match(/^\/api\/rooms\/([\w-]+)\/(preview|captions|cover)$/);
      if(mediaMatch&&req.method==='GET'){
        const {room,member}=authorize(req,url);
        let video=room.video;
        const action=mediaMatch[2];
        if(action==='cover'){
          requireHost(room,member);
          video=library.select(url.searchParams.get('id'),libraryViewer(req));
        }else if(video?.version!==url.searchParams.get('v'))video=null;
        if(!video?.assetId)throw new Fault(404,'Нет файла');
        const text=action==='captions';
        const bytes=text?await getCaptions(video,Number(url.searchParams.get('index'))):
          await readFile(path.join(video.path+'.hls','preview.jpg')).catch(()=>null);
        if(!bytes)throw new Fault(404,'Ещё не готово');
        res.writeHead(200,{'Content-Type':text?'text/vtt; charset=utf-8':'image/jpeg','Cache-Control':mediaCache(video)});
        return res.end(bytes);
      }
      const masterMatch=url.pathname.match(/^\/api\/rooms\/([\w-]+)\/hls\/([\w-]+)\/master\.m3u8$/);
      if(masterMatch&&(req.method==='GET'||req.method==='HEAD')){
        const {room}=authorize(req,url);const video=room.video;if(!video||video.version!==masterMatch[2])throw new Fault(404,'Видео изменилось');
        ensureStreams(video);
        const candidates=describeVideo(video).variants.filter(v=>!v.audio&&(!video.libria?.auto||video.libria.auto.includes(v.id)));
        const position=roomPosition(room);
        const ready=candidates.filter(v=>v.ready||v.partial&&v.through>position+1);
        const optimized=ready.filter(v=>v.id!=='source'&&v.height<=720);
        const variants=(optimized.length?optimized:ready).sort((a,b)=>a.height-b.height);
        if(!variants.length)throw new Fault(409,'Поток ещё готовится');
        const token=req.headers.authorization?.replace(/^Bearer /,'')||url.searchParams.get('token');
        const master='#EXTM3U\n'+variants.map(v=>'#EXT-X-STREAM-INF:BANDWIDTH='+Math.round(v.bandwidth||1100000)+'\n'+v.id+'/index.m3u8?token='+encodeURIComponent(token)).join('\n')+'\n';
        res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl','Content-Length':Buffer.byteLength(master),'Cache-Control':'private, no-store'});return res.end(req.method==='HEAD'?undefined:master);
      }
      const hlsMatch=url.pathname.match(/^\/api\/rooms\/([\w-]+)\/hls\/([\w-]+)\/(source|\d+(?:-a\d+)?)\/(index\.m3u8|init\.mp4|part-\d{6,}\.(?:m4s|ts))$/);
      if(hlsMatch&&(req.method==='GET'||req.method==='HEAD')) {
        const {room}=authorize(req,url);const video=room.video;
        if(!video||video.anime||video.version!==hlsMatch[2])throw new Fault(404,'Видео изменилось');
        ensureStreams(video);
        if(video.libria){
          const token=req.headers.authorization?.replace(/^Bearer /,'')||url.searchParams.get('token');
          const asset=await libria.asset(video.libria,hlsMatch[3],hlsMatch[4],token);
          if(video!==room.video)throw new Fault(404,'Серия изменилась');
          const bytes=asset.bytes||Buffer.from(asset.playlist);
          res.writeHead(200,{'Content-Type':asset.bytes?'video/mp2t':'application/vnd.apple.mpegurl',
            'Content-Length':bytes.length,'Cache-Control':asset.bytes?'private, max-age=3600':'private, no-store'});
          return res.end(req.method==='HEAD'?undefined:bytes);
        }
        const asset=await (video.liveId?live.asset(video.cut||video,hlsMatch[3],hlsMatch[4]):streamAsset(video,hlsMatch[3],hlsMatch[4]));if(!asset)throw new Fault(404,'Качество ещё готовится');
        if(asset.playlist) {
          const token=req.headers.authorization?.replace(/^Bearer /,'')||url.searchParams.get('token');
          const playlist=authenticatedPlaylist(await readFile(asset.path,'utf8'),token);
          res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl','Cache-Control':'private, no-store'});return res.end(req.method==='HEAD'?undefined:playlist);
        }
        res.writeHead(200,{'Content-Type':hlsMatch[4].endsWith('.m4s')?'video/iso.segment':'video/mp4','Content-Length':asset.size,'Cache-Control':mediaCache(video)});
        if(req.method==='HEAD')return res.end();const stream=createReadStream(asset.path);res.on('close',()=>stream.destroy());stream.on('error',error=>{failure=error.code||'read_error';res.destroy();});stream.pipe(res);return;
      }
      const match = url.pathname.match(/^\/api\/rooms\/([\w-]+)\/(\w+)$/);
      if (match) {
        const action = match[2];
        if (req.method === 'POST' && action === 'join') {
          const room = rooms.get(match[1]); if (!room) throw new Fault(404,'Комната не найдена. Создай новую.');
          const input = await body(req);
          if(input?.token){
            checkRemoval(room,input.token);
            const member=[...room.members.values()].find(member=>member.token===input.token);
            if(!member)throw new Fault(401,'Сессия истекла');
            if(input.resumeOnly&&member.stream)throw new Fault(409,'Сессия уже открыта');
            clearTimeout(member.timer);member.timer=setTimeout(()=>{if(!member.stream)leave(room,member,true);},RECONNECT_GRACE_MS);
            log('member_resumed',{room:room.id,member:member.id});
            room.touched=Date.now();persistRooms();return json(res,200,sessionData(room,member));
          }
          const member = join(room,input); if (!room.host) room.host=member.id; state(room);
          return json(res,200,sessionData(room,member));
        }
        const {room,member} = authorize(req,url);
        if(req.method==='POST'&&action==='profile'){
          const input=await body(req);
          if(room.members.get(member.id)!==member)throw new Fault(401,'Войди в комнату заново');
          const next=profile(room,input,member);
          Object.assign(member,next);
          state(room);
          return json(res,200,next);
        }
        if(req.method==='GET'&&action==='events') {
          clearTimeout(member.timer);
          const previous=member.stream;
          const firstConnection=!previous&&!member.present&&!member.disconnectedAt;
          const returningFromPip=isPipGuest(room,member);
          member.stream=res;
          member.local=libraryViewer(req).local;
          member.lastSeen=Date.now();
          member.page=(url.searchParams.get('page')||'').slice(0,40);
          clearTimeout(member.waitTimer);
          member.departing=false;
          member.disconnectedAt=null;
          member.present=true;
          member.lastReason=null;
          log('events_connected',{room:room.id,member:member.id,replaced:!!previous});
          member.watch=null;
          if(previous){
            previous.write('event: replaced\ndata: {}\n\n');
            previous.end();
          }
          res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache, no-transform','Connection':'keep-alive','X-Accel-Buffering':'no'});
          res.write(': connected\n\n');
          member.joiningPlayback=null;
          if(!previous&&room.playback.phase==='playing'){
            if((firstConnection||returningFromPip)&&room.host!==member.id&&!room.video?.anime){
              // A new viewer or a returning mini-player can catch up locally.
              member.joiningPlayback={sequence:room.playback.sequence,until:Date.now()+10000};
            }else setPlayback(room,'buffering',roomPosition(room));
          }
          state(room);
          const heartbeat=setInterval(()=>{
            // A half-open TCP connection can outlive a tab by minutes.
            if(member.stream!==res)return;
            if(Date.now()-member.lastSeen>30000){
              log('events_timeout',{room:room.id,member:member.id});
              res.destroy();
            }else send(member,'heartbeat',null);
          },4000);
          res.on('close',()=>{
            clearInterval(heartbeat);
            if(member.stream!==res||!rooms.has(room.id)||!room.members.has(member.id))return;
            if(room.host===member.id&&room.playback.phase==='playing')watchlist.record(room);
            member.stream=null;
            member.local=false;
            member.disconnectedAt=Date.now();
            member.waitTimer=setTimeout(()=>retirePresence(room,member),member.departing?1200:RECONNECT_WAIT_MS);
            log('events_disconnected',{room:room.id,member:member.id,lastWatchMs:member.watch?Date.now()-member.watch.at:null});
            member.timer=setTimeout(()=>{if(!member.stream)leave(room,member,true);},RECONNECT_GRACE_MS);
            if(room.video)updateGroupPlayback(room);
            state(room);
          });
          return;
        }
        if(req.method==='POST'&&action==='depart'){
          const {page}=await body(req);
          // A late beacon from a previous tab must not disconnect its replacement.
          if(page&&page===member.page&&member.present){
            log('page_departed',{room:room.id,member:member.id});
            member.departing=true;
            if(member.stream)member.stream.end();
            else{
              clearTimeout(member.waitTimer);
              member.waitTimer=setTimeout(()=>retirePresence(room,member),1200);
            }
          }
          return json(res,200,{ok:true});
        }
        if(req.method==='POST'&&action==='clientevent') {
          const {reason}=await body(req);
          if(typeof reason==='string'&&/^(manual|events_closed|heartbeat_timeout|watch_(network|[0-9]{3}))$/.test(reason)) {
            log('client_reconnected',{room:room.id,member:member.id,reason});
          }
          return json(res,200,{ok:true});
        }
        if(req.method==='HEAD'&&action==='session'){
          member.lastSeen=Date.now();
          res.writeHead(204,{'Cache-Control':'no-store'});res.end();return;}
        if(req.method==='GET'&&action==='upnext'){
          const video=room.queue?.[0];
          if(!video||video.pending||mediaKey(video)!==url.searchParams.get('key'))throw new Fault(404,'Очередь изменилась');
          ensureStreams(video);
          const track=describeStreams(video).variants.find(v=>!v.audio&&v.ready&&v.id!=='source');
          const file=url.searchParams.get('file');
          if(!file)return json(res,200,{quality:track?.id||null});
          if(!track||url.searchParams.get('quality')!==track.id||!/^(init\.mp4|part-00000[0-1]\.m4s)$/.test(file))throw new Fault(404,'Фрагмент недоступен');
          const asset=await streamAsset(video,track.id,file);
          if(!asset||asset.size>8*1024**2)throw new Fault(404,'Фрагмент недоступен');
          const bytes=await readFile(asset.path);
          res.writeHead(200,{'Content-Type':'application/octet-stream','Cache-Control':'private,no-store'});
          return res.end(bytes);
        }
        if(req.method==='GET'&&action==='media') {
          const video=room.video;
          if(!video)throw new Fault(404,'Видео не выбрано');
          const requested=url.searchParams.get('quality');
          if(requested&&!/^\d{1,4}(?:-a\d{1,2})?$/.test(requested))throw new Fault(400,'Некорректное качество');
          ensureStreams(video,requested);
          return json(res,200,{...describeVideo(video),version:video.version});
        }
        if(req.method==='POST'&&action==='youtube'){
          const input=await body(req);
          requireHost(room,member);
          const result=await youtube.request(room,member,libraryViewer(req),input);
          return json(res,result.job?202:200,result);
        }
        if(req.method==='POST'&&action==='watchlist'){
          const input=await body(req);
          if(libraryViewer(req).local){
            if(input?.action==='list'&&room.playback.phase==='playing')watchlist.record(room);
            return json(res,200,watchlist.request(input));
          }
          const owner=room.members.get(room.host);
          if(!member.stream||!owner?.local||!owner.stream)throw new Fault(403,'Список доступен на компьютере ведущего.');
          const result=watchlist.request(input,member);
          send(owner,'suggestion',{});
          return json(res,200,result);
        }
        if(req.method==='POST'&&action==='anime'){
          const input=await body(req);
          requireHost(room,member);
          const source=input.source==='libria'?libria:yani;
          if(input.action==='search')return json(res,200,{shows:await source.search(input.query)});
          if(input.action==='episodes'){
            const data=await source.episodes(input.id);
            if(input.withProgress&&libraryViewer(req).local){
              const key=source===libria?'libria':'aksor';
              const positions=Object.fromEntries(data.episodes.map(e=>[e.videoId,watchlist.position(key,input.id,e.videoId)]));
              return json(res,200,{...data,positions});
            }
            return json(res,200,data);
          }
          if(input.action!=='select')throw new Fault(400,'Неизвестная команда');
          if(room.uploading||input.version!==(room.video?.version??null))throw new Fault(409,'Видео уже меняется. Выбери серию ещё раз.');
          const video=await source.select(input.id,input.videoId);
          if(res.destroyed)return;
          log('anime_prepared',{room:room.id,source:video.libria?'host':'aksor',elapsed:Math.round(performance.now()-started)});
          requireHost(room,member);
          if(room.uploading||input.version!==(room.video?.version??null))throw new Fault(409,'Видео уже меняется. Выбери серию ещё раз.');
          const saved=input.resume===true&&libraryViewer(req).local?
            watchlist.position(video.libria?'libria':'aksor',input.id,input.videoId):0;
          const position=video.duration&&saved>=video.duration-.1?0:saved;
          selectVideo(room,video,position,true);
          return json(res,200,{ok:true,position});
        }
        if(req.method==='GET'&&action==='library') {
          requireHost(room,member);
          const result=await storage.list(libraryViewer(req));
          for(const item of result.videos)item.key=mediaKey({assetId:item.id});
          return json(res,200,result);
        }
        if(req.method==='POST'&&action==='storage'){
          const input=await body(req);
          requireHost(room,member);
          if(!libraryViewer(req).local)throw new Fault(403,'Только на компьютере сервера');
          if(input.action==='limit'){
            if(!await storage.configure(input.gb))throw new Fault(400,'Выбери лимит от 0 до 1000 ГБ');
          }else{
            if(!['clear','delete'].includes(input.action))throw new Fault(400,'Неизвестное действие');
            if(!await storage.prune(input.id,input.action==='delete'))throw new Fault(409,'Файл занят или находится в очереди');
          }
          return json(res,200,{ok:true});
        }
        if(req.method==='POST'&&action==='queue'){
          const input=await body(req);
          requireHost(room,member);
          room.queue??=[];
          if(input.action==='next'){
            if(room.uploading||(input.version??null)!==(room.video?.version??null))throw new Fault(409,'Видео изменилось');
            nextVideo(room);
          }else{
            if(input.action==='add'){
              const video=library.select(input.id,libraryViewer(req));
              if(!video||storage.busy(input.id))throw new Fault(404,'Нет видео');
              if(room.queue.length>=30)throw new Fault(409,'Очередь заполнена');
              room.queue.push(video);
            }else if(input.action==='remove'&&Number.isInteger(input.index)&&room.queue[input.index]&&
              mediaKey(room.queue[input.index])===input.key)room.queue.splice(input.index,1);
            else throw new Fault(409,'Очередь изменилась');
            queueChanged(room);
          }
          return json(res,200,{ok:true});
        }
        if(req.method==='POST'&&action==='select') {
          const input=await body(req);
          requireHost(room,member);
          if(room.uploading)throw new Fault(409,'Идёт загрузка видео');
          const video=library.select(input.id,libraryViewer(req));
          if(!video)throw new Fault(404,'Видео не найдено в библиотеке');
          const pos=input.position;
          selectVideo(room,video,Number.isFinite(pos)&&pos>=0&&pos<=604800?pos:0);
          return json(res,200,{ok:true});
        }
        if(req.method==='POST'&&action==='watch') {
          const {version,sequence,position,duration,bufferAhead,waiting,blocked,paused,
            switching,seeking,failed,mbps,quality,ended,checkedSeconds,precise,readyState,nudged,unlocking,gestureRequired,pictureInPicture}=await body(req);
          member.lastSeen=Date.now();
          if(!member.stream||!room.video)return json(res,200,{ok:true,reconnect:!member.stream});
          if(version!==room.video.version||sequence!==room.playback.sequence) {
            return json(res,200,{ok:true,playback:{...room.playback,version:room.video.version}});
          }
          if([position,duration,bufferAhead].some(value=>!Number.isFinite(value)||value<0)||[waiting,blocked,paused].some(value=>typeof value!=='boolean'))throw new Fault(400,'Некорректное состояние плеера');
          const now=Date.now();
          const permissionPending=member.watch?.gestureRequired;
          const wasInPip=isPipGuest(room,member);
          member.watch={version,sequence,position,duration,bufferAhead,waiting,blocked,paused,at:now,
            switching:switching===true,seeking:seeking===true,failed:failed===true,
            readyState:Number.isInteger(readyState)&&readyState>=0&&readyState<=4?readyState:undefined,
            nudged:nudged===true,unlocking:unlocking===true,
            pictureInPicture:pictureInPicture===true&&!room.video.anime,
            gestureRequired:gestureRequired===true&&blocked&&paused&&!failed&&!room.video.anime,
            mbps:Number.isFinite(mbps)?Math.max(0,Math.min(10000,mbps)):null,
            quality:typeof quality==='string'&&/^[a-z0-9:-]{1,20}$/.test(quality)?quality:null};
          if(room.video.anime){
            member.watch.precise=precise===true;
            if(!member.watch.precise){
              member.watch.checkedSeconds=Number.isFinite(checkedSeconds)?Math.max(0,Math.min(7,checkedSeconds)):0;
              if(room.playback.rate!==1&&!switching){
                setPlayback(room,room.playback.phase==='paused'?'paused':'buffering',roomPosition(room),now,1);
                playbackChanged(room,'iframe-rate');
                return json(res,200,{ok:true,playback:{...room.playback,version}});
              }
            }
          }
          if(member.id===room.host&&!room.video.growing&&duration>0&&!waiting&&!blocked&&!switching&&!seeking&&!failed){
            if(room.video.duration!==duration){
              const catalog=describeVideo(room.video);
              const partial=catalog.variants.some(v=>v.id===quality&&v.partial);
              room.video.duration=partial?catalog.duration:duration;
            }
            if(ended===true&&paused&&Math.abs(position-duration)<=0.4&&finishVideo(room,member,member.watch)){
              return json(res,200,{ok:true,playback:{...room.playback,version:room.video.version}});
            }
          }
          if(!paused&&!waiting&&!blocked&&!switching&&!seeking){
            member.joiningPlayback=null;
          }else if(room.playback.phase==='playing'&&
              (permissionPending&&!member.watch.gestureRequired||wasInPip&&!member.watch.pictureInPicture)){
            // Allow time to fetch the current frame after permission or a return from PiP.
            member.joiningPlayback={sequence,until:now+10000};
          }
          if(member.id===room.host&&member.local&&!waiting&&!blocked&&!paused)watchlist.record(room,{periodic:true});
          const reason=readiness(room.playback,member.watch,now,room.video.growing);
          const waitKey=[sequence,reason,member.watch.readyState,member.watch.nudged,member.watch.unlocking].join('/');
          if(room.playback.phase==='buffering'&&member.lastReason!==waitKey) {
            log('player_wait',{room:room.id,member:member.id,reason,sequence,position,bufferAhead,waiting,paused,
              readyState:member.watch.readyState,nudged:member.watch.nudged,unlocking:member.watch.unlocking,
              quality:member.watch.quality,mbps:member.watch.mbps,checkedSeconds:member.watch.checkedSeconds,precise:member.watch.precise});
            member.lastReason=waitKey;
          }
          broadcast(room,'watch',{id:member.id,...member.watch,reason,ready:reason==='ready'});
          advance(room);
          return json(res,200,{ok:true});
        }
        if(req.method==='POST'&&action==='claimhost'){
          const old=room.members.get(room.host);
          if(!member.stream||!old?.disconnectedAt||old.stream||old.present&&Date.now()-old.disconnectedAt<RECONNECT_WAIT_MS)throw new Fault(409,'Ведущий вернулся или ещё подключается');
          room.host=member.id;
          setPlayback(room,'paused',roomPosition(room));
          state(room);
          return json(res,200,{ok:true});
        }
        if(req.method==='POST'&&action==='kick'){
          const {id}=await body(req);
          requireHost(room,member);
          const target=room.members.get(id);
          if(!target||target===member)throw new Fault(409,'Выбери другого участника');
          room.removed=[...(room.removed||[]).slice(-99),createHash('sha256').update(target.token).digest('hex')];
          log('member_removed',{room:room.id,member:id,by:member.id});
          send(target,'kicked',{});
          leave(room,target);
          return json(res,200,{ok:true});
        }
        if(req.method==='POST'&&action==='skip') {
          const {id}=await body(req);
          requireHost(room,member);
          const absent=room.members.get(id);
          if(!absent||absent.stream||absent===member)throw new Fault(409,'Статус участника изменился');
          clearTimeout(absent.waitTimer);
          absent.present=false;
          advance(room);state(room);
          return json(res,200,{ok:true});
        }
        if (req.method === 'POST' && action === 'leave') { leave(room,member); return json(res,200,{ok:true}); }
        if (req.method === 'POST' && action === 'signal') {
          const input = await body(req); const target = room.members.get(input.to);
          if(target&&input.signal&&typeof input.signal==='object'){
            if(input.signal.hello)input.signal.canShare=libraryViewer(req).local;
            send(target,'signal',{from:member.id,signal:input.signal});
          }
          return json(res,200,{ok:true});
        }
        if (req.method === 'POST' && action === 'chat') {
          const input = await body(req); const text = String(input.text||'').trim().slice(0,1000);
          if (!text) throw new Fault(400,'Пустое сообщение');
          if(Date.now()-(member.lastMessage||0)<500) throw new Fault(429,'Слишком много сообщений'); member.lastMessage=Date.now();
          const message = {id:id(8),from:member.id,name:member.name,text,at:Date.now()};
          room.messages.push(message); room.messages=room.messages.slice(-80); broadcast(room,'chat',message); return json(res,200,{ok:true});
        }
        if(req.method==='POST'&&action==='playback') {
          const input=await body(req);
          const guest=room.host!==member.id;
          if(guest&&(!member.stream||!['play','pause'].includes(input.action)||input.position!==undefined||input.rate!==undefined))
            throw new Fault(403,'Гости могут только запускать и останавливать просмотр');
          if(!room.video||(input.version!==room.video.version&&input.action!=='ended'))throw new Fault(409,'Видео уже изменилось');
          const sameRunPause=input.action==='pause'&&Number.isInteger(input.sequence)&&
            input.sequence>=room.intentStart&&input.sequence<=room.playback.sequence;
          if(guest&&((input.sequence!==room.playback.sequence&&!sameRunPause)||input.action==='pause'&&room.playback.phase==='paused'))
            return json(res,200,{...room.playback,version:room.video.version});
          const legacy=!input.action&&typeof input.paused==='boolean';
          const operation=legacy?(input.paused?'pause':'play'):input.action;
          const {phase}=room.playback;
          const current=roomPosition(room);
          if(legacy||['seek','ended'].includes(operation)||input.position!==undefined) {
            if(!Number.isFinite(input.position)||input.position<0||input.position>604800)throw new Fault(400,'Некорректная позиция');
          }
          if(operation==='ended'){
            finishVideo(room,member,input);
            return json(res,200,{...room.playback,version:room.video.version});
          }
          let switched=false;
          if(operation==='seek'||operation==='play'&&phase==='paused'&&input.position!==undefined){
            if(room.video.youtubeDuration)input.position=Math.min(input.position,Math.max(0,room.video.youtubeDuration-.5));
            switched=youtube.seek(room,input.position);
          }
          if(operation==='rate'){
            if(room.video.anime&&input.rate!==1&&[...room.members.values()].some(m=>m.stream&&
              (!m.watch?.precise||m.watch.version!==room.video.version)))throw new Fault(409,'Для смены скорости всем нужен модуль Together для Aksor');
            if(!RATES.includes(input.rate))throw new Fault(400,'Недоступная скорость');
            setPlayback(room,phase==='paused'?'paused':'buffering',current,Date.now(),input.rate);
          } else if(operation==='pause')setPlayback(room,'paused',legacy?input.position:current);
          else if(operation==='play'&&phase==='paused'){
            const ended=!room.video.growing&&room.video.duration&&current>=room.video.duration-.1;
            setPlayback(room,'buffering',input.position??(ended?0:current));
          }
          else if(operation==='seek')setPlayback(room,phase==='paused'?'paused':'buffering',input.position);
          else if(operation!=='play')throw new Fault(400,'Некорректная команда плеера');
          if(switched)state(room);
          playbackChanged(room,operation);
          return json(res,200,{...room.playback,version:room.video.version});
        }
        if(req.method==='POST'&&action==='host') {
          const input=await body(req);
          requireHost(room,member);
          if(!room.members.has(input.id)||room.members.get(input.id).disconnectedAt)throw new Fault(404,'Участник вышел');
          if(input.id===room.host)return json(res,200,{ok:true});
          if(room.playback.phase==='playing')watchlist.record(room);
          setPlayback(room,'paused',roomPosition(room));
          room.host=input.id;
          state(room);
          return json(res,200,{ok:true});
        }
        if(req.method==='POST'&&action==='upload') {
          requireHost(room,member);
          if(room.uploading)throw new Fault(409,'Уже загружается видео');
          const size=Number(req.headers['content-length']);
          if(!Number.isSafeInteger(size)||size<1||size>maxBytes)throw new Fault(413,`Размер файла должен быть до ${Math.round(maxBytes/1024**3)} ГБ`);
          let name;
          try{name=decodeURIComponent(req.headers['x-file-name']||'').slice(0,200);}catch{throw new Fault(400,'Некорректное имя файла');}
          const type=videoType(name);
          if(!type)throw new Fault(400,'Выбери видеофайл');
          const viewer=libraryViewer(req);
          room.uploading=true;
          try {
            const video=await library.save(req,{size,name,type,owner:viewer.key||'local',checkOwner:()=>requireHost(room,member)});
            requireHost(room,member);
            selectVideo(room,video);
            return json(res,200,{ok:true});
          } finally {room.uploading=false;}
        }
        if ((req.method === 'GET'||req.method === 'HEAD') && action === 'video') {
          if(room.video?.anime)throw new Fault(404,'Серия доступна только в плеере');
          if(room.video?.liveId||room.video?.libria)throw new Fault(409,'Этот источник доступен только через потоковый плеер');
          const video=room.video; if(!video||url.searchParams.get('v')!==video.version) throw new Fault(404,'Видео не найдено');
          const headers={'Content-Type':video.type,'Accept-Ranges':'bytes','Cache-Control':mediaCache(video)};
          let start=0,end=video.size-1,status=200;
          if(req.headers.range) {
            const range=req.headers.range.match(/^bytes=(\d*)-(\d*)$/);
            if(!range || (!range[1]&&!range[2])) {res.writeHead(416,{'Content-Range':`bytes */${video.size}`});return res.end();}
            if(!range[1]) start=Math.max(0,video.size-Number(range[2]));
            else {start=Number(range[1]);if(range[2]) end=Math.min(end,Number(range[2]));}
            if(start>end||start>=video.size) {res.writeHead(416,{'Content-Range':`bytes */${video.size}`});return res.end();}
            headers['Content-Range']=`bytes ${start}-${end}/${video.size}`; status=206;
          }
          headers['Content-Length']=end-start+1; res.writeHead(status,headers);
          if(req.method==='HEAD') return res.end();
          const stream=createReadStream(video.path,{start,end}); stream.on('error',error=>{failure=error.code||'read_error';res.destroy();}); res.on('close',()=>stream.destroy()); stream.pipe(res); return;
        }
        throw new Fault(404,'Не найдено');
      }
      if(req.method!=='GET'&&req.method!=='HEAD') throw new Fault(404,'Не найдено');
      const file=staticFiles.get(url.pathname);
      if(!file)throw new Fault(404,'Не найдено');
      const cache={'Cache-Control':url.pathname.startsWith('/avatars/')?'public, max-age=86400':'no-cache',Vary:'Accept-Encoding',ETag:file.etag};
      if(req.headers['if-none-match']===file.etag){res.writeHead(304,cache);res.end();return;}
      const gzip=!!file.gzip&&/(?:^|,\s*)gzip(?:\s*,|\s*$)/i.test(req.headers['accept-encoding']||'');
      const bytes=gzip?file.gzip:file.bytes;
      res.writeHead(200,{...cache,'Content-Type':file.mime,'Content-Length':bytes.length,...(gzip?{'Content-Encoding':'gzip'}:{}),
        'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://static.yani.tv https://anilibria.top https://i.ytimg.com; frame-src https://player.aksor.tv; media-src 'self' blob:; connect-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"});
      res.end(req.method==='HEAD'?undefined:bytes);
    } catch(error) { failure=error.status||error.code||error.name; if(!res.headersSent&&!res.destroyed) json(res,error.status||500,{error:error.status?error.message:'Не удалось выполнить запрос'});else if(!res.destroyed) res.end(); }
  });
  server.on('diagnostic',log);
  server.requestTimeout=0;
  const cleanup=setInterval(()=>{
    const now=Date.now();
    let changed=false;
    for(const [key,room] of rooms) {
      if(!room.members.size&&!room.uploading&&now-room.touched>3600000){if(room.video?.liveId)live.stop(room.video.liveId);rooms.delete(key);changed=true;}
    }
    if(changed)persistRooms();
    storage.trim().catch(error=>log('cache_trim_error',{code:error.code}));
  },60000);
  cleanup.unref();
  const playbackCheck=setInterval(()=>{expireYoutube();for(const room of rooms.values())advance(room);},1000);
  playbackCheck.unref();
  const checkpoint=setInterval(persistRooms,10000);
  checkpoint.unref();
  const sourceControl=await localSourceControl(data,{
    rooms:()=>[...rooms.values()].map(room=>({id:room.id,names:roster(room).map(member=>member.name),video:room.video?.name||null})),
    async start(input){
      const room=rooms.get(String(input.room));if(!room)throw new Error('Комната не найдена. Сначала создай комнату в браузере.');
      if(room.uploading)throw new Error('Подожди завершения текущей загрузки');
      if(room.video?.liveId)live.stop(room.video.liveId);
      const video=await live.start(String(input.file||''),(updated,media)=>{
        if(room.video?.liveId!==updated.liveId)return;
        room.video={...room.video,...updated};
        if(media.error)setPlayback(room,'paused',roomPosition(room));
        state(room);broadcast(room,'media',{...media,version:room.video.version});
        advance(room);
      });
      if(room.playback.phase==='playing')watchlist.record(room);
      room.video={...video,version:id(9)};setPlayback(room,'paused',0);state(room);
      return {id:video.liveId,name:video.name};
    },
    status:id=>live.describe({liveId:id}),finish:id=>live.finish(id),stop:id=>live.stop(id)
  });
  server.on('close',()=>{
    for(const room of rooms.values())if(room.playback.phase==='playing')watchlist.record(room);
    youtube.close();sourceControl.close();live.close().catch(()=>{});
    libria.close?.();
    log('server_stopped');
    persistRooms();clearInterval(checkpoint);clearInterval(cleanup);clearInterval(playbackCheck);
    for(const room of rooms.values())for(const member of room.members.values()) {
      clearTimeout(member.timer);clearTimeout(member.waitTimer);
      const stream=member.stream;
      member.stream=null;
      stream?.end();
    }
    rooms.clear();
    scheduleStreams();
  });
  return server;
}
if(process.argv[1]===fileURLToPath(import.meta.url)) {
  const server=await createApp(); const port=Number(process.env.PORT||3000);
  server.listen(port,process.env.HOST||'0.0.0.0',()=>console.log(`Together → http://localhost:${server.address().port}`));
}
