'use strict';
// Only an explicitly tagged player embedded by Together needs this bridge.
if(window.parent!==window&&location.hash==='#together'){
  let rate=1;
  window.addEventListener('message',e=>{
    if(e.source!==parent||e.data?.key!=='together_rate')return;
    if([.5,.75,1,1.25,1.5,1.75,2].includes(e.data.value))rate=e.data.value;
  });
  setInterval(()=>{
    const v=document.querySelector('video');
    if(!v||!v.duration)return;
    const time=v.currentTime;
    let end=time;
    for(let i=0;i<v.buffered.length;i++){
      if(v.buffered.start(i)>end+.1)break;
      end=Math.max(end,v.buffered.end(i));
    }
    if(v.playbackRate!==rate&&v.readyState>=3&&!v.seeking)v.playbackRate=rate;
    parent.postMessage({key:'together_sample',value:{
      time,ahead:end-time,paused:v.paused,seeking:v.seeking,rate:v.playbackRate
    }},'*');
  },200);
}
