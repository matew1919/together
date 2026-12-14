import {formatCache,youtubeChoices} from './youtube-formats.mjs';
import {roomPosition,setPlayback} from './playback.mjs';
import path from 'node:path';
import {execFile,spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {promisify} from 'node:util';

const execute=promisify(execFile);
const image='together-youtube:1';
const invalid='Вставь ссылку на один ролик YouTube или Shorts.';
const failure=(message,status=400)=>Object.assign(new Error(message),{status});

export function youtubeId(value){
  if(typeof value!=='string'||value.length>2048)throw failure(invalid);
  let url;
  try{url=new URL(value.trim());}catch{throw failure(invalid);}
  if(!['http:','https:'].includes(url.protocol)||url.port||url.username||url.password)throw failure(invalid);
  let id;
  const host=url.hostname.replace(/^www\./,'');
  if(host==='youtu.be')id=url.pathname.match(/^\/([\w-]+)\/?$/)?.[1];
  if(['youtube.com','m.youtube.com','music.youtube.com','youtube-nocookie.com'].includes(host)){
    id=url.pathname==='/watch'?url.searchParams.get('v'):url.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]+)\/?$/)?.[1];
  }
  if(!id||!/^[\w-]{11}$/.test(id))throw failure(invalid);
  return id;
}

async function prepareDocker(signal,update){
  try{
    await execute('docker',['image','inspect','--format','{{.Id}}',image],{signal,timeout:12000});
    return;
  }catch(error){
    signal.throwIfAborted();
    if(!/no such (image|object)/i.test(error.stderr||''))throw failure('Открой Docker Desktop на компьютере с Together и повтори загрузку.');
  }
  update({stage:'build'});
  // Only send the Dockerfile. The working directory can contain the private video library.
  const file=await readFile(new URL('Dockerfile',import.meta.url));
  const build=execute('docker',['build','--target','youtube','-t',image,'-'],{signal,timeout:600000,maxBuffer:4*1024**2});
  build.child.stdin.on('error',()=>{});
  build.child.stdin.end(file);
  try{await build;}catch{throw failure('Не удалось собрать образ YouTube. Проверь Docker Desktop и доступ в интернет.');}
}

function downloadError(stderr){
  if(/is_live|is_upcoming|live event|will begin in/i.test(stderr))return 'Прямые эфиры и будущие премьеры пока не поддерживаются.';
  if(/sign in|not a bot|private video|age.restricted|members.only/i.test(stderr))return 'YouTube требует входа или проверки. Выбери доступное без авторизации видео.';
  if(/unavailable|not available|has been removed|blocked/i.test(stderr))return 'Видео недоступно с компьютера хоста или нет подходящего формата со звуком.';
  if(/docker daemon|cannot connect to docker|docker api/i.test(stderr))return 'Запусти Docker Desktop и повтори загрузку.';
  return 'Не удалось скачать ролик целиком. Проверь доступ к YouTube на хосте и попробуй ещё раз.';
}

const common=['--ignore-config','--no-cache-dir','--no-playlist','--js-runtimes','node','--no-warnings','--no-progress'];
const sandbox=['--read-only','--tmpfs','/tmp:rw,nosuid,size=64m','--cap-drop=ALL','--security-opt=no-new-privileges',
  '--pids-limit=96','--log-driver=none'];
// Fetch a window at a time. Advancing within it is instant and does not
// launch another Docker container for every three cards.
const searchWindow=18;
export async function searchYoutube(query,signal,offset=0){
  const internal=process.env.YOUTUBE_RUNTIME==='internal';
  if(!internal)await prepareDocker(signal,()=>{});
  const args=['--ignore-config','--no-cache-dir','-4','--no-warnings','--flat-playlist','--skip-download',
    '--socket-timeout','12','--retries','1','--extractor-retries','1','--playlist-start',String(offset+1),
    '-J','--','ytsearch'+(offset+searchWindow)+':'+query];
  const name='together-search-'+randomBytes(10).toString('hex');
  try{
    const {stdout}=await execute(internal?'yt-dlp':'docker',internal?args:
      ['run','--rm','--name',name,...sandbox,'--memory=512m',image,'yt-dlp',...args],
      {signal,timeout:40000,maxBuffer:2*1024**2});
    const {entries}=JSON.parse(stdout);
    if(!Array.isArray(entries))throw new Error();
    return entries;
  }catch(error){
    if(!internal&&(signal.aborted||error.killed))execute('docker',['rm','-f',name],{timeout:12000}).catch(()=>{});
    throw failure('Не удалось выполнить поиск. Проверь доступ к YouTube на хосте.',502);
  }
}

