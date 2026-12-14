// Only the host contacts the catalogue and the media CDN. The room sees
// ordinary authenticated HLS playlists containing local segment names.
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,readdir,rename,stat,unlink,writeFile} from 'node:fs/promises';
import path from 'node:path';

const api='https://anilibria.top/api/v1';
const fail=(message='AniLibria не отвечает. Попробуй ещё раз.',status=502)=>Object.assign(new Error(message),{status});
const valid=id=>Number.isSafeInteger(id)&&id>0;
const text=v=>typeof v==='string'?v.trim().slice(0,180):'';
const hash=s=>createHash('sha256').update(s).digest('hex');
const levels=[480,720,1080];
function cdn(value,base){
  const u=new URL(value,base);
  if(u.protocol!=='https:'||u.port||u.username||u.password||!/^([a-z0-9-]+\.)*libria\.fun$/.test(u.hostname))
    throw fail('Неизвестный видеосервер AniLibria');
  return u.href;
}
function show(item){
  const title=text(item?.name?.main)||text(item?.name?.english);
  if(!title||!valid(item.id))return null;
  const poster=text(item.poster?.preview||item.poster?.thumbnail);
  return {id:item.id,title,year:Number(item.year)||null,type:text(item.type?.description),
    poster:/^\/storage\/[\w./-]+$/.test(poster)?'https://anilibria.top'+poster:null};
}
function episodeInfo(episode){
  const variants=levels.filter(height=>episode['hls_'+height]).map(height=>({
    id:String(height),height,ready:true,bandwidth:{480:900000,720:2100000,1080:4300000}[height]
  }));
  return {variants,duration:Number(episode.duration)||0};
}
export function restoreLibria(saved){
  const a=saved?.libria;
  if(!valid(a?.id)||!valid(a.videoId)||!text(a.title)||!/^[0-9a-f]{64}$/.test(a.key)||!Array.isArray(a.variants)||!a.variants.length||!a.variants.every(v=>levels.includes(v.height)&&v.id===String(v.height)))return null;
  return {libria:a,name:a.title+' · Серия '+a.number+' · AniLibria',duration:a.duration};
}
function playlist(body,base){
  if(!body.startsWith('#EXTM3U')||!body.includes('#EXT-X-ENDLIST')||/#EXT-X-(?:KEY|MAP|BYTERANGE|DISCONTINUITY)/.test(body))throw fail('Неподдерживаемый формат серии');
  const parts=[];
  let duration=0;
  for(const line of body.trim().split(/\r?\n/)){
    if(line.startsWith('#EXTINF:'))duration=Number(line.slice(8).split(',')[0]);
    else if(line&&!line.startsWith('#')){
      if(!(duration>0&&duration<120)||parts.length>=5000)throw fail('Некорректный плейлист');
      parts.push({duration,url:cdn(line,base)});
      duration=0;
    }
  }
  if(!parts.length)throw fail('Нет фрагментов серии');
  return parts;
}
function localPlaylist(parts,token){
  const target=Math.ceil(Math.max(...parts.map(p=>p.duration)));
  return ['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-TARGETDURATION:'+target,'#EXT-X-MEDIA-SEQUENCE:0','#EXT-X-PLAYLIST-TYPE:VOD',
    ...parts.flatMap((p,i)=>['#EXTINF:'+p.duration+',','part-'+String(i).padStart(6,'0')+'.ts?token='+encodeURIComponent(token)]),
    '#EXT-X-ENDLIST',''].join('\n');
}
export function createLibria(directory,request=fetch,{maxBytes=1024**3,log=()=>{}}={}){
  const metadata=new Map(),pending=new Map(),shutdown=new AbortController();
  let active=0,indexing,used=0;
  const sizes=new Map();
  async function get(url,media=false,binary=false){
    const limit=binary?16*1024**2:3*1024**2;
    const deadlines=binary?[9000,12000]:media?[4000,8500]:[3200,5500,8500];
    for(const [attempt,ms] of deadlines.entries()){
      const start=performance.now();
      try{
        const signal=AbortSignal.any([shutdown.signal,AbortSignal.timeout(ms)]);
        // The two catalogue hosts serve identical release IDs. CDN links
        // come only from the release, never from a guest or a room link.
        let current=media?cdn(url):attempt===1?url.replace('https://anilibria.top/','https://aniliberty.top/'):url;
        for(let redirects=0;redirects<4;redirects++){
          const r=await request(current,{redirect:'manual',signal});
          if(!r.ok){
            await r.body?.cancel();
            if(media&&r.status>=300&&r.status<400&&r.headers.has('location')){
              current=cdn(r.headers.get('location'),current);continue;
            }
            if(r.status===429)throw fail('Лимит запросов AniLibria. Попробуй позже.',429);
            throw Object.assign(Error('HTTP'),{code:'HTTP_'+r.status});
          }
          let size=0;
          const chunks=[];
          for await(const chunk of r.body){
            if((size+=chunk.length)>limit)throw fail('Слишком большой ответ видеосервера');
            chunks.push(chunk);
          }
          const bytes=Buffer.concat(chunks,size);
          if(binary){
            if(bytes.length<188||bytes[0]!==0x47||bytes.length%188)throw Error('Invalid TS');
            return bytes;
          }
          return media?playlist(bytes.toString(),current):JSON.parse(bytes.toString());
        }
        throw fail('Слишком много перенаправлений AniLibria');
      }catch(e){
        if(shutdown.signal.aborted)throw fail('Сервер остановлен',503);
        log('anime_source_error',{stage:binary?'segment':media?'playlist':'catalogue',attempt:attempt+1,
          code:e.status||e.cause?.code||e.code||e.name,ms:Math.round(performance.now()-start)});
        if(e.status)throw e;
        if(attempt===deadlines.length-1)throw fail(media?'Не удалось загрузить видео с AniLibria. Попробуй другую серию или повтори позже.':undefined);
      }
    }
  }
  async function cached(key,load,ttl=180000){
    const old=metadata.get(key);
    if(old?.until>Date.now())return old.value;
    if(metadata.size>=80)metadata.delete(metadata.keys().next().value);
    const value=load();
    metadata.set(key,{until:Date.now()+ttl,value});
    try{return await value;}catch(e){
      if(metadata.get(key)?.value===value)metadata.delete(key);
      // A short catalogue outage should not blank a recently viewed list.
      if(e.status===502&&old?.until>Date.now()-1800000)return old.value;
      throw e;
    }
  }
  function release(id){
    if(!valid(id))throw fail('Неверный номер аниме',400);
    return cached(id,async()=>{
      const data=await get(api+'/anime/releases/'+id);
      if(data.id!==id||!show(data)||!Array.isArray(data.episodes))throw fail('Серии не найдены',404);
      return data;
    });
  }
  const match=(data,number)=>data.episodes.find(e=>e.ordinal===number);
  async function parts(a,quality){
    if(!a.variants.some(v=>v.id===quality))throw fail('Нет такого качества',404);
    return cached(a.key+':'+quality,async()=>{
      const ep=match(await release(a.id),a.videoId);
      if(!ep?.['hls_'+quality])throw fail('Серия недоступна',404);
      return get(ep['hls_'+quality],true);
    },1800000);
  }
  async function scan(){
    await mkdir(directory,{recursive:true,mode:0o700});
    const files=[];
    for(const file of await readdir(directory)){
      if(!/^[0-9a-f]{64}\.ts$/.test(file))continue;
      const filename=path.join(directory,file),info=await stat(filename).catch(()=>null);
      if(info)files.push({filename,...info});
    }
    for(const item of files.sort((a,b)=>a.mtimeMs-b.mtimeMs)){
      sizes.set(item.filename,item.size);
      used+=item.size;
    }
  }
  async function save(file,bytes){
    await (indexing??=scan());
    const tmp=file+'.'+randomUUID();
    try{
      await writeFile(tmp,bytes,{mode:0o600});
      await rename(tmp,file);
    }catch(e){await unlink(tmp).catch(()=>{});throw e;}
    used+=bytes.length-(sizes.get(file)||0);
    sizes.delete(file);sizes.set(file,bytes.length);
    while(used>maxBytes&&sizes.size){
      const [oldest,size]=sizes.entries().next().value;
      sizes.delete(oldest);used-=size;
      await unlink(oldest).catch(()=>{});
    }
  }
  async function chunk(a,quality,index){
    if(!a.variants.some(v=>v.id===quality))throw fail('Нет такого качества',404);
    const key=hash([a.key,quality,index].join(':'));
    if(pending.has(key))return pending.get(key);
    if(pending.size>=24)throw fail('Хост занят. Повтори через несколько секунд.',503);
    const task=(async()=>{
      const file=path.join(directory,key+'.ts');
      const hit=await readFile(file).catch(()=>null);
      if(hit?.length&&hit[0]===0x47&&hit.length%188===0)return hit;
      const items=await parts(a,quality);
      if(!items[index])throw fail('Нет такого фрагмента',404);
      if(active>=8)throw fail('Хост занят. Повтори через несколько секунд.',503);
      active++;
      let bytes;
      try{bytes=await get(items[index].url,true,true);}
      catch(e){metadata.delete(a.id);metadata.delete(a.key+':'+quality);throw e;}
      finally{active--;}
      // Disk full: the completed fragment can still be delivered to all waiters.
      await save(file,bytes).catch(()=>{indexing=null;used=0;sizes.clear();});
      return bytes;
    })();
    pending.set(key,task);
    try{return await task;}finally{pending.delete(key);}
  }
  return {
    close(){
      shutdown.abort();
      return Promise.allSettled([...pending.values(),...Array.from(metadata.values(),entry=>entry.value)]);
    },
    async search(query){
      const q=text(query);
      if(q.length<2||q.length>100)throw fail('Введи от 2 до 100 символов',400);
      const results=await cached('search:'+q,()=>get(api+'/app/search/releases?query='+encodeURIComponent(q)));
      return (Array.isArray(results)?results:[]).map(show).filter(Boolean).slice(0,30);
    },
    async episodes(id){
      const data=await release(id);
      return {show:show(data),episodes:data.episodes.filter(e=>valid(e.ordinal)&&episodeInfo(e).variants.length)
        .map(e=>({videoId:e.ordinal,number:String(e.ordinal),dub:'AniLibria'})).sort((a,b)=>a.videoId-b.videoId)};
    },
    async select(id,videoId){
      const data=await release(id),ep=match(data,videoId);
      if(!valid(videoId)||!ep)throw fail('Серия не найдена',404);
      const info=show(data);
      const a={id,videoId,title:info.title,poster:info.poster,number:String(videoId),dub:'AniLibria',...episodeInfo(ep),
        key:hash(JSON.stringify([id,videoId,ep.id,ep.updated_at]))};
      const video=restoreLibria({libria:a});
      if(!video)throw fail('Нет доступного видео для этой серии',404);
      // Probe playlists concurrently. A slow second rendition must neither
      // block the first frame nor make both clients switch into a stalled CDN.
      const [first,second]=a.variants;
      const q=first.id,available=new Set([q]);
      if(second?.height<=720)parts(a,second.id).then(()=>available.add(second.id)).catch(()=>{});
      const items=await parts(a,q);
      await chunk(a,q,0);
      a.auto=[...available];
      a.duration=video.duration=items.reduce((sum,p)=>sum+p.duration,0);
      return video;
    },
    async asset(a,quality,file,token){
      if(file==='index.m3u8')return {playlist:localPlaylist(await parts(a,quality),token)};
      const m=/^part-(\d{6})\.ts$/.exec(file);
      if(!m)throw fail('Нет такого фрагмента',404);
      return {bytes:await chunk(a,quality,Number(m[1]))};
    }
  };
}

