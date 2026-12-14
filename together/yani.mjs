// YummyAnime provides a catalogue and embeds. No media bytes pass through this API.
const error=(status,message)=>Object.assign(new Error(message),{status});
const text=value=>typeof value==='string'?value.trim().slice(0,180):'';
const positive=id=>Number.isSafeInteger(id)&&id>0;
const player=/^https:\/\/player\.aksor\.tv\/video\/[a-zA-Z0-9_-]{8,100}$/;
function entry(item){
  if(!positive(item?.anime_id)||!text(item.title))return null;
  const poster=text(item.poster?.medium||item.poster?.small).replace(/^\/\//,'https://');
  return {id:item.anime_id,title:text(item.title),year:Number(item.year)||null,type:text(item.type?.shortname),
    poster:/^https:\/\/static\.yani\.tv\/posters\/[\w./-]+$/.test(poster)?poster:null};
}
export function restoreEpisode(saved){
  const a=saved?.anime;
  if(!positive(a?.id)||!positive(a.videoId)||!player.test(a.url)||!text(a.title)||!text(a.dub)||!text(a.number))return null;
  return {anime:a,name:a.title+' · Серия '+a.number+' · '+a.dub,duration:a.duration};
}
export function createYani(request=fetch){
  const cache=new Map();
  async function get(path,parse){
    const hit=cache.get(path);
    if(hit?.expires>Date.now())return hit.value;
    const headers={Accept:'application/json',Lang:'ru'};
    if(process.env.YANI_TOKEN)headers['X-Application']=process.env.YANI_TOKEN;
    const value=(async()=>{
      let r,data;
      try{
        r=await request('https://api.yani.tv'+path,{headers,redirect:'error',signal:AbortSignal.timeout(7500)});
        if(r.ok)data=(await r.json()).response;
      }catch{throw error(502,'YummyAnime не отвечает. Попробуй ещё раз.');}
      if([401,403].includes(r.status))throw error(502,'YummyAnime отклонил запрос. Проверь YANI_TOKEN на сервере.');
      if(r.status===429)throw error(429,'Слишком много запросов к YummyAnime. Попробуй чуть позже.');
      if(!r.ok||!data)throw error(502,'Нет ответа от каталога YummyAnime.');
      return parse(data);
    })();
    if(cache.size>=60)cache.delete(cache.keys().next().value);
    cache.set(path,{value,expires:Date.now()+300000});
    try{return await value;}catch(e){cache.delete(path);throw e;}
  }
  async function list(id){
    if(!positive(id))throw error(400,'Некорректный номер аниме');
    const [show,videos]=await Promise.all([
      get('/anime/'+id,entry),
      get('/anime/'+id+'/videos',items=>{
        const episodes=[];
        for(const v of Array.isArray(items)?items:[]){
          const url=text(v?.iframe_url).replace(/^\/\//,'https://');
          const number=String(v?.number??'').trim().slice(0,32);
          const dub=text(v?.data?.dubbing).replace(/^Озвучка\s+/i,'');
          if(!positive(v?.video_id)||!player.test(url)||!dub||!number)continue;
          const duration=Number(v.duration);
          episodes.push({videoId:v.video_id,number,dub,url,duration:duration>0&&duration<604800?duration:0});
        }
        return episodes.sort((a,b)=>a.number.localeCompare(b.number,'ru',{numeric:true}));
      })
    ]);
    if(show?.id!==id)throw error(404,'Аниме не найдено');
    return {show,videos};
  }
  return {
    async search(query){
      const q=text(query);
      if(q.length<2||q.length>100)throw error(400,'Введи от 2 до 100 символов');
      return get('/search?q='+encodeURIComponent(q),items=>(Array.isArray(items)?items:[]).map(entry).filter(Boolean).slice(0,30));
    },
    async episodes(id){
      const {show,videos}=await list(id);
      return {show,episodes:videos.map(({videoId,number,dub})=>({videoId,number,dub}))};
    },
    async select(id,videoId){
      const {show,videos}=await list(id);
      const episode=videos.find(e=>e.videoId===videoId);
      if(!episode)throw error(404,'Серия с этой озвучкой недоступна в Aksor.');
      return restoreEpisode({anime:{id,title:show.title,poster:show.poster,...episode}});
    }
  };
}
