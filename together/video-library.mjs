import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash, randomBytes} from 'node:crypto';
import {createWriteStream, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {mkdir, readdir, rm, stat} from 'node:fs/promises';
import path from 'node:path';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';

const execute=promisify(execFile);
export const youtubeLifetime=72*60*60*1000;
const expiry=asset=>asset.youtubeId?asset.addedAt+youtubeLifetime:Infinity;
const videoTypes={webm:'video/webm',mkv:'video/x-matroska',mov:'video/quicktime',ogg:'video/ogg',ogv:'video/ogg'};
export function videoType(name) {
  const ext=path.extname(name).toLowerCase().slice(1);
  if(Object.hasOwn(videoTypes,ext))return videoTypes[ext];
  return ['mp4','m4v'].includes(ext)?'video/mp4':null;
}

export async function openVideoLibrary(data) {
  const directory=path.join(data,'videos'), index=path.join(data,'library.json');
  await mkdir(directory,{recursive:true});
  await Promise.all((await readdir(directory))
    .filter(file=>/^upload-[a-f0-9]+\.part(?:\.hls)?$/.test(file))
    .map(file=>rm(path.join(directory,file),{recursive:true,force:true})));

  const assets=new Map();
  const assetPath=asset=>path.join(asset.legacy?data:directory,asset.file);
  try {
    for(const asset of JSON.parse(readFileSync(index,'utf8')).videos) {
      if(!/^[\w-]+\.video$/.test(asset.file)||!asset.names)continue;
      assets.set(asset.id,asset);
    }
  } catch(error) {
    if(error.code!=='ENOENT')throw error;
  }

  let nextExpiry=Infinity;
  function reschedule(){
    nextExpiry=Infinity;
    for(const asset of assets.values())nextExpiry=Math.min(nextExpiry,expiry(asset));
  }
  reschedule();
  function expired(now){
    if(nextExpiry>now)return [];
    return [...assets.values()].filter(asset=>expiry(asset)<=now)
      .map(asset=>({assetId:asset.id,path:assetPath(asset)}));
  }
  function record(asset) {
    const videos=[...assets.values()].filter(other=>other.id!==asset.id);
    writeFileSync(index+'.tmp',JSON.stringify({videos:[...videos,asset]}),{mode:0o600});
    renameSync(index+'.tmp',index);
    assets.set(asset.id,asset);
    nextExpiry=Math.min(nextExpiry,expiry(asset));
  }
  function resolve(assetId,name) {
    const asset=assets.get(assetId);
    if(!asset||expiry(asset)<=Date.now())return null;
    const file=assetPath(asset);
    const info=statSync(file,{throwIfNoEntry:false});
    return info?.isFile()?{assetId:asset.id,name,path:file,size:info.size,type:asset.type,...youtubeInfo(asset)}:null;
  }
  function youtubeInfo(asset){
    return asset.youtubeId?{youtubeHeight:asset.youtubeHeight,youtubeAudio:asset.youtubeAudio,expiresAt:expiry(asset)}:{};
  }
  function visibleName(asset,viewer) {
    return asset.names[viewer.key]||(viewer.local?Object.values(asset.names)[0]:null);
  }
  function list(viewer) {
    const videos=[];
    for(const asset of assets.values()) {
      const name=visibleName(asset,viewer);
      if(name&&resolve(asset.id,name))videos.push({id:asset.id,name,size:asset.size,addedAt:asset.addedAt,...youtubeInfo(asset)});
    }
    return videos.sort((a,b)=>b.addedAt-a.addedAt||a.name.localeCompare(b.name));
  }
  function select(assetId,viewer) {
    const asset=assets.get(assetId);
    const name=asset&&visibleName(asset,viewer);
    return name?resolve(assetId,name):null;
  }
  function restore(video) {
    if(video.assetId)return resolve(video.assetId,video.name);
    // Files saved by older versions already live in the data directory.
    const file=path.basename(video.path||'');
    if(!/^[\w-]+\.video$/.test(file)||path.resolve(video.path)!==path.join(data,file))return null;
    const info=statSync(video.path,{throwIfNoEntry:false});
    if(!info?.isFile())return null;
    const assetId='legacy-'+file.slice(0,-6);
    if(!assets.has(assetId))record({id:assetId,file,size:info.size,type:video.type,addedAt:info.mtimeMs,names:{local:video.name},legacy:true});
    return resolve(assetId,video.name);
  }
  function youtubeCopies(id,viewer){
    const copies=[];
    for(const asset of assets.values()){
      // Old files may contain a dub. Keep them available for manual selection only.
      if(asset.youtubeId!==id||asset.youtubeAudio!=='original')continue;
      const video=select(asset.id,viewer);
      if(video)copies.push(video);
    }
    return copies.sort((a,b)=>(b.youtubeHeight||0)-(a.youtubeHeight||0));
  }
  // Older Together builds stored the video ID without its actual resolution.
  async function inspectYoutube(id,viewer){
    for(const video of youtubeCopies(id,viewer)){
      if(video.youtubeHeight)continue;
      try{
        const {stdout}=await execute('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=width,height','-of','json',video.path],{timeout:5000});
        const {width,height}=JSON.parse(stdout).streams[0];
        const asset=assets.get(video.assetId);
        if(asset?.youtubeId===id&&width>0&&height>0)record({...asset,youtubeHeight:Math.min(width,height)});
      }catch{} // The copy remains selectable in the library without FFprobe.
    }
    return youtubeCopies(id,viewer);
  }
  function findYoutube(id,viewer,height){
    return youtubeCopies(id,viewer).find(item=>!height||item.youtubeHeight===height)||null;
  }
  async function save(input,{size,name,type,owner,checkOwner,download}) {
    const temporary=path.join(directory,'upload-'+randomBytes(12).toString('hex')+'.part');
    const hash=createHash('sha256');
    let bytes=0;
    try {
      const output=createWriteStream(temporary,{flags:'wx',mode:0o600});
      if(download)output.once('open',()=>download.onOpen(temporary));
      await pipeline(input,new Transform({
        transform(chunk,encoding,done) {
          bytes+=chunk.length;
          if(bytes>(download?.maxBytes??size)){done(new Error('Размер файла изменился'));return;}
          hash.update(chunk);
          done(null,chunk);
        }
      }),output);
      if(download){
        if(!bytes)throw new Error('Пустой файл');
        size=bytes;
        name=download.name();
      }
      if(bytes!==size)throw new Error('Файл загружен не полностью');
      checkOwner();

      // Keep the retention period separate even when two links or a manual upload share bytes.
      const digest=hash.digest('hex');
      const height=download?.height();
      const legacy=assets.get(digest)?.youtubeId||assets.has('file-'+digest);
      const assetId=download?createHash('sha256').update('youtube:'+download.id+':'+height+':'+digest).digest('hex'):
        legacy?'file-'+digest:digest;
      const saved=assets.get(assetId);
      const asset={id:assetId,file:assetId+'.video',size,type,addedAt:Date.now(),...saved};
      const existing=statSync(assetPath(asset),{throwIfNoEntry:false});
      if(!existing?.isFile())renameSync(temporary,assetPath(asset));
      if(download){
        asset.youtubeId=download.id;
        asset.youtubeHeight=height;
        asset.youtubeAudio='original';
      }
      if(download||asset.names?.[owner]!==name)record({...asset,names:{...asset.names,[owner]:name}});
      return resolve(assetId,name);
    } finally {
      await rm(temporary,{force:true});
    }
  }
  async function remove(assetId) {
    const asset=assets.get(assetId);
    if(!asset)return;
    await rm(assetPath(asset),{force:true});
    assets.delete(asset.id);
    reschedule();
    writeFileSync(index+'.tmp',JSON.stringify({videos:[...assets.values()]}),{mode:0o600});
    renameSync(index+'.tmp',index);
  }
  async function usage(video){
    const root=video.path+'.hls';
    // Count only cache files for this library entry. Never follow symlinks.
    const files=await readdir(root,{recursive:true,withFileTypes:true}).catch(()=>[]);
    let bytes=0,cover=false;
    for(let i=0;i<files.length;i+=32){
      await Promise.all(files.slice(i,i+32).filter(e=>e.isFile()).map(async e=>{
        if(e.name==='preview.jpg')cover=true;
        const info=await stat(path.join(e.parentPath||e.path,e.name)).catch(()=>null);
        bytes+=info?.size||0;
      }));
    }
    return {bytes,cover};
  }
  return {list,select,restore,save,remove,usage,findYoutube,inspectYoutube,expired};
}
