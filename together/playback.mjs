const MIN_BUFFER=5;
const LOW_BUFFER=0.65;
const START_LEAD_MS=650;
const STALL_GRACE_MS=1600;
const WATCH_TIMEOUT_MS=5500;
export const RECONNECT_WAIT_MS=20000;
export const RATES=[0.5,0.75,1,1.25,1.5,1.75,2];

export function playbackPosition(playback,now=Date.now()) {
  return playback.position+(playback.paused?0:Math.max(0,now-playback.at)*(playback.rate||1)/1000);
}

// A reconnect may interrupt delivery of the host's final playback command.
// Never ask the new player to seek beyond the end of a finished file.
export function roomPosition(room,now=Date.now()) {
  const position=playbackPosition(room.playback,now);
  return room.video?.duration&&!room.video.growing?Math.min(position,room.video.duration):position;
}

export function setPlayback(room,phase,position,now=Date.now(),rate=room.playback?.rate||1) {
  // A pause sent during buffering may arrive after automatic resume.
  // Never apply it to a new play started after a manual pause.
  if(!room.playback||room.playback.phase==='paused'||phase==='paused')
    room.intentStart=(room.playback?.sequence||0)+1;
  room.playback={
    phase,position,rate,paused:phase!=='playing',
    at:now+(phase==='playing'?START_LEAD_MS:0),
    sequence:(room.playback?.sequence||0)+1
  };
}

export function readiness(playback,watch,now=Date.now(),growing=false) {
  const required=Math.min(MIN_BUFFER*(playback.rate||1),growing?Infinity:Math.max(0,(watch?.duration||0)-playback.position));
  if(watch?.sequence!==playback.sequence||now-watch.at>WATCH_TIMEOUT_MS)return 'report';
  if(watch.blocked)return 'blocked';
  if(watch.failed)return 'error';
  if(watch.switching)return 'switching';
  if(watch.seeking||Math.abs(watch.position-playback.position)>0.4)return 'seeking';
  if(!watch.duration||watch.position+(watch.checkedSeconds??watch.bufferAhead)-playback.position<required-0.2)return 'loading';
  if(watch.waiting)return watch.readyState===undefined?'loading':'decoding';
  return watch.paused?'ready':'stopping';
}
export function watchReady(...args){return readiness(...args)==='ready';}

// Retain the identity for reconnect independently of the playback barrier.
export function waitingMember(member,now=Date.now()) {
  return !!member.stream||!!member.present&&(!member.disconnectedAt||now-member.disconnectedAt<RECONNECT_WAIT_MS);
}

// A phone can keep playing native video while iOS suspends the page and its
// watch reports. Only exempt a guest for the film that was actually in PiP.
export function isPipGuest(room,member) {
  return member!==room.members.get(room.host)&&!!room.video&&
    member.watch?.pictureInPicture===true&&member.watch.version===room.video.version;
}

export function updateGroupPlayback(room,now=Date.now()) {
  const playback=room.playback;
  const members=[...room.members.values()].filter(member=>{
    if(!waitingMember(member,now)||isPipGuest(room,member))return false;
    if(!member.stream||member===room.members.get(room.host))return true;
    const w=member.watch,joining=member.joiningPlayback;
    if(joining?.sequence===playback.sequence&&now<joining.until&&!w?.failed)return false;
    // A guest waiting for browser permission can catch up locally.
    return !(w?.gestureRequired&&w.version===room.video?.version&&
      w.sequence===playback.sequence&&now-w.at<=WATCH_TIMEOUT_MS);
  });
  if(playback.phase==='buffering'&&members.length&&room.members.get(room.host)?.stream) {
    const ready=members.every(({stream,watch})=>stream&&watchReady(playback,watch,now,room.video?.growing));
    if(ready){setPlayback(room,'playing',playback.position,now);return true;}
  }
  if(playback.phase==='playing') {
    const stalled=members.filter(({stream,watch})=>
      !stream||now>=playback.at+STALL_GRACE_MS&&(
        !watch||now-watch.at>WATCH_TIMEOUT_MS||
        watch.sequence===playback.sequence&&(watch.blocked||watch.waiting||
          (watch.paused||watch.checkedSeconds===undefined&&watch.bufferAhead<LOW_BUFFER*(playback.rate||1))&&(room.video?.growing||watch.duration-watch.position>1))
      )
    );
    if(stalled.length) {
      const position=roomPosition(room,now);
      // A media element reports 0 while switching sources. Only an explicit
      // seek may move the whole room substantially backwards.
      const positions=stalled.flatMap(({watch:w})=>
        w?.sequence===playback.sequence&&!w.switching&&!w.seeking&&Math.abs(w.position-playbackPosition(playback,w.at))<=2*(playback.rate||1)?[w.position]:[]);
      setPlayback(room,'buffering',Math.max(playback.position,Math.min(position,...positions)),now);
      return true;
    }
  }
  return false;
}