function searchResults(entries){
  const results=new Map();
  for(const item of entries){
    if(typeof item?.id!=='string'||!/^[\w-]{11}$/.test(item.id)||!item.title||results.has(item.id)||
       item.is_live||item.is_upcoming||['is_live','is_upcoming','post_live'].includes(item.live_status)||
       item.availability&&item.availability!=='public'&&item.availability!=='unlisted')continue;
    results.set(item.id,{id:item.id,title:String(item.title).slice(0,180),
      channel:String(item.channel||item.uploader||'').slice(0,90),
      duration:Number.isFinite(item.duration)&&item.duration>0?Math.round(item.duration):null});
  }
  return [...results.values()];
}

async function probeYoutube(id,signal){
  const internal=process.env.YOUTUBE_RUNTIME==='internal';
  if(!internal)await prepareDocker(signal,()=>{});
  const args=[...common,'-4','--socket-timeout','12','--retries','0','--extractor-retries','0','-J',
    'https://www.youtube.com/watch?v='+id];
  const name='together-formats-'+randomBytes(10).toString('hex');
  try{
    const {stdout}=await execute(internal?'yt-dlp':'docker',internal?args:
      ['run','--rm','--name',name,...sandbox,'--memory=768m',image,'yt-dlp',...args],
      {signal,timeout:50000,maxBuffer:12*1024**2});
    return JSON.parse(stdout);
  }catch(error){
    if(!internal&&(signal.aborted||error.killed))execute('docker',['rm','-f',name],{timeout:12000}).catch(()=>{});
    throw failure('Не удалось проверить качество. Проверь доступ к YouTube и повтори попытку.',502);
  }
}

// stdout carries a fragmented MP4. Never copy raw extractor output (signed URLs) to logs or guests.
export async function* downloadYoutube(options){
  const {signal,update,id}=options;
  const internal=process.env.YOUTUBE_RUNTIME==='internal';
  if(!internal)await prepareDocker(signal,update);
  let height=options.choice?.height,language=options.choice?.language;
  for(const quick of [true,false]){
    signal.throwIfAborted();
    update({stage:quick?'resolve':'retry'});
    // Audio format suffixes like 140-0 can change languages between extractions.
    const info=quick&&options.info?options.info:await probeYoutube(id,signal);
    const choices=youtubeChoices(id,info);
    height??=Math.max(...[...choices.keys()].filter(h=>h<=1080));
    const choice=choices.get(height);
    if(!choice)throw failure('Выбранное разрешение с оригинальным звуком недоступно.');
    if(language&&choice.language!==language)throw failure('YouTube изменил язык дорожки. Проверь ссылку ещё раз.');
    language=choice.language;
    try{
      yield* attempt({...options,info,choice},internal,quick);
      return;
    }catch(error){
      signal.throwIfAborted();
      // Never append a second MP4 header to a partially published video.
      if(!quick||!error.retryable)throw error;
    }
  }
}

