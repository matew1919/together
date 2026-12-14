'use strict';
const covers=new Set();
function forgetCovers(){
  for(const url of covers)URL.revokeObjectURL(url);
  covers.clear();
}
function watchHistory(){
  try{return JSON.parse(localStorage.getItem('together-history')||'{}')||{};}catch{return {};}
}
function rememberProgress(){
  const key=room?.video?.key;
  if(!key||room.video.anime||room.video.live||sourceLoading||!version||!movie.currentTime)return;
  const history=watchHistory();
  history[key]={position:movie.ended?0:targetPosition(),duration:streamCatalog?.duration||movie.duration,at:Date.now()};
  try{localStorage.setItem('together-history',JSON.stringify(history));}catch{}
}
function actionButton(text,fn){
  const button=document.createElement('button');
  button.className='button small';button.type='button';button.textContent=text;
  button.onclick=async()=>{
    button.disabled=true;
    try{await fn();}catch(error){
      if($('library').open)$('library-status').textContent=error.message;
      else toast(error.message);
    }finally{button.disabled=false;}
  };
  return button;
}
function updateQueue(){
  const entries=room?.queue||[];
  $('queue').hidden=!entries.length;
  $('next').hidden=!host();
  $('queue-items').replaceChildren(...entries.map((entry,index)=>{
    const line=document.createElement('div'),name=document.createElement('span');
    name.textContent=(index+1)+'. '+(entry.pending?'Загрузка · ':'')+entry.name;
    line.append(name);
    if(host())line.append(actionButton('Убрать',()=>command('queue',{action:'remove',index,key:entry.key})));
    return line;
  }));
}
function installLibrary(){
  $('next').onclick=()=>command('queue',{action:'next',version}).catch(e=>toast(e.message));
  $('library').onclose=forgetCovers;
  $('library-search').oninput=()=>{
    const query=$('library-search').value.trim().toLowerCase();
    for(const el of $('library-list').children)el.hidden=!el.dataset.name.includes(query);
  };
  $('storage-limit').onchange=async()=>{
    const gb=Number($('storage-limit').value);
    if(gb&&!confirm('Очищать старые копии сверх '+gb+' ГБ? Оригиналы сохранятся.'))return openLibrary();
    try{await command('storage',{action:'limit',gb});await openLibrary();}
    catch(e){$('library-status').textContent=e.message;}
  };
  setInterval(rememberProgress,5000);
  window.addEventListener('pagehide',rememberProgress);
  movie.addEventListener('ended',rememberProgress);
}
async function openLibrary(){
  if(!session||!host()||!connected||libraryBusy)return;
  const current=session,list=$('library-list'),dialog=$('library');
  const headers={Authorization:'Bearer '+current.token,'X-Library-Key':libraryKey};
  $('local-source-help').hidden=!config.localSourceOwner;
  forgetCovers();list.replaceChildren();
  $('library-status').textContent='Открываю библиотеку…';
  if(!dialog.open){$('library-search').value='';dialog.showModal();}
  try{
    const response=await fetch(endpoint('library'),{headers});
    if(!response.ok)throw Error();
    const {videos,limit,local}=await response.json();
    if(session!==current||!dialog.open)return;
    $('storage-settings').hidden=!local;
    if(local)$('storage-limit').value=String(limit);
    $('library-status').textContent=videos.length?
      'Оригиналы · '+fileSize(videos.reduce((n,v)=>n+v.size,0))+'   /   Копии · '+fileSize(videos.reduce((n,v)=>n+v.cache,0)):
      'Выбери первый фильм. Он сохранится в библиотеке.';
    const history=watchHistory();
    videos.sort((a,b)=>(history[b.key]?.at||0)-(history[a.key]?.at||0));
    for(const video of videos){
      const line=document.createElement('article'),cover=document.createElement('i'),body=document.createElement('div'),
        name=document.createElement('strong'),meta=document.createElement('small'),actions=document.createElement('div');
      line.className='library-item';line.dataset.name=video.name.toLowerCase();
      cover.className='cover';cover.textContent='▶';
      const {id}=video;
      if(video.cover)fetch(endpoint('cover')+'?id='+encodeURIComponent(id),{headers}).then(async response=>{
        if(!response.ok)return;
        const blob=await response.blob();
        if(!line.isConnected||!dialog.open)return;
        const url=URL.createObjectURL(blob);covers.add(url);
        cover.style.backgroundImage='url("'+url+'")';cover.textContent='';
      }).catch(()=>{});
      const saved=history[video.key];
      const resume=saved?.position>=5&&saved.duration-saved.position>5;
      name.textContent=video.name;
      meta.textContent=fileSize(video.size)+(saved?' · '+new Date(saved.at).toLocaleDateString('ru'):'')+
        (resume?' · '+time(saved.position)+' из '+time(saved.duration):saved?' · просмотрено':'');
      if(video.expiresAt){
        const audio=video.youtubeAudio==='original'?'оригинальная дорожка':'язык не проверен';
        meta.textContent+=' · YouTube · '+audio+' · удалится '+new Date(video.expiresAt).toLocaleString('ru',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
      }
      async function select(position){
        if(libraryBusy)return;
        libraryBusy=true;
        try{
          rememberProgress();
          await command('select',{id,position});
          dialog.close();
        }finally{libraryBusy=false;}
      }
      actions.className='library-actions';
      if(resume)actions.append(actionButton('Продолжить',()=>select(saved.position)));
      actions.append(actionButton(resume?'С начала':'Выбрать',()=>select(0)));
      actions.append(actionButton('＋ В очередь',async()=>{
        await command('queue',{action:'add',id});
        $('library-status').textContent='В очереди · '+video.name;
      }));
      body.append(name,meta,actions);
      if(local){
        const manage=document.createElement('details'),summary=document.createElement('summary');
        summary.textContent='Хранение · '+fileSize(video.cache)+' копий';
        manage.append(summary);
        const operation=async action=>{
          if(!confirm(action==='delete'?'Удалить «'+video.name+'» и копии с сервера?':'Удалить копии «'+video.name+'»? Оригинал останется.'))return;
          await command('storage',{id,action});await openLibrary();
        };
        if(video.inUse)manage.append('Сначала убери видео из комнаты и очереди.');
        else{
          if(video.cache)manage.append(actionButton('Очистить копии',()=>operation('clear')));
          manage.append(actionButton('Удалить фильм',()=>operation('delete')));
        }
        body.append(manage);
      }
      line.append(cover,body);list.append(line);
    }
    $('library-search').oninput();
  }catch{$('library-status').textContent='Не удалось открыть список сохранённых видео.';}
}
