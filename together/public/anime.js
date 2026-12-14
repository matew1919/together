'use strict';
let animePlayer=null;

function installAnime(){
  const dialog=$('anime'),query=$('anime-query'),results=$('anime-results'),status=$('anime-status');
  const choice=$('anime-choice'),fields=$('anime-fields'),dub=$('anime-dub'),episode=$('anime-episode');
  const source=$('anime-source'),hosted=()=>source.value==='libria';
  const currentAnime=()=>hosted()?room.video?.libria:room.video?.anime;
  const animeCommand=input=>command('anime',{...input,source:source.value});
  let generation=0,timer,shows=[],selection,busy=false;
  function cancel(){
    clearTimeout(timer);
    generation++;
  }
  function showResults(){
    cancel();
    choice.hidden=true;
    results.hidden=false;
    status.textContent=shows.length?'':'Введи не меньше двух символов.';
  }
  function row(show,button){
    const el=document.createElement(button?'button':'div');
    el.className='anime-row';
    if(show.poster){
      const img=document.createElement('img');
      img.alt='';img.loading='lazy';img.src=show.poster;img.onerror=()=>img.remove();
      el.append(img);
    }
    const title=document.createElement('strong'),caption=document.createElement('small');
    title.textContent=show.title;
    caption.textContent=[show.year,show.type].filter(Boolean).join(' · ');
    title.append(caption);el.append(title);
    if(button)el.onclick=()=>choose(show);
    return el;
  }
  function search(delay){
    shows=[];results.replaceChildren();showResults();
    const q=query.value.trim(),ticket=generation;
    if(q.length<2)return;
    status.textContent=hosted()?'Ищем в AniLibria…':'Ищем в YummyAnime…';
    timer=setTimeout(async()=>{
      try{
        const data=await animeCommand({action:'search',query:q});
        if(ticket!==generation)return;
        shows=data.shows;
        results.replaceChildren(...shows.map(show=>row(show,true)));
        status.textContent=shows.length?'Выбери тайтл':'Ничего не нашлось. Попробуй другое название.';
      }catch(e){if(ticket===generation)status.textContent=e.message;}
    },delay);
  }
  function updateResume(){
    const saved=selection?.positions?.[episode.value];
    $('anime-resume').hidden=!saved;
    if(saved)$('anime-resume').textContent='Продолжить с '+time(saved);
    $('anime-select').textContent=saved?'Смотреть сначала':'Смотреть вместе ▶';
    $('anime-select').classList.toggle('primary',!saved);
  }
  function refreshEpisodes(preferred){
    const list=selection.episodes.filter(e=>e.dub===dub.value);
    episode.replaceChildren(...list.map(e=>new Option(e.number,e.videoId)));
    const current=preferred||currentAnime();
    const match=current&&(current.showId||current.id)===selection.show.id&&
      (list.find(e=>e.videoId===current.videoId)||list.find(e=>e.number===current.number));
    if(match)episode.value=match.videoId;
    updateResume();
  }
  async function choose(show,preferred){
    cancel();
    const ticket=generation;
    selection=null;
    $('anime-plan').hidden=true;
    status.textContent='Ищем серии и озвучки…';
    results.hidden=true;choice.hidden=false;fields.hidden=true;
    $('anime-show').replaceChildren(row(show,false));
    try{
      const data=await animeCommand({action:'episodes',id:show.id,withProgress:!!config.localSourceOwner});
      if(ticket!==generation)return;
      selection=data;
      $('anime-plan').hidden=!config.localSourceOwner;
      $('anime-plan').textContent='＋ В планы';
      if(!data.episodes.length){status.textContent=hosted()?'Нет потока AniLibria. Можно проверить другой источник.':'У этого аниме пока нет серий в Aksor.';return;}
      const dubs=[...new Set(data.episodes.map(e=>e.dub))];
      dub.replaceChildren(...dubs.map(name=>new Option(name,name)));
      dub.value=[preferred?.dub,currentAnime()?.dub,'AniLibria'].find(name=>dubs.includes(name))||dubs[0];
      refreshEpisodes(preferred);fields.hidden=false;status.textContent='';
    }catch(e){if(ticket===generation)status.textContent=e.message;}
  }
  $('anime-open').onclick=()=>{
    dialog.showModal();
    if(currentAnime()&&!query.value){
      query.value=currentAnime().title;
      search(0);
    }
    query.focus();query.select();
  };
  $('anime-close').onclick=()=>dialog.close();
  dialog.onclose=()=>{cancel();if(!fields.hidden)return;showResults();};
  $('anime-back').onclick=()=>shows.length?showResults():search(0);
  function sourceHelp(){
    $('anime-help').textContent=hosted()?'Серию загружает компьютер хоста. Гостям нужен только доступ к комнате.':
      'Другие озвучки. Внешний плеер Aksor должен открываться у каждого участника.';
  }
  source.onchange=()=>{sourceHelp();selection=null;search(0);};
  query.oninput=()=>search(350);
  $('anime-search').onsubmit=e=>{e.preventDefault();search(0);};
  dub.onchange=()=>refreshEpisodes({showId:selection.show.id,number:episode.selectedOptions[0]?.text});
  episode.onchange=updateResume;
  $('anime-plan').onclick=async()=>{
    if(!selection)return;
    const show=selection.show,ticket=generation;
    $('anime-plan').disabled=true;
    try{
      const data=await command('watchlist',{action:'add',kind:'anime',source:source.value,
        showId:show.id,title:show.title,poster:show.poster});
      if(ticket===generation)$('anime-plan').textContent=data.duplicate?'Уже в списке':'✓ В планах';
    }catch(error){if(ticket===generation)status.textContent=error.message;}
    finally{$('anime-plan').disabled=false;}
  };
  $('anime-resume').onclick=()=>select(true);
  $('anime-select').onclick=()=>select(false);
  async function select(resume){
    if(busy||!selection||!episode.value)return;
    busy=true;
    const inputs=[source,query,dub,episode,$('anime-back'),$('anime-select'),$('anime-resume'),...dialog.querySelectorAll('button[type=submit]')];
    for(const field of inputs)field.disabled=true;
    status.textContent=hosted()?'Хост проверяет и загружает начало серии…':'Подключаем плеер…';
    const current=session;
    try{
      await animeCommand({action:'select',id:selection.show.id,videoId:Number(episode.value),resume,version:version??null});
      if(session===current){status.textContent='';dialog.close();setCallView(false);}
    }catch(e){if(current===session)status.textContent=e.message;}
    finally{busy=false;for(const field of inputs)field.disabled=false;}
  };
  $('anime-reload').onclick=()=>{if(room?.video?.anime)mountAnime(room.video.anime);};
  return item=>{
    if(busy)return;
    source.value=item.source||'libria';
    sourceHelp();
    query.value=item.title;
    shows=[];results.replaceChildren();selection=null;
    dialog.showModal();
    if(item.showId)choose({id:item.showId,title:item.title,poster:item.poster},item);
    else search(0);
  };
}

