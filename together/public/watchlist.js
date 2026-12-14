'use strict';
function installWatchlist(){
  const dialog=$('watchlist'),open=$('watchlist-open'),status=$('watchlist-status'),field=$('plan-input');
  const local=()=>!!config?.localSourceOwner;
  let plans=[],finished=false,generation=0,opening=false,canSelect=false;

  function access(){
    open.hidden=!session||(!local()&&!room?.acceptsSuggestions);
    open.disabled=!connected;
    open.querySelector('span').textContent=local()?'Мой список':'Предложить';
    if(dialog.open&&open.hidden)dialog.close();
    if(dialog.open&&local()&&canSelect!==host()){
      canSelect=host();
      refresh();
    }
  }
  function el(tag,cls,text){
    const node=document.createElement(tag);
    if(cls)node.className=cls;
    if(text!=null)node.textContent=text;
    return node;
  }
  function button(label,fn,cls=''){
    const b=el('button',cls,label);
    b.type='button';
    b.onclick=async()=>{
      if(opening||!connected)return;
      b.disabled=true;status.textContent='';
      try{await fn(b);}catch(error){status.textContent=error.message;}
      finally{b.disabled=false;}
    };
    return b;
  }
  function poster(item){
    const box=el('div','shelf-poster');
    const url=item.kind==='youtube'?'https://i.ytimg.com/vi/'+item.videoId+'/mqdefault.jpg':item.poster;
    box.append(el('span','',item.kind==='youtube'?'▶':item.title.slice(0,1).toUpperCase()));
    box.setAttribute('aria-hidden','true');
    if(url){
      const image=document.createElement('img');
      image.alt='';image.loading='lazy';image.referrerPolicy='no-referrer';
      image.style.opacity='0';
      image.onload=()=>image.style.opacity='1';
      image.onerror=()=>image.remove();image.src=url;
      box.append(image);
    }
    return box;
  }
  function choose(item,youtube=false){
    if(!host())throw new Error('Выбрать видео может ведущий.');
    if(upload||youtubeBusy)throw new Error('Дождись завершения загрузки.');
    dialog.close();
    if(youtube)youtubePicker(item);
    else animePicker(item);
  }
  async function resume(item,b){
    if(!host())throw new Error('Только ведущий может выбрать серию.');
    if(upload||youtubeBusy)throw new Error('Дождись завершения загрузки.');
    const current=session;
    const episode=item.source==='libria'?room.video?.libria:room.video?.anime;
    const label=b.textContent;
    b.textContent='Открываем…';opening=true;
    try{
      if(!item.finished&&episode?.id===item.showId&&episode.videoId===item.videoId){
        if(!playbackIntent())requestPlayPause();
      }else{
        await command('anime',{source:item.source,action:'select',id:item.showId,videoId:item.videoId,
          resume:!item.finished,version:version??null});
      }
      if(session===current&&dialog.open){
        dialog.close();setCallView(false);$('player').scrollIntoView({block:'center'});
      }
    }finally{opening=false;b.textContent=label;}
  }
  function card(item){
    const tile=el('article','continue-card'),details=el('div','continue-details');
    const tag=el('small','episode-label','Серия '+item.number+' · '+item.dub);
    const title=el('h4','',item.title);
    title.title=item.title;
    const progress=document.createElement('progress');
    progress.max=item.duration||1;
    progress.value=item.finished?progress.max:item.duration?item.position:0;
    progress.setAttribute('aria-label','Просмотрено');
    const played=item.finished?'Просмотрено':time(item.position)+(item.duration?' / '+time(item.duration):'');
    details.append(tag,title,el('small','episode-time',played),progress);
    const actions=el('div','continue-actions');
    const play=button(item.finished?'Сначала':item.position?'Продолжить':'Смотреть',b=>resume(item,b),'button small primary');
    const episodes=button('Серии',()=>choose(item),'button small');
    play.disabled=episodes.disabled=!host();
    actions.append(play,episodes);
    tile.append(poster(item),details,actions);
    return tile;
  }
  const rail=$('continue-titles');
  function navigation(){
    const remaining=rail.scrollWidth-rail.clientWidth;
    $('continue-nav').hidden=remaining<=1;
    $('continue-prev').disabled=rail.scrollLeft<1;
    $('continue-next').disabled=rail.scrollLeft>=remaining-1;
  }
  function scrollSeries(direction){
    if(rail.children.length<2)return;
    const step=rail.children[1].offsetLeft-rail.children[0].offsetLeft;
    rail.scrollBy({left:step*direction,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
  }
  rail.onscroll=navigation;
  new ResizeObserver(navigation).observe(rail);
  $('continue-prev').onclick=()=>scrollSeries(-1);
  $('continue-next').onclick=()=>scrollSeries(1);
  function drawHistory(history){
    const seen=new Set(),recent=[];
    for(const entry of history){
      const key=entry.source+':'+entry.showId;
      if(!seen.has(key)){seen.add(key);recent.push(entry);}
    }
    rail.replaceChildren(...recent.map(card));
    if(!recent.length)rail.append(el('p','shelf-empty','Здесь появятся сериалы, которые ты начнёшь смотреть в разделе «Аниме».'));
    navigation();
  }
  async function change(input){
    await command('watchlist',input);
    if(dialog.open)await refresh();
  }
  function row(item){
    const node=el('article','plan-row');
    const mark=button(item.done?'✓':'',()=>change({action:'done',id:item.id,done:!item.done}),'plan-check');
    mark.setAttribute('aria-label',(item.done?'Вернуть в планы · ':'Отметить просмотренным · ')+item.title);
    mark.setAttribute('aria-pressed',String(item.done));
    const label=el('div','plan-label');
    const type=item.kind==='anime'?(item.source==='libria'?'AniLibria':'YummyAnime'):item.kind==='youtube'?'YouTube':'Запись';
    label.append(el('strong','',item.title),el('small','',[type,item.author&&'от '+item.author].filter(Boolean).join(' · ')));
    node.append(mark,poster(item),label);
    const actions=el('div','plan-actions');
    if(host()&&!finished){
      if(item.kind!=='youtube')actions.append(button(item.kind==='anime'?'Серии':'Аниме',()=>choose(item),'text-button'));
      if(config.youtube&&item.kind!=='anime')actions.append(button(item.kind==='youtube'?'Открыть':'YouTube',()=>choose(item,true),'text-button'));
    }
    const remove=button('×',async b=>{
      if(b.dataset.confirm==='yes')return change({action:'remove',id:item.id});
      b.dataset.confirm='yes';b.textContent='Убрать?';
      setTimeout(()=>{b.textContent='×';delete b.dataset.confirm;},3500);
    },'plan-remove');
    remove.setAttribute('aria-label','Убрать из списка · '+item.title);
    node.append(actions,remove);
    return node;
  }
  function drawPlans(){
    const visible=plans.filter(item=>item.done===finished);
    $('plan-title').textContent=finished?'Посмотрели':'Хочу посмотреть';
    $('plan-toggle').textContent=(finished?'В планах':'Посмотрели')+' · '+(plans.length-visible.length);
    $('plan-toggle').setAttribute('aria-pressed',String(finished));
    $('plan-items').replaceChildren(...visible.map(row));
    if(!visible.length)$('plan-items').append(el('p','shelf-empty',finished?'Отмечай просмотренное галочкой в списке планов.':'Добавь название, ссылку или выбери «В планы» в поиске аниме и YouTube.'));
  }
  async function refresh(){
    const ticket=++generation;
    try{
      const data=await command('watchlist',{action:'list'});
      if(ticket!==generation||!dialog.open)return;
      plans=data.plans;
      drawHistory(data.history);drawPlans();
      if(data.saveError)status.textContent='Последнюю позицию не удалось сохранить на диске.';
    }catch(error){if(ticket===generation)status.textContent=error.message;}
  }
  open.onclick=()=>{
    finished=false;
    const own=local();
    canSelect=host();
    $('watchlist-title').textContent=own?'Мой список':'Предложить видео';
    $('watchlist-note').textContent=own?'История и планы на этом Mac':'Название или ссылка попадёт в список ведущего.';
    for(const node of [$('continue-section'),$('plan-title'),$('plan-toggle'),$('plan-items')])node.hidden=!own;
    $('plan-add').textContent=own?'Добавить':'Предложить';
    $('continue-titles').replaceChildren();$('plan-items').replaceChildren();
    $('continue-nav').hidden=true;
    $('plan-toggle').textContent=status.textContent='';
    dialog.classList.toggle('suggestion-only',!own);
    dialog.showModal();
    dialog.scrollTop=0;
    if(own)refresh();
  };
  $('watchlist-close').onclick=()=>dialog.close();
  dialog.onclose=()=>{generation++;plans=[];field.value='';};
  $('plan-toggle').onclick=()=>{finished=!finished;status.textContent='';drawPlans();};
  $('plan-form').onsubmit=async event=>{
    event.preventDefault();
    const title=field.value.trim(),add=$('plan-add'),current=session;
    if(add.disabled)return;
    if(!title){status.textContent='Введи название или ссылку на YouTube.';return;}
    add.disabled=true;status.textContent='';
    try{
      const result=await command('watchlist',{action:'add',title});
      if(session!==current||!dialog.open)return;
      if(field.value.trim()===title)field.value='';
      if(!local()){status.textContent='Добавлено в список ведущего.';return;}
      finished=false;
      await refresh();
      if(result.duplicate)status.textContent='Уже есть в списке.';
    }catch(error){if(session===current)status.textContent=error.message;}
    finally{add.disabled=false;}
  };
  return {access,suggestion(){
    if(dialog.open&&!opening)refresh();
    else toast('В «Моём списке» новое предложение.');
  }};
}
