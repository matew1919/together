import path from 'node:path';
import {readFile,writeFile} from 'node:fs/promises';
import {cancelStreams} from './video-streams.mjs';

export async function libraryControl(data,library,rooms){
  const settings=path.join(data,'cache-limit.json');
  const local={local:true,key:'local'};
  let limit=0,cleaning=false;
  try{limit=JSON.parse(await readFile(settings,'utf8')).gb||0;}catch{}
  const cleaningIds=new Set();
  function inUse(id){
    return [...rooms.values()].some(r=>r.video?.assetId===id||r.queue?.some(v=>v.assetId===id));
  }
  const busy=id=>cleaningIds.has(id);
  async function prune(id,original=false){
    const video=library.select(id,local);
    if(!video||inUse(id)||busy(id))return false;
    cleaningIds.add(id);
    try{
      await cancelStreams(video);
      if(original)await library.remove(id);
      return true;
    }finally{cleaningIds.delete(id);}
  }
  async function expire(video){
    const id=video.assetId;
    if(busy(id))return;
    cleaningIds.add(id);
    try{
      await cancelStreams(video);
      await library.remove(id);
    }finally{cleaningIds.delete(id);}
  }
  async function list(viewer){
    const videos=library.list(viewer);
    for(const item of videos){
      const video=library.select(item.id,viewer);
      if(!video)continue;
      const {bytes,cover}=await library.usage(video);
      Object.assign(item,{cache:bytes,cover,inUse:inUse(item.id)});
    }
    return {videos,local:viewer.local,limit:viewer.local?limit:undefined};
  }
  async function trim(){
    if(!limit||cleaning)return;
    cleaning=true;
    try{
      const {videos}=await list(local);
      let used=videos.reduce((a,v)=>a+v.cache,0);
      for(const v of videos.reverse()){
        if(!limit||used<=limit*1024**3)break;
        if(v.cache&&await prune(v.id))used-=v.cache;
      }
    }finally{cleaning=false;}
  }
  async function configure(gb){
    if(!Number.isInteger(gb)||gb<0||gb>1000)return false;
    await writeFile(settings,JSON.stringify({gb}),{mode:0o600});
    limit=gb;
    await trim();
    return true;
  }
  return {list,prune,expire,configure,trim,busy};
}
