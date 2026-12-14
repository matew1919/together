'use strict';
const portraitByKey=new Map(avatarCatalog.map(p=>[p.key,p]));

function storedProfile(){
  try{
    const saved=JSON.parse(localStorage.getItem('together-profile'));
    const portrait=portraitByKey.get(saved?.avatar);
    if(portrait&&saved.pony===true)return {name:portrait.name,avatar:portrait.key,pony:true};
    if(portrait&&typeof saved.name==='string'&&saved.name.trim())
      return {name:saved.name.trim().slice(0,32),avatar:portrait.key,pony:false};
    // Older versions remembered either a nickname or just the last pony.
    const name=localStorage.getItem('together-name')?.trim().slice(0,32);
    if(name)return {name};
    const last=portraitByKey.get(localStorage.getItem('together-last-pony'));
    if(last)return {name:last.name,avatar:last.key,pony:true};
  }catch{}
  return null;
}
function joinProfile(name,old){
  if(old)return {name:old.name,avatar:old.avatar,pony:old.pony};
  const saved=storedProfile();
  if(name===saved?.name)return saved;
  return name?{name,avatar:saved?.avatar,pony:false}:{name:''};
}
function rememberProfile(value,preferred=value){
  // A return ticket for a temporary portrait must still match the original profile.
  const requested=preferred??savedSession(value.room)?.preferred;
  const entry=requested?.avatar&&requested.avatar!==value.avatar?{...value,preferred:requested}:value;
  try{sessionStorage.setItem('together-session:'+value.room,JSON.stringify(entry));}catch{}
  const portrait=portraitByKey.get(value.avatar);
  renderAvatar($('my-portrait'),{...value,frame:portrait?.frame});
  $('edit-profile').hidden=false;
  // A temporary replacement in one room must not replace the saved choice.
  if(!preferred)return;
  const {name,avatar,pony}=preferred;
  try{
    localStorage.setItem('together-profile',JSON.stringify({name,avatar,pony}));
    localStorage.removeItem('together-name');
    localStorage.removeItem('together-last-pony');
  }catch{toast('Профиль действует в комнате. Браузер не смог сохранить его для следующего входа.');}
}
function updateJoinButton(){
  const action=requestedRoom?'Присоединиться':'Создать комнату';
  $('join-button').textContent=joining?'Входим…':action+($('name').value.trim()?'':' как пони');
}
function blockAutoJoin(roomId){
  try{localStorage.setItem('together-removed:'+roomId,'1');}catch{}
}
function autoJoinBlocked(roomId){
  try{return localStorage.getItem('together-removed:'+roomId)==='1';}catch{return false;}
}
function installProfiles(){
  const input=$('name');
  const saved=requestedRoom&&savedSession(requestedRoom);
  input.value=saved?.name||storedProfile()?.name||'';
  input.oninput=()=>{
    clearTimeout(retryJoin);
    if(requestedRoom)forgetSession(requestedRoom);
    updateJoinButton();
  };
  $('join-form').onsubmit=enter;
  if(requestedRoom){
    $('welcome-title').textContent='Тебя уже ждут.';
    $('welcome-copy').textContent='Присоединяйся к друзьям. Камера и микрофон пока выключены.';
  }
  updateJoinButton();
  $('welcome').addEventListener('cancel',e=>e.preventDefault());
  $('welcome').showModal();
  if(requestedRoom&&(saved||input.value)&&!autoJoinBlocked(requestedRoom))enter();
  $('edit-profile').onclick=editProfile;
  $('profile-cancel').onclick=()=>$('profile').close();
  $('profile').oncancel=event=>{if($('profile-form').inert)event.preventDefault();};
  $('portrait-grid').onchange=updatePortrait;
  $('profile-random').onclick=()=>{
    const choices=[...$('portrait-grid').querySelectorAll('input:enabled:not(:checked)')];
    if(choices.length)choices[Math.floor(Math.random()*choices.length)].click();
  };
  $('profile-form').onsubmit=async event=>{
    event.preventDefault();
    const current=session;
    if(!current||$('profile-save').disabled)return;
    const name=$('profile-name').value.trim();
    const avatar=$('portrait-grid').querySelector('input:checked').value;
    $('profile-form').inert=true;
    $('profile-save').disabled=true;
    try{
      const next=await command('profile',{name,avatar});
      if(!session||session!==current)return;
      Object.assign(session,next);
      $('profile').close();
      toast('Теперь ты '+next.name);
      rememberProfile(session);
    }catch(error){
      if(session===current)$('profile-error').textContent=error.message;
    }finally{
      $('profile-form').inert=false;
      $('profile-save').disabled=$('portrait-grid').querySelector('input:checked').disabled;
    }
  };
}
function buildPortraitGrid(){
  for(const {key,name,frame} of avatarCatalog){
    const option=document.createElement('label');
    const radio=document.createElement('input');
    radio.type='radio';
    radio.name='avatar';
    radio.value=key;
    radio.setAttribute('aria-label',name);
    const face=document.createElement('span');
    face.className='profile-portrait';
    face.setAttribute('aria-hidden','true');
    renderAvatar(face,{avatar:key,name,frame});
    option.append(radio,face);
    $('portrait-grid').append(option);
  }
}
function updatePortrait(){
  const selected=$('portrait-grid').querySelector('input:checked');
  const portrait=portraitByKey.get(selected.value);
  $('portrait-name').textContent=portrait.name;
  $('profile-name').placeholder=portrait.name;
  $('profile-error').textContent=selected.disabled?'Эта аватарка уже занята. Выбери другую.':'';
  $('profile-save').disabled=selected.disabled||$('profile-form').inert;
}
function updatePortraitAvailability(){
  const others=room.members.filter(m=>m.id!==session.id);
  for(const radio of $('portrait-grid').querySelectorAll('input')){
    const {name,key}=portraitByKey.get(radio.value);
    radio.disabled=room.reserved?.includes(key)||others.some(m=>m.avatar===key||m.name.toLowerCase()===name.toLowerCase());
    radio.parentElement.title=name+(radio.disabled?' · занята':'');
  }
  updatePortrait();
}
function editProfile(){
  if(!session||!room)return;
  if(!$('portrait-grid').childElementCount)buildPortraitGrid();
  $('profile-name').value=session.pony?'':session.name;
  for(const radio of $('portrait-grid').querySelectorAll('input'))radio.checked=radio.value===session.avatar;
  updatePortraitAvailability();
  $('profile').showModal();
}
function renderAvatar(container,member){
  if(!member.avatar||!member.frame){
    delete container.dataset.avatar;
    container.textContent=member.name.slice(0,2).toUpperCase();
    return;
  }
  if(container.dataset.avatar===member.avatar)return;
  container.dataset.avatar=member.avatar;
  const img=document.createElement('img');
  img.alt='';
  img.decoding='async';
  img.fetchPriority=container.closest('#portrait-grid')?'low':'auto';
  const [x,y,width]=member.frame;
  img.style.width=width+'%';
  img.style.transform='translate(-'+x+'%,-'+y+'%)';
  const url='/avatars/'+member.avatar;
  let attempt=0;
  img.onerror=()=>{
    if(img.parentElement!==container)return;
    container.textContent=member.name.slice(0,2).toUpperCase();
    if(attempt>=2){delete container.dataset.avatar;return;}
    attempt++;
    setTimeout(()=>{
      if(!container.isConnected||container.dataset.avatar!==member.avatar)return;
      img.src=url+'?retry='+attempt;
      container.replaceChildren(img);
    },attempt*1000);
  };
  container.replaceChildren(img);
  img.src=url;
}