async function* attempt({signal,maxBytes,update,choice,info,startTime=0},internal,quick){
  signal.throwIfAborted();
  // yt-dlp seeks each input before decoding. Re-encode cuts only so the
  // first frame really belongs to startTime, even between two keyframes.
  const convert=startTime?' -c:v libx264 -pix_fmt yuv420p -threads 3 -preset veryfast -crf 21 -force_key_frames expr:gte(t,n_forced*2) -c:a aac -ac 2 -b:a 160k':
    (choice.encodeVideo?' -c:v libx264 -pix_fmt yuv420p -threads 3 -preset veryfast -crf 21 -g 120':'')+
    (choice.encodeAudio?' -c:a aac -ac 2 -b:a 160k':'');
  const args=[...common,'-4',
    '--output-na-placeholder','null','--socket-timeout','15','--retries','2','--extractor-retries','1','--no-simulate','--match-filter','!is_live & !is_upcoming',
    '--print-to-file','before_dl:META[%(title)j,%(duration)j]','/dev/stderr',
    ...(startTime?['--download-sections','*'+startTime+'-inf','--force-keyframes-at-cuts']:[]),
    '-f',choice.format,
    '--downloader','ffmpeg','--downloader-args','ffmpeg_i:-threads 2 -rw_timeout 30000000 -reconnect 1 -reconnect_delay_max 5',
    '--downloader-args','ffmpeg_o:-nostats'+convert+' -movflags +frag_keyframe+empty_moov+default_base_moof -f mp4 -progress pipe:2',
    '-o','-','--load-info-json','-'];
  const container='together-youtube-'+randomBytes(10).toString('hex');
  // In Compose, give /dev/stderr a real pipe instead of a Node Unix socket.
  const child=internal?
    spawn('sh',['-o','pipefail','-c','exec 3>&1; yt-dlp "$@" 2>&1 >&3 | cat >&2','yt-dlp',...args],{detached:true}):
    spawn('docker',['run','--rm','-i','--name',container,'--init',...sandbox,choice.encodeVideo?'--memory=2g':'--memory=768m',image,'yt-dlp',...args]);
  child.stdin.on('error',()=>{});
  // Disable yt-dlp's implicit URL retry with stale format IDs. We re-probe above instead.
  child.stdin.end(JSON.stringify({...info,webpage_url:undefined}));
  let stderr='',bytes=0,seconds=0,duration=0,complete=false,stopped=false;
  const done=new Promise(resolve=>{
    child.once('error',()=>resolve(-1));
    child.once('close',code=>resolve(code));
  });
  function stop(){
    if(stopped||child.exitCode!==null)return;
    stopped=true;
    if(internal){
      if(child.pid)try{process.kill(-child.pid,'SIGKILL');}catch{}
    }else{
      child.kill('SIGKILL');
      execute('docker',['rm','-f',container],{timeout:12000}).catch(()=>{});
    }
  }
  signal.addEventListener('abort',stop,{once:true});
  let timer=setTimeout(stop,quick?50000:100000);
  const lines=createInterface({input:child.stderr});
  lines.on('line',line=>{
    stderr=(stderr+'\n'+line).slice(-4096);
    if(line.startsWith('META[')){
      try{
        const [title,total]=JSON.parse(line.slice(4));
        duration=Number(total)||0;
        update({stage:'download',title:String(title).replace(/[\x00-\x1f\\/]/g,' ').trim().slice(0,170),duration,height:choice.height,language:choice.language});
      }catch{}
    }
    if(line.startsWith('out_time_us=')){
      seconds=Math.max(seconds,Number(line.slice(12))/1e6||0);
      update({seconds,bytes});
    }
    if(line==='progress=end')complete=true;
  });
  try{
    for await(const chunk of child.stdout){
      signal.throwIfAborted();
      if(!bytes){
        clearTimeout(timer);
        timer=setTimeout(stop,120000);
      }else timer.refresh();
      bytes+=chunk.length;
      if(bytes>maxBytes)throw failure('Ролик превышает лимит размера видео на сервере.');
      yield chunk;
    }
    const code=await done;
    signal.throwIfAborted();
    if(code!==0||!bytes||!complete||seconds<=0||duration&&seconds+startTime+Math.max(2,(duration-startTime)*.002)<duration){
      const error=failure(downloadError(stderr));
      error.retryable=!bytes&&!/is_live|is_upcoming|sign in|not a bot|private video|age.restricted|members.only|docker daemon/i.test(stderr);
      throw error;
    }
    update({stage:'save',bytes,seconds});
  }finally{
    clearTimeout(timer);
    signal.removeEventListener('abort',stop);
    lines.close();
    stop();
  }
}


