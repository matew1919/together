import {randomUUID} from 'node:crypto';
import {readFileSync,writeFileSync,renameSync} from 'node:fs';
import path from 'node:path';
import {roomPosition} from './playback.mjs';
import {youtubeId} from './youtube.mjs';

const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const positive=value=>Number.isSafeInteger(value)&&value>0;
const safePoster=value=>typeof value==='string'&&
  /^https:\/\/(?:static\.yani\.tv\/posters|anilibria\.top\/storage)\/[\w./-]+$/.test(value)?value:null;
const episodeKey=(source,id,videoId)=>source+':'+id+':'+videoId;
const blocked=()=>fail('Не удалось прочитать список. Исходный файл watchlist.json сохранён.',503);

function plan(input,guest){
  const title=typeof input.title==='string'?input.title.trim().replace(/\s+/g,' '):'';
  if(!title)throw fail('Введи название или ссылку на YouTube.');
  const item={id:randomUUID(),title,done:false,added:Date.now()};
  if(!guest&&input.kind==='anime'){
    if(!['libria','aksor'].includes(input.source)||!positive(input.showId))throw fail('Выбери аниме из каталога.');
    if(title.length>200)throw fail('Слишком длинное название.');
    return {...item,kind:'anime',source:input.source,showId:input.showId,poster:safePoster(input.poster)};
  }
  if(input.kind==='youtube'||/^(?:https?:\/\/)?(?:(?:www|m|music)\.)?(?:youtube\.com|youtu\.be|youtube-nocookie\.com)\//i.test(title)){
    const link=input.kind==='youtube'?input.url:title;
    if(typeof link!=='string')throw fail('Проверь ссылку YouTube.');
    const videoId=youtubeId(/^https?:\/\//i.test(link)?link:'https://'+link);
    return {...item,kind:'youtube',videoId,title:link===title?'YouTube · '+videoId:title.slice(0,200)};
  }
  if(title.length>200)throw fail('Введи название до 200 символов.');
  return {...item,kind:'note'};
}

function samePlan(a,b){
  if(a.kind!==b.kind)return false;
  if(a.kind==='anime')return a.showId===b.showId&&a.source===b.source;
  if(a.kind==='youtube')return a.videoId===b.videoId;
  return a.title.toLowerCase()===b.title.toLowerCase();
}

export function openWatchlist(directory){
  const file=path.join(directory,'watchlist.json');
  const endedPlayback=new WeakSet();
  let data={format:1,history:[],plans:[]},unreadable=false,saveError=false;
  try{
    const saved=JSON.parse(readFileSync(file,'utf8'));
    if(saved.format!==1||!Array.isArray(saved.history)||!Array.isArray(saved.plans)||
       [...saved.history,...saved.plans].some(v=>typeof v?.title!=='string'||typeof v.id!=='string'))throw blocked();
    data=saved;
  }catch(error){if(error.code!=='ENOENT')unreadable=true;}

  // Keep the previous snapshot and in-memory state intact on a failed write.
  function commit(changes){
    if(unreadable)throw blocked();
    const next={...data,...changes};
    try{
      writeFileSync(file+'.tmp',JSON.stringify(next),{mode:0o600});
      renameSync(file+'.tmp',file);
    }catch{throw fail('Не удалось сохранить список на диске.',503);}
    data=next;
  }
  function position(source,id,videoId){
    const row=data.history.find(v=>v.id===episodeKey(source,id,videoId));
    return row&&!row.finished?row.position:0;
  }
  // Store only catalogue identifiers and playback metadata. An episode must
  // be resolved again through its provider before it can enter another room.
  function record(room,{ended=false,periodic=false}={}){
    const video=room.video,episode=video?.libria||video?.anime;
    if(!episode||!room.members.get(room.host)?.local||unreadable||endedPlayback.has(room.playback))return;
    if(ended)endedPlayback.add(room.playback);
    const source=video.libria?'libria':'aksor';
    const id=episodeKey(source,episode.id,episode.videoId);
    const now=Date.now(),previous=data.history.find(v=>v.id===id);
    const duration=video.duration||episode.duration||previous?.duration||0;
    const current=roomPosition(room,now);
    const finished=ended||!!duration&&current>=duration-.1;
    const position=finished&&duration?duration:Math.floor(current*10)/10;
    if(periodic&&(room.playback.phase!=='playing'||previous&&now-previous.at<5000))return;
    if(previous&&previous.position===position&&previous.finished===finished&&previous.duration===duration&&
      (previous===data.history[0]||periodic))return;
    const item={id,source,showId:episode.id,videoId:episode.videoId,title:episode.title,number:episode.number,
      dub:episode.dub,poster:safePoster(episode.poster),position,duration,finished,at:now};
    try{
      commit({history:[item,...data.history.filter(v=>v.id!==id)].slice(0,500)});
      saveError=false;
    }catch{
      if(!saveError)console.warn('Не удалось сохранить историю аниме в watchlist.json');
      saveError=true;
    }
  }

  function request(input,guest=null){
    if(unreadable)throw blocked();
    const action=input?.action;
    if(guest&&action!=='add')throw fail('Список доступен на компьютере ведущего.',403);
    if(action==='add'){
      const item=plan(input,guest);
      if(guest){
        if(Date.now()-(guest.lastSuggestion||0)<2000)throw fail('Подожди пару секунд.',429);
        guest.lastSuggestion=Date.now();
        item.author=guest.name;
      }
      const duplicate=data.plans.find(v=>samePlan(v,item));
      if(!duplicate){
        if(data.plans.length>=500)throw fail('Список заполнен. Удали ненужные записи.');
        commit({plans:[item,...data.plans]});
      }
      if(guest)return {ok:true};
      if(duplicate?.done){
        commit({plans:[{...duplicate,done:false,added:item.added},...data.plans.filter(v=>v!==duplicate)]});
        return {ok:true};
      }
      return duplicate?{duplicate:true}:{ok:true};
    }
    if(action==='list')return {history:data.history,plans:data.plans,saveError};
    const item=data.plans.find(v=>v.id===input?.id);
    if(!item)throw fail('Запись уже удалена. Открой список заново.',404);
    if(action==='remove')commit({plans:data.plans.filter(v=>v!==item)});
    else if(action==='done'&&typeof input.done==='boolean'){
      commit({plans:data.plans.map(v=>v===item?{...v,done:input.done}:v)});
    }else throw fail('Неизвестное действие.');
    return {ok:true};
  }
  return {request,record,position};
}
