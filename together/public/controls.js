'use strict';
let audioChoice=0,captionUrl,previewUrl;
function showReadiness(group){
  const list=$('readiness');
  list.hidden=!group||!connected;
  if(list.hidden)return;
  const reasons={
    decoding:'Готовим кадр',blocked:'Нужно нажать ▶',switching:'Меняет качество',error:'Ошибка плеера',seeking:'Перемотка',
    report:'Ожидаем данные',stopping:'Синхронизация',ready:'Готово'
  };
  const shown=new Set();
  for(const member of room.members){
    if(!member.present&&member.id!==room.host)continue;
    const report=watchPositions.get(member.id);
    if(member.id!==room.host&&report?.pictureInPicture&&report.version===room.video.version)continue;
    const fresh=report&&report.sequence===room.playback.sequence&&Date.now()-report.receivedAt<5500;
    const reason=fresh?report.reason:'report';
    const need=Math.min(5*(room.playback.rate||1),room.video.growing||!report?.duration?Infinity:Math.max(0,report.duration-room.playback.position));
    let value=reason==='ready'?1:0;
    let text=reasons[reason];
    if(!member.online){
      const seconds=Math.ceil((member.waitUntil-serverNow())/1000);
      text=seconds>0?'Нет сети · '+seconds+' с':'Ведущий вне сети';
    }else if(reason==='decoding'){
      value=1;
      text=report.unlocking?'Включаем плеер':report.nudged?'Проверяем кадр':'Готовим кадр';
    }else if(reason==='loading'){
      const buffer=report.checkedSeconds??report.bufferAhead;
      value=Math.min(1,buffer/Math.max(need,.1));
      text=buffer.toFixed(1)+' / '+need.toFixed(1)+' с';
      if(report.mbps){
        text+=' · '+report.mbps.toFixed(1)+' Мбит/с';
        const rate=streamCatalog?.variants.find(v=>v.id===report.quality)?.bandwidth;
        const seconds=Math.ceil((need-buffer)*rate/(report.mbps*1e6));
        if(seconds>1&&seconds<600)text+=' · ≈'+seconds+' с';
      }
    }
    shown.add(member.id);
    let row=Array.from(list.children).find(item=>item.dataset.id===member.id);
    if(!row){
      row=document.createElement('div');
      row.dataset.id=member.id;
      const skip=document.createElement('button');
      skip.type='button';skip.textContent='Не ждать';
      skip.onclick=()=>command('skip',{id:member.id}).catch(e=>toast(e.message));
      row.append(document.createElement('span'),document.createElement('progress'),document.createElement('small'),skip);
      list.append(row);
    }
    const [name,progress,status,skip]=row.children;
    name.textContent=member.id===session.id?'Вы':member.name;
    status.textContent=text;
    progress.value=value;
    skip.hidden=!host()||member.online||member.id===session.id;
  }
  for(const row of [...list.children])if(!shown.has(row.dataset.id))row.remove();
}
function resetTracks(){
  audioChoice=0;
  $('captions').replaceChildren(new Option('Выкл.',''));
  $('soundtrack').replaceChildren();
  $('movie-tools').hidden=!version;
  $('audio-field').hidden=true;
  movie.querySelector('track')?.remove();
  if(captionUrl)URL.revokeObjectURL(captionUrl);
  captionUrl=null;previewUrl=null;
  $('seek-preview').querySelector('i').hidden=true;
  $('delivery-mode').textContent='';
  delivery.disk=delivery.direct=delivery.http=0;
}
function refreshTracks(catalog){
  if(!version)return;
  const audio=catalog.audio||[],subs=catalog.subtitles||[];
  if(catalog.variants.some(v=>v.id===qualityPreference&&v.failed)){
    audioChoice=catalog.variants.find(v=>v.id===actualQuality())?.audio||0;
    qualityPreference=audioChoice?actualQuality():'auto';
    $('soundtrack').value=String(audioChoice);
    showQualities(catalog);
    toast('Не удалось подготовить выбранную дорожку. Оставляю доступный вариант.');
  }
  $('audio-field').hidden=audio.length<2;
  if($('soundtrack').options.length!==audio.length){
    $('soundtrack').replaceChildren(...audio.map((t,i)=>new Option(t.name,String(i))));
    $('soundtrack').value=String(audioChoice);
  }
  for(const track of subs){
    const value=String(track.index);
    if(![...$('captions').options].some(o=>o.value===value))$('captions').append(new Option(track.name,value));
  }
  if(catalog.preview)previewUrl=mediaUrl('preview')+'&v='+encodeURIComponent(version);
}
function drawPreview(ratio){
  const thumb=$('seek-preview').querySelector('i');
  thumb.hidden=!previewUrl;
  if(!previewUrl)return;
  const n=Math.min(99,Math.floor(ratio*100));
  thumb.style.backgroundImage='url("'+previewUrl+'")';
  thumb.style.backgroundPosition=(n%10*100/9)+'% '+(Math.floor(n/10)*100/9)+'%';
}
function displayCaptions(){
  movie.querySelector('track')?.remove();
  const value=$('captions').value;
  if(!value)return;
  const track=document.createElement('track');
  track.kind='subtitles';track.default=true;
  track.src=value==='local'?captionUrl:mediaUrl('captions')+'&index='+value+'&v='+encodeURIComponent(version);
  track.onerror=()=>toast('Не удалось открыть субтитры');
  movie.append(track);
  track.track.mode='showing';
}
function installControls(){
  $('captions').onchange=displayCaptions;
  $('add-captions').onclick=()=>$('caption-file').click();
  $('caption-file').onchange=async event=>{
    const file=event.target.files[0],current=version;
    event.target.value='';
    if(!file)return;
    if(file.size>5*1024**2)return toast('Выбери субтитры до 5 МБ');
    let text=(await file.text()).replace(/^\uFEFF/,'');
    if(current!==version)return;
    if(!text.startsWith('WEBVTT'))text='WEBVTT\n\n'+text.replace(/(\d\d:\d\d:\d\d),(\d{3})/g,'$1.$2');
    if(captionUrl)URL.revokeObjectURL(captionUrl);
    captionUrl=URL.createObjectURL(new Blob([text],{type:'text/vtt'}));
    $('captions').querySelector('[value=local]')?.remove();
    $('captions').append(new Option(file.name,'local',false,true));
    displayCaptions();
  };
  $('rate').onchange=()=>writePlayback('rate',undefined,undefined,Number($('rate').value));
  $('soundtrack').onchange=()=>{
    unavailableVariants.clear();
    audioChoice=Number($('soundtrack').value);
    const current=parseInt(actualQuality())||360;
    const target=streamCatalog.variants.find(v=>(v.audio||0)===audioChoice&&v.height===current&&v.id!=='source')||
      streamCatalog.variants.find(v=>(v.audio||0)===audioChoice&&v.id!=='source');
    if(audioChoice&&(!target||target.failed)){
      audioChoice=streamCatalog.variants.find(v=>v.id===actualQuality())?.audio||0;
      $('soundtrack').value=String(audioChoice);
      return toast('Эта звуковая дорожка недоступна');
    }
    qualityPreference=audioChoice?target.id:'auto';
    showQualities(streamCatalog);
    if(!audioChoice)currentStream=null;
    useQuality(qualityPreference);
  };
  for(const key of ['direct-transfer','disk-cache','cache-size','preload']){
    const el=$(key);
    try{
      const saved=localStorage.getItem('together-'+key);
      if(saved!==null){
        if(key==='cache-size')el.value=saved;
        else el.checked=saved==='true';
      }
    }catch{}
    el.onchange=()=>{
      stopDelivery();
      try{localStorage.setItem('together-'+key,key==='cache-size'?el.value:el.checked);}catch{}
      $('preload').disabled=!$('disk-cache').checked;
      if(key==='cache-size')diskCache()?.then(cache=>cache&&trimCache(cache)).catch(()=>{});
    };
  }
  $('preload').disabled=!$('disk-cache').checked;
  $('clear-local').onclick=async()=>{
    stopDelivery();$('preload').checked=false;$('preload').onchange();
    cacheGeneration++;cacheJob=null;cacheSizes.clear();warmKey=null;
    try{await caches.delete(cacheName);toast('Кэш видео в браузере очищен');}
    catch{toast('Браузер не разрешил очистку');}
  };
  let lastTap;
  movie.addEventListener('pointerup',event=>{
    if(event.pointerType!=='touch'||!host())return;
    const rect=movie.getBoundingClientRect(),x=(event.clientX-rect.left)/rect.width;
    const side=x<.33?-1:x>.67?1:0;
    if(side&&lastTap?.side===side&&performance.now()-lastTap.at<320){
      event.preventDefault();seekBy(side*10);lastTap=null;
    }else lastTap={side,at:performance.now()};
  });
  setInterval(()=>{
    if(!version)return;
    const {direct,http,disk}=delivery;
    $('delivery-mode').textContent=streamPlayer?
      [direct?'WebRTC · '+direct:'',http?'Сервер · '+http:'',disk?'Кэш · '+disk:''].filter(Boolean).join('  /  '):'';
  },2000);
}