function updateAnimeRate(){
  const enabled=room.members.filter(m=>m.online).every(m=>watchPositions.get(m.id)?.precise);
  $('rate').disabled=!host()||!connected||!enabled;
  $('rate').title=enabled?'Скорость для всей комнаты':'Для смены скорости всем нужен модуль Together для Aksor';
}
function unmountAnime(){
  animePlayer?.destroy();animePlayer=null;
  $('anime-frame').hidden=true;
  $('anime-tools').hidden=true;
  $('quality').hidden=false;
  $('downloads').hidden=false;
  $('rate').title='Скорость для всей комнаты';
}
function mountAnime(anime,attempt=0){
  animePlayer?.destroy();
  $('anime-frame').hidden=false;
  $('anime-tools').hidden=false;
  $('movie-tools').hidden=true;
  $('quality').hidden=true;
  $('downloads').hidden=true;
  currentStream='aksor';
  sourceLoading=false;
  streamCatalog={duration:anime.duration,variants:[]};
  $('movie-detail').textContent='YummyAnime · Aksor';
  animePlayer=createAnimePlayer(anime,attempt);
  scheduleWatch();
}

// The standard iframe reports the playhead but not buffered ranges. Verify a
// short interval muted, then rewind. Never present this as a measured buffer.
function createAnimePlayer(anime,attempt){
  const origin='https://player.aksor.tv',container=$('anime-frame');
  const frame=document.createElement('iframe');
  frame.title=anime.title+' · '+anime.number;
  frame.allow='autoplay; fullscreen';
  frame.setAttribute('sandbox','allow-scripts allow-same-origin allow-presentation');
  frame.tabIndex=-1;
  frame.referrerPolicy='no-referrer';
  let duration=anime.duration,loaded=false,position=0,paused=true,ended=false;
  let phase='',sequence=-1,mode='load',anchor=0,checked=0,ahead=0,precise=false;
  let sent=0,lastTick=0,lastProgress=performance.now(),lastSample=0,seekSent=0,rate=1;
  let waiting=true,commanded=false,blocked=false,failed=false,preciseSeeking=false;
  let retries=0,renew,startAt,needsTap=false;
  function refresh(){
    if(renew||failed)return;
    stop();waiting=true;
    if(attempt>=2){failed=true;scheduleWatch();return;}
    renew=setTimeout(()=>{
      renew=null;
      if(connected&&container.contains(frame))mountAnime(anime,attempt+1);
    },500);
  }
  function send(key,value){frame.contentWindow?.postMessage({key,value},origin);}
  function volume(quiet=false){
    quiet=quiet||mode==='warm'||mode==='return';
    send('player_set_volume',{muted:quiet||movie.muted,volume:quiet?0:movie.volume});
  }
  function stop(){
    send('player_pause');
    commanded=false;
  }
  function seek(t){
    seekSent=performance.now();
    send('player_seek',t);
    // Aksor does not emit time updates for the first second.
    if(t<1&&!precise)position=t;
    ended=false;
  }
  function start(quiet){
    volume(quiet);
    send('player_play');
    commanded=true;sent=performance.now();
  }
  function rewind(){
    mode='return';
    stop();seek(anchor);
    lastProgress=performance.now();
  }
  function hold(){
    clearTimeout(startAt);
    stop();mode='hold';sequence=-1;waiting=true;checked=0;
    container.classList.remove('preparing','unlock');
  }
  function prepare(){
    const now=performance.now();
    lastProgress=now;retries=0;blocked=false;failed=false;waiting=true;
    container.classList.remove('unlock');
    stop();
    anchor=Math.min(duration,room.playback.position);
    checked=0;
    if(phase==='buffering'&&needsTap){
      mode='hold';blocked=true;
      return;
    }
    if(phase==='paused'||precise){
      mode='hold';container.classList.remove('preparing');
      if(Math.abs(position-anchor)>.12)seek(anchor);
      return;
    }
    // Hide the preview before sending any commands, including when seeking.
    container.classList.add('preparing');
    mode='warm';
    volume(true);seek(anchor);
    if(duration-anchor<=.1){rewind();return;}
    start(true);
  }
  function onMessage(event){
    if(event.origin!==origin||event.source!==frame.contentWindow)return;
    const {key,value}=event.data||{};
    const now=performance.now();
    if(key==='kodik_player_duration_update'&&Number.isFinite(value)&&value>0){
      if(!loaded){loaded=true;lastProgress=now;sequence=-1;}
      duration=value;streamCatalog.duration=value;
    }else if(key==='together_sample'&&value&&Number.isFinite(value.ahead)&&Number.isFinite(value.time)){
      if(!precise){precise=true;sequence=-1;scheduleWatch();}
      lastSample=now;ahead=Math.max(0,value.ahead);
      preciseSeeking=!!value.seeking;
      if(value.time>position+.005)lastTick=now;
      position=value.time;paused=!!value.paused;
      if(value.rate!==rate)send('together_rate',rate);
    }else if(key==='player_pause'){
      paused=true;
      if(mode==='play'){commanded=false;scheduleWatch();}
    }else if(key==='player_play'){
      paused=false;needsTap=false;
      if(blocked){blocked=false;sequence=-1;container.classList.remove('unlock');}
      if(!commanded)stop();
    }else if(key==='kodik_player_time_update'&&Number.isFinite(value)&&!precise){
      if(value>position+.005)lastTick=now;
      position=value;
      if(mode==='warm'&&value>=anchor&&value-anchor<=(now-sent)/1000+0.8){
        if(value-anchor>checked+.01)lastProgress=now;
        checked=Math.max(checked,value-anchor);
        if(checked>=Math.min(5,duration-anchor-.08))rewind();
      }
    }else if(key==='kodik_player_video_ended'){
      if(mode==='warm'){
        checked=Math.min(5,duration-anchor);rewind();
      }else if(mode==='play'){
        ended=true;position=duration;paused=true;waiting=false;
        if(host())writePlayback('ended',duration,room.playback.sequence);
        scheduleWatch();
      }
    }else return;
    if(loaded)sync();
  }
  function sync(){
    if(!connected){if(mode!=='hold')hold();return;}
    const now=performance.now();
    if(renew)return;
    if(!loaded){if(now-lastProgress>18000)refresh();return;}
    if(precise&&now-lastSample>4500){precise=false;preciseSeeking=false;sequence=-1;}
    const play=room.playback;
    if(sequence!==play.sequence){
      clearTimeout(startAt);
      sequence=play.sequence;phase=play.phase;
      rate=play.rate||1;
      if(precise)send('together_rate',rate);
      if(phase!=='playing')prepare();
      else{
        mode='scheduled';lastProgress=now;
        startAt=setTimeout(sync,Math.max(0,Math.ceil(play.at-serverNow())));
        blocked=false;failed=false;waiting=false;
        container.classList.remove('preparing','unlock');
      }
    }
    if(failed||blocked)return;
    const close=Math.abs(position-anchor)<.35;
    if(mode==='scheduled'&&serverNow()>=play.at){
      mode='play';
      const target=targetPosition();
      if(Math.abs(position-target)>.4)seek(target);
      lastTick=now;
      start(false);
    }else if(mode==='warm'){
      if(!paused&&now-lastProgress>9000){
        if(retries++)return refresh();
        lastProgress=now;
        stop();seek(anchor);checked=0;start(true);
      }
      if(paused&&now-sent>4500){blocked=true;stop();}
    }else if(mode==='return'){
      if(paused&&close&&now-seekSent>220){
        mode='hold';waiting=false;scheduleWatch();
      }else if(now-seekSent>1800){stop();seek(anchor);}
    }else if(mode==='hold'){
      if(!paused)stop();
      if(!close&&now-seekSent>1500&&!preciseSeeking)seek(anchor);
      waiting=!close||!paused||preciseSeeking;
      if(phase==='paused')return;
      if(!waiting&&precise&&ahead>=Math.min(5*rate,duration-anchor)-.2)lastProgress=now;
    }else if(mode==='play'&&!ended){
      // A player can report "playing" with a frozen clock. Stop the group
      // before attempting to correct drift, or a slow viewer skips content.
      if(paused&&commanded&&now-sent>1450)needsTap=true;
      const stalled=now-lastTick>1850||paused&&now-sent>1600;
      if(!stalled&&now-sent>2500)attempt=0;
      if(stalled!==waiting){waiting=stalled;scheduleWatch();}
      if(!stalled&&!paused&&now-sent>1550&&now-lastTick<450&&now-seekSent>2000&&
          Math.abs(position-targetPosition())>.65*rate)seek(targetPosition());
    }
    if(phase==='buffering'&&now-lastProgress>25000&&(waiting||precise&&ahead<Math.min(5*rate,duration-anchor)-.2)){
      refresh();
    }
  }
  function report(){
    const preview=mode==='warm'||mode==='return';
    return {position:preview?anchor:position,duration,ended,paused:preview||paused,
      waiting:waiting||blocked||failed||!loaded,blocked,switching:!loaded&&!failed,
      seeking:preciseSeeking,failed,quality:'aksor',precise,bufferAhead:precise?ahead:0,
      checkedSeconds:precise?undefined:Math.min(5,checked)};
  }
  function display(){
    const preparing=room.playback.phase==='buffering';
    const unlock=container.classList.contains('unlock');
    const action=$('enable-play');
    action.hidden=!connected||!(failed||blocked)||unlock;
    action.textContent=failed?'Повторить загрузку':'Разрешить воспроизведение';
    $('buffer-overlay').hidden=connected&&(!preparing||failed||blocked);
    if(!connected){
      $('buffer-message').textContent='Восстанавливаем связь';
      $('buffer-description').textContent='Серия продолжится после подключения';
    }else if(preparing){
      const names=bufferWaiters();
      $('buffer-message').textContent=!loaded?'Открываем серию…':names.length?'Ждём: '+names.join(', '):'Скоро начнём…';
      $('buffer-description').textContent=precise?'Твой буфер: '+time(ahead):'Проверяем воспроизведение без звука';
    }
    $('anime-info').textContent=failed?'Не удалось подготовить серию. Проверь доступ к Aksor.':
      blocked?'Нажми ▶ в самом плеере':precise?'Точный буфер · модуль подключён':'Прямой поток · скорость 1×';
    $('buffer-health').textContent=precise?'Загружено вперёд: '+time(ahead):'Aksor · '+anime.dub;
    const track=$('buffered-track');
    if(precise&&duration&&ahead){
      if(!track.firstChild)track.append(document.createElement('span'));
      track.firstChild.style.left=position/duration*100+'%';
      track.firstChild.style.width=Math.min(ahead,duration-position)/duration*100+'%';
    }else track.replaceChildren();
    showReadiness(preparing);
    updateAnimeRate();
  }
  function retry(){
    if(callView)setCallView(false);
    if(failed){mountAnime(anime);return;}
    container.classList.remove('preparing');
    container.classList.add('unlock');
    send('player_play');display();
  }
  function destroy(){
    clearInterval(timer);clearTimeout(renew);clearTimeout(startAt);
    window.removeEventListener('message',onMessage);
    frame.remove();container.classList.remove('preparing','unlock');
    $('enable-play').hidden=true;
    $('enable-play').textContent='▶ Смотреть здесь';
  }
  window.addEventListener('message',onMessage);
  frame.src=anime.url+'#together';
  container.replaceChildren(frame);
  const timer=setInterval(()=>{
    sync();updateTime();updateParticipantTime(session.id);
  },150);
  return {sync,report,display,hold,destroy,volume,retry};
}
