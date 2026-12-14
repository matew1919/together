'use strict';
// One reconnect loop per tab. A failed HEAD may be an intermediate proxy,
// not proof that the room has expired.
let reconnectAttempt=0, probing=false, reconnectGeneration=0;
const newPageId=()=>crypto.getRandomValues(new Uint32Array(3)).join('-');
let pageIdentity=newPageId();

function connectionStatus(text,offline=false) {
  $('connection').textContent=text;
  $('connection').disabled=!session;
  $('network-notice').hidden=!offline;
  $('network-notice').querySelector('span').textContent=text;
  document.body.classList.toggle('reconnecting',offline);
}
function cancelRecovery(){
  reconnectGeneration++;
  clearTimeout(reconnectTimer);
  reconnectTimer=null;
  reconnectAttempt=0;
  probing=false;
  connectionStatus('НЕ В СЕТИ');
}
function reconnect(reason) {
  if(!session||reconnectTimer||probing)return;
  if(reason)reconnectReason=reason;
  const current=session,generation=++reconnectGeneration;
  events?.close();
  events=null;
  connected=false;
  clearTimeout(startTimer);
  movie.pause();
  if(room?.video?.anime)animePlayer.hold();
  access();
  renderHostSelector();
  const delay=Math.min(8000,500*2**Math.min(4,reconnectAttempt++));
  connectionStatus('Восстанавливаем связь · попытка '+reconnectAttempt,true);
  updateBufferDisplay();
  reconnectTimer=setTimeout(async()=>{
    reconnectTimer=null;
    if(session!==current||generation!==reconnectGeneration)return;
    probing=true;
    try {
      const response=await fetch(mediaUrl('session'),{method:'HEAD',cache:'no-store',signal:AbortSignal.timeout(4500)});
      if(session!==current||generation!==reconnectGeneration)return;
      if(response.status===410&&response.headers.get('X-Together')==='1')return removedFromRoom();
      if(response.status===401&&response.headers.get('X-Together')==='1'){
        const {name,avatar,pony}=current;
        const result=await api(endpoint('join'),{name,avatar,pony},false);
        if(session!==current||generation!==reconnectGeneration)return;
        for(const peer of peers.values())peer.pc.close();
        peers.clear();
        // Keep the user's capture and the focused screen attached to the
        // renewed identity. Remote screens will arrive on the new connection.
        for(const [id,tile] of [...screenCards]){
          screenCards.delete(id);
          if(id===current.id&&displayCapture)screenCards.set(result.id,tile);
          else removeTile(tile);
        }
        session=result;
        rememberProfile(result,null);
        version=undefined; // fresh media URLs for the renewed token
      }else if(response.status!==204){
        if(response.status===404&&response.headers.get('X-Together')==='1'){
          connectionStatus('Комната недоступна · повторяем вход',true);
        }
        throw new Error('Session offline');
      }
      probing=false;
      connect();
    }catch{
      if(session!==current||generation!==reconnectGeneration)return;
      probing=false;
      reconnect();
    }
  },delay);
}
function resetPeer(id,announce=false){
  const old=peers.get(id);
  if(!old)return;
  peers.delete(id);
  old.pc.close();
  if(announce)command('signal',{to:id,signal:{reset:true}}).catch(()=>{});
  attachScreen(id,null);
  attach(id,new MediaStream());
  makePeer(id);
}
function repairCalls(){
  if(!connected||!room)return;
  for(const [id,peer] of peers){
    if(!room.members.find(m=>m.id===id)?.online)continue;
    if(peer.pendingScreen)sendScreenState(id,peer);
    const state=peer.pc.connectionState;
    if(state==='connected'){
      peer.lostAt=null;peer.restarted=false;
      continue;
    }
    peer.lostAt??=Date.now();
    const elapsed=Date.now()-peer.lostAt;
    if(!peer.ready||elapsed>4000)command('signal',{to:id,signal:{hello:true,...outgoingMedia(),canShare:!!config.localSourceOwner}}).catch(()=>{});
    if(!peer.initiator){
      // With a one-way failure the caller can still report 'connected'.
      if(elapsed>=20000){
        peer.lostAt=Date.now();
        command('signal',{to:id,signal:{requestReset:true}}).catch(()=>{});
      }
      continue;
    }
    if(elapsed>=20000)resetPeer(id,true);
    else if(elapsed>=5000&&!peer.restarted&&peer.pc.signalingState==='stable'){
      peer.restarted=true;
      peer.pc.restartIce();
    }
  }
}
setInterval(repairCalls,2500);


// Keep rooms used for calls only alive and detect one-way network failures.
setInterval(async()=>{
  if(!connected||!session||version)return;
  const current=events;
  try{
    const result=await fetch(mediaUrl('session'),{method:'HEAD',cache:'no-store',signal:AbortSignal.timeout(6000)});
    if(!result.ok)throw new Error();
  }catch{if(current===events&&connected)reconnect('heartbeat_timeout');}
},10000);

let retryJoin,joinFailures=0;
function scheduleJoinRetry(){
  clearTimeout(retryJoin);
  const expected=requestedRoom;
  const seconds=Math.min(8,2**Math.min(joinFailures++,3));
  $('welcome-title').textContent='Возвращаемся в комнату';
  $('welcome-copy').textContent='Связь прервалась. Следующая попытка через '+seconds+' с.';
  $('join-button').textContent='Повторить сейчас';
  $('new-room').hidden=false;
  retryJoin=setTimeout(()=>{
    if(!session&&requestedRoom===expected&&!joining)enter({preventDefault(){}});
  },seconds*1000);
}
function savedReturn(roomId,profile){
  try{
    const saved=JSON.parse(localStorage.getItem('together-return:'+roomId));
    const previous=saved?.preferred||saved;
    if(saved?.until<=Date.now())clearReturn(roomId);
    else if(previous?.name===profile.name&&(!profile.avatar||previous.avatar===profile.avatar))return saved;
  }catch{}
  return null;
}
function saveReturn(){
  if(!session)return;
  const value=savedSession(session.room);
  if(!value)return;
  try{localStorage.setItem('together-return:'+session.room,JSON.stringify({...value,until:Date.now()+300000}));}catch{}
}
function clearReturn(roomId){
  try{localStorage.removeItem('together-return:'+roomId);}catch{}
}
window.addEventListener('pagehide',event=>{
  saveReturn();
  if(!session)return;
  events?.close();
  navigator.sendBeacon?.(mediaUrl('depart'),JSON.stringify({page:pageIdentity}));
});
window.addEventListener('pageshow',event=>{
  if(!event.persisted||!session)return;
  pageIdentity=newPageId();
  resumeConnection();
});
