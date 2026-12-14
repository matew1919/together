import {spawn} from 'node:child_process';
import {mkdir,readFile,rm,stat,rename} from 'node:fs/promises';
import path from 'node:path';

const jobs=new Map();
let active,probes=Promise.resolve();
const pending=new Set();
const segmentPattern=/^part-\d{6,}\.m4s$/;
const bitrates={360:650,480:1300,720:2800,1080:5000};

function run(command,args,job) {
  return new Promise((resolve,reject)=>{
    if(job.cancelled||job.interrupted&&command!=='ffprobe')return reject(new Error('Stopped'));
    const linux=process.platform==='linux';
    const child=spawn(linux?'nice':command,linux?['-n','15',command,...args]:args,{stdio:['ignore','pipe','pipe']});
    job.children?.add(child);
    let output='',errors='';
    child.stdout.on('data',chunk=>{if(output.length<100000)output+=chunk;});
    child.stderr.on('data',chunk=>{errors=(errors+chunk).slice(-2000);});
    child.once('error',reject);
    child.once('close',code=>{
      job.children?.delete(child);
      if(code===0)resolve(output);
      else reject(new Error(errors||'Video processing failed'));
    });
  });
}

export function describeStreams(video) {
  const job=jobs.get(video.path);
  if(!job)return {status:'pending',variants:[]};
  return {
    audio:job.audio||[],subtitles:job.subtitles||[],preview:!!job.preview,
    status:job.status,revision:job.revision,duration:job.duration,error:job.error||null,
    variants:job.variants.map(({id,height,bandwidth,ready,failed,processing,through,audio=0})=>({
      id,height,bandwidth,audio,ready,failed,through,partial:!!through&&!ready&&!failed,processing:!!processing,requested:job.requests.has(id)
    }))
  };
}

async function completeVariant(directory) {
  try {
    const playlist=await readFile(path.join(directory,'index.m3u8'),'utf8');
    const segments=playlist.split(/\r?\n/).filter(line=>segmentPattern.test(line));
    if(!playlist.includes('#EXT-X-ENDLIST')||!segments.length)return false;
    const [init,first,last]=await Promise.all(['init.mp4',segments[0],segments.at(-1)].map(file=>stat(path.join(directory,file))));
    // A segment must contain media beyond the 24-byte styp header.
    return init.size>24&&first.size>24&&last.size>24;
  }catch{return false;}
}

async function inspectStreams(job) {
  const info=JSON.parse(await run('ffprobe',['-v','error','-show_streams','-show_format','-of','json',job.video.path],job));
  const track=info.streams.find(stream=>stream.codec_type==='video'&&!stream.disposition?.attached_pic);
  if(!track)throw new Error('No video track');
  const audio=info.streams.find(stream=>stream.codec_type==='audio');
  const tracks=type=>info.streams.filter(s=>s.codec_type===type).map((s,i)=>({
    index:s.index,name:[s.tags?.title||'Дорожка '+(i+1),s.tags?.language==='und'?null:s.tags?.language].filter(Boolean).join(' · '),codec:s.codec_name
  }));
  job.audio=tracks('audio');
  job.subtitles=tracks('subtitle').filter(s=>['subrip','ass','ssa','webvtt','mov_text','text'].includes(s.codec));
  job.videoTrack=track.index;
  job.duration=Number(info.format.duration);
  const height=Number(track.height);
  const canRemux=track.codec_name==='h264'&&track.pix_fmt==='yuv420p'&&(!audio||audio.codec_name==='aac');
  const heights=[360,480,720,1080].filter(value=>value<=height);
  if(!heights.length)heights.push(Math.max(2,Math.floor(height/2)*2));
  job.variants=heights.map(value=>({id:String(value),height:value,bandwidth:((bitrates[value]||900)+160)*1000,ready:false,failed:false}));
  job.requests.add(job.variants[0].id);
  // The two aligned encodes let each player adapt without sharing a bitrate.
  if(height>=720)job.requests.add('720');
  const base=[...job.variants];
  for(let audio=1;audio<job.audio.length;audio++){
    for(const v of base)job.variants.push({...v,id:v.id+'-a'+audio,audio});
  }
  if(canRemux) {
    job.variants.unshift({id:'source',height,bandwidth:Number(info.format.bit_rate)||Math.round((height/360)**1.7*1300000),ready:false,failed:false});
    job.requests.add('source');
  }
  await Promise.all(job.variants.map(async variant=>{
    variant.ready=await completeVariant(path.join(job.directory,variant.id));
  }));
}

