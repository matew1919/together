'use strict';
const $=id=>document.getElementById(id),movie=$('movie'),peers=new Map(),cards=new Map(),media=new MediaStream();
let session,room,config,events,version,upload,toastTimer,connected=false,joining=false;
let requestedRoom=new URLSearchParams(location.search).get('room');
const watchPositions=new Map();
let isScrubbing=false,mutedForAutoplay=false,viewChange;
const iphone=/iPhone|iPod/i.test(navigator.userAgent)||navigator.platform==='iPhone';
const nativeHls=iphone&&!!movie.canPlayType('application/vnd.apple.mpegurl');
const smallPlayer=matchMedia('(max-width: 700px), (pointer: coarse)');
let autoplayBlocked=false,unlocking=false,playAttempt=null,startTimer,clockOffset=0;
let playbackWrite=Promise.resolve(),pendingSeek,watchTimer,watchBusy=false,watchAgain=false;
let reconnectTimer,reconnectReason,lastRoomEvent,heldPlayback,frameRecovery=null,mediaRetry,mediaRetryCount=0,mediaSource;
let streamPlayer=null,streamCatalog=null,currentStream=null,playedVersion,qualityPreference='auto',streamWatchdog,sourceLoading=false,sourceFailed=false;
const unavailableVariants=new Set();
const screenCards=new Map();
let displayCapture=null,callView=false,focusedTile=null,callMuted=false;
let micTestUrl,micTestTrack;
let participantsOpen=false,expandedScreen=null,screenReturn=null;
let cameraWindow=null,cameraWindowGrid=null,cameraWindowOpening=false;
const cameraWindowCards=new Map();
let libraryBusy=false,fullscreenTimer,hlsLoading=false,hlsUnavailable=false;
const libraryKey=getLibraryKey();
const playbackIntent=()=>!!room&&room.playback.phase!=='paused';
const host=()=>!!session&&!!room&&room.host===session.id;
function toast(text){$('toast').textContent=text;$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,6500);}
const endpoint=action=>`/api/rooms/${encodeURIComponent(session.room)}/${action}`;
async function api(url,data,auth=true) {
  const current=auth?session:null;
  const timeout=data?.action==='search'&&url.endsWith('/youtube')||data?.action==='formats'||data?.action==='start'&&data?.quality?90000:data?.source==='libria'?(data.action==='select'?56000:19000):10000;
  const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...(current?{Authorization:'Bearer '+current.token,'X-Library-Key':libraryKey}:{})},body:JSON.stringify(data),signal:AbortSignal.timeout(timeout)});
  if(!response.ok) {
    if(response.status===401&&current&&session===current&&connected)reconnect('watch_401');
    const body=await response.json().catch(()=>null);
    const error=new Error(body?.error||'Ошибка сервера ('+response.status+')');
    error.status=response.status;
    error.together=response.headers.get('X-Together')==='1';
    throw error;
  }
  return response.json();
}
const command=(action,data)=>api(endpoint(action),data);
function time(seconds){seconds=Math.max(0,Math.floor(Number.isFinite(seconds)?seconds:0));return (seconds>=3600?Math.floor(seconds/3600)+':':'')+String(Math.floor(seconds/60)%60).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0');}
function updateTime(){
  const duration=streamCatalog?.duration||room?.video?.youtubeDuration||(Number.isFinite(movie.duration)?movie.duration:0);
  const playback=room?.playback;
  const showingTarget=playback&&(room.video?.anime||playback.phase!=='playing'||sourceLoading||movie.seeking||movie.readyState<2||movie.paused);
  const position=isScrubbing?Number($('seek').value):showingTarget
    ?Math.min(duration||Infinity,targetPosition()):(movie.currentTime||0)+(room?.video?.offset||0);
  $('time').replaceChildren(document.createTextNode(time(position)+' '));
  const span=document.createElement('span');span.textContent='/ '+time(duration);$('time').append(span);
  $('seek').max=duration||100;
  if(!isScrubbing)$('seek').value=position;
  const active=playbackIntent();
  $('play').textContent=active?'Ⅱ':'▶';$('play').setAttribute('aria-label',active?'Пауза':'Воспроизвести');
  $('played-track').style.width=(duration?Math.min(100,position/duration*100):0)+'%';
}

function destroyStreamPlayer() {
  clearTimeout(streamWatchdog);
  streamPlayer?.destroy();
  streamPlayer=null;
}
function mediaUrl(action) {
  return endpoint(action)+'?token='+encodeURIComponent(session.token);
}
function originalVideoUrl(){return mediaUrl('video')+'&v='+encodeURIComponent(version);}
function showQualities(catalog) {
  const select=$('quality'),chosen=qualityPreference;
  select.replaceChildren();
  if(!audioChoice)select.append(new Option('Авто','auto'));
  if(!room?.video?.live&&!audioChoice)select.append(new Option('Оригинал','original'));
  for(const variant of catalog?.variants||[]) {
    if(variant.id==='source'||(variant.audio||0)!==audioChoice)continue;
    const status=variant.ready?'':variant.partial?' · доступно начало':variant.failed?' · недоступно':variant.requested?' · готовится':' · по запросу';
    const option=new Option(variant.height+'p'+status,variant.id);
    option.disabled=variant.failed;
    select.append(option);
  }
  select.value=[...select.options].some(option=>option.value===chosen)?chosen:'auto';
}
function changeSource(target,url,hlsSource) {
  const position=Math.max(0,targetPosition()-(room.video.offset||0));
  stopDelivery();
  clearTimeout(mediaRetry);mediaRetry=null;
  if(mediaSource?.target!==target||mediaSource?.version!==version)mediaRetryCount=0;
  mediaSource={version,target,url,hlsSource};
  internalSeek=null;
  sourceLoading=true;
  sourceFailed=false;
  frameRecovery=null;
  playAttempt=null;
  movie.pause();
  destroyStreamPlayer();
  currentStream=target;
  movie.preload='auto';
  scheduleWatch();
  if(!hlsSource||nativeHls||typeof Hls==='undefined'||!Hls.isSupported()) {
    movie.src=url;
    movie.load();
    return;
  }
  const hls=new Hls({
    enableWorker:true,maxBufferLength:90,maxMaxBufferLength:240,maxBufferSize:96*1024*1024,
    fLoader:fragmentLoader(),liveSyncDurationCount:100000,lowLatencyMode:false,
    backBufferLength:60,startPosition:position,startLevel:0,
    capLevelToPlayerSize:target.startsWith('auto:'),abrEwmaDefaultEstimate:700000,
    abrBandWidthFactor:0.75,abrBandWidthUpFactor:0.55
  });
  streamPlayer=hls;
  let recoveries=0;
  const fallback=()=>{
    if(streamPlayer!==hls||!version)return;
    if(room?.video?.live){retryMedia();return;}
    toast('Не удалось открыть поток. Загружаю исходный файл.');
    qualityPreference='original';audioChoice=0;
    $('soundtrack').value='0';
    showQualities(streamCatalog);
    changeSource('original',originalVideoUrl(),false);
  };
  hls.on(Hls.Events.ERROR,(_,data)=>{
    if(streamPlayer!==hls)return;
    // HLS.js can treat a missing segment as nonfatal and wait forever at the gap.
    if(data.details===Hls.ErrorDetails.FRAG_LOAD_ERROR&&[404,410].includes(data.response?.code)){
      const missing=data.frag?.url?.split('/').at(-2)||actualQuality();
      queueMicrotask(()=>{
        if(streamPlayer!==hls||!version)return;
        if(room.video.live){retryMedia();return;}
        unavailableVariants.add(missing);
        const next=streamCatalog?.variants.filter(v=>v.id!=='source'&&!unavailableVariants.has(v.id)&&
          (v.audio||0)===audioChoice&&!v.failed&&(v.ready||v.partial&&v.through>targetPosition()+5))
          .sort((a,b)=>a.height-b.height)[0];
        if(!next){fallback();return;}
        qualityPreference=next.id;
        showQualities(streamCatalog);
        toast('Фрагмент недоступен. Переключаю на '+next.height+'p.');
        changeSource(next.id,mediaUrl('hls/'+encodeURIComponent(version)+'/'+next.id+'/index.m3u8'),true);
      });
      return;
    }
    if(!data.fatal)return;
    if(++recoveries>2){if(data.type===Hls.ErrorTypes.NETWORK_ERROR)retryMedia();else fallback();return;}
    if(data.type===Hls.ErrorTypes.NETWORK_ERROR) {
      if(!hls.levels.length)hls.loadSource(url);
      else hls.startLoad(Math.max(0,targetPosition()-(room.video.offset||0)));
    } else if(data.type===Hls.ErrorTypes.MEDIA_ERROR)hls.recoverMediaError();
    else fallback();
  });
  hls.on(Hls.Events.FRAG_BUFFERED,(_,data)=>{
    if(streamPlayer===hls&&typeof data.frag.sn==='number'){
      clearTimeout(streamWatchdog);
      scheduleWatch();
    }
  });
  hls.on(Hls.Events.MEDIA_ATTACHED,()=>hls.loadSource(url));
  hls.attachMedia(movie);
  streamWatchdog=setTimeout(()=>{if(movie.readyState<2)retryMedia();},20000);
}
function retryMedia() {
  if(mediaRetry||!mediaSource||mediaSource.version!==version)return;
  const source=mediaSource;
  sourceLoading=true;
  frameRecovery=null;
  movie.pause();
  scheduleWatch();
  mediaRetry=setTimeout(()=>{
    mediaRetry=null;
    if(mediaSource===source&&version===source.version)changeSource(source.target,source.url,source.hlsSource);
  },Math.min(8000,1000*2**mediaRetryCount++));
}
function loadHls() {
  if(hlsLoading)return;
  hlsLoading=true;
  const script=document.createElement('script');
  script.src='/hls.min.js';
  script.onload=()=>{hlsLoading=false;hlsUnavailable=false;useQuality(qualityPreference,true);};
  script.onerror=()=>{
    hlsLoading=false;hlsUnavailable=true;
    if(!room?.video?.live)useQuality(qualityPreference,true);
    setTimeout(()=>{if(version&&typeof Hls==='undefined'){hlsUnavailable=false;loadHls();}},5000);
  };
  document.head.append(script);
}
async function useQuality(choice,automatic=false) {
  if(room?.video?.anime)return;
  if(!session||!version)return;
  if(room?.video?.live&&choice==='original')choice='auto';
  const variantsForAudio=(streamCatalog?.variants||[]).filter(v=>choice==='auto'?!v.audio&&(!room.video.libria?.auto||room.video.libria.auto.includes(v.id)):v.id===choice);
  const ready=variantsForAudio.filter(v=>v.ready||v.partial&&v.through>targetPosition()+1);
  // Give the aligned renditions their first segments. A fast remux of a
  // high-bitrate original should not win the race on every guest.
  if(choice==='auto'&&!room.video.live&&!currentStream&&targetPosition()<1){
    const small=variantsForAudio.filter(v=>v.requested&&!v.failed&&v.id!=='source'&&v.height<=720);
    if(small.length&&!ready.includes(small[0]))return;
    if(small.some(v=>!ready.includes(v))&&!small[0].ready&&small[0].through<16)return;
  }
  const optimized=ready.filter(variant=>variant.id!=='source'&&variant.height<=720);
  const variants=choice==='original'?[]:choice==='auto'?(optimized.length?optimized:ready):ready.filter(variant=>variant.id===choice);
  if(!variants.length&&choice!=='original'&&choice!=='auto') {
    if(!automatic) {
      try{
        await loadCatalog(choice);
        if(qualityPreference===choice)toast(choice.includes('-a')?'Готовим выбранную звуковую дорожку.':'Готовим '+choice+'p. Пока оставляю текущее качество.');
      }
      catch{toast('Не удалось запустить подготовку качества');}
    }
    return;
  }
  if(!nativeHls&&variants.length&&(window.MediaSource||window.ManagedMediaSource)&&typeof Hls==='undefined'&&!hlsUnavailable) {
    loadHls();
    // Wait for HLS.js instead of racing it with a second file download.
    return;
  }
  const canHls=(typeof Hls!=='undefined'&&Hls.isSupported())||movie.canPlayType('application/vnd.apple.mpegurl');
  const hlsSource=canHls&&variants.length>0;
  const target=hlsSource?(choice==='auto'?'auto:'+variants.map(v=>v.id).join(','):variants[0].id):'original';
  if(target===currentStream)return;
  if(automatic&&choice==='auto'&&room.video.live&&!hlsSource)return;
  if(!variants.length&&choice==='auto'&&streamCatalog?.status!=='failed')return;
  if(hlsSource&&streamPlayer&&choice!=='original'){
    const levels=streamPlayer.levels;
    const selected=levels.findIndex(l=>l.url?.[0]?.split('/').at(-2)===choice);
    if(selected>=0||choice==='auto'&&levels.length>1&&levels.every(l=>variants.some(v=>v.id===l.url?.[0]?.split('/').at(-2)))){
      streamPlayer.nextLevel=choice==='auto'?-1:selected;
      currentStream=target;
      return;
    }
  }
  // An automatic source replacement discards the buffer and resets the media clock.
  if(automatic&&choice==='auto'&&currentStream&&!sourceFailed&&
    (playedVersion===version||room.playback.phase==='playing'||bufferedAhead(movie)>=5)&&
    !streamCatalog.variants.some(v=>v.partial&&v.id===actualQuality()&&v.through<targetPosition()))return;
  if(hlsSource) {
    const base='hls/'+encodeURIComponent(version)+'/';
    const manifest=choice==='auto'&&(room.video.libria||nativeHls&&variants.length>1||typeof Hls!=='undefined'&&Hls.isSupported())?
      'master.m3u8':variants[0].id+'/index.m3u8';
    changeSource(target,mediaUrl(base+manifest),true);
  } else if(!room.video.live)changeSource(target,originalVideoUrl(),false);
  else if(variants.length){sourceFailed=true;toast('Для этого потока нужен браузер с поддержкой HLS.');}
}
function applyCatalog(catalog,initial=false) {
  if(catalog.version!==version||(catalog.revision||0)<(streamCatalog?.revision||0))return;
  streamCatalog=catalog;
  if(catalog.live){
    room.video.growing=catalog.growing;
    sourceFailed=catalog.status==='failed';
    $('movie-detail').textContent=(room.video.offset?'Фрагмент с '+time(room.video.offset):catalog.growing?'Файл ещё скачивается':'Скачивание завершено')+' · '+(catalog.variants[0]?.height||360)+'p';
  }
  showQualities(catalog);
  refreshTracks(catalog);
  if(initial||currentStream||catalog.variants.some(variant=>variant.ready||variant.partial))useQuality(qualityPreference,true);
  if(sourceFailed&&catalog.status==='failed')toast('Браузер не смог открыть видео. Попробуй MP4 (H.264 + AAC) или WebM.');
}
async function loadCatalog(quality) {
  const query=quality?'?quality='+encodeURIComponent(quality):'';
  const response=await fetch(endpoint('media')+query,{headers:{Authorization:'Bearer '+session.token},signal:AbortSignal.timeout(3000)});
  if(!response.ok)throw new Error('Нет данных о качестве');
  applyCatalog(await response.json(),true);
}
function bufferedAhead(video, position=video.currentTime || 0) {
  let end=position;
  for(let i=0;i<video.buffered.length;i++) {
    const start=video.buffered.start(i),rangeEnd=video.buffered.end(i);
    if(start<=end+0.15 && rangeEnd>position)end=Math.max(end,rangeEnd);
  }
  return Math.max(0,end-position);
}
function localTime(){return performance.timeOrigin+performance.now();}
function serverNow(){return localTime()+clockOffset;}
async function syncClock() {
  const samples=await Promise.allSettled(Array.from({length:3},async()=>{
    const sent=localTime();
    const response=await fetch('/api/time',{signal:AbortSignal.timeout(3000)});
    const {now}=await response.json(),received=localTime();
    if(!Number.isFinite(now))throw new Error('Нет времени сервера');
    return {latency:received-sent,offset:now-(sent+received)/2};
  }));
  const best=samples.flatMap(sample=>sample.status==='fulfilled'?[sample.value]:[]).sort((a,b)=>a.latency-b.latency)[0];
  if(best)clockOffset=best.offset;
}
function targetPosition(now=serverNow()) {
  const playback=room?.playback;
  if(!playback)return 0;
  return playback.position+(playback.phase==='playing'?Math.max(0,now-playback.at)*(playback.rate||1)/1000:0);
}
function bufferWaiters() {
  const playback=room.playback;
  return room.members.filter(member=>{
    const report=watchPositions.get(member.id);
    if(member.id!==room.host&&report?.pictureInPicture&&report.version===version)return false;
    if(member.online&&member.id!==room.host&&report?.gestureRequired&&report.sequence===playback.sequence)return false;
    return (member.present||member.id===room.host)&&(!member.online||!report?.ready||report.sequence!==playback.sequence||Date.now()-report.receivedAt>5500);
  }).map(member=>member.id===session.id?'тебя':member.name);
}
function updateBufferDisplay() {
  if(room?.video?.anime){$('buffer-overlay').classList.remove('local-wait');animePlayer.display();return;}
  const ahead=bufferedAhead(movie);
  $('buffer-health').textContent=version?'Загружено вперёд: '+time(ahead)+(streamPlayer?.bandwidthEstimate?' · '+(streamPlayer.bandwidthEstimate/1000000).toFixed(1)+' Мбит/с':''):'';
  const track=$('buffered-track');
  const duration=streamCatalog?.duration||room?.video?.youtubeDuration||(Number.isFinite(movie.duration)?movie.duration:0);
  track.replaceChildren();
  if(duration>0&&preloadPlan&&preloadPlan.version===version&&preloadPlan.end>movie.currentTime+ahead){
    const start=movie.currentTime+ahead+(room.video.offset||0);
    const cached=document.createElement('span');
    cached.style.opacity='.45';
    cached.style.left=(start/duration*100)+'%';
    cached.style.width=(Math.min(preloadPlan.end-movie.currentTime-ahead,duration-start)/duration*100)+'%';
    track.append(cached);
  }
  if(duration>0)for(let i=0;i<movie.buffered.length;i++) {
    const segment=document.createElement('span');
    segment.style.left=(((room?.video?.offset||0)+movie.buffered.start(i))/duration*100)+'%';
    segment.style.width=((movie.buffered.end(i)-movie.buffered.start(i))/duration*100)+'%';
    track.append(segment);
  }
  const phase=room?.playback.phase;
  const group=phase==='buffering';
  const localWaiting=sourceLoading||(!movie.ended&&!movie.paused&&(movie.readyState<3||movie.seeking));
  const needsClick=connected&&playbackIntent()&&(autoplayBlocked||needsFrameClick());
  $('enable-play').hidden=!version||!needsClick;
  // A single slow frame shouldn't flash a full-screen blur. Group waits stay immediate.
  $('buffer-overlay').classList.toggle('local-wait',connected&&!group&&!sourceLoading&&!sourceFailed&&localWaiting);
  $('buffer-overlay').hidden=!version||needsClick||(!group&&!localWaiting&&!sourceFailed);
  showReadiness(group);
  if(!connected&&session&&version){
    $('buffer-overlay').hidden=false;
    $('buffer-message').textContent='Восстанавливаем связь';
    $('buffer-description').textContent='Фильм продолжится после подключения';
  } else if(room.video?.offset&&sourceLoading){
    $('buffer-message').textContent='Загружаем с '+time(room.playback.position);
    $('buffer-description').textContent='YouTube · ждём первые кадры';
  } else if(sourceFailed) {
    $('buffer-message').textContent=streamCatalog?.status==='failed'?'Не удалось открыть видео':'Готовим поток для этого файла…';
    $('buffer-description').textContent=streamCatalog?.status==='failed'?(streamCatalog.error||'Выбери другое качество или файл MP4 (H.264 + AAC).'):'';
  } else if(group) {
    const waiting=bufferWaiters();
    $('buffer-message').textContent=waiting.length?'Ждём: '+waiting.join(', '):'Готово. Скоро продолжим…';
    $('buffer-description').textContent='Твой буфер: '+time(ahead);
  } else {
    $('buffer-message').textContent='Подгружаем видео…';
    $('buffer-description').textContent='';
  }
}
function beginViewChange(){
  if(iphone||!version||room?.playback.phase!=='playing'||movie.paused||heldPlayback)return;
  viewChange={version,sequence:room.playback.sequence,until:performance.now()+1200};
}
function changingView(){
  return !!viewChange&&viewChange.version===version&&viewChange.sequence===room?.playback.sequence&&
    room?.playback.phase==='playing'&&(!iphone||viewChange.source===mediaSource&&viewChange.connection===events)&&
    (viewChange.pendingPause||performance.now()<viewChange.until);
}
// WebKit can deliver pause on either side of the return to inline video.
// Keep a possible exit local until we know if the phone stayed fullscreen.
function deferFullscreenPause(){
  const pending={version,sequence:room.playback.sequence,source:mediaSource,connection:events,pendingPause:true};
  viewChange=pending;
  setTimeout(()=>{
    if(viewChange!==pending)return;
    const valid=changingView();
    viewChange=null;
    if(valid&&connected&&movie.paused&&!movie.ended&&!movie.error&&!sourceLoading&&!sourceFailed)pauseRoom();
  },300);
}
function returnToInline(){
  if(!connected||!version||room?.playback.phase!=='playing'||heldPlayback||playedVersion!==version||
     sourceLoading||sourceFailed||movie.ended||movie.error||autoplayBlocked||unlocking||inFilmPip())return;
  viewChange={version,sequence:room.playback.sequence,source:mediaSource,connection:events,until:performance.now()+800};
  if(movie.paused)syncPlayback();
}
function updateFilmSound(){
  $('mute').textContent=movie.muted?'⊘':'♪';
  $('mute').setAttribute('aria-label',movie.muted?'Включить звук фильма':'Выключить звук фильма');
  $('unmute-film').hidden=!mutedForAutoplay||!movie.muted||!version||!!room?.video.anime||autoplayBlocked;
}
function startPlayback() {
  if(autoplayBlocked||playAttempt||!movie.paused||movie.ended||heldPlayback?.sequence===room?.playback.sequence)return;
  if(viewChange?.pendingPause&&changingView())return;
  const source=mediaSource,sequence=room.playback.sequence;
  const current=()=>playAttempt===attempt&&source===mediaSource&&connected&&
    room?.playback.sequence===sequence&&room.playback.phase==='playing'&&!unlocking;
  const attempt=movie.play();
  playAttempt=attempt;
  attempt.catch(async error=>{
    if(!current()||error.name!=='NotAllowedError')return;
    if(!movie.muted){
      movie.muted=true;
      mutedForAutoplay=true;
      updateFilmSound();
      try{await movie.play();return;}
      catch(retry){
        if(!current()||retry.name!=='NotAllowedError')return;
      }
    }
    // Some mobile browsers disallow even muted inline video. Only then
    // show a local start button. The rest of the room keeps playing.
    autoplayBlocked=true;
    if(mutedForAutoplay){movie.muted=false;mutedForAutoplay=false;}
    updateFilmSound();
  }).finally(()=>{
    if(playAttempt!==attempt)return;
    playAttempt=null;
    updateBufferDisplay();
    scheduleWatch();
  });
}
let lastDriftSeek,internalSeek,iphoneDrift;
// Changing playbackRate can interrupt WebKit audio. Count sustained drift,
// not bursts of canplay/seeked callbacks between the one-second checks.
function iphoneNeedsSeek(error,rate,tick){
  if(movie.paused||Math.abs(error)<=.4*rate){
    iphoneDrift=null;
    return false;
  }
  const direction=Math.sign(error);
  if(!iphoneDrift||iphoneDrift.direction!==direction||tick-iphoneDrift.at>2200){
    iphoneDrift={direction,at:tick,count:1};
    return false;
  }
  if(tick-iphoneDrift.at<900)return false;
  iphoneDrift.at=tick;
  return ++iphoneDrift.count>=3;
}
function moveFilmClock(target){
  internalSeek={version,target};
  movie.currentTime=target;
}
function syncPlayback(force=false) {
  clearTimeout(startTimer);
  if(force||!connected||sourceLoading||unlocking||autoplayBlocked||movie.seeking||movie.ended||movie.readyState<3)
    iphoneDrift=null;
  if(!version||!room)return;
  if(room.video?.anime){animePlayer.sync();updateTime();return;}
  if(sourceLoading||movie.readyState===0||unlocking){updateTime();return;}
  if(!connected){if(!movie.paused)movie.pause();return;}
  const {phase,at,rate=1}=room.playback;
  if(movie.defaultPlaybackRate!==rate)movie.defaultPlaybackRate=rate;
  $('rate').value=String(rate);
  const now=serverNow();
  const delay=at-now;

  const target=Math.max(0,Math.min(streamCatalog?.duration||movie.duration||Infinity,targetPosition(now))-(room.video?.offset||0));
  const playing=connected&&phase==='playing'&&delay<=0;
  if(playing&&autoplayBlocked&&!force){updateTime();return;}
  if(!playing) {
    if(!movie.paused)movie.pause();
    if(connected&&phase==='playing')startTimer=setTimeout(syncPlayback,delay);
  }
  const error=target-movie.currentTime;
  const drift=Math.abs(error);
  let speed=rate;
  if(!playing||force){
    // Room commands and a new source still position the player immediately.
    lastDriftSeek=iphoneDrift=null;
    if((force||!movie.seeking)&&drift>.12)moveFilmClock(target);
  }else if(!movie.seeking&&!movie.ended&&movie.readyState>=3){
    // Seeking flushes decoded frames. On a slow decoder the next tick would
    // measure that cost as new drift and trigger another seek every second.
    const tick=performance.now();
    const needsSeek=iphone?iphoneNeedsSeek(error,rate,tick):drift>1.25*rate;
    if(needsSeek&&(!lastDriftSeek||lastDriftSeek.version!==version||tick-lastDriftSeek.at>=6000)){
      iphoneDrift=null;
      lastDriftSeek={version,sequence:room.playback.sequence,at:tick,target};
      moveFilmClock(target);
    }else if(!iphone&&!movie.paused){
      const catchingUp=(movie.playbackRate-rate)*error>0;
      if(drift>(catchingUp ? .05 : .15)*rate)speed=rate*(error>0?1.04:.96);
    }
  }
  if(Math.abs(movie.playbackRate-speed)>.0001)movie.playbackRate=speed;
  if(playing&&!movie.seeking)startPlayback();
  updateTime();
}
function receivePlayback(next) {
  if(!room||next.version!==version||next.sequence<=room.playback.sequence)return;
  room.playback=next;
  $('rate').value=String(next.rate||1);
  syncPlayback(true);
  if(next.phase!=='playing')useQuality(qualityPreference,true);
  updateBufferDisplay();
  scheduleWatch();
}
function writePlayback(action,position,sequence,rate) {
  const allowed=()=>host()||action==='play'||action==='pause';
  if(!allowed()||!version||!connected)return;
  if(!host())sequence=room.playback.sequence;
  const expectedSession=session,expectedVersion=version,expectedKey=room.video?.key;
  return playbackWrite=playbackWrite.catch(()=>{}).then(async()=>{
    const sameSeek=action==='seek'&&room?.video?.youtubeDuration&&room.video.key===expectedKey;
    if(!connected||!allowed()||session!==expectedSession||version!==expectedVersion&&!sameSeek)return;
    const playback=await command('playback',{action,position,sequence,rate,version});
    if(session===expectedSession)receivePlayback(playback);
  }).catch(error=>toast(error.message));
}
function pauseRoom(){
  if(!version||!connected||!playbackIntent()||heldPlayback===room.playback)return;
  viewChange=null;
  heldPlayback=room.playback;
  writePlayback('pause').finally(()=>{
    heldPlayback=null;
    scheduleWatch();
  });
}
function requestPlayPause() {
  if(playbackIntent())pauseRoom();
  else if(!host())writePlayback('play');
  else if(room.video?.anime)writePlayback('play',targetPosition()>=streamCatalog.duration-.1?0:undefined);
  else writePlayback('play',!room.video?.growing&&(movie.ended||movie.currentTime>=movie.duration-0.08)?0:undefined);
}
function seekTo(position) {
  if(!host()||!version||!connected||!Number.isFinite(position))return;
  const length=Number.isFinite(movie.duration)?movie.duration:position;
  const target=Math.max(0,Math.min(typeof streamCatalog==='undefined'?length:streamCatalog?.duration||length,position));
  const request={session,version,target};
  pendingSeek=request;
  writePlayback('seek',target).finally(()=>{
    if(pendingSeek===request)pendingSeek=null;
  });
}
function seekBy(delta) {
  const base=pendingSeek&&pendingSeek.session===session&&pendingSeek.version===version
    ?pendingSeek.target:targetPosition();
  seekTo(base+delta);
}
function updateHostRole(previousHost) {
  if(previousHost&&room.host!==previousHost&&host())toast('Теперь ты ведущий. Ты управляешь видео в комнате.');
}
function renderHostSelector() {
  const selector=$('host-selector');
  selector.replaceChildren();
  for(const member of room?.members||[]){
    const option=new Option(member.name+(member.id===session?.id?' · ты':member.online?'':' · нет сети'),member.id);
    option.disabled=!member.online;
    selector.append(option);
  }
  const owner=room?.members.find(m=>m.id===room.host);
  $('host-portrait').hidden=!owner;
  if(owner)renderAvatar($('host-portrait'),owner);
  $('claim-host').hidden=!connected||owner?.online||owner?.present||host();
  selector.value=room?.host||'';
  selector.disabled=!host()||!connected;
}
async function transferHost(id) {
  if(!host()||!id||id===room.host)return;
  $('host-selector').disabled=true;
  try{await command('host',{id});}catch(error){toast(error.message);renderHostSelector();}
}
function access() {
  $('play').disabled=!version||!connected;
  for(const key of ['back','seek','rate'])$(key).disabled=!host()||!version||!connected;
  for(const key of ['pick','replace'])$(key).disabled=!host()||!connected||!!upload;
  renderYoutube();
  watchlistUI.access();
  $('anime-open').hidden=!host();
  $('anime-open').disabled=!host()||!connected||!!upload;
  if(!host()&&$('anime').open)$('anime').close();
  if(room?.video?.anime)updateAnimeRate();
  $('pick').hidden=!host();
  $('replace').hidden=!host()||!version;
  $('empty-copy').textContent=host()?'Выбери сохранённое видео или добавь файл с компьютера.':'Ведущий выбирает видео.';
  $('sync-status').textContent=host()?'Ты управляешь плеером':'Пуск и пауза для всех · перемотка у ведущего';
}
function resetMovieDetails(){
  $('movie-name').textContent='Твой следующий любимый фильм';$('movie-detail').textContent='Добавь видео, а мы позаботимся о синхронизации';
}
function state(next,reconnected=false) {
  const previousMembers=room?.members||[];
  const previousHost=room?.host,nextVersion=next.video?.version||null,changed=nextVersion!==version;
  if(!reconnected&&!changed&&room&&next.playback.sequence<room.playback.sequence) {
    next.playback=room.playback;
  }
  const newPlayback=room?.playback.sequence!==next.playback.sequence;
  if(changed)rememberProgress();
  room=next;
  $('rate').value=String(room.playback.rate||1);
  $('count').textContent=room.members.filter(m=>m.online).length;
  $('room-label').textContent='Комната · '+session.room.slice(0,6);
  if(changed) {
    stopDelivery();
    resetTracks();
    unmountAnime();
    autoplayBlocked=false;
    clearTimeout(mediaRetry);mediaRetry=null;mediaSource=null;
    frameRecovery=null;heldPlayback=null;
    destroyStreamPlayer();
    version=nextVersion;
    viewChange=null;
    updateCinema();
    updateFilmSound();
    unavailableVariants.clear();
    $('movie-tools').hidden=!version;
    streamCatalog=null;
    currentStream=null;
    qualityPreference='auto';
    playAttempt=null;
    sourceFailed=false;
    sourceLoading=!!version;
    isScrubbing=false;
    watchPositions.clear();
    movie.pause();
    movie.removeAttribute('src');
    movie.load();
    $('screen').classList.toggle('has-video',!!version);
    $('empty').hidden=!!version;
    showQualities(null);
    if(!version){
      resetMovieDetails();
    }else if(room.video.anime){
      $('movie-name').textContent=room.video.name;
      mountAnime(room.video.anime);
    }else if(version) {
      $('movie-name').textContent=room.video.name;
      $('movie-detail').textContent=room.video.libria?'AniLibria · поток с компьютера хоста':fileSize(room.video.size);
      const expected=version;
      loadCatalog().catch(()=>{}).finally(()=>{
        if(version===expected&&!currentStream)useQuality('auto',true);
      });
    }
  }
  updateHostRole(previousHost);
  syncPlayback(newPlayback);
  renderPeople();
  for(const member of room.members){
    const card=cards.get(member.id);
    card.classList.toggle('away',!member.online);
    if(!member.online)card.querySelector('.person-time').textContent=member.present?'Возвращается…':'Нет связи';
    card.querySelector('.give-host').disabled=!member.online;
  }
  renderCallLayout();
  renderMessages();
  access();
  renderHostSelector();
  updateTime();
  updateBufferDisplay();
  scheduleWatch();
  const ids=new Set(room.members.map(member=>member.id));
  for(const [key,peer]of peers)if(!ids.has(key)){peer.pc.close();peers.delete(key);watchPositions.delete(key);const tile=screenCards.get(key);if(tile){screenCards.delete(key);removeTile(tile);}}
  for(const member of room.members){
    if(member.id===session.id||!member.online)continue;
    const old=previousMembers.find(m=>m.id===member.id);
    if(!peers.has(member.id))makePeer(member.id);
    else if(old?.page!==member.page)resetPeer(member.id);
  }
  if(reconnected&&version&&!changed&&streamCatalog)useQuality(qualityPreference,true);
  renderStage();
  updateQueue();
}
function setParticipantsOpen(open) {
  participantsOpen=!!open;
  const available=!callView&&fullscreen();
  const visible=available&&participantsOpen;
  $('participants-drawer').hidden=!visible;
  $('participants-toggle').hidden=!available;
  $('participants-toggle').setAttribute('aria-expanded',String(visible));
  $('participants-toggle-label').textContent=participantsOpen?'↓ Скрыть участников':'↑ Участники';
  $('player').classList.toggle('participants-open',visible);
  if(typeof showFullscreenControls==='function')showFullscreenControls();
}
function refreshParticipantDrawer() {
  const target=$(callView?'call-tiles':fullscreen()?'participants-tiles':'sidebar-tiles');
  if($('people').parentElement!==target)target.append($('people'));
  $('participants-count').textContent=room?.members.length||0;
  $('participants-toggle').disabled=!session;
  setParticipantsOpen(participantsOpen);
}
function closeScreenFullscreen() {
  const tile=expandedScreen;
  if(!tile)return;
  beginViewChange();
  if(tile.classList.contains('screen-fullscreen-fallback')) {
    tile.classList.remove('screen-fullscreen-fallback');
    const parent=screenReturn?.parent?.isConnected?screenReturn.parent:$('people');
    const next=screenReturn?.next;
    parent.insertBefore(tile,next?.parentElement===parent?next:null);
  }
  if(document.fullscreenElement===tile)document.exitFullscreen().catch(()=>{});
  tile.querySelector('.screen-expand')?.setAttribute('aria-label','Развернуть демонстрацию на весь экран');
  expandedScreen=null;screenReturn=null;
  renderStage();
}
async function openScreenFullscreen(tile) {
  if(expandedScreen===tile){closeScreenFullscreen();return;}
  beginViewChange();
  closeScreenFullscreen();expandedScreen=tile;
  try {
    await tile.requestFullscreen();
    // A second F or the end of sharing can arrive before fullscreen resolves.
    if(expandedScreen!==tile||!tile.isConnected){
      if(document.fullscreenElement===tile)await document.exitFullscreen().catch(()=>{});
      return;
    }
  }catch {
    if(expandedScreen!==tile||!tile.isConnected)return;
    if(document.fullscreenElement)await document.exitFullscreen().catch(()=>{});
    if(expandedScreen!==tile||!tile.isConnected)return;
    screenReturn={parent:tile.parentElement,next:tile.nextSibling};
    document.body.append(tile);tile.classList.add('screen-fullscreen-fallback');
  }
  tile.querySelector('.screen-expand')?.setAttribute('aria-label','Свернуть демонстрацию');
  renderStage();
}
function renderCallLayout() {
  refreshParticipantDrawer();
  refreshCameraWindow();
  renderStage();
  const tiles=$('people');
  tiles.classList.toggle('is-focused',callView&&!!focusedTile);
  const self=cards.get(session?.id);
  const select=$('call-focus');
  const entries=[...cards.values(),...screenCards.values()];
  select.replaceChildren(new Option('Все участники',''));
  select.append(...entries.map((tile,index)=>new Option(tile.dataset.focusLabel,String(index))));
  select.value=focusedTile?String(entries.indexOf(focusedTile)):'';
  for(const tile of entries) {
    tile.classList.toggle('is-main',callView&&tile===focusedTile);
    tile.classList.toggle('is-preview',callView&&!!focusedTile&&tile!==focusedTile&&tile===self);
    tile.querySelector('.focus-tile')?.setAttribute('aria-pressed',String(callView&&tile===focusedTile));
  }
}
function updateCinema(){
  const compact=callView&&smallPlayer.matches&&!!version;
  $('cinema').hidden=callView&&!compact;
  $('cinema').classList.toggle('compact-film',compact);
}
smallPlayer.addEventListener('change',()=>{beginViewChange();updateCinema();});
window.addEventListener('orientationchange',beginViewChange);
function setCallView(on) {
  beginViewChange();
  callView=on;
  updateCinema();
  $('call-stage').hidden=!on;
  $('movie-mode').setAttribute('aria-pressed',String(!on));
  $('call-mode').setAttribute('aria-pressed',String(on));
  renderCallLayout();
}
function addFocusButton(tile,label) {
  const button=document.createElement('button');
  tile.dataset.focusLabel=label;
  button.type='button';
  button.className='focus-tile';
  button.setAttribute('aria-label',label);
  button.setAttribute('aria-pressed','false');
  button.onclick=()=>{
    focusedTile=callView&&focusedTile===tile?null:tile;
    setCallView(true);
  };
  tile.append(button);
}
function removeTile(tile) {
  if(expandedScreen===tile)closeScreenFullscreen();
  if(focusedTile===tile)focusedTile=null;
  if(tile.contains($('stage-dock')))document.body.append($('stage-dock'));
  tile.remove();
  renderCallLayout();
}
function attachScreen(id,stream) {
  const track=stream?.getVideoTracks().find(item=>item.readyState==='live'&&!item.muted);
  let tile=screenCards.get(id);
  if(!track) {
    if(tile){screenCards.delete(id);removeTile(tile);}
    return;
  }
  if(!tile) {
    tile=document.createElement('div');
    tile.className='person screen-tile';
    const name=room?.members.find(member=>member.id===id)?.name||'Участник';
    const video=document.createElement('video'),label=document.createElement('span');
    video.autoplay=true;video.playsInline=true;video.muted=true;
    label.className='screen-name';label.textContent='Экран · '+name;
    tile.append(video,label);
    addFocusButton(tile,'Показать экран участника '+name);
    const expand=document.createElement('button');expand.type='button';expand.className='screen-expand';expand.textContent='⛶';expand.setAttribute('aria-label','Развернуть демонстрацию на весь экран');
    expand.onclick=event=>{event.stopPropagation();openScreenFullscreen(tile);};
    const collapse=document.createElement('button');collapse.type='button';collapse.className='screen-collapse button';collapse.textContent='Свернуть ⛶';collapse.onclick=()=>closeScreenFullscreen();
    tile.append(expand,collapse);video.ondblclick=()=>openScreenFullscreen(tile);

    screenCards.set(id,tile);
    $('people').append(tile);
  }
  const video=tile.querySelector('video');
  if(video.dataset.tracks!==track.id) {
    video.dataset.tracks=track.id;
    video.srcObject=new MediaStream([track]);
    video.play().catch(()=>{});
  }
  if(id!==session?.id)bindCallAudio(tile,stream);
  renderCallLayout();
}
function bindCallAudio(tile,stream) {
  let audio=tile.querySelector('audio');
  if(!audio){
    audio=document.createElement('audio');audio.autoplay=true;tile.append(audio);
    addVolume(tile,audio);
  }
  audio.muted=callMuted;
  const tracks=stream.getAudioTracks().filter(track=>track.readyState==='live');
  const key=tracks.map(track=>track.id).join(',');
  if(audio.dataset.tracks!==key) {
    audio.dataset.tracks=key;
    audio.srcObject=new MediaStream(tracks);
  }
  if(tracks.length&&!callMuted)audio.play().catch(()=>{$('enable-audio').hidden=false;});
}
function setCallMuted(muted) {
  callMuted=muted;
  $('mute-call').setAttribute('aria-pressed',String(muted));
  $('mute-call').textContent=muted?'Вернуть звук звонка':'Заглушить звонок';
  for(const audio of document.querySelectorAll('.person audio')) {
    audio.muted=muted;
    if(!muted&&audio.srcObject?.getAudioTracks().length)audio.play().catch(()=>$('enable-audio').hidden=false);
  }
  if(muted)$('enable-audio').hidden=true;
}
function attach(id, stream) {
  const card = cards.get(id);
  if (!card || !stream) return;
  const video = card.querySelector('video');
  // The receiving transceiver can stay live after replaceTrack(null).
  const active=id===session.id||peers.get(id)?.cameraActive!==false;
  const track=active&&stream.getVideoTracks().find(t=>t.readyState==='live'&&t.enabled&&!t.muted);
  bindCamera(video,track);
  if(id!==session.id)bindCallAudio(card,stream);
  refreshCameraWindow();
  renderStage();
}
function refreshCameraWindow() {
  const button=$('camera-window');
  const supported=!!window.documentPictureInPicture;
  const open=!!cameraWindow&&!cameraWindow.closed;
  button.hidden=!supported;
  button.disabled=!session||cameraWindowOpening||!supported;
  button.setAttribute('aria-pressed',String(open));
  button.textContent=open?'Закрыть окно камер':'Камеры поверх окон';
  button.title=supported?'Окно можно двигать и менять в размере. Правый клик закрывает его.':'Для окна с несколькими камерами нужен браузер с Document Picture-in-Picture, например Chrome.';
  if(!open||!cameraWindowGrid)return;
  const visible=new Set();
  for(const [id,card] of cards) {
    const source=card.querySelector('video');
    const track=!source.hidden&&source.srcObject?.getVideoTracks().find(t=>t.readyState==='live'&&t.enabled&&!t.muted);
    const portrait=card.querySelector('.avatar img');
    if(!track&&(!portrait||card.classList.contains('away')))continue;
    visible.add(id);
    let tile=cameraWindowCards.get(id);
    if(!tile) {
      tile=cameraWindow.document.createElement('div');
      tile.className='camera-window-tile';
      const video=cameraWindow.document.createElement('video');
      video.autoplay=true;video.playsInline=true;video.muted=true;
      const label=cameraWindow.document.createElement('span');
      tile.append(cameraWindow.document.createElement('b'),video,label);
      cameraWindowGrid.append(tile);
      cameraWindowCards.set(id,tile);
    }
    const video=tile.querySelector('video');
    tile.querySelector('span').textContent=card.querySelector('.person-name').textContent;
    const avatar=tile.querySelector('b');
    video.hidden=!track;
    avatar.hidden=!!track;
    if(!track&&avatar.dataset.src!==portrait.src){
      const image=portrait.cloneNode();
      image.src=portrait.src;
      avatar.replaceChildren(image);
      avatar.dataset.src=portrait.src;
    }
    if(video.dataset.track!==(track?.id||'')) {
      video.dataset.track=track?.id||'';
      video.srcObject=track?new MediaStream([track]):null;
      if(track)video.play().catch(()=>{});
    }
  }
  for(const [id,tile] of cameraWindowCards)if(!visible.has(id)) {
    tile.querySelector('video').srcObject=null;
    tile.remove();
    cameraWindowCards.delete(id);
  }
  cameraWindow.document.getElementById('camera-window-empty').hidden=visible.size>0;
}
function closeCameraWindow() {
  const popup=cameraWindow;
  cameraWindow=null;cameraWindowGrid=null;
  for(const tile of cameraWindowCards.values())tile.querySelector('video').srcObject=null;
  cameraWindowCards.clear();
  popup?.close();
  refreshCameraWindow();
}
async function toggleCameraWindow() {
  if(cameraWindow&&!cameraWindow.closed){closeCameraWindow();return;}
  if(!session||cameraWindowOpening)return;
  if(!window.documentPictureInPicture){toast('Открой Together в Chrome, чтобы вынести камеры поверх других окон.');return;}
  const current=session;
  cameraWindowOpening=true;
  refreshCameraWindow();
  try {
    const popup=await window.documentPictureInPicture.requestWindow({width:360,height:240});
    if(session!==current){popup.close();return;}
    cameraWindow=popup;
    popup.addEventListener('pagehide',()=>{if(cameraWindow===popup)closeCameraWindow();},{once:true});
    const doc=popup.document;
    doc.title='Together — камеры';
    for(const file of ['/style.css','/room.css']){
      const style=doc.createElement('link');
      style.rel='stylesheet';style.href=new URL(file,location.href).href;
      doc.head.append(style);
    }
    doc.body.className='camera-window-view';
    cameraWindowGrid=doc.createElement('div');
    cameraWindowGrid.className='camera-window-grid';
    const empty=doc.createElement('p');
    empty.id='camera-window-empty';empty.textContent='Камеры выключены';
    doc.body.append(cameraWindowGrid,empty);
    doc.addEventListener('contextmenu',event=>{event.preventDefault();closeCameraWindow();});
  }catch {
    closeCameraWindow();
    toast('Не удалось открыть окно камер. Разреши Picture-in-Picture в настройках браузера.');
  }finally {
    cameraWindowOpening=false;
    refreshCameraWindow();
  }
}
function summarizeCandidate(candidate) {
  const parts = String(candidate.candidate || '').split(' ');
  const typeIndex = parts.indexOf('typ');
  return {type:candidate.type || parts[typeIndex + 1] || 'unknown',protocol:candidate.protocol || parts[2]?.toLowerCase() || 'unknown'};
}
async function connectionReport() {
  const report = {
    version:'rtc-diagnostics-1',
    at:new Date().toISOString(),
    name:room?.members.find(member => member.id === session?.id)?.name || '',
    secureContext:window.isSecureContext,
    signaling:connected,
    reconnectAttempt,
    lastEventMs:lastRoomEvent?Date.now()-lastRoomEvent:null,
    playback:room?.playback?{phase:room.playback.phase,rate:room.playback.rate,sequence:room.playback.sequence}:null,
    fragments:{webrtc:delivery.direct,http:delivery.http,cache:delivery.disk},
    callMuted,
    screenCapture:displayCapture?{surface:displayCapture.getVideoTracks()[0]?.getSettings().displaySurface||null,
      audio:displayCapture.getAudioTracks().length>0}:null,
    player:animePlayer?{mode:'aksor',...animePlayer.report()}:{quality:qualityPreference,mode:currentStream,readyState:movie.readyState,networkState:movie.networkState,
      position:movie.currentTime+(room.video?.offset||0),rate:movie.playbackRate,driftMs:version?Math.round((targetPosition()-(room.video?.offset||0)-movie.currentTime)*1000):null,
      duration:Number.isFinite(movie.duration)?movie.duration:null,bufferAhead:bufferedAhead(movie),error:movie.error?{code:movie.error.code,message:movie.error.message}:null},
    localDevices:media.getTracks().map(track => ({kind:track.kind,enabled:track.enabled,muted:track.muted,state:track.readyState})),
    peers:[]
  };
  for (const [id,peer] of peers) {
    const entry = {
      name:room?.members.find(member => member.id === id)?.name || 'Участник',
      connection:peer.pc.connectionState,ice:peer.pc.iceConnectionState,gathering:peer.pc.iceGatheringState,
      signaling:peer.pc.signalingState,ready:peer.ready,
      latencyMs:peer.metrics?.rtt,lossPercent:peer.metrics?.loss,relayed:peer.relay,
      channel:peer.channel?.readyState,congested:peer.congested,
      localDescription:peer.pc.localDescription?.type || null,remoteDescription:peer.pc.remoteDescription?.type || null,
      localCandidates:peer.localCandidates,remoteCandidates:peer.remoteCandidates,
      iceErrors:peer.iceErrors,signalErrors:peer.signalErrors,
      transports:[],media:[],candidatePairs:[]
    };
    try {
      const stats = await peer.pc.getStats();
      stats.forEach(item => {
        if (item.type === 'transport') entry.transports.push({dtls:item.dtlsState,ice:item.iceState});
        if (item.type === 'inbound-rtp' || item.type === 'outbound-rtp') entry.media.push({direction:item.type,kind:item.kind || item.mediaType,bytesReceived:item.bytesReceived,bytesSent:item.bytesSent,packetsReceived:item.packetsReceived,packetsSent:item.packetsSent,packetsLost:item.packetsLost,jitter:item.jitter,concealedSamples:item.concealedSamples,totalSamplesReceived:item.totalSamplesReceived,audioLevel:item.audioLevel,framesDecoded:item.framesDecoded,framesEncoded:item.framesEncoded});
        if (item.type === 'candidate-pair') {
          const local = stats.get(item.localCandidateId),remote = stats.get(item.remoteCandidateId);
          entry.candidatePairs.push({state:item.state,nominated:item.nominated,requestsSent:item.requestsSent,responsesReceived:item.responsesReceived,requestsReceived:item.requestsReceived,responsesSent:item.responsesSent,localType:local?.candidateType,localProtocol:local?.protocol,remoteType:remote?.candidateType,remoteProtocol:remote?.protocol});
        }
      });
    } catch (error) {entry.statsError=error.message;}
    report.peers.push(entry);
  }
  return JSON.stringify(report,null,2);
}
function peerStatus(id, text) {
  const card = cards.get(id);
  if (!card) return;
  let label = card.querySelector('.peer-status');
  if (!label) {label = document.createElement('span');label.className = 'peer-status';card.append(label);}
  label.textContent = text;
}
async function refreshPeerStatus(id, peer) {
  if (peers.get(id) !== peer) return;
  const state = peer.pc.connectionState;
  if (state === 'failed') {
    peerStatus(id, 'Восстанавливаем звонок…');
    $('call-note').textContent = 'Пытаемся вернуть звук и видео. Можно оставаться в комнате.';
    return;
  }
  if (state !== 'connected') {peerStatus(id, state === 'disconnected' ? 'Связь прервалась' : 'Соединяем…');return;}
  try {
    const stats = await peer.pc.getStats();
    let frames = 0;
    stats.forEach(report => {if (report.type === 'inbound-rtp' && (report.kind === 'video' || report.mediaType === 'video')) frames += report.framesDecoded || 0;});
    const m=peer.metrics;
    peerStatus(id,m?m.rtt+' мс · потери '+m.loss.toFixed(1)+'%':frames?'Видео приходит':'Связь есть');
  } catch {peerStatus(id, 'Связь есть');}
}

function createParticipant(id){
  const self=id===session.id;
  const card=document.createElement('div');
  card.className='person';
  const avatar=document.createElement('span');
  avatar.className='avatar';
  const video=document.createElement('video');
  video.autoplay=true;video.playsInline=true;video.hidden=true;video.muted=true;
  if(self)video.className='self';
  const name=document.createElement(self?'button':'span');
  name.className='person-name';
  if(self){
    name.type='button';
    name.title='Сменить имя и аватарку';
    name.onclick=editProfile;
  }
  const badge=document.createElement('span');
  badge.className='host-badge';badge.textContent='ВЕДУЩИЙ';
  const give=document.createElement('button');
  give.className='give-host';give.textContent='♔';give.title='Передать управление';
  give.onclick=()=>transferHost(id);
  const kick=document.createElement('button');
  kick.className='kick-member';kick.textContent='×';kick.title='Удалить из комнаты';
  kick.onclick=()=>{
    if(host()&&confirm('Удалить участника «'+name.textContent+'» из комнаты?'))
      command('kick',{id}).catch(e=>toast(e.message));
  };
  const timestamp=document.createElement('span');
  timestamp.className='person-time';timestamp.setAttribute('aria-label','Позиция просмотра');
  card.append(avatar,video,name,badge,give,kick,timestamp);
  addFocusButton(card,'Показать камеру');
  cards.set(id,card);
  $('people').append(card);
  return card;
}
function renderPeople(){
  if($('profile').open)updatePortraitAvailability();
  const ids=new Set(room.members.map(m=>m.id));
  for(const [id,card] of cards)if(!ids.has(id)){cards.delete(id);removeTile(card);}
  if(!cards.size)$('people').replaceChildren();
  for(const member of room.members){
    const {id,name}=member,self=id===session.id;
    const card=cards.get(id)||createParticipant(id);
    renderAvatar(card.querySelector('.avatar'),member);
    card.querySelector('.person-name').textContent=name+(self?' · ты':'');
    card.querySelector('.host-badge').hidden=room.host!==id;
    card.querySelector('.kick-member').setAttribute('aria-label','Удалить из комнаты · '+name);
    card.querySelector('.kick-member').hidden=card.querySelector('.give-host').hidden=!host()||self;
    card.dataset.focusLabel='Показать камеру участника '+name;
    card.querySelector('.focus-tile').setAttribute('aria-label',card.dataset.focusLabel);
    const screen=screenCards.get(id);
    if(screen){
      screen.querySelector('.screen-name').textContent='Экран · '+name;
      screen.dataset.focusLabel='Показать экран участника '+name;
      screen.querySelector('.focus-tile').setAttribute('aria-label',screen.dataset.focusLabel);
    }
    attach(id,self?media:peers.get(id)?.stream);
    updateParticipantTime(id);
  }
}
function updateParticipantTime(id) {
  const label=cards.get(id)?.querySelector('.person-time');
  if(!label)return;
  if(!version){label.textContent='Видео не выбрано';return;}
  let value=watchPositions.get(id);
  if(id===session?.id){
    const local=room?.video?.anime?animePlayer.report():{position:(movie.currentTime||0)+(room.video?.offset||0),paused:movie.paused,waiting:movie.readyState<3};
    value={version,...local,receivedAt:Date.now()};
  }
  if(!value || Date.now()-value.receivedAt>10000){label.textContent='— · нет данных';return;}
  if(value.version!==version){label.textContent='Ждёт видео';return;}
  label.textContent=time(value.position)+' · '+(value.waiting?'загрузка':value.paused?'пауза':'смотрит');
}
function scheduleWatch() {
  if(!session||!version||!connected)return;
  if(watchBusy){watchAgain=true;return;}
  if(!watchTimer)watchTimer=setTimeout(shareWatchPosition,100);
}
function filmEnded(){
  if(!host()||!version||room.video?.growing||room.playback.phase!=='playing'||!movie.ended||
     pendingSeek||movie.seeking||sourceLoading||sourceFailed||!Number.isFinite(movie.duration)||movie.duration<=0)return false;
  const quality=actualQuality();
  return !streamCatalog?.variants.some(v=>v.id===quality&&v.partial);
}
// A queued 'waiting' event can arrive after canplay. Read the element's
// current state on each report instead of latching either of those events.
function needsFrameClick(){
  return frameRecovery?.sequence===room?.playback.sequence&&!!frameRecovery?.ask&&movie.readyState<3&&!movie.seeking;
}
function recoverBufferedFrame(duration,now){
  const {phase,sequence,position,rate}=room.playback;
  if(phase!=='buffering'||!movie.paused||movie.ended||movie.readyState>=3||sourceLoading||sourceFailed||movie.error){
    frameRecovery=null;
    return;
  }
  if(unlocking||autoplayBlocked||movie.seeking||!movie.readyState||!duration)return;
  const need=Math.min(5*(rate||1),room.video.growing?Infinity:duration-position);
  const local=position-(room.video.offset||0);
  if(need<=0||Math.abs(movie.currentTime-local)>.4||bufferedAhead(movie,local)<need-.2)return;
  if(frameRecovery?.sequence!==sequence)frameRecovery={sequence,since:now};
  const elapsed=now-frameRecovery.since;
  if(elapsed>=1200&&!frameRecovery.nudged){
    // Some demuxers have audio at zero but the first video frame starts
    // slightly later. Seek locally once, inside the sync tolerance.
    frameRecovery.nudged=true;
    const next=local+.08;
    if(next+(room.video.offset||0)<duration&&bufferedAhead(movie,next)>.1){
      try{movie.currentTime=next;}catch{}
    }
  }
  if(elapsed>=5000)frameRecovery.ask=true;
}
async function shareWatchPosition() {
  watchTimer=null;
  if(!session||!version||!connected)return;
  // Do not race a real pause command with an automatic buffering report.
  if(heldPlayback?.sequence===room.playback.sequence)return;
  // Give a buffered iPhone correction a moment to decode without reporting
  // a room-wide stall. Never defer a pause, an empty buffer or a new command.
  if(iphone&&lastDriftSeek?.version===version&&lastDriftSeek.sequence===room.playback.sequence&&
      performance.now()-lastDriftSeek.at<700&&(movie.seeking||movie.readyState<3)&&
      !movie.paused&&!movie.ended&&!movie.error&&!sourceLoading&&!sourceFailed&&!autoplayBlocked&&
      bufferedAhead(movie,lastDriftSeek.target)>=(room.playback.rate||1)){
    scheduleWatch();
    return;
  }
  if(changingView()&&!room.video.anime&&!autoplayBlocked&&!sourceFailed&&!sourceLoading&&
      !movie.ended&&(movie.paused||movie.seeking||movie.readyState<3)){
    scheduleWatch();
    return;
  }
  watchBusy=true;
  // A lost end notification is repeated in watch until the room advances or pauses.
  const ended=filmEnded();
  const duration=ended?movie.duration+(room.video.offset||0):streamCatalog?.duration||room.video.youtubeDuration||(Number.isFinite(movie.duration)?movie.duration:0);
  if(!room.video.anime)recoverBufferedFrame(duration,performance.now());
  const watch=room.video.anime?{version,sequence:room.playback.sequence,...animePlayer.report()}:{
    version,sequence:room.playback.sequence,position:(movie.currentTime||0)+(room.video.offset||0),duration,ended,
    paused:movie.paused,waiting:!!(room.video.growing&&movie.ended)||!duration||sourceLoading||sourceFailed||unlocking||movie.seeking||(!movie.ended&&movie.readyState<3),
    pictureInPicture:inFilmPip(),readyState:movie.readyState,nudged:!!frameRecovery?.nudged,unlocking,
    blocked:autoplayBlocked||needsFrameClick(),gestureRequired:autoplayBlocked,bufferAhead:bufferedAhead(movie),switching:sourceLoading,seeking:movie.seeking,
    failed:sourceFailed,quality:actualQuality(),mbps:streamPlayer?.bandwidthEstimate/1e6
  };
  const current=session,eventStream=events;
  try{
    const result=await command('watch',watch);
    if(events!==eventStream)return;
    if(connected&&current===session&&result.reconnect)reconnect('events_closed');
    if(connected&&current===session&&result.playback)receivePlayback(result.playback);
  }
  catch(error){if(current===session&&events===eventStream&&error.status!==401&&connected)reconnect('watch_'+(error.status||'network'));}
  finally {
    watchBusy=false;
    if(watchAgain){watchAgain=false;scheduleWatch();}
  }
}
function removedFromRoom(){
  if(session)blockAutoJoin(session.room);
  leaveRoom(true);
  $('welcome-title').textContent='Ты вышел из комнаты';
  $('welcome-copy').textContent='Ведущий удалил тебя из комнаты. Автоподключение остановлено.';
}
async function leaveRoom(replaced=false) {
  if(!session)return;
  rememberProgress();
  closeCameraWindow();
  resetTracks();
  isScrubbing=false;const old=session;forgetSession(old.room);clearReturn(old.room);
  cancelRecovery();
  stopDelivery();
  clearStage();
  micTestTrack?.stop();
  micTestTrack=null;
  $('mic-test').textContent='Записать тест микрофона';
  const micSample=$('mic-test-audio');
  micSample.removeAttribute('src');micSample.load();micSample.hidden=true;
  if(micTestUrl)URL.revokeObjectURL(micTestUrl);
  micTestUrl=null;
  if($('library').open)$('library').close();
  if($('profile').open)$('profile').close();
  $('watchlist').close();
  $('edit-profile').hidden=true;
  $('name').value=storedProfile()?.name||'';
  resetYoutube();
  if($('anime').open)$('anime').close();
  unmountAnime();
  const leaveUrl=endpoint('leave');
  upload?.abort();
  clearTimeout(reconnectTimer);reconnectTimer=null;reconnectReason=null;clearTimeout(mediaRetry);mediaRetry=null;
  events?.close();events=null;
  $('connection').disabled=true;
  connected=false;session=null;room=null;version=null;autoplayBlocked=false;playAttempt=null;
  heldPlayback=null;viewChange=null;
  if(mutedForAutoplay)setFilmMuted(false);
  clearTimeout(startTimer);clearTimeout(watchTimer);watchTimer=null;watchAgain=false;
  for(const peer of peers.values())peer.pc.close();peers.clear();
  if(displayCapture){for(const track of displayCapture.getTracks())track.stop();displayCapture=null;}
  closeScreenFullscreen();
  for(const tile of screenCards.values())tile.remove();screenCards.clear();focusedTile=null;participantsOpen=false;
  setCallView(false);setCallMuted(false);updateScreenButton();
  for(const track of media.getTracks()){track.stop();media.removeTrack(track);}
  destroyStreamPlayer();streamCatalog=null;currentStream=null;sourceLoading=false;sourceFailed=false;movie.pause();movie.removeAttribute('src');movie.load();
  for(const card of cards.values()){for(const element of card.querySelectorAll('video,audio'))element.srcObject=null;card.remove();}
  cards.clear();watchPositions.clear();
  $('screen').classList.remove('has-video');$('empty').hidden=false;$('enable-play').hidden=true;
  $('count').textContent='0';$('connection').textContent='НЕ В СЕТИ';$('room-label').textContent='Личная комната';
  resetMovieDetails();
  $('people').replaceChildren();$('messages').replaceChildren();$('chat-input').value='';
  $('invite').disabled=true;$('leave-room').hidden=true;$('enable-audio').hidden=true;
  for(const key of ['mic','camera','camera-window','call-mode','share-screen','share-audio','mute-call','mic-processing','mic-test','chat-input','send'])$(key).disabled=true;
  for(const key of ['mic','camera']){$(key).classList.remove('on');$(key).querySelector('i').textContent='выкл.';$(key).setAttribute('aria-pressed','false');}
  $('call-note').textContent='Ты вышел из комнаты. Камера и микрофон выключены.';
  requestedRoom=null;history.replaceState(null,'','/');
  $('welcome-title').textContent='Твой вечер начинается здесь.';$('welcome-copy').textContent='Ты вышел из комнаты. Можно создать новую или зайти снова по приглашению.';updateJoinButton();
  access();updateTime();$('welcome').showModal();
  updateQueue();$('movie-tools').hidden=true;
  if(replaced)return;
  try {
    const response=await fetch(leaveUrl,{method:'POST',headers:{Authorization:'Bearer '+old.token},signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw new Error();
  }catch{toast('Ты вышел. Сервер удалит подключение после истечения тайм-аута.');}
}
setInterval(scheduleWatch,1500);
movie.addEventListener('timeupdate',()=>{if(session)updateParticipantTime(session.id);});

function addMessage(message){$('messages').querySelector('.chat-welcome')?.remove();const item=document.createElement('div');item.className='message'+(message.from===session.id?' own':'');const author=document.createElement('div');author.className='message-author';author.textContent=message.name;const timestamp=document.createElement('time');timestamp.textContent=new Date(message.at).toLocaleTimeString('ru',{hour:'2-digit',minute:'2-digit'});author.append(timestamp);const text=document.createElement('div');text.className='message-text';text.textContent=message.text;item.append(author,text);$('messages').append(item);$('messages').scrollTop=$('messages').scrollHeight;}
function renderMessages(){$('messages').replaceChildren();if(!room.messages.length){const intro=document.createElement('div');intro.className='chat-welcome';intro.textContent='✳ Здесь можно обсуждать всё. Но лучше без спойлеров.';$('messages').append(intro);}for(const message of room.messages)addMessage(message);}
function connect() {
  events?.close();
  const source=new EventSource(mediaUrl('events')+'&page='+pageIdentity);
  events=source;
  lastRoomEvent=Date.now();
  source.addEventListener('kicked',()=>{if(events===source)removedFromRoom();});
  source.addEventListener('replaced',()=>{
    if(events!==source)return;
    leaveRoom(true);
    toast('Комната открыта в другой вкладке.');
  });
  source.onerror=()=>{if(events===source)reconnect('events_closed');};
  source.addEventListener('heartbeat',()=>{if(events===source)lastRoomEvent=Date.now();});
  source.addEventListener('state',event=>{
    if(events!==source)return;
    lastRoomEvent=Date.now();
    const reconnected=!connected;
    connected=true;
    reconnectAttempt=0;
    connectionStatus('В СЕТИ');
    const next=JSON.parse(event.data);
    if(reconnected)watchPositions.clear();
    const reloadMedia=version&&next.video?.version===version;
    state(next,reconnected);
    if(reconnected) {
      repairCalls();
      if(reloadMedia&&!room.video?.anime){
        // A restarted process starts a fresh catalog revision counter.
        if(streamCatalog)streamCatalog.revision=-1;
        loadCatalog().catch(()=>{});
        if((sourceFailed||movie.error)&&!sourceLoading)retryMedia();
      }
      announceMedia();
      syncClock().then(()=>syncPlayback());
      if(reconnectReason){command('clientevent',{reason:reconnectReason}).catch(()=>{});reconnectReason=null;}
    }
  });
  source.addEventListener('playback',event=>{if(events===source)receivePlayback(JSON.parse(event.data));});
  source.addEventListener('suggestion',()=>{
    if(events===source&&config.localSourceOwner)watchlistUI.suggestion();
  });
  source.addEventListener('youtubeSeekError',()=>{
    if(events===source)toast('Не удалось загрузить фрагмент. Вернулись к доступной части ролика.');
  });
  source.addEventListener('youtubeSaved',event=>{
    if(events!==source||!room||!host())return;
    const {name,target}=JSON.parse(event.data);
    if(target==='library')toast('Сохранено на 3 дня · '+name);
    if($('library').open)openLibrary();
  });
  source.addEventListener('youtubeExpired',()=>{
    if(events===source)toast('Прошло 3 дня. Копия ролика YouTube удалена.');
  });
  source.addEventListener('youtube',event=>{
    if(events!==source||!room)return;
    room.youtube=JSON.parse(event.data);
    renderYoutube();
  });
  source.addEventListener('media',event=>{if(events===source)applyCatalog(JSON.parse(event.data));});
  source.addEventListener('watch',event=>{
    if(events!==source)return;
    const report=JSON.parse(event.data);
    if(report.version!==version)return;
    watchPositions.set(report.id,{...report,receivedAt:Date.now()});
    updateParticipantTime(report.id);
    if(room?.playback.phase==='buffering')updateBufferDisplay();
  });
  source.addEventListener('chat',event=>{
    if(events!==source)return;
    const message=JSON.parse(event.data);
    room.messages.push(message);
    room.messages=room.messages.slice(-80);
    addMessage(message);
  });
  source.addEventListener('signal',async event=>{
    if(source!==events)return;
    const data=JSON.parse(event.data);
    if(!room?.members.some(m=>m.id===data.from&&m.online)||data.from===session.id)return;
    if(data.signal.requestReset){
      const peer=peers.get(data.from);
      if(peer?.initiator&&Date.now()-peer.createdAt>=10000)resetPeer(data.from,true);
      return;
    }
    if(data.signal.reset){
      if(session.id>data.from)resetPeer(data.from);
      return;
    }
    try{await signal(data.from,data.signal);}
    catch(error){console.warn('WebRTC',error);$('call-note').textContent='Связь не установилась. Для некоторых сетей нужен TURN-сервер.';}
  });
}
function savedSession(roomId) {try{return JSON.parse(sessionStorage.getItem('together-session:'+roomId)||'null');}catch{return null;}}
function forgetSession(roomId){try{sessionStorage.removeItem('together-session:'+roomId);}catch{}}
async function enter(e){
  e?.preventDefault();if(joining||session)return;
  clearTimeout(retryJoin);
  joining=true;
  $('join-button').disabled=$('name').disabled=true;
  updateJoinButton();
  try {
    const old=requestedRoom?savedSession(requestedRoom):null;
    const name=$('name').value.trim();
    const profile=joinProfile(name,old);
    config=await fetch('/api/config',{signal:AbortSignal.timeout(12000)}).then(r=>{
      if(!r.ok)throw new TypeError('Не удалось подключиться к серверу');
      return r.json();
    });
    if(requestedRoom){
      const joinUrl='/api/rooms/'+encodeURIComponent(requestedRoom)+'/join';
      const previous=old||(name?savedReturn(requestedRoom,profile):null);
      try{
        session=await api(joinUrl,{...profile,...(previous?.token?{token:previous.token,resumeOnly:!old}:{})},false);
      }catch(error){
        if(error.status===410&&error.together){
          forgetSession(requestedRoom);clearReturn(requestedRoom);blockAutoJoin(requestedRoom);
          $('welcome-copy').textContent=error.message;
        }
        if(!previous||!error.together||!(error.status===401||!old&&error.status===409))throw error;
        forgetSession(requestedRoom);
        session=await api(joinUrl,profile,false);
      }
    }else session=await api('/api/rooms',profile,false);
    joinFailures=0;clearReturn(session.room);
    try{localStorage.removeItem('together-removed:'+session.room);}catch{}
    const temporary=profile.avatar&&profile.avatar!==session.avatar;
    const keepPreference=old&&storedProfile()?.avatar;
    const preferred=temporary?profile:session;
    rememberProfile(session,keepPreference?null:preferred);
    if(temporary)toast('Аватарка занята. Для этой комнаты выбрали другую. Твой выбор сохранён.');
    requestedRoom=session.room;history.replaceState(null,'','?room='+session.room);
    $('new-room').hidden=true;$('welcome').close();$('invite').disabled=false;$('leave-room').hidden=false;
    for(const key of ['mic','camera','call-mode','share-screen','share-audio','mute-call','mic-processing','mic-test','chat-input','send'])$(key).disabled=false;
    updateScreenButton();
    connect();if(!navigator.mediaDevices)$('call-note').textContent='Камера и микрофон доступны через HTTPS или localhost.';
  }catch(error){
    if(requestedRoom&&!session&&(['TypeError','SyntaxError','TimeoutError','AbortError'].includes(error.name)||
      error.status>=500||error.status===429||!error.together&&[401,404].includes(error.status))){
      scheduleJoinRetry();
      return;
    }
    $('welcome-copy').textContent=error.message;
    if(error.status===404){$('welcome-title').textContent='Эта комната недоступна';$('welcome-copy').textContent='Ссылка сохранена. Попроси ведущего проверить комнату или вернись на главную, чтобы создать новую.';$('join-button').textContent='Повторить вход';$('new-room').hidden=false;}
  }finally{
    joining=false;
    $('join-button').disabled=$('name').disabled=false;
    if($('join-button').textContent==='Входим…')updateJoinButton();
  }
}

function outgoingMedia(){
  return {screenActive:!!displayCapture,cameraActive:media.getVideoTracks().some(t=>t.enabled&&t.readyState==='live')};
}
function makePeer(id) {
  const pc = new RTCPeerConnection({iceServers:config.iceServers});
  const stream = new MediaStream();
  const initiator = session.id < id;
  const peer = {pc,stream,screen:new MediaStream(),createdAt:Date.now(),initiator,makingOffer:false,ignoreOffer:false,settingAnswer:false,polite:!initiator,candidates:[],signalQueue:Promise.resolve(),restarted:false,ready:false,helloAnswered:false,localCandidates:[],remoteCandidates:[],iceErrors:[],signalErrors:[]};
  peers.set(id, peer);
  if(pc.createDataChannel)installDelivery(id,peer);
  // Only the caller creates transceivers. The answerer reuses those from the offer.
  if(initiator)for(const slot of ['audio','video','screen','screenAudio']) {
    const source=streamForSlot(slot),kind=kindForSlot(slot);
    const track=source?.getTracks().find(item=>item.kind===kind&&item.readyState==='live');
    pc.addTransceiver(track||kind,{direction:'sendrecv',streams:source?[source]:[]});
  }
  pc.onicecandidate = event => {
    if (peers.get(id)===peer&&event.candidate) {peer.localCandidates.push(summarizeCandidate(event.candidate));command('signal',{to:id,signal:{candidate:event.candidate}}).catch(error => peer.signalErrors.push(error.message));}
  };
  pc.onicecandidateerror = event => {peer.iceErrors.push({code:event.errorCode,message:event.errorText,url:event.url});};
  pc.ontrack = event => {
    if(peers.get(id)!==peer)return;
    const slot=slotForTransceiver(pc,event.transceiver);
    const sharing=slot==='screen'||slot==='screenAudio';
    const incoming=sharing?peer.screen:stream;
    const refresh=()=>peers.get(id)!==peer?null:sharing?attachScreen(id,peer.screenActive?incoming:null):attach(id,incoming);
    incoming.addTrack(event.track);
    event.track.onunmute=refresh;
    event.track.onmute=refresh;
    event.track.onended=()=>{incoming.removeTrack(event.track);refresh();};
    refresh();
  };
  pc.onnegotiationneeded = async () => {
    if (!peer.ready || (!initiator && !pc.remoteDescription) || pc.signalingState !== 'stable' || peer.makingOffer) return;
    try {
      peer.makingOffer = true;
      await pc.setLocalDescription();
      await command('signal',{to:id,signal:{description:pc.localDescription}});
    } catch (error) {console.warn('Согласование звонка',error);}
    finally {peer.makingOffer = false;}
  };
  pc.onconnectionstatechange = () => {
    if(peers.get(id)!==peer)return;
    refreshPeerStatus(id,peer);
    if(pc.connectionState==='connected'){peer.restarted=false;peer.lostAt=null;}
    if (pc.connectionState === 'failed' && initiator && !peer.restarted) {peer.restarted = true;pc.restartIce();}
  };
  refreshPeerStatus(id,peer);
  command('signal',{to:id,signal:{hello:true,...outgoingMedia(),canShare:!!config.localSourceOwner}}).catch(() => {});
  return peer;
}
function signal(from, input) {
  const peer = peers.get(from) || makePeer(from);
  // Description changes and ICE candidates must be applied in arrival order.
  const operation = peer.signalQueue.then(() => applySignal(from,peer,input));
  peer.signalQueue = operation.catch(error => {peer.signalErrors.push(error.message);});
  return operation;
}
async function applySignal(from, peer, input) {
  const pc = peer.pc;
  if (pc.signalingState === 'closed') return;
  if(Number.isSafeInteger(input.screenAck)){
    if(peer.pendingScreen?.screenRevision===input.screenAck)peer.pendingScreen=null;
    return;
  }
  if(typeof input.screenActive==='boolean') {
    const revision=Number.isSafeInteger(input.screenRevision)?input.screenRevision:0;
    // Ignore a late hello or an old start arriving after a newer stop.
    if(!peer.screenRevision||revision>peer.screenRevision){
      peer.screenRevision=revision;
      if(typeof input.cameraActive==='boolean'&&input.cameraActive!==peer.cameraActive){
        peer.cameraActive=input.cameraActive;
        if(peer.stream.getVideoTracks().length)attach(from,peer.stream);
      }
      peer.screenActive=input.screenActive;
      if(peer.screen.getTracks().length)attachScreen(from,peer.screenActive?peer.screen:null);
    }
    if(revision)command('signal',{to:from,signal:{screenAck:revision}}).catch(()=>{});
  }
  if (input.hello) {
    peer.canShare=input.canShare===true;
    peer.ready = true;
    if (!peer.helloAnswered) {peer.helloAnswered = true;await command('signal',{to:from,signal:{hello:true,...outgoingMedia(),canShare:!!config.localSourceOwner}});}
    if (peer.initiator && !pc.localDescription && !peer.makingOffer) await pc.onnegotiationneeded();
    return;
  }
  if (input.description) {
    const description = input.description;
    const ready = !peer.makingOffer && (pc.signalingState === 'stable' || peer.settingAnswer);
    const collision = description.type === 'offer' && !ready;
    peer.ignoreOffer = !peer.polite && collision;
    if (peer.ignoreOffer) return;
    peer.settingAnswer = description.type === 'answer';
    try {await pc.setRemoteDescription(description);} finally {peer.settingAnswer = false;}
    for (const candidate of peer.candidates.splice(0)) await pc.addIceCandidate(candidate);
    if (description.type === 'offer') {
      for (const transceiver of pc.getTransceivers()) {
        if (transceiver.stopped) continue;
        transceiver.direction = 'sendrecv';
        const source=streamForSlot(slotForTransceiver(pc,transceiver));
        const track=source?.getTracks().find(t=>t.kind===transceiver.receiver.track.kind&&t.readyState==='live');
        transceiver.sender.setStreams?.(...(source?[source]:[]));
        await transceiver.sender.replaceTrack(track || null);
      }
      await pc.setLocalDescription();
      await command('signal',{to:from,signal:{description:pc.localDescription}});
    }
  } else if (input.candidate) {
    peer.remoteCandidates.push(summarizeCandidate(input.candidate));
    if (peer.ignoreOffer) return;
    if (pc.remoteDescription) await pc.addIceCandidate(input.candidate);
    else peer.candidates.push(input.candidate);
  }
}
setInterval(() => {for (const [id,peer] of peers) refreshPeerStatus(id,peer);}, 5000);

function kindForSlot(slot) {
  if(slot==='screen')return 'video';
  if(slot==='screenAudio')return 'audio';
  return slot;
}
function slotForTransceiver(pc,transceiver) {
  const kind=transceiver.receiver.track.kind;
  const tracks=pc.getTransceivers().filter(item=>item.receiver.track.kind===kind);
  if(tracks.indexOf(transceiver)>0)return kind==='video'?'screen':'screenAudio';
  return kind;
}
function streamForSlot(slot) {
  return slot==='screen'||slot==='screenAudio'?displayCapture:media;
}
function deviceError(error, kind) {
  const device = kind === 'video' ? 'камере' : 'микрофону';
  const messages = {
    NotAllowedError: `Нет доступа к ${device}. Разреши доступ в настройках сайта. Если сайт открыт внутри Codex, попробуй ту же ссылку в Chrome или Firefox.`,
    PermissionDeniedError: `Браузер запретил доступ к ${device}. Проверь разрешения сайта.`,
    NotFoundError: kind === 'video' ? 'Камера не найдена. Проверь подключение вебки.' : 'Микрофон не найден. Проверь подключение устройства.',
    DevicesNotFoundError: 'Браузер не нашёл нужное устройство.',
    NotReadableError: 'Браузер не смог запустить устройство. Закрой приложения, использующие камеру или микрофон, и попробуй снова. Во встроенном браузере попробуй открыть ссылку в Chrome.',
    TrackStartError: 'Устройство занято или недоступно. Закрой другие приложения с камерой и попробуй снова.',
    OverconstrainedError: 'Камера не поддерживает запрошенные настройки.',
    SecurityError: 'Этот браузер запрещает доступ к устройству. Открой HTTPS-ссылку в обычном Chrome или Firefox.',
    AbortError: 'Запуск устройства прервался. Попробуй включить его ещё раз.',
    TypeError: 'Захват камеры или микрофона недоступен в этом браузере. Открой HTTPS-ссылку в Chrome или Firefox.'
  };
  return (messages[error.name] || 'Не удалось включить устройство: ' + error.message) + ' [' + (error.name || 'Error') + ']';
}
async function sendTrack(kind, track) {
  const active = [...peers.values()].filter(peer => peer.pc.signalingState !== 'closed');
  const results = await Promise.allSettled(active.map(async peer => {
    peer.tuned=false;
    const display=kind==='screen'||kind==='screenAudio';
    const type=kind==='screen'?'video':kind==='screenAudio'?'audio':kind;
    const transceiver=peer.pc.getTransceivers().filter(t=>t.receiver.track.kind===type)[display?1:0];
    if(transceiver&&!transceiver.stopped)await transceiver.sender.replaceTrack(track);
    else if(!display&&track&&peer.pc.remoteDescription)peer.pc.addTrack(track,media);
  }));
  const failed = results.filter(result => result.status === 'rejected');
  if (failed.length) {
    console.warn('Отправка медиадорожки:', failed.map(result => result.reason));
    $('call-note').textContent = 'Устройство включено, но передать его одному из участников не удалось. Попробуйте перезайти в комнату.';
  }
}
function microphoneConstraints() {
  const processing=$('mic-processing').checked!==false;
  return {...($('audio-input').value?{deviceId:{exact:$('audio-input').value}}:{}),echoCancellation:processing,noiseSuppression:processing,autoGainControl:false};
}
async function recordMicTest() {
  const current=session,button=$('mic-test'),sample=$('mic-test-audio');
  if(!current)return;
  if(typeof MediaRecorder==='undefined'||!navigator.mediaDevices?.getUserMedia) {
    toast('Этот браузер не поддерживает тест микрофона.');
    return;
  }
  button.disabled=true;
  let track;
  try {
    sample.pause();
    track=media.getAudioTracks().find(item=>item.readyState==='live'&&item.enabled)?.clone();
    if(!track) {
      const source=await navigator.mediaDevices.getUserMedia({audio:microphoneConstraints(),video:false});
      track=source.getAudioTracks()[0];
    }
    if(session!==current)return;
    micTestTrack=track;
    const recorder=new MediaRecorder(new MediaStream([track]));
    const chunks=[];
    const recording=new Promise((resolve,reject)=>{
      recorder.ondataavailable=event=>chunks.push(event.data);
      recorder.onerror=()=>reject(new Error('Ошибка записи'));
      recorder.onstop=()=>resolve(new Blob(chunks,{type:recorder.mimeType}));
    });
    recorder.start();
    button.textContent='Запись 4 секунды…';
    const timer=setTimeout(()=>{if(recorder.state!=='inactive')recorder.stop();},4000);
    let audio;
    try{audio=await recording;}finally{clearTimeout(timer);}
    if(session!==current)return;
    if(micTestUrl)URL.revokeObjectURL(micTestUrl);
    micTestUrl=URL.createObjectURL(audio);
    sample.src=micTestUrl;
    sample.hidden=false;
  } catch {
    if(session===current)toast('Не удалось записать тест микрофона.');
  } finally {
    track?.stop();
    if(micTestTrack===track)micTestTrack=null;
    if(session===current) {
      button.textContent='Записать тест микрофона';
      button.disabled=false;
    }
  }
}
async function changeMicrophoneProcessing() {
  const input=$('mic-processing');
  const track=media.getAudioTracks().find(item=>item.readyState==='live');
  if(!track)return;
  const wasOn=track.enabled;
  media.removeTrack(track);
  track.stop();
  updateDevices();
  if(!wasOn)return;
  input.disabled=true;
  try {
    await toggle('audio');
  } finally {
    input.disabled=!session;
  }
}
async function toggle(kind) {
  const key = kind === 'audio' ? 'mic' : 'camera';
  const owner=typeof session==='undefined'?null:session;
  if (!navigator.mediaDevices?.getUserMedia) {
    const message = 'Этот браузер не предоставляет доступ к камере и микрофону. Открой HTTPS-ссылку в Chrome или Firefox.';
    $('call-note').textContent = message; toast(message); return;
  }
  $(key).disabled = true;
  try {
    for (const ended of media.getTracks().filter(t => t.readyState === 'ended')) media.removeTrack(ended);
    let track = media.getTracks().find(t => t.kind === kind);
    if (track) {
      track.enabled = !track.enabled;
      if (!track.enabled && kind === 'video') {
        media.removeTrack(track);
        track.stop();
        updateDevices();
        await sendTrack(kind, null);
      }
    } else {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia(kind === 'audio'
          ? {audio:microphoneConstraints(),video:false}
          : {audio:false,video:{...($('video-input').value?{deviceId:{exact:$('video-input').value}}:{}),width:{ideal:640},height:{ideal:360},frameRate:{ideal:20,max:30}}});
      } catch (error) {
        if (kind !== 'video' || error.name !== 'OverconstrainedError') throw error;
        stream = await navigator.mediaDevices.getUserMedia({audio:false,video:true});
      }
      if(owner&&session!==owner){for(const item of stream.getTracks())item.stop();return;}
      track = stream.getTracks().find(t => t.kind === kind);
      if (!track) throw new DOMException('Браузер не вернул медиадорожку', 'NotFoundError');
      media.addTrack(track);
      if(navigator.mediaDevices.enumerateDevices)loadDevices();
      track.onended = () => {media.removeTrack(track);updateDevices();sendTrack(kind,null);};
      updateDevices();
      $('call-note').textContent = 'Устройство включено · лучше слушать в наушниках';
      await sendTrack(kind, track);
    }
    updateDevices();
  } catch (error) {
    const message = deviceError(error, kind);
    $('call-note').textContent = message;
    toast(message);
    updateDevices();
  } finally { $(key).disabled = !!owner&&!session; }
}
function updateDevices(){
  for(const [kind,key] of [['audio','mic'],['video','camera']]){
    const on=media.getTracks().some(t=>t.kind===kind&&t.enabled&&t.readyState==='live');
    const changed=$(key).classList.contains('on')!==on;
    $(key).classList.toggle('on',on);
    $(key).querySelector('i').textContent=on?'вкл.':'выкл.';
    $(key).setAttribute('aria-pressed',String(on));
    if(kind==='video'&&changed)announceMedia();
  }
  attach(session.id,media);
}
function updateScreenButton() {
  const button=$('share-screen');
  const supported=!!navigator.mediaDevices?.getDisplayMedia;
  button.hidden=!supported;
  button.classList.toggle('on',!!displayCapture);
  button.setAttribute('aria-pressed',String(!!displayCapture));
  button.lastElementChild.textContent=displayCapture?'Остановить показ':'Показать экран';
  $('share-audio').disabled=!session||!!displayCapture||!supported;
  $('share-audio').closest('label').hidden=!supported;
}
async function stopScreenShare() {
  if(!displayCapture)return;
  const capture=displayCapture;
  displayCapture=null;
  for(const track of capture.getTracks())track.stop();
  updateScreenButton();
  if(session)attachScreen(session.id,null);
  await Promise.all([announceMedia(),sendTrack('screen',null),sendTrack('screenAudio',null)]);
}
// A successful POST only means the server received the message. The viewer
// may have lost SSE while the underlying video connection stayed alive.
let screenRevision=0;
async function sendScreenState(to,peer){
  const update=peer.pendingScreen;
  if(!update||peer.sendingScreen===update)return;
  peer.sendingScreen=update;
  try{await command('signal',{to,signal:update});}
  catch{} // repairCalls retries the latest unacknowledged state
  finally{if(peer.sendingScreen===update)peer.sendingScreen=null;}
}
function announceMedia() {
  // Send both flags in the same acknowledged update, including on reconnect.
  const update={...outgoingMedia(),screenRevision:++screenRevision};
  return Promise.all([...peers].map(([id,peer])=>{
    peer.pendingScreen=update;
    return sendScreenState(id,peer);
  }));
}
async function toggleScreenShare() {
  if(displayCapture){await stopScreenShare();return;}
  const current=session,button=$('share-screen');
  if(!current||!navigator.mediaDevices?.getDisplayMedia){
    toast('Демонстрация экрана доступна в поддерживаемом браузере по HTTPS.');
    return;
  }
  button.disabled=true;
  $('share-audio').disabled=true;
  const withAudio=$('share-audio').checked;
  const canExcludeOwnAudio=navigator.mediaDevices.getSupportedConstraints?.().restrictOwnAudio===true;
  try {
    const capture=await navigator.mediaDevices.getDisplayMedia({
      video:{width:{ideal:1280},frameRate:{ideal:20,max:30}},
      audio:withAudio?{restrictOwnAudio:true,suppressLocalAudioPlayback:false}:false,
      selfBrowserSurface:'exclude',
      surfaceSwitching:'exclude',
      systemAudio:withAudio&&canExcludeOwnAudio?'include':'exclude',
      windowAudio:withAudio&&canExcludeOwnAudio?'window':'exclude'
    });
    const video=capture.getVideoTracks()[0];
    if(session!==current||!video){for(const track of capture.getTracks())track.stop();return;}
    const surface=video.getSettings().displaySurface;
    let excludedUnsafeAudio=false;
    for(const track of capture.getAudioTracks()) {
      if(!withAudio||surface!=='browser'&&track.getSettings().restrictOwnAudio!==true) {
        excludedUnsafeAudio=withAudio;
        capture.removeTrack(track);track.stop();
      }
    }
    if('contentHint' in video)video.contentHint='detail';
    displayCapture=capture;
    video.addEventListener('ended',()=>{if(displayCapture===capture)stopScreenShare();},{once:true});
    updateScreenButton();
    attachScreen(current.id,capture);
    focusedTile=screenCards.get(current.id)||null;
    setCallView(true);
    await Promise.all([announceMedia(),sendTrack('screen',video),sendTrack('screenAudio',capture.getAudioTracks()[0]||null)]);
    if(excludedUnsafeAudio) {
      $('call-note').textContent='Показ идёт без звука: браузер не смог исключить звук Together. Для передачи звука выбери отдельную вкладку или обнови Chrome.';
    } else if(!withAudio) {
      $('call-note').textContent='Демонстрация без звука.';
    } else if(capture.getAudioTracks().length) {
      $('call-note').textContent='Демонстрация со звуком. Звук Together исключён.';
    } else {
      $('call-note').textContent='Браузер передал только видео. Для звука включи его передачу в окне выбора экрана или выбери вкладку браузера.';
    }
  } catch(error) {
    if(error.name!=='NotAllowedError')toast('Не удалось запустить демонстрацию экрана.');
  } finally {button.disabled=!session;$('share-audio').disabled=!session||!!displayCapture;}
}
function getLibraryKey() {
  const generated=[...crypto.getRandomValues(new Uint8Array(24))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
  try {
    const saved=localStorage.getItem('together-library');
    if(/^[a-f0-9]{48}$/.test(saved||''))return saved;
    localStorage.setItem('together-library',generated);
  }catch{}
  return generated;
}
function fileSize(bytes) {
  if(!bytes)return '0 МБ';
  return bytes>=1024**3?(bytes/1024**3).toFixed(1)+' ГБ':Math.max(1,Math.round(bytes/1024**2))+' МБ';
}
function uploadFile(file) {
  if(!host()||!connected||upload||libraryBusy||!file)return;
  if(file.size>config.maxBytes){toast(`Максимальный размер — ${Math.round(config.maxBytes/1024**3)} ГБ`);return;}
  if(!file.size){toast('Файл пустой');return;}
  const xhr=new XMLHttpRequest();
  upload=xhr;
  access();
  $('upload-panel').hidden=false;
  $('upload-name').textContent=file.name;
  $('upload-progress').style.width='0%';
  $('upload-status').textContent='Сохраняю видео…';
  xhr.open('POST',endpoint('upload'));
  xhr.setRequestHeader('Authorization','Bearer '+session.token);
  xhr.setRequestHeader('X-Library-Key',libraryKey);
  xhr.setRequestHeader('X-File-Name',encodeURIComponent(file.name));
  xhr.setRequestHeader('Content-Type','application/octet-stream');
  xhr.upload.onprogress=event=>{
    if(!event.lengthComputable)return;
    const percent=Math.round(event.loaded/event.total*100);
    $('upload-progress').style.width=percent+'%';
    $('upload-status').textContent=percent===100?'Сохраняю видео…':`Загрузка · ${percent}%`;
  };
  xhr.onload=()=>{
    if(xhr.status>=200&&xhr.status<300){toast('Видео добавлено в библиотеку');return;}
    let message='Не удалось загрузить видео';
    try{message=JSON.parse(xhr.responseText).error||message;}catch{}
    toast(message);
  };
  xhr.onerror=()=>toast('Соединение прервалось. Попробуй загрузить файл заново.');
  xhr.onabort=()=>toast('Загрузка отменена');
  xhr.onloadend=()=>{upload=null;$('upload-panel').hidden=true;$('file').value='';access();};
  xhr.send(file);
}
$('diagnostics').ontoggle=async()=>{if($('diagnostics').open)$('diagnostics-output').value=await connectionReport();};
$('copy-diagnostics').onclick=async()=>{const report=await connectionReport();$('diagnostics-output').value=report;try{await navigator.clipboard.writeText(report);toast('Диагностика скопирована. Отправь её в чат.');}catch{$('diagnostics-output').select();toast('Нажми Ctrl+C, чтобы скопировать отчёт');}};
$('new-room').onclick=()=>{clearTimeout(retryJoin);if(joining)return;if(requestedRoom)forgetSession(requestedRoom);requestedRoom=null;history.replaceState(null,'','/');$('welcome-title').textContent='Твой вечер начинается здесь.';$('welcome-copy').textContent='Создай комнату и отправь друзьям новую ссылку.';updateJoinButton();$('new-room').hidden=true;};
$('host-selector').onchange=()=>transferHost($('host-selector').value);
$('leave-room').onclick=()=>leaveRoom();
installProfiles();
$('invite').onclick=async()=>{
  const roomId=session?.room;
  if(!roomId)return;
  let address;
  try{address=await fetch('/api/address',{signal:AbortSignal.timeout(5000)}).then(response=>response.json());}
  catch{toast('Не удалось получить ссылку');return;}
  if(session?.room!==roomId)return;
  if(!address.url&&address.sharing){toast(address.notice||'Публичная ссылка пока недоступна. Проверь окно запуска.');return;}
  const link=new URL('/',address.url||location.origin);
  link.searchParams.set('room',roomId);
  try {
    await navigator.clipboard.writeText(link.href);
    toast(!address.url&&['localhost','127.0.0.1'].includes(location.hostname)?
      'Скопирована локальная ссылка. Для друзей через интернет запусти npm run share.':'Ссылка скопирована');
  }catch{prompt('Скопируй ссылку на комнату',link.href);}
};
$('pick').onclick=$('replace').onclick=openLibrary;
$('library-close').onclick=()=>$('library').close();
$('library-upload').onclick=()=>{$('library').close();$('file').click();};
$('file').onchange=()=>uploadFile($('file').files[0]);
$('cancel-upload').onclick=()=>upload?.abort();
$('screen').ondragover=event=>event.preventDefault();
$('screen').ondrop=event=>{event.preventDefault();uploadFile(event.dataTransfer.files[0]);};

$('play').onclick=requestPlayPause;
if(navigator.mediaSession?.setActionHandler){
  // Headset and system controls send explicit actions, never a toggle.
  navigator.mediaSession.setActionHandler('pause',pauseRoom);
  navigator.mediaSession.setActionHandler('play',()=>{
    if(!version||!connected)return;
    if(!playbackIntent())requestPlayPause();
    else if(autoplayBlocked)$('enable-play').click();
    else syncPlayback();
  });
}
$('back').onclick=()=>seekBy(-10);
$('seek').onpointerdown=()=>{isScrubbing=host();};
$('seek').oninput=()=>{isScrubbing=true;updateTime();};
$('seek').onchange=()=>{
  const position=Number($('seek').value);
  isScrubbing=false;
  seekTo(position);
};
function stopScrubbing(){if(isScrubbing){isScrubbing=false;updateTime();}}
$('seek').onblur=stopScrubbing;
$('seek').onpointercancel=stopScrubbing;
window.addEventListener('pointerup',()=>setTimeout(stopScrubbing,0));

const timeline=$('seek').parentElement,seekPreview=$('seek-preview');
timeline.addEventListener('pointermove',event=>{
  const duration=streamCatalog?.duration||room?.video?.youtubeDuration||(Number.isFinite(movie.duration)?movie.duration:0);
  if(!version||duration<=0)return;
  const {left,width}=timeline.getBoundingClientRect();
  if(width<=15)return;
  const offset=Math.max(0,Math.min(width,event.clientX-left));
  const ratio=Math.max(0,Math.min(1,(offset-7.5)/(width-15)));
  seekPreview.querySelector('span').textContent=time(ratio*duration);
  drawPreview(ratio);
  seekPreview.style.left=Math.max(seekPreview.offsetWidth/2||80,Math.min(width-(seekPreview.offsetWidth/2||80),offset))+'px';
  seekPreview.hidden=false;
});
timeline.addEventListener('pointerleave',()=>{seekPreview.hidden=true;});

movie.addEventListener('timeupdate',updateTime);
movie.addEventListener('loadedmetadata',()=>{
  sourceLoading=false;
  sourceFailed=false;
  syncPlayback(true);
  updateBufferDisplay();
  scheduleWatch();
});
movie.addEventListener('error',()=>{
  if(!version||room?.video?.anime||!currentStream||streamPlayer)return;
  sourceLoading=false;
  sourceFailed=true;
  const source=mediaSource;
  useQuality(qualityPreference,true);
  if(mediaSource===source&&movie.error?.code===MediaError.MEDIA_ERR_NETWORK)retryMedia();
  updateBufferDisplay();
  scheduleWatch();
});
movie.addEventListener('loadeddata',()=>{mediaRetryCount=0;});
movie.addEventListener('ended',()=>{
  if(room?.video?.growing){scheduleWatch();return;}
  if(filmEnded())writePlayback('ended',movie.duration+(room.video.offset||0),room.playback.sequence);
  scheduleWatch();
});
movie.addEventListener('seeking',stopPreload);
for(const event of ['play','pause','waiting','playing','seeking','seeked','canplay','progress'])movie.addEventListener(event,()=>{
  if(room?.video?.anime)return;
  if(event==='play'&&nativeFilmControls()&&!movie.paused&&connected&&!sourceLoading&&!unlocking&&
      !playAttempt&&!heldPlayback&&!movie.error){
    autoplayBlocked=false;
    if(room?.playback.phase==='paused')requestPlayPause();
  }
  if(event==='seeked'){
    const internal=internalSeek?.version===version&&Math.abs(movie.currentTime-internalSeek.target)<.5;
    internalSeek=null;
    if(!internal&&nativeFilmControls()&&host()&&connected&&!sourceLoading&&!unlocking&&!pendingSeek&&
        !movie.ended&&Math.abs(movie.currentTime+(room.video.offset||0)-targetPosition())>.6){
      seekTo(movie.currentTime+(room.video.offset||0));
      return;
    }
  }
  if(event==='pause'&&movie.paused&&connected&&!sourceLoading&&!unlocking&&!movie.ended&&
     !autoplayBlocked&&!sourceFailed&&!movie.error&&room?.playback.phase==='playing'&&
     serverNow()>=room.playback.at&&!heldPlayback){
    if(changingView())syncPlayback();
    else if(playedVersion===version&&!movie.seeking&&(iphone||movie.readyState>=3)){
      if(iphone&&nativeFullscreen&&!inFilmPip())deferFullscreenPause();
      else pauseRoom();
    }
  }
  if(event==='playing'&&room?.playback.phase==='playing'&&!unlocking){
    playedVersion=version;
    if(viewChange?.pendingPause&&!movie.paused)viewChange=null;
  }
  if(event==='seeked'||event==='canplay')syncPlayback();
  updateBufferDisplay();
  scheduleWatch();
});
$('enable-play').onclick=async()=>{
  if(animePlayer){animePlayer.retry();return;}
  if(unlocking)return;
  unlocking=true;
  const source=mediaSource;
  let timeout;
  try {
    if(autoplayBlocked&&room?.playback.phase==='playing'&&movie.readyState>0){
      const target=Math.max(0,targetPosition()-(room.video.offset||0));
      if(Math.abs(target-movie.currentTime)>.4)moveFilmClock(target);
    }
    await Promise.race([movie.play(),new Promise((_,reject)=>{
      timeout=setTimeout(()=>reject(new Error('timeout')),8000);
    })]);
    if(source===mediaSource)autoplayBlocked=false;
  }catch(error){
    if(source===mediaSource){
      if(error.message==='timeout'){
        autoplayBlocked=false;
        retryMedia();
      }else{
        autoplayBlocked=error.name==='NotAllowedError';
        toast('Не удалось включить просмотр');
      }
    }
  }finally {
    clearTimeout(timeout);
    unlocking=false;
    if(source===mediaSource)syncPlayback(true);
    updateBufferDisplay();
    scheduleWatch();
  }
};
function setFilmMuted(muted){
  mutedForAutoplay=false;
  movie.muted=muted;
  animePlayer?.volume();
  updateFilmSound();
}
$('mute').onclick=()=>setFilmMuted(!movie.muted);
$('unmute-film').onclick=()=>setFilmMuted(false);
$('volume').oninput=()=>{movie.volume=Number($('volume').value);setFilmMuted(false);};
$('quality').onchange=()=>{
  unavailableVariants.clear();
  qualityPreference=$('quality').value;
  if(qualityPreference==='auto'&&audioChoice){
    qualityPreference=streamCatalog.variants.find(v=>v.audio===audioChoice).id;
    $('quality').value=qualityPreference;
  }
  useQuality(qualityPreference);
};

const player=$('player'),controls=player.querySelector('.controls');
function fullscreen(){return document.fullscreenElement===player||player.classList.contains('fullscreen-fallback');}
function hideFullscreenControls() {
  if(!fullscreen()||isScrubbing||participantsOpen||controls.querySelector(':focus-visible'))return;
  player.classList.add('idle-controls');
  seekPreview.hidden=true;
}
function showFullscreenControls() {
  clearTimeout(fullscreenTimer);
  player.classList.remove('idle-controls');
  if(fullscreen())fullscreenTimer=setTimeout(hideFullscreenControls,controlsIdleMs);
}
function fullscreenChanged() {
  refreshParticipantDrawer();
  $('fullscreen').setAttribute('aria-label',fullscreen()?'Выйти из полного экрана':'На весь экран');
}
$('fullscreen').onclick=async()=>{
  beginViewChange();
  if(callView)setCallView(false);
  if(player.classList.contains('fullscreen-fallback')) {
    player.classList.remove('fullscreen-fallback');
    document.body.classList.remove('fullscreen-open');
    fullscreenChanged();
    return;
  }
  if(document.fullscreenElement===player){
    await document.exitFullscreen().catch(()=>toast('Не удалось свернуть плеер'));
    return;
  }
  if(iphone&&version&&!room.video.anime&&movie.readyState>=1){
    try{
      if(movie.webkitEnterFullscreen&&movie.webkitSupportsFullscreen!==false){
        movie.webkitEnterFullscreen();
        return;
      }
      if(movie.webkitSetPresentationMode&&movie.webkitSupportsPresentationMode?.('fullscreen')){
        movie.webkitSetPresentationMode('fullscreen');
        return;
      }
    }catch{} // Keep Together's fullscreen available when Safari refuses the request.
  }
  if(player.requestFullscreen&&document.fullscreenEnabled!==false){
    try{await player.requestFullscreen();return;}catch{}
  }
  player.classList.add('fullscreen-fallback');
  document.body.classList.add('fullscreen-open');
  fullscreenChanged();
};
let nativeFullscreen=false;
function inFilmPip(){
  return iphone&&(movie.webkitPresentationMode==='picture-in-picture'||document.pictureInPictureElement===movie);
}
function nativeFilmControls(){
  return iphone&&(nativeFullscreen||movie.webkitDisplayingFullscreen||movie.webkitPresentationMode==='fullscreen'||inFilmPip());
}
function safariPip(){
  return !!movie.webkitSetPresentationMode&&movie.webkitSupportsPresentationMode?.('picture-in-picture');
}
function refreshFilmPresentation(){
  const button=$('film-pip'),active=inFilmPip();
  button.hidden=!iphone||!version||!!room?.video?.anime||movie.readyState<1||
    !(active||safariPip()||document.pictureInPictureEnabled&&movie.requestPictureInPicture);
  button.setAttribute('aria-pressed',String(active));
  button.title=active?'Вернуть видео на страницу':'Мини-плеер';
  button.setAttribute('aria-label',button.title);
}
$('film-pip').onclick=async()=>{
  try{
    if(document.pictureInPictureElement===movie&&document.exitPictureInPicture)await document.exitPictureInPicture();
    else if(safariPip()||movie.webkitPresentationMode==='picture-in-picture'){
      movie.webkitSetPresentationMode(inFilmPip()?'inline':'picture-in-picture');
    }else await movie.requestPictureInPicture();
  }catch{toast('Не удалось переключить мини-плеер. Попробуй ещё раз во время просмотра.');}
};
for(const name of ['loadedmetadata','canplay','emptied','webkitpresentationmodechanged','webkitbeginfullscreen',
  'webkitendfullscreen','enterpictureinpicture','leavepictureinpicture']){
  movie.addEventListener(name,()=>{
    if(!iphone)return;
    const modeChanged=name==='webkitpresentationmodechanged';
    if(name==='emptied'||name==='enterpictureinpicture'||modeChanged&&inFilmPip()){
      nativeFullscreen=false;
      viewChange=null;
    }else if(name==='webkitbeginfullscreen'||modeChanged&&movie.webkitPresentationMode==='fullscreen'){
      if(!nativeFullscreen)viewChange=null;
      nativeFullscreen=true;
    }else if(nativeFullscreen&&(name==='webkitendfullscreen'||modeChanged&&movie.webkitPresentationMode==='inline')){
      nativeFullscreen=false;
      returnToInline();
    }
    refreshFilmPresentation();
    // Report PiP before iOS can suspend the page.
    if(inFilmPip()&&!watchBusy){
      clearTimeout(watchTimer);
      shareWatchPosition();
    }else scheduleWatch();
  });
}
document.addEventListener('fullscreenchange',()=>{
  beginViewChange();
  if(expandedScreen&&!expandedScreen.classList.contains('screen-fullscreen-fallback')&&document.fullscreenElement!==expandedScreen){expandedScreen.querySelector('.screen-expand')?.setAttribute('aria-label','Развернуть демонстрацию на весь экран');expandedScreen=null;screenReturn=null;}
  fullscreenChanged();
  renderStage();
});
$('participants-toggle').onclick=()=>setParticipantsOpen(!participantsOpen);
$('participants-close').onclick=()=>setParticipantsOpen(false);

player.addEventListener('pointermove',event=>{
  if(!fullscreen()||event.pointerType==='touch')return;
  const bottom=player.getBoundingClientRect().bottom;
  if(event.clientY>=bottom-115||!player.classList.contains('idle-controls'))showFullscreenControls();
});
player.addEventListener('pointerdown',event=>{
  if(fullscreen()&&(event.pointerType==='touch'||controls.contains(event.target)))showFullscreenControls();
});
controls.addEventListener('focusout',()=>{if(fullscreen())showFullscreenControls();});
movie.ondblclick=event=>{
  const bounds=movie.getBoundingClientRect(),side=(event.clientX-bounds.left)/bounds.width;
  if(event.sourceCapabilities?.firesTouchEvents)return;
  if(host()&&(side<0.33||side>0.67))seekBy(side<0.33?-10:10);
  else $('fullscreen').click();
};
$('enable-audio').onclick=async()=>{const results=await Promise.allSettled([...cards.values(),...screenCards.values()].flatMap(card=>[...card.querySelectorAll('audio')]).map(audio=>audio.play()));$('enable-audio').hidden=results.every(result=>result.status==='fulfilled');};
$('mic-test').onclick=recordMicTest;
$('mic-processing').onchange=changeMicrophoneProcessing;
$('mute-call').onclick=()=>setCallMuted(!callMuted);
$('movie-mode').onclick=()=>setCallView(false);
$('call-mode').onclick=()=>{focusedTile=null;setCallView(true);};
$('call-focus').onchange=event=>{
  beginViewChange();
  focusedTile=event.target.value===''?null:[...cards.values(),...screenCards.values()][Number(event.target.value)]||null;
  renderCallLayout();
};
$('share-screen').onclick=toggleScreenShare;
$('camera-window').onclick=toggleCameraWindow;
$('mic').onclick=()=>toggle('audio');$('camera').onclick=()=>toggle('video');$('chat-form').onsubmit=async e=>{e.preventDefault();const input=$('chat-input'),text=input.value.trim();if(!text)return;input.value='';try{await command('chat',{text});}catch(error){input.value=text;toast(error.message);}};
// Reserve player keys even when a mouse click left focus on a button.
// Cancel the native activation on every keydown, including auto-repeat.
window.addEventListener('keydown',event=>{
  if(event.defaultPrevented||event.isComposing||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||
      document.querySelector('dialog[open]'))return;
  if(fullscreen())showFullscreenControls();
  if(event.key==='Escape'){
    if(!$('mini-chat').hidden)chatOverlay(false);
    else if(expandedScreen?.classList.contains('screen-fullscreen-fallback'))closeScreenFullscreen();
    else if(player.classList.contains('fullscreen-fallback'))$('fullscreen').click();
    return;
  }
  const target=document.activeElement;
  if(!session||target?.isContentEditable||
      target?.closest('input:not(#volume):not(#seek), textarea, select, [role="textbox"]'))return;
  const key=event.code;
  if(key==='KeyM'||key==='KeyC'){
    if(key==='KeyC'&&$('stage-dock').hidden)return;
    event.preventDefault();
    if(event.repeat)return;
    if(key==='KeyM')$('mic').click();
    else{$('show-cameras').click();wakeStage();}
    return;
  }
  if(key==='KeyF'){
    event.preventDefault();
    if(event.repeat)return;
    if(expandedScreen)closeScreenFullscreen();
    else if(!callView)$('fullscreen').click();
    else if(focusedTile?.classList.contains('screen-tile'))openScreenFullscreen(focusedTile);
    return;
  }
  if(!version)return;
  if(key==='Space'||key==='KeyK'){
    event.preventDefault();
    if(connected&&!event.repeat)requestPlayPause();
  }else if(key==='ArrowLeft'||key==='ArrowRight'){
    event.preventDefault();
    if(connected&&host()&&!event.repeat)seekBy(key==='ArrowRight'?10:-10);
  }else if(key==='ArrowUp'||key==='ArrowDown'){
    event.preventDefault();
    const volume=$('volume');
    if(key==='ArrowUp')volume.stepUp();
    else volume.stepDown();
    volume.dispatchEvent(new Event('input'));
  }
});
window.addEventListener('pagehide',event=>{
  stopPreload();clearSessionParts();
  cameraWindow?.close();
  if(event.persisted)return;
  for(const track of [...media.getTracks(),...(displayCapture?.getTracks()||[])])track.stop();
});
function resumeConnection() {
  if(!session)return;
  if(!connected||!events||events.readyState!==EventSource.OPEN||Date.now()-lastRoomEvent>12000) {
    clearTimeout(reconnectTimer);reconnectTimer=null;
    reconnect('heartbeat_timeout');
    return;
  }
  syncPlayback();scheduleWatch();
}
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden)resumeConnection();
});
window.addEventListener('online',resumeConnection);
window.addEventListener('offline',()=>{
  // VPN route changes can emit offline even while the local server is healthy.
  // SSE, watch and the heartbeat still detect actual failures on loopback.
  if(!['127.0.0.1','localhost','[::1]'].includes(location.hostname))reconnect('watch_network');
});
setInterval(()=>{if(events&&Date.now()-lastRoomEvent>12000)reconnect('heartbeat_timeout');if(version){syncPlayback();updateBufferDisplay();}},1000);
setInterval(()=>{if(connected)syncClock();},60000);

$('connection').onclick=$('retry-now').onclick=()=>{
  if(!session||probing)return;
  clearTimeout(reconnectTimer);reconnectTimer=null;reconnectAttempt=0;
  reconnect('manual');
};
$('claim-host').onclick=()=>command('claimhost',{}).catch(error=>toast(error.message));
installStage();
installDevices();
installControls();
installLibrary();
const animePicker=installAnime();
const youtubePicker=installYoutube();
const watchlistUI=installWatchlist();