// The saved MP4 is always the complete recording. A distant seek uses one
// replaceable, temporary HLS stream while that file continues downloading.
export function youtubeMedia(live,video){
  const cut=video.cut;
  const media=cut&&!cut.liveId?{status:'processing',live:true,growing:true,variants:[],revision:0}:
    live.describe(cut||video);
  const offset=cut?.offset||0;
  const duration=media.growing?video.youtubeDuration:offset+media.duration;
  const warming=media.growing&&media.duration<6;
  return {...media,duration:duration||media.duration,offset,
    variants:warming?media.variants.map(v=>({...v,ready:false})):media.variants};
}

function createSeek(task,{live,download,catalogue,maxBytes,state,broadcast,log,file}){
  const {room,id,controller}=task;
  const video=room.video;
  const total=video.youtubeDuration;
  const signal=controller.signal;
  const current=cut=>!signal.aborted&&room.video===video&&video.cut===cut;
  const invalidate=()=>{video.version=randomBytes(9).toString('base64url');};
  function clear(){
    const cut=video.cut;
    if(!cut)return;
    delete video.cut;
    clearTimeout(cut.timer);
    if(cut.liveId)live.stop(cut.liveId);
    video.growing=live.describe(video).growing;
    invalidate();
  }
  function failed(cut){
    if(!current(cut))return;
    clear();
    setPlayback(room,'paused',cut.previous);
    state(room);
    broadcast(room,'youtubeSeekError',null);
    log('youtube_seek_failed',{room:room.id,offset:cut.offset});
  }
  async function load(cut){
    try{
      const entry=await catalogue.get(id);
      if(!current(cut))return;
      const choice=entry.choices.get(room.youtube.height);
      if(!choice||room.youtube.language&&choice.language!==room.youtube.language)throw failure('Дорожка недоступна');
      const temp=path.join(path.dirname(file),'upload-'+randomBytes(12).toString('hex')+'.part');
      const part=await live.start(temp,(source,media)=>{
        if(!current(cut))return;
        if(media.error){failed(cut);return;}
        cut.liveId=source.liveId;
        video.growing=media.growing;
        broadcast(room,'media',{...youtubeMedia(live,video),version:video.version});
      },{sourceHeight:choice.height,input:abort=>download({id,choice,info:entry.info,maxBytes,
        startTime:cut.offset,signal:AbortSignal.any([signal,abort]),update:()=>{}})});
      if(!current(cut)){live.stop(part.liveId);return;}
      cut.liveId=part.liveId;
      log('youtube_seek_started',{room:room.id,offset:cut.offset,height:choice.height});
    }catch{failed(cut);}
  }
  function seek(position){
    if(!current(video.cut)||!total||!Number.isFinite(position))return false;
    const cut=video.cut;
    const base=live.describe(video);
    const covered=(media,offset)=>media&&!media.error&&position>=offset&&
      (!media.growing||position<=offset+Math.max(8,media.duration));
    if(cut&&covered(cut.liveId?live.describe(cut):{growing:true,duration:0},cut.offset))return false;
    const previous=cut?.previous??Math.min(roomPosition(room),Math.max(0,base.duration-5));
    const useBase=covered(base,0);
    if(cut)clear();
    if(useBase)return !!cut;
    const next=video.cut={offset:Math.max(0,Math.floor(Math.min(position,total))-2),previous};
    video.growing=true;
    invalidate();
    // Keyboard repeats and a fast second scrub should only start one process.
    next.timer=setTimeout(()=>load(next),220);
    return true;
  }
  return {seek,clear};
}