// EVENT playlists grow atomically. Publish a short playable prefix while FFmpeg
// is still writing the rest, and only offer completed tracks for adaptive mixing.
async function encodeVariant(job,variant,notify,hardware) {
  const directory=path.join(job.directory,variant.id);
  await mkdir(directory,{recursive:true});
  if(job.cancelled)return;
  // Do not expose a manifest left by an interrupted encode.
  await rm(path.join(directory,'index.m3u8'),{force:true});
  const args=['-hide_banner','-loglevel','error','-nostdin','-y','-threads','2','-filter_threads','2',
    '-i',job.video.path,'-map','0:'+job.videoTrack,'-map','0:a:'+(variant.audio||0)+'?','-sn','-dn'];
  if(variant.id==='source')args.push('-c','copy');
  else {
    const rate=bitrates[variant.height]||900;
    args.push('-vf',`scale=-2:${variant.height}`,'-c:v',
      ...(hardware?['h264_videotoolbox','-b:v',rate+'k']:['libx264','-preset','superfast','-crf','26']),
      '-maxrate',rate+'k','-bufsize',rate*2+'k','-threads','2','-pix_fmt','yuv420p','-sc_threshold','0',
      '-force_key_frames','expr:gte(t,n_forced*4)','-flags','+cgop','-c:a','aac','-b:a','128k','-ac','2');
  }
  args.push('-f','hls','-hls_time','4','-hls_playlist_type','event','-hls_list_size','0','-hls_flags','temp_file+independent_segments',
    '-hls_segment_type','fmp4','-hls_fmp4_init_filename','init.mp4',
    '-hls_segment_filename',path.join(directory,'part-%06d.m4s'),path.join(directory,'index.m3u8'));
  let done=false,busy=false;
  const timer=setInterval(async()=>{
    if(busy||job.cancelled)return;
    busy=true;
    try{
      const text=await readFile(path.join(directory,'index.m3u8'),'utf8');
      const through=[...text.matchAll(/#EXTINF:([0-9.]+)/g)].reduce((v,m)=>v+Number(m[1]),0);
      if(!done&&!job.cancelled&&!job.interrupted&&through>=6&&(!variant.through||through-variant.through>=16)){
        variant.through=through;notify();
      }
    }catch{}finally{busy=false;}
  },500);
  try{await run('ffmpeg',args,job);}finally{done=true;clearInterval(timer);}
  if(!job.cancelled&&!await completeVariant(directory))throw new Error('Incomplete HLS segments');
}

function needsWork(job,v){
  return job.requests.has(v.id)&&!v.ready&&!v.failed;
}

// Leave completed tracks intact. A stopped FFmpeg must never finalize a truncated
// EVENT playlist as a complete movie. Only restart the unfinished tracks.
function interrupt(job){
  job.interrupted=true;
  // A probe is shared by subsequent selections. Interrupting it would mark
  // a valid video as failed for the rest of the server session.
  if(!job.inspected&&!job.cancelled)return;
  for(const child of job.children)child.kill('SIGKILL');
}

export function scheduleStreams(){
  let next;
  for(const job of pending){
    if(job.cancelled||!job.priority()){pending.delete(job);continue;}
    if(!next||job.priority()>next.priority())next=job;
  }
  if(active){
    if(!active.priority()||next&&next.priority()>active.priority())interrupt(active);
    return;
  }
  if(!next)return;
  pending.delete(next);
  active=next;
  next.interrupted=false;
  next.task=transcode(next).finally(()=>{
    active=null;
    if(!next.cancelled&&next.priority()&&
      (next.interrupted||next.variants.some(v=>needsWork(next,v))))pending.add(next);
    scheduleStreams();
  });
}

export function prepareStreams(video,onChange=()=>{},quality=null,priority=()=>2) {
  let job=jobs.get(video.path);
  if(!job) {
    job={video,directory:video.path+'.hls',status:'queued',revision:0,variants:[],requests:new Set(),children:new Set()};
    jobs.set(video.path,job);
  }
  job.priority=priority;
  job.onChange=onChange;
  if(quality)job.requests.add(String(quality));
  if(!job.probe){
    job.notify=()=>{if(!job.cancelled){job.revision++;job.onChange(describeStreams(video));}};
    job.probe=probes=probes.catch(()=>{}).then(async()=>{
      if(job.cancelled)return;
      try{
        await inspectStreams(job);
        job.preview=!!await stat(path.join(job.directory,'preview.jpg')).catch(()=>null);
      }catch{
        job.status='failed';
        job.error='Обработка видео недоступна. Попробуй воспроизвести исходный файл.';
        job.variants=[];
      }
      job.inspected=true;
      job.notify();
    });
  }
  if(job!==active&&(!job.inspected||job.variants.some(v=>needsWork(job,v))))pending.add(job);
  scheduleStreams();
}

async function encode(job,variant){
  variant.processing=true;
  job.notify();
  try{
    const hardware=variant.id!=='source'&&process.platform==='darwin'&&
      (process.env.TOGETHER_ENCODER==='videotoolbox'||(!process.env.TOGETHER_ENCODER&&variant.height>=720));
    try{await encodeVariant(job,variant,job.notify,hardware);}
    catch(error){
      if(!hardware||job.cancelled||job.interrupted||variant.through)throw error;
      await encodeVariant(job,variant,job.notify,false);
    }
    variant.ready=!job.cancelled&&!job.interrupted;
  }catch{
    variant.failed=!job.cancelled&&!job.interrupted;
  }finally{
    variant.processing=false;
    if(!variant.ready)variant.through=0;
    job.notify();
  }
}

async function transcode(job){
  await job.probe;
  if(job.cancelled||job.interrupted||!job.variants.length)return;
  job.error=null;
  job.status='processing';
  job.notify();
  // One foreground film. Prepare the small stream immediately, in parallel
  // with the 720p track and the lossless copy (which needs no encoder).
  const startup=job.variants.filter(v=>needsWork(job,v)&&['360','720','source'].includes(v.id));
  await Promise.all(startup.map(v=>encode(job,v)));
  while(!job.cancelled&&!job.interrupted){
    const variant=job.variants.find(v=>needsWork(job,v));
    if(!variant)break;
    await encode(job,variant);
  }
  if(!job.cancelled&&!job.interrupted&&job.variants.some(v=>v.ready)&&!job.preview)
    job.preview=await makePreview(job).catch(()=>false);
  job.status=job.interrupted?'queued':job.variants.some(v=>v.ready)?'ready':'failed';
  if(job.status==='failed')job.error='Не удалось подготовить HLS. Проверь версию FFmpeg.';
  job.notify();
}

export async function streamAsset(video,quality,file) {
  const job=jobs.get(video.path);
  const variant=job?.variants.find(item=>item.id===quality&&(item.ready||item.through&&!item.failed));
  if(!variant||(file!=='index.m3u8'&&file!=='init.mp4'&&!segmentPattern.test(file)))return null;
  const filePath=path.join(job.directory,quality,file);
  const info=await stat(filePath).catch(()=>null);
  return info?{path:filePath,size:info.size,playlist:file==='index.m3u8'}:null;
}
export function authenticatedPlaylist(text,token) {
  const query='?token='+encodeURIComponent(token);
  return text.split(/\r?\n/).map(line=>line.startsWith('#')?
    line.replace(/URI="([^"?]+)"/g,(_,uri)=>`URI="${uri}${query}"`):line.trim()?line+query:line).join('\n');
}
export async function cancelStreams(video) {
  const job=jobs.get(video.path);
  if(!job){await rm(video.path+'.hls',{recursive:true,force:true});return;}
  job.cancelled=true;
  pending.delete(job);
  interrupt(job);
  await Promise.all([job.task,job.probe]);
  jobs.delete(video.path);
  await rm(job.directory,{recursive:true,force:true});
}
export async function waitForStreams(){
  do{await Promise.all([probes,active?.task]);}while(active);
}

// A small 10×10 contact sheet serves both the library cover and timeline.
async function makePreview(job){
  const file=path.join(job.directory,'preview.jpg');
  if(await stat(file).catch(()=>null))return true;
  if(!Number.isFinite(job.duration)||job.duration<=0)return false;
  const filter='fps=100/'+job.duration+':start_time=0,scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:(ow-iw)/2:(oh-ih)/2,tile=10x10';
  await run('ffmpeg',['-nostdin','-loglevel','error','-y','-threads','1','-skip_frame','nokey',
    '-i',job.video.path,'-map','0:'+job.videoTrack,'-vf',filter,'-frames:v','1','-q:v','5',file+'.tmp.jpg'],job);
  await rename(file+'.tmp.jpg',file);
  return true;
}

const captions=new Map();
export async function getCaptions(video,index){
  const job=jobs.get(video.path);
  if(!job?.subtitles?.some(track=>track.index===index))return null;
  const file=path.join(job.directory,'subtitle-'+index+'.vtt');
  if(!captions.has(file))captions.set(file,(async()=>{
    if(await stat(file).catch(()=>null))return;
    await mkdir(job.directory,{recursive:true});
    await run('ffmpeg',['-nostdin','-loglevel','error','-y','-i',video.path,'-map','0:'+index,
      '-f','webvtt',file+'.tmp'],{});
    await rename(file+'.tmp',file);
  })().finally(()=>captions.delete(file)));
  await captions.get(file);
  return readFile(file);
}
