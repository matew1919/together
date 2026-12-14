'use strict';
const controlsIdleMs=2200;
const floatCards=new Map();
let pinnedCamera=null,dragPoint=null,floatPosition=null,idleTimer;
// A negotiated video track is not proof of a picture. Keep the portrait
// until this particular video element can actually display its first frame.
function bindCamera(video,track){
  track=track||null;
  if((video.srcObject?.getVideoTracks()[0]||null)===track){
    if(!track)video.hidden=true;
    return;
  }
  const main=video.parentElement.classList.contains('person');
  const show=visible=>{
    if(video.hidden===!visible)return;
    video.hidden=!visible;
    if(main){refreshCameraWindow();renderStage();}
  };
  video.hidden=true;
  video.onloadeddata=video.onplaying=video.onresize=video.onwaiting=video.onpause=video.onerror=null;
  video.srcObject=track?new MediaStream([track]):null;
  if(!track)return;
  const ready=()=>{
    if(video.srcObject?.getVideoTracks()[0]!==track)return;
    show(!video.paused&&video.readyState>=2&&video.videoWidth>0&&video.videoHeight>0&&
      track.readyState==='live'&&track.enabled&&!track.muted);
  };
  video.onloadeddata=video.onplaying=video.onresize=ready;
  video.onpause=video.onerror=video.onwaiting=()=>show(false);
  video.play().then(ready,()=>{if(video.srcObject?.getVideoTracks()[0]===track)show(false);});
}
function placeCameras(){
  const panel=$('floating-cameras'),dock=$('stage-dock');
  if(panel.hidden||!floatPosition||dock.hidden)return;
  panel.style.left=Math.round(floatPosition.x*Math.max(0,dock.clientWidth-panel.offsetWidth))+'px';
  panel.style.top=Math.round(floatPosition.y*Math.max(0,dock.clientHeight-panel.offsetHeight))+'px';
}
function showCameras(show){
  $('floating-cameras').hidden=!show;
  $('show-cameras').setAttribute('aria-pressed',String(show));
  if(show)chatOverlay(false);
  renderStage();
}
function chatOverlay(show){
  $('mini-chat').hidden=!show;
  $('stage-chat').setAttribute('aria-pressed',String(show));
  if(show&&!$('floating-cameras').hidden)showCameras(false);
  const parent=$(show?'mini-chat':'chat-home');
  if($('messages').parentElement!==parent)parent.append($('messages'),$('chat-form'));
  $('messages').scrollTop=$('messages').scrollHeight;
  if(show)$('chat-input').focus();
}
function clearStage(){
  chatOverlay(false);
  pinnedCamera=null;
  floatPosition=null;
  $('floating-cameras').hidden=true;
  $('show-cameras').setAttribute('aria-pressed','false');
  $('stage-dock').hidden=true;
  document.body.append($('stage-dock'));
  for(const tile of floatCards.values()){tile.querySelector('video').srcObject=null;tile.remove();}
  floatCards.clear();
}
function renderStage(){
  const dock=$('stage-dock');
  // The browser requires a click even if the viewer is in a call or fullscreen stream.
  const allow=$('enable-play'),surface=expandedScreen||(callView?document.body:$('screen'));
  if(allow.parentElement!==surface){
    surface.append(allow);
    allow.textContent=surface===$('screen')?'▶ Смотреть здесь':'▶ Разрешить воспроизведение фильма';
  }
  const focus=callView&&focusedTile?.classList.contains('screen-tile')?focusedTile:null;
  $('watch-stream').hidden=!session||!screenCards.size;
  $('watch-stream').setAttribute('aria-pressed',String(!!focus));
  $('call-mode').setAttribute('aria-pressed',String(callView&&!focus));
  const target=expandedScreen||focus||(!callView&&version?$('screen'):null);
  if(!session||!target){
    dock.hidden=true;
    if(dock.parentElement!==document.body)document.body.append(dock);
    if(!$('mini-chat').hidden)chatOverlay(false);
    return;
  }
  if(dock.hidden||dock.parentElement!==target)wakeStage();
  if(dock.parentElement!==target)target.append(dock);
  dock.hidden=false;
  $('float-pop').hidden=!window.documentPictureInPicture;
  $('stage-mic').setAttribute('aria-pressed',String($('mic').classList.contains('on')));
  const selfVideo=$('camera').classList.contains('on');
  $('stage-video').setAttribute('aria-pressed',String(selfVideo));
  $('stage-video').title=selfVideo?'Выключить мою камеру':'Включить мою камеру';
  const active=new Set();
  if(!$('floating-cameras').hidden)for(const member of room?.members||[]){
    const card=cards.get(member.id);
    if(!card||!member.online)continue;
    const id=member.id,source=card.querySelector('video');
    const track=source.hidden?null:source.srcObject?.getVideoTracks().find(t=>t.enabled&&!t.muted&&t.readyState==='live');
    active.add(id);
    let tile=floatCards.get(id);
    if(!tile){
      tile=document.createElement('button');
      tile.className='float-tile';
      tile.type='button';
      const video=document.createElement('video');
      video.playsInline=true;video.autoplay=true;video.muted=true;
      video.classList.toggle('mirror',id===session.id);
      tile.append(document.createElement('b'),video,document.createElement('span'));
      tile.onclick=()=>{pinnedCamera=pinnedCamera===id?null:id;renderStage();};
      $('float-grid').append(tile);
      floatCards.set(id,tile);
    }
    const video=tile.querySelector('video');
    bindCamera(video,track);
    tile.title=(id===pinnedCamera?'Открепить · ':'Закрепить · ')+member.name;
    tile.setAttribute('aria-pressed',String(id===pinnedCamera));
    renderAvatar(tile.querySelector('b'),member);
    tile.querySelector('span').textContent=id===session.id?'Вы':member.name;
  }
  for(const [id,tile] of floatCards)if(!active.has(id)){
    tile.querySelector('video').srcObject=null;
    tile.remove();
    floatCards.delete(id);
  }
  if(!active.has(pinnedCamera))pinnedCamera=null;
  $('float-grid').classList.toggle('has-pin',!!pinnedCamera);
  placeCameras();
}
function wakeStage(){
  const dock=$('stage-dock');
  dock.classList.remove('quiet');
  clearTimeout(idleTimer);
  idleTimer=setTimeout(()=>dock.classList.add('quiet'),controlsIdleMs);
}
function installStage(){
  const panel=$('floating-cameras'),grip=$('float-grip'),dock=$('stage-dock');
  $('watch-stream').onclick=()=>{
    const other=[...screenCards].find(([id])=>id!==session?.id);
    focusedTile=other?.[1]||screenCards.get(session?.id)||null;
    setCallView(true);
    wakeStage();
  };
  $('show-cameras').onclick=()=>showCameras(panel.hidden);
  $('float-hide').onclick=()=>showCameras(false);
  $('stage-video').onclick=()=>$('camera').click();
  $('stage-mic').onclick=()=>$('mic').click();
  $('float-pop').onclick=()=>toggleCameraWindow();
  $('float-size').onclick=()=>{panel.classList.toggle('large');placeCameras();};
  $('stage-chat').onclick=()=>chatOverlay($('mini-chat').hidden);
  $('close-chat').onclick=()=>chatOverlay(false);
  panel.oncontextmenu=event=>{event.preventDefault();showCameras(false);};
  grip.onpointerdown=event=>{
    if(event.target.closest('button')||event.button!==0)return;
    const rect=panel.getBoundingClientRect();
    dragPoint={x:event.clientX-rect.left,y:event.clientY-rect.top};
    grip.setPointerCapture(event.pointerId);
  };
  grip.onlostpointercapture=()=>{dragPoint=null;};
  grip.onpointermove=event=>{
    if(!dragPoint)return;
    const bounds=dock.getBoundingClientRect();
    const ratio=(a,b)=>Math.max(0,Math.min(1,a/Math.max(1,b)));
    floatPosition={x:ratio(event.clientX-dragPoint.x-bounds.left,bounds.width-panel.offsetWidth),
      y:ratio(event.clientY-dragPoint.y-bounds.top,bounds.height-panel.offsetHeight)};
    placeCameras();
  };
  new ResizeObserver(placeCameras).observe(dock);
  new ResizeObserver(placeCameras).observe(panel);
  // On touch, wait until the tap has a target. Showing tools on pointerdown
  // would let that same tap toggle a previously invisible microphone.
  for(const event of ['pointermove','pointerdown'])document.addEventListener(event,e=>{
    if(e.pointerType!=='touch')wakeStage();
  },{passive:true});
  document.addEventListener('click',wakeStage,{capture:true,passive:true});
  document.addEventListener('focusin',wakeStage);
}