export function createYoutube({library,live,maxBytes,download=downloadYoutube,probe=probeYoutube,search=searchYoutube,
  selectVideo,state,broadcast,log,rollback,queueChanged,busy}){
  const catalogue=formatCache(probe);
  const searches=new Set(),pages=new WeakMap();
  const waiting=[];
  let active,closed=false;
  const allowed=viewer=>viewer.local||process.env.YOUTUBE_ALLOW_REMOTE==='1';
  const queued=task=>task.room.queue?.includes(task.slot);
  const due=task=>task.room.queue?.[0]===task.slot&&task.room.pendingNext?.job===task.job&&
    task.room.pendingNext.sequence===task.room.playback.sequence;

  function check(room){
    for(let i=waiting.length-1;i>=0;i--){
      const task=waiting[i];
      if(task.room!==room)continue;
      if(room.host!==task.owner||!queued(task)){
        waiting.splice(i,1);
        if(queued(task))room.queue.splice(room.queue.indexOf(task.slot),1);
      }
    }
    const task=active;
    if(task?.room!==room)return;
    const replaced=task.selected?room.video?.liveId!==task.preview:
      task.target==='queue'?!queued(task):task.target==='play'&&room.video?.version!==task.version;
    if(room.host!==task.owner||replaced)task.controller.abort();
    else if(task.slot&&due(task)&&task.ready)queueMicrotask(task.ready);
  }

  async function request(room,member,viewer,input){
    if(!allowed(viewer)||!viewer.key)throw failure('Добавлять YouTube можно на компьютере с Together.',403);
    if(input?.action==='search'){
      const query=typeof input.query==='string'?input.query.trim():'';
      if(!query||query.length>160||/[\x00-\x1f]/.test(query))throw failure('Введи запрос до 160 символов.');
      let page=pages.get(member);
      if(input.cursor===undefined){
        page={query,items:[],offset:0,more:true,token:randomBytes(12).toString('hex')};
        pages.set(member,page);
      }
      const start=input.cursor===undefined?0:Number(String(input.cursor).split(':')[1]);
      if(!page||page.query!==query||!Number.isSafeInteger(start)||start<0||start>page.items.length||
          input.cursor!==undefined&&input.cursor!==page.token+':'+start)
        throw failure('Поиск устарел. Нажми «Найти» ещё раз.',409);
      if(page.more&&page.items.length<start+3){
        if(page.loading||searches.size>=2)throw failure('Подожди завершения предыдущего поиска.',429);
        const controller=new AbortController();
        searches.add(controller);page.loading=true;
        try{
          const entries=await search(query,controller.signal,page.offset);
          if(closed||room.host!==member.id)throw failure('Ведущий сменился.',403);
          const known=new Set(page.items.map(v=>v.id));
          const fresh=searchResults(entries).filter(v=>!known.has(v.id));
          page.items.push(...fresh);
          page.offset+=entries.length;
          page.more=entries.length>=searchWindow&&fresh.length>0;
        }finally{searches.delete(controller);page.loading=false;}
      }
      const results=page.items.slice(start,start+3),next=start+results.length;
      return {results,cursor:page.more||next<page.items.length?page.token+':'+next:null};
    }
    if(input?.action==='cancel'||input?.action==='watch'){
      if(active?.room!==room||input.job!==active.job||room.youtube?.stage==='save'||active.controller.signal.aborted)
        throw failure('Загрузка уже закончилась.',409);
      if(input.action==='watch'){
        if(active.owner!==member.id||active.target!=='library'||room.uploading||input.version!==(room.video?.version??null))
          throw failure('Видео уже меняется. Повтори выбор.',409);
        active.watch();
      }else active.controller.abort();
      return {ok:true};
    }
    if(!['formats','start'].includes(input?.action))throw failure('Неизвестная команда');
    const id=youtubeId(input.url);
    if(input.action==='formats'){
      const [copies,result]=await Promise.all([library.inspectYoutube(id,viewer),catalogue.get(id).catch(error=>({error}))]);
      if(room.host!==member.id)throw failure('Ведущий сменился.',403);
      const saved=copies.map(v=>v.youtubeHeight).filter(Boolean);
      if(result.error&&!saved.length)throw result.error;
      const available=[...(result.choices?.keys()||[])];
      return {title:result.info?.title?.slice(0,180)||undefined,heights:[...new Set([...available,...saved])].sort((a,b)=>b-a),saved,
        maximum:available.length?Math.max(...available):null,
        transcode:[...(result.choices?.values()||[])].filter(v=>v.encodeVideo).map(v=>v.height)};
    }
    const target=input.target??'play';
    if(!['play','queue','library'].includes(target))throw failure('Выбери действие для ролика.');
    let height=input.quality;
    if(height!==undefined&&height!=='max'&&(!Number.isInteger(height)||height<1||height>4320))throw failure('Некорректное качество.');
    let saved=height==='max'?null:library.findYoutube(id,viewer,height);
    if(Number.isInteger(height)&&!saved){
      await library.inspectYoutube(id,viewer);
      saved=library.findYoutube(id,viewer,height);
    }
    let entry;
    if(height!==undefined&&!saved){
      entry=await catalogue.get(id);
      if(height==='max')height=Math.max(...entry.choices.keys());
      const choice=entry.choices.get(height);
      saved=library.findYoutube(id,viewer,height);
      if(!choice&&!saved)throw failure('Такого качества нет. Проверь ссылку ещё раз.');
    }
    if(closed||room.host!==member.id)throw failure('Ведущий сменился.',403);
    if(target==='play'&&(room.uploading||input.version!==(room.video?.version??null)))throw failure('Видео уже меняется. Повтори выбор.',409);
    if(target==='queue'&&(room.queue?.length||0)>=30)throw failure('Очередь заполнена.',409);
    if(saved){
      if(busy(saved.assetId))throw failure('Файл сейчас изменяется.',409);
      if(room.youtube?.stage==='error')delete room.youtube;
      if(target==='play')selectVideo(room,saved,0,true);
      if(target==='queue'){(room.queue??=[]).push(saved);queueChanged(room);}
      log('youtube_cached',{room:room.id,target,height:saved.youtubeHeight});
      return {cached:true};
    }
    if(active&&(active.room!==room||target!=='queue'))throw failure('На хосте уже скачивается ролик. Можно добавить следующий в очередь.',409);
    if([active,...waiting].some(t=>t?.id===id&&t.height===height))throw failure('Этот ролик уже загружается.',409);
    const job=randomBytes(9).toString('hex');
    const task={job,id,room,viewer,owner:member.id,version:room.video?.version,target,height,controller:new AbortController()};
    if(target==='queue'){
      task.slot={pending:job,version:job,name:String(entry?.info.title||'YouTube').slice(0,170)+(height?' · '+height+'p':'')};
      (room.queue??=[]).push(task.slot);
    }
    if(active)waiting.push(task);
    else start(task,entry);
    if(task.slot)state(room);
    return {job};
  }

  function start(task,entry){
    active=task;
    const {room,job,target,height}=task;
    room.youtube={job,target,height,stage:'prepare'};
    broadcast(room,'youtube',room.youtube);
    log('youtube_started',{room:room.id,target,height});
    run(task,entry);
  }

  async function run(task,entry){
    const {room,controller,job,id,viewer,height,slot}=task;
    let previous,position,file,starting,last=0,finished=false;
    const timeout=setTimeout(()=>controller.abort(failure('Загрузка заняла больше двух часов. Попробуй ещё раз.')),7200000);
    const signal=controller.signal;
    const status=room.youtube;
    const name=()=>(status.title||'YouTube '+id)+(status.height?' · '+status.height+'p':'')+'.mp4';
    const checkOwner=()=>{check(room);signal.throwIfAborted();};
    function change(video,media){
      if(signal.aborted||finished||media.error)return;
      const showTimeline=!slot&&status.duration>0&&status.stage!=='save';
      if(!task.selected&&(showTimeline||media.duration>=6&&status.stage==='download')&&!room.uploading){
        if(slot&&!due(task)){
          task.ready=()=>change(video,media);
          return;
        }
        previous=room.video;
        position=roomPosition(room);
        if(slot)room.queue.shift();
        task.preview=video.liveId;
        task.selected=true;
        selectVideo(room,{...video,name:name(),youtube:true,youtubeDuration:status.duration||undefined},0,true);
        task.seeking=createSeek(task,{live,download,catalogue,maxBytes,state,broadcast,log,file});
      }
      if(task.selected&&room.video?.liveId===video.liveId&&!room.video.cut){
        room.video.growing=media.growing;
        room.video.size=video.size;
        broadcast(room,'media',{...youtubeMedia(live,room.video),version:room.video.version});
      }
    }
    function update(value){
      if(signal.aborted||finished)return;
      const firstBytes=value.bytes&&!status.bytes;
      Object.assign(status,value);
      if(slot&&value.title&&queued(task)){
        slot.name=name();
        state(room);
      }
      const canPreview=status.stage==='download'&&status.bytes||status.duration&&status.stage!=='save';
      if(task.target!=='library'&&file&&!starting&&status.height&&canPreview&&(!room.video?.liveId||room.video.assetId)){
        starting=live.start(file,change,{sourceHeight:status.height}).then(video=>{
          task.preview=video.liveId;
          if(!slot&&status.duration)change(video,live.describe(video));
        }).catch(()=>log('youtube_preview_unavailable',{room:room.id}));
      }
      if(!value.stage&&!value.target&&!firstBytes&&Date.now()-last<500)return;
      last=Date.now();
      broadcast(room,'youtube',status);
    }
    // Promote a background save without spawning a second download or losing buffered bytes.
    task.watch=()=>{
      task.version=room.video?.version;
      task.target='play';
      update({target:'play'});
    };
    try{
      if(height&&(!entry||entry.expires<=Date.now()))entry=await catalogue.get(id);
      checkOwner();
      const choice=entry?.choices.get(height);
      if(height&&!choice)throw failure('Выбранное разрешение больше недоступно.');
      // A format lookup already knows the full length. Show the timeline
      // while Docker is still resolving the first bytes of the recording.
      if(choice&&Number.isFinite(entry.info.duration)&&entry.info.duration>0)
        update({duration:entry.info.duration,height:choice.height,language:choice.language,title:String(entry.info.title||'YouTube').slice(0,170)});
      const input=download({id,signal,maxBytes,update,choice,info:entry?.info});
      const saved=await library.save(input,{type:'video/mp4',owner:viewer.key,checkOwner,
        download:{id,maxBytes,name,height:()=>status.height,onOpen:path=>{file=path;update({});}}});
      await starting;
      checkOwner();
      if(task.selected){
        live.finish(task.preview);
        await live.wait(task.preview);
        checkOwner();
      }
      finished=true;
      const {target}=task;
      delete room.youtube;
      active=null;
      if(task.selected&&!live.describe(room.video).error){
        if(room.video.cut){
          const resume=roomPosition(room);
          task.seeking.clear();
          setPlayback(room,room.playback.phase==='paused'?'paused':'buffering',resume);
        }
        // Keep the EVENT playlist and playback clock intact until the viewer changes videos.
        Object.assign(room.video,{assetId:saved.assetId,growing:false,size:saved.size,expiresAt:saved.expiresAt});
        state(room);
      }else if(slot&&!task.selected){
        const play=due(task);
        room.queue[room.queue.indexOf(slot)]=saved;
        queueChanged(room,play);
      }else if(target!=='library'&&!room.uploading){
        selectVideo(room,saved,task.selected?roomPosition(room):0,!task.selected||room.playback.phase!=='paused');
      }
      broadcast(room,'youtube',null);
      broadcast(room,'youtubeSaved',{target,name:saved.name});
      log('youtube_saved',{room:room.id,target,height:status.height,language:status.language,size:saved.size,early:!!task.selected});
    }catch(error){
      finished=true;
      const reason=signal.reason||error;
      const cancelled=reason?.name==='AbortError';
      if(!signal.aborted)controller.abort();
      await starting;
      const message=reason?.status?reason.message:reason?.code==='ENOSPC'?'На компьютере хоста закончилось место.':'Не удалось сохранить видео на компьютере хоста.';
      task.seeking?.clear();
      if(task.selected&&room.video?.liveId===task.preview)rollback(room,previous,position);
      if(cancelled)delete room.youtube;
      else room.youtube={job,stage:'error',error:message};
      if(slot&&queued(task)){
        const play=due(task);
        room.queue.splice(room.queue.indexOf(slot),1);
        queueChanged(room,play);
      }
      broadcast(room,'youtube',room.youtube||null);
      log(cancelled?'youtube_cancelled':'youtube_failed',{room:room.id,reason:cancelled?undefined:message});
    }finally{
      clearTimeout(timeout);
      task.seeking?.clear();
      if(task.preview&&room.video?.liveId!==task.preview)live.stop(task.preview);
      if(active===task)active=null;
      if(!closed&&waiting.length)start(waiting.shift());
    }
  }
  function seek(room,position){
    return active?.room===room&&active.seeking?.seek(position);
  }
  return {allowed,request,check,seek,close(){closed=true;for(const c of searches)c.abort();catalogue.close();active?.controller.abort();}};
}

