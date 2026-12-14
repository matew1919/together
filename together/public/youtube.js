'use strict';
let youtubeOpen=false,youtubeBusy=false,youtubeMessage='',youtubeErrorJob=null;
let lookup,lookupTimer,youtubeSearch;
function youtubeLink(){
  const text=$('youtube-url').value.trim();
  if(youtubeSearch?.query===text&&youtubeSearch.selected)return 'https://www.youtube.com/watch?v='+youtubeSearch.selected;
  if(/^https?:\/\//i.test(text))return text;
  if(/^(?:(?:www|m|music)\.)?(?:youtube\.com|youtu\.be|youtube-nocookie\.com)\//i.test(text))return 'https://'+text;
  return '';
}
function clearYoutubeResults(){
  youtubeSearch=null;
  $('youtube-results').replaceChildren();
  $('youtube-results').hidden=true;
  $('youtube-more').hidden=true;
}
function resetYoutube(){
  youtubeOpen=youtubeBusy=false;
  youtubeMessage='';
  youtubeErrorJob=null;
  lookup=null;
  clearTimeout(lookupTimer);
  clearYoutubeResults();
  $('youtube-url').value='';
  $('youtube-quality').replaceChildren(new Option('Качество',''));
  $('youtube-form').hidden=$('youtube-progress').hidden=true;
}
function youtubeLabel(height){
  return height===2160?'4K · 2160p':height===4320?'8K · 4320p':height+'p';
}
function renderYoutube(){
  const allowed=host()&&config?.youtube;
  const status=room?.youtube;
  const busy=status&&status.stage!=='error';
  if(!allowed)youtubeOpen=false;
  if(allowed&&status?.error&&youtubeErrorJob!==status.job){
    youtubeOpen=true;
    youtubeMessage=status.error;
    youtubeErrorJob=status.job;
  }
  const button=$('youtube-open'),quality=$('youtube-quality');
  button.hidden=!allowed;
  button.disabled=!connected||!!upload||youtubeBusy;
  button.setAttribute('aria-expanded',String(youtubeOpen));
  $('youtube-form').hidden=!youtubeOpen;
  const link=youtubeLink(),search=$('youtube-search');
  search.hidden=!!link;
  search.disabled=!!link||button.disabled||!!youtubeSearch?.pending;
  search.textContent=youtubeSearch?.pending&&!youtubeSearch.cursor?'Ищем…':'Найти';
  const more=$('youtube-more');
  more.hidden=!youtubeSearch?.cursor;
  more.disabled=button.disabled||!!youtubeSearch?.pending;
  more.textContent=youtubeSearch?.pending?'Загружаем…':'Ещё 3';
  quality.hidden=$('youtube-start').parentElement.hidden=!link;
  $('youtube-start').disabled=$('youtube-save').disabled=button.disabled||!!busy;
  $('youtube-enqueue').disabled=button.disabled;
  $('youtube-url').disabled=youtubeBusy;
  quality.disabled=!lookup?.data||youtubeBusy;
  $('youtube-plan').hidden=!link||!config?.localSourceOwner;
  $('youtube-plan').disabled=button.disabled;
  const chosen=quality.value==='max'?lookup?.data?.maximum:Number(quality.value);
  const stored=lookup?.data?.saved.includes(chosen);
  const convert=lookup?.data?.transcode.includes(chosen);
  const hint=lookup?.pending?'Проверяем доступное качество…':stored?'Уже в библиотеке. Повторной загрузки не будет.':
    convert?'Хост преобразует видео для браузера. Это может занять время.':'Просмотр начнётся, как только у всех будет готов буфер.';
  $('youtube-hint').textContent=youtubeMessage||(link?hint+' Ролики хранятся 3 дня.':
    youtubeSearch?.pending?'Ищем ролики на YouTube…':youtubeSearch?.results?.length?'Выбери ролик, затем качество и действие.':
    youtubeSearch?.results?'Ничего не нашли. Попробуй другой запрос.':'Введи название и нажми «Найти» или вставь ссылку на ролик или Shorts.');
  $('youtube-hint').classList.toggle('error',!!youtubeMessage);
  $('youtube-progress').hidden=!busy;
  if(!busy)return;
  const target={library:'В библиотеку',queue:'В очередь',play:'YouTube'};
  $('youtube-title').textContent=(target[status.target]||'YouTube')+(status.title?' · '+status.title:'');
  const percent=status.seconds&&status.duration?Math.min(99,Math.floor(100*status.seconds/status.duration)):0;
  const labels={prepare:'Проверяем Docker…',build:'Готовим загрузчик для первого запуска…',
    resolve:'Получаем видео…',retry:'Повторяем подключение к YouTube…',save:'Сохраняем в библиотеку…'};
  $('youtube-detail').textContent=labels[status.stage]||[status.height&&youtubeLabel(status.height),percent?percent+'%':'Скачиваем…',status.bytes&&fileSize(status.bytes)].filter(Boolean).join(' · ');
  if(percent)$('youtube-bar').value=percent;
  else $('youtube-bar').removeAttribute('value');
  $('youtube-watch').hidden=!allowed||status.target!=='library'||status.stage==='save';
  $('youtube-watch').disabled=button.disabled;
  $('youtube-cancel').hidden=!allowed||status.stage==='save';
  $('youtube-cancel').disabled=!connected||youtubeBusy;
}
function installYoutube(){
  const input=$('youtube-url'),quality=$('youtube-quality');
  function inspect(){
    clearTimeout(lookupTimer);
    const url=youtubeLink();
    if(!url||!connected||!host())return;
    if(lookup?.url===url)return lookup.pending;
    const current=lookup={url};
    current.pending=command('youtube',{action:'formats',url}).then(data=>{
      if(current!==lookup)return;
      current.data=data;
      const options=data.heights.map(h=>new Option(youtubeLabel(h)+(data.saved.includes(h)?' · сохранено':''),h));
      if(data.maximum)options.unshift(new Option('Максимальное · '+youtubeLabel(data.maximum),'max'));
      quality.replaceChildren(...options);
      quality.value=String(data.heights.find(h=>h<=1080)??data.heights.at(-1));
    }).catch(error=>{
      if(current!==lookup)return;
      youtubeMessage=error.message;
      quality.replaceChildren(new Option('Авто · до 1080p',''));
    }).finally(()=>{
      if(current===lookup){current.pending=null;renderYoutube();}
    });
    renderYoutube();
    return current.pending;
  }
  $('youtube-open').onclick=()=>{
    youtubeOpen=!youtubeOpen;
    renderYoutube();
    if(youtubeOpen){input.focus();input.select();if(!lookup?.data){lookup=null;inspect();}}
  };
  async function search(more=false){
    const query=input.value.trim();
    if(!query||youtubeSearch?.pending||!connected||!host())return;
    if(query.length>160){youtubeMessage='Сократи запрос до 160 символов.';renderYoutube();return;}
    if(more&&(!youtubeSearch?.cursor||youtubeSearch.query!==query))return;
    if(!more){
      clearYoutubeResults();
      youtubeSearch={query,results:[]};
    }
    youtubeMessage='';
    const current=youtubeSearch;
    current.pending=true;
    renderYoutube();
    try{
      const data=await command('youtube',{action:'search',query,cursor:current.cursor});
      if(current!==youtubeSearch||!host())return;
      current.cursor=data.cursor;
      const list=$('youtube-results'),previous=current.results.length;
      current.results.push(...data.results);
      for(const item of data.results){
        const button=document.createElement('button'),image=document.createElement('img');
        const text=document.createElement('span'),title=document.createElement('strong'),meta=document.createElement('small');
        image.alt='';image.referrerPolicy='no-referrer';
        image.onerror=()=>image.hidden=true;
        image.src='https://i.ytimg.com/vi/'+item.id+'/mqdefault.jpg';
        title.textContent=item.title;
        meta.textContent=[item.channel,item.duration&&time(item.duration)].filter(Boolean).join(' · ');
        button.type='button';button.title=item.title;button.setAttribute('aria-pressed','false');
        text.append(title,meta);button.append(image,text);list.append(button);
        button.onclick=()=>{
          if(youtubeBusy||current!==youtubeSearch)return;
          for(const node of list.children)node.setAttribute('aria-pressed',String(node===button));
          current.selected=item.id;
          youtubeMessage='';lookup=null;
          quality.replaceChildren(new Option('Качество',''));
          inspect();
        };
      }
      list.hidden=!current.results.length;
      if(more&&data.results.length){
        list.children[previous].focus({preventScroll:true});
        list.children[previous].scrollIntoView({block:'nearest'});
      }
    }catch(error){if(current===youtubeSearch)youtubeMessage=error.message;}
    finally{if(current===youtubeSearch){current.pending=false;renderYoutube();}}
  }
  $('youtube-more').onclick=()=>search(true);
  $('youtube-plan').onclick=async()=>{
    const url=youtubeLink();
    if(!url)return;
    const selected=youtubeSearch?.results.find(v=>v.id===youtubeSearch.selected);
    const title=selected?.title||lookup?.data?.title||url;
    try{
      const result=await command('watchlist',{action:'add',kind:'youtube',url,title});
      toast(result.duplicate?'Уже в списке':'Ролик добавлен в планы.');
    }catch(error){toast(error.message);}
  };
  input.oninput=()=>{
    clearYoutubeResults();
    clearTimeout(lookupTimer);
    lookup=null;youtubeMessage='';
    quality.replaceChildren(new Option('Качество',''));
    if(youtubeLink())lookupTimer=setTimeout(inspect,350);
    renderYoutube();
  };
  quality.onchange=renderYoutube;
  input.onkeydown=event=>{
    if(event.key==='Enter'&&!event.isComposing){
      event.preventDefault();
      const submit=$(youtubeLink()?'youtube-start':'youtube-search');
      if(!submit.disabled)submit.click();
    }
    if(event.key==='Escape'){youtubeOpen=false;renderYoutube();$('youtube-open').focus();}};
  async function send(payload){
    if(!connected||!host()||youtubeBusy)return;
    const current=session;
    youtubeBusy=true;youtubeMessage='';renderYoutube();
    try{
      if(payload.action==='start'){
        await inspect();
        if(current!==session||!host())return;
        if(quality.value)payload.quality=quality.value==='max'?'max':Number(quality.value);
      }
      const result=await command('youtube',payload);
      if(current!==session)return;
      if(payload.action==='watch')setCallView(false);
      if(payload.action==='start'){
        if(!room.youtube?.error)youtubeOpen=false;
        if(payload.target==='play')setCallView(false);
        if(payload.target==='queue')toast('Ролик добавлен в очередь.');
        else if(result.cached)toast(payload.target==='play'?'Открываю сохранённую копию.':'Ролик уже есть в библиотеке.');
        if(lookup?.data&&!lookup.data.saved.includes(Number(quality.value)))lookup=null;
      }
    }catch(error){
      if(current!==session)return;
      if(payload.action==='start')youtubeMessage=error.message;
      else toast(error.message);
    }finally{
      if(current===session){youtubeBusy=false;renderYoutube();}
    }
  }
  $('youtube-form').onsubmit=event=>{
    event.preventDefault();
    const url=youtubeLink();
    if(!url){search();return;}
    const target=event.submitter?.value;
    send({action:'start',target:target&&target!=='search'?target:'play',url,version:version||null});
  };
  $('youtube-watch').onclick=()=>send({action:'watch',job:room.youtube?.job,version:version||null});
  $('youtube-cancel').onclick=()=>send({action:'cancel',job:room.youtube?.job});
  return item=>{
    youtubeOpen=true;
    input.value=item.videoId?'https://youtu.be/'+item.videoId:item.title;
    input.oninput();renderYoutube();
    if(item.videoId)inspect();
    else if(!youtubeLink())search();
    input.scrollIntoView({block:'center'});
  };
}