function addVolume(tile,audio){
  const label=document.createElement('label'),slider=document.createElement('input');
  label.className='volume-mixer';
  const screen=tile.classList.contains('screen-tile');
  slider.type='range';slider.min=0;slider.max=1;slider.step=.02;slider.value=1;
  slider.setAttribute('aria-label',screen?'Громкость демонстрации':'Громкость собеседника');
  slider.oninput=()=>{audio.volume=Number(slider.value);};
  label.append('♪',slider);
  tile.append(label);
  const output=$('audio-output').value;
  if(output&&audio.setSinkId)audio.setSinkId(output).catch(()=>{});
}
async function loadDevices(){
  if(!navigator.mediaDevices?.enumerateDevices)return;
  try{
    const devices=await navigator.mediaDevices.enumerateDevices();
    for(const [id,kind,label] of [['audio-input','audioinput','Микрофон'],['video-input','videoinput','Камера'],['audio-output','audiooutput','Динамики']]){
      const select=$(id),previous=select.value;
      if(id==='audio-output')select.parentElement.hidden=!movie.setSinkId;
      select.replaceChildren(new Option('Системное',''));
      devices.filter(d=>d.kind===kind&&d.deviceId).forEach((d,i)=>select.append(new Option(d.label||label+' '+(i+1),d.deviceId)));
      if([...select.options].some(o=>o.value===previous))select.value=previous;
    }
  }catch{}
}
async function switchInput(kind){
  const old=media.getTracks().find(t=>t.kind===kind);
  if(!old)return;
  const current=session;
  try{
    const stream=await navigator.mediaDevices.getUserMedia(kind==='audio'?{audio:microphoneConstraints()}:
      {video:{deviceId:$('video-input').value||undefined,width:{ideal:640},height:{ideal:360}}});
    const track=stream.getTracks()[0];
    if(!current||session!==current||!media.getTracks().includes(old)){track.stop();return;}
    track.enabled=old.enabled;
    media.removeTrack(old);old.stop();media.addTrack(track);
    track.onended=()=>{media.removeTrack(track);if(session){updateDevices();sendTrack(kind,null);}};
    await sendTrack(kind,track);
    if(current===session)updateDevices();
  }catch{toast('Не удалось переключить устройство');}
}
function installDevices(){
  $('devices').ontoggle=()=>{if($('devices').open)loadDevices();};
  $('audio-input').onchange=()=>switchInput('audio');
  $('video-input').onchange=()=>switchInput('video');
  $('audio-output').onchange=async()=>{
    try{
      const id=$('audio-output').value;
      await Promise.all([movie,...document.querySelectorAll('audio')].map(a=>a.setSinkId(id)));
    }catch{toast('Браузер не разрешил сменить динамики');}
  };
  navigator.mediaDevices?.addEventListener('devicechange',loadDevices);
}
async function monitorPeer(id,peer){
  if(peer.sampling||peer.pc.connectionState!=='connected')return;
  peer.sampling=true;
  try{
    const stats=await peer.pc.getStats();
    if(peers.get(id)!==peer)return;
    let received=0,lost=0,level=0,rtt=0,available=Infinity;
    stats.forEach(r=>{
      if(r.type==='candidate-pair'&&r.state==='succeeded'&&r.nominated){
        peer.relay=[r.localCandidateId,r.remoteCandidateId].some(key=>stats.get(key)?.candidateType==='relay');
        rtt=Math.round((r.currentRoundTripTime||0)*1000);
        available=r.availableOutgoingBitrate||Infinity;
      }
      if(r.type==='inbound-rtp'){
        received+=r.packetsReceived||0;lost+=r.packetsLost||0;
        if(r.kind==='audio'&&r.trackIdentifier===peer.stream.getAudioTracks()[0]?.id)level=r.audioLevel||0;
      }
    });
    const delta=Math.max(0,lost-(peer.lastLost??lost)),packets=Math.max(0,received-(peer.lastReceived??received));
    peer.lastLost=lost;peer.lastReceived=received;
    const loss=100*delta/Math.max(1,packets+delta);
    peer.metrics={rtt,loss};
    for(const tile of [cards.get(id),floatCards.get(id)])tile?.classList.toggle('speaking',level>0.025);
    // A new peer starts with a conservative bitrate estimate. Wait for
    // repeated low samples before redirecting downloads to the tunnel.
    peer.slowSamples=available<500000?(peer.slowSamples||0)+1:0;
    const poor=loss>5||rtt>500||peer.slowSamples>=6;
    peer.healthy=poor?0:(peer.healthy||0)+1;
    if(!poor&&peer.healthy<6&&peer.congested!==undefined)return;
    if(peer.congested===poor&&peer.tuned)return;
    peer.congested=poor;
    for(const t of peer.pc.getTransceivers()){
      const sender=t.sender;
      if(!sender.track)continue;
      const params=sender.getParameters();
      if(!params.encodings?.length)continue;
      const slot=slotForTransceiver(peer.pc,t);
      for(const encoding of params.encodings){
        encoding.priority=slot==='audio'?'high':'low';
        if(slot==='video'){
          encoding.maxBitrate=poor?160000:800000;
          encoding.scaleResolutionDownBy=poor?2:1;
          encoding.maxFramerate=poor?10:24;
        }
        if(slot==='screen')encoding.maxBitrate=poor?420000:2500000;
      }
      await sender.setParameters(params).catch(()=>{});
    }
    peer.tuned=true;
  }catch{}finally{peer.sampling=false;}
}
setInterval(()=>{if(session)for(const [id,peer] of peers)monitorPeer(id,peer);},750);
