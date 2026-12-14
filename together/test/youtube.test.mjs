import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir,mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server.mjs';
import {openVideoLibrary,youtubeLifetime} from '../video-library.mjs';
import {waitForStreams} from '../video-streams.mjs';
import {downloadYoutube,youtubeId} from '../youtube.mjs';
import {youtubeChoices,youtubeFormats} from '../youtube-formats.mjs';

const id='YE7VzlLtp-4',url='https://youtu.be/'+id;
const start={action:'start',url,version:null};
test('YouTube normalizes one video ID and discards playlists, tracking and timestamps',()=>{
  for(const link of [url+'?si=abc','https://youtube.com/watch?v='+id+'&list=x',
    'https://m.youtube.com/shorts/'+id,'https://music.youtube.com/watch?v='+id,
    'https://www.youtube-nocookie.com/embed/'+id+'?start=90'])assert.equal(youtubeId(link),id);
  for(const link of ['ftp://youtu.be/'+id,'https://youtube.com.evil.example/watch?v='+id,
    'https://youtube.com@localhost/'+id,'https://youtu.be:8000/'+id,'file:///etc/hosts','https://youtube.com/playlist?list=foo',
    url+'x',url+'/abc','https://youtu.be/abc;bad',null,{}])assert.throws(()=>youtubeId(link),{status:400});
});

async function until(condition){
  for(let i=0;i<120;i++){if(await condition())return;await delay(25);}
  assert.fail('Timed out waiting for downloader');
}
async function setup(t,youtubeDownload,youtubeProbe,youtubeSearch){
  const dir=await mkdtemp(path.join(os.tmpdir(),'together-youtube-api-'));
  process.env.DATA_DIR=dir;
  delete process.env.YOUTUBE_ALLOW_REMOTE;
  const server=await createApp({youtubeDownload,youtubeProbe,youtubeSearch});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    await waitForStreams();await rm(dir,{recursive:true,force:true});
  });
  const base='http://127.0.0.1:'+server.address().port;
  const host=await fetch(base+'/api/rooms',{method:'POST',body:'{}'}).then(r=>r.json());
  const prefix=base+'/api/rooms/'+host.room+'/';
  const guest=await fetch(prefix+'join',{method:'POST',body:'{}'}).then(r=>r.json());
  const call=(body,member=host,headers={},action='youtube')=>fetch(prefix+action,{
    method:'POST',headers:{Authorization:'Bearer '+member.token,...headers},body:JSON.stringify(body)});
  const files=()=>readdir(path.join(dir,'videos'));
  const library=()=>fetch(prefix+'library',{headers:{Authorization:'Bearer '+host.token}}).then(r=>r.json()).then(r=>r.videos);
  const logs=async()=>JSON.parse('['+(await readFile(path.join(dir,'logs',new Date().toISOString().slice(0,10)+'.jsonl'),'utf8')).trim().split('\n').join(',')+']');
  const room=async()=>JSON.parse(await readFile(path.join(dir,'rooms.json'),'utf8')).rooms[0];
  return {dir,host,guest,call,files,library,logs,room,prefix};
}

test('only local host can start or cancel, a duplicate or stale request never spawns a second job',async t=>{
  let calls=0;
  const {call,guest,host,files,library,logs}=await setup(t,async function*({signal}){
    calls++;yield Buffer.from('partial');await delay(10000,null,{signal});
  });
  assert.equal((await call(start,guest)).status,403);
  assert.equal((await call(start,host,{'X-Forwarded-For':'tuna','X-Library-Key':'a'.repeat(48)})).status,403);
  assert.equal((await call({...start,version:'stale'})).status,409);
  assert.equal((await call({...start,url:'https://example.com'})).status,400);
  assert.equal(calls,0);
  const res=await call(start);
  assert.equal(res.status,202);
  const {job}=await res.json();
  await until(async()=>(await files()).some(f=>f.endsWith('.part')));
  assert.equal((await call(start)).status,409);
  assert.equal((await call({action:'cancel',job:'expired'})).status,409);
  assert.equal((await call({action:'cancel',job},guest)).status,403);
  assert.equal((await call({action:'cancel',job})).status,200);
  await until(async()=>(await logs()).some(e=>e.event==='youtube_cancelled'));
  assert.deepEqual(await files(),[]);assert.deepEqual(await library(),[]);assert.equal(calls,1);
});

test('a truncated download is discarded and extractor details stay private',async t=>{
  const {call,files,logs,library}=await setup(t,async function*(){
    yield Buffer.from('truncated');throw new Error('private signed URL');
  });
  assert.equal((await call(start)).status,202);
  await until(async()=>(await logs()).some(e=>e.event==='youtube_failed'));
  assert.deepEqual(await files(),[]);assert.deepEqual(await library(),[]);
  assert(!JSON.stringify(await logs()).includes('private signed URL'));
});

test('changing videos cancels the download without replacing the newer selection',async t=>{
  const {call,host,files,logs,library}=await setup(t,async function*({signal}){
    yield Buffer.from('partial');await delay(10000,null,{signal});
  });
  assert.equal((await call(start)).status,202);
  await until(async()=>(await files()).length===1);
  assert.equal((await call({data:'video'},host,{'X-File-Name':'other.mp4'},'upload')).status,200);
  await until(async()=>(await logs()).some(e=>e.event==='youtube_cancelled'));
  assert.deepEqual((await library()).map(v=>v.name),['other.mp4']);
  assert.equal((await files()).filter(f=>f.includes('.part')).length,0);
});

test('the saved ID survives a library reload, respects viewer scope and is removed with the file',async t=>{
  let calls=0;
  const {dir,call,logs,library}=await setup(t,async function*({update}){
    calls++;update({stage:'download',title:'Test clip'});yield Buffer.from('complete');
  });
  assert.equal((await call(start)).status,202);
  await until(async()=>(await logs()).some(e=>e.event==='youtube_saved'));
  const [item]=await library();
  assert.equal(item.name,'Test clip.mp4');
  const version=(await logs()).findLast(e=>e.event==='room_state').version;
  assert.deepEqual(await (await call({...start,url:'https://youtube.com/shorts/'+id,version})).json(),{cached:true});
  assert.equal(calls,1);
  await waitForStreams();
  const reopened=await openVideoLibrary(dir);
  assert(!reopened.findYoutube(id,{key:'unrelated'}));
  const viewer={local:true,key:'local'};
  assert.equal(reopened.findYoutube(id,viewer).assetId,item.id);
  await reopened.remove(item.id);
  assert.equal(reopened.findYoutube(id,viewer),null);
});


test('retry only before the first byte, validate completion and enforce byte limit',{skip:process.platform==='win32'},async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'together-youtube-fake-'));
  const oldPath=process.env.PATH,oldRuntime=process.env.YOUTUBE_RUNTIME;
  t.after(async()=>{
    process.env.PATH=oldPath;
    if(oldRuntime===undefined)delete process.env.YOUTUBE_RUNTIME;
    else process.env.YOUTUBE_RUNTIME=oldRuntime;
    await rm(dir,{recursive:true,force:true});
  });
  process.env.PATH=dir+':'+oldPath;
  delete process.env.YOUTUBE_RUNTIME;
  const first=probe(id),retry=probe(id);
  first.webpage_url=retry.webpage_url=url;
  first.formats[0].format_id='140-0';
  retry.formats[0].format_id='140-2';
  for(const entry of [first,retry])Object.assign(entry.formats[0],{language:'ru',language_preference:10});
  retry.formats.push({...retry.formats[0],format_id:'140-0',language:'en',language_preference:5,abr:256});
  await writeFile(path.join(dir,'docker'),[
    '#!/bin/sh',
    'if [ "$1" = image ] || [ "$1" = rm ]; then exit 0; fi',
    'case "$*" in *" -J "*)',
    '  if [ -f "$0.tried" ]; then echo \' '+JSON.stringify(retry)+'\'; else echo \' '+JSON.stringify(first)+'\'; fi; exit 0;; esac',
    'input=$(cat)',
    'case "$input" in *webpage_url*) exit 2;; esac',
    'case "$*" in *" -f 137+140-0 "*) touch "$0.tried"; echo "timeout" >&2; exit 1;;',
    '  *" -f 137+140-2 "*) ;; *) exit 2;; esac',
    'case "$input" in *abcdefghijk*) printf partial; exit 1;; esac',
    'echo \'META["Test",10,360]\' >&2',
    'printf movie',
    'echo out_time_us=10000000 >&2; echo progress=end >&2'
  ].join('\n'),{mode:0o700});
  let stages=[];
  async function read(id,maxBytes,info){
    let result='';
    for await(const chunk of downloadYoutube({id,maxBytes,info,update:v=>{if(v.stage)stages.push(v.stage);},signal:AbortSignal.timeout(5000)}))result+=chunk;
    return result;
  }
  assert.equal(await read(id,5),'movie');
  assert.deepEqual(stages,['resolve','retry','download','save']);
  stages=[];
  await assert.rejects(read('abcdefghijk',50,{...retry,id:'abcdefghijk'}),/целиком/);
  assert.deepEqual(stages,['resolve']);
  await assert.rejects(read(id,4),/лимит/);
});


function probe(id){
  const stream=(format_id,width,height,vcodec,acodec='none')=>({format_id,width,height,vcodec,acodec,protocol:'https',url:'https://private.invalid/token'});
  return {id,title:'Title',formats:[
    stream('140',null,null,'none','mp4a.40.2'),stream('136',1280,720,'avc1'),
    stream('399',1920,1080,'av01'),stream('137',1920,1080,'avc1'),
    stream('315',2160,3840,'vp9'),{...stream('271',2560,1440,'vp9'),has_drm:true}
  ]};
}

test('YouTube prefers the marked original over default, bitrate, DRC and dubbed combined formats',()=>{
  const info=probe(id);
  const [sound,video]=info.formats;
  const en={...sound,format_id:'140-0',language:'en-US',language_preference:5,format_note:'English (US) (default)',abr:225};
  const ru={...sound,format_id:'140-2',language:'ru',language_preference:10,format_note:'Russian original',abr:129};
  info.language='en-US';
  info.formats=[en,{...ru,format_id:'140-drc',format_note:'Russian original, DRC',abr:130},ru,
    {...video,acodec:'mp4a',format_id:'mux',language:'en-US',language_preference:5,fps:60},...info.formats.slice(1)];
  for(const item of youtubeFormats(info).values()){
    assert.equal(item.language,'ru');
    assert(item.format.endsWith('+140-2'));
  }
  assert.equal(youtubeFormats(info).get(720).format,'136+140-2');
  info.formats.reverse();
  assert.equal(youtubeFormats(info).get(1080).format,'137+140-2');
});

test('original sound is independent of locale and can be Opus or part of the video',()=>{
  const [sound,video]=probe(id).formats;
  const dub={...sound,language:'ru',language_preference:5};
  const orig={...sound,format_id:'251',language:'ja',format_note:'Japanese (original)',acodec:'opus'};
  const item=youtubeFormats({formats:[dub,video,orig]}).get(720);
  assert.equal(item.format,'136+251');
  assert.equal(item.encodeAudio,true);
  const combined={...video,format_id:'18',acodec:'mp4a',language:'en',language_preference:10};
  assert.equal(youtubeFormats({formats:[combined,dub]}).get(720).format,'18');
  assert.equal(youtubeFormats({formats:[sound,video]}).get(720).format,'136+140');
});

test('never substitutes a dub for ambiguous, missing or unsupported original audio',()=>{
  const [sound,video]=probe(id).formats;
  const en={...sound,language:'en',language_preference:5};
  const ru={...sound,format_id:'140-1',language:'ru'};
  for(const tracks of [[en,ru],[{...en,format_note:'English (auto-dubbed)'}],
    [en,{...ru,language_preference:10,has_drm:true}],[{...ru,language:'ru-desc',language_preference:-10}]]){
    assert.throws(()=>youtubeChoices(id,{id,formats:[video,...tracks]}),/оригинальн/);
  }
  assert.equal(youtubeFormats({original_language:'ru',formats:[video,en,ru]}).get(720).format,'136+140-1');
});

test('host-only choices, exact resolution reuse and max, save-only does not select a movie',async t=>{
  const requests=[];
  let probes=0;
  const {room,call,library,guest}=await setup(t,async function*({choice,update}){
    requests.push(choice.format);update({stage:'download',height:choice.height,title:'Movie'});yield Buffer.from(choice.format);
  },id=>{probes++;return probe(id);});
  const choices={action:'formats',url};
  assert.equal((await call(choices,guest)).status,403);
  assert.deepEqual(await (await call(choices)).json(),{title:'Title',heights:[2160,1080,720],maximum:2160,saved:[],transcode:[2160]});
  const save={...start,target:'library'};
  for(const quality of [1440,'2160;bad',-1,4321,{}])assert.equal((await call({...save,quality})).status,400);
  for(const [index,quality] of [720,1080,'max'].entries()){
    assert.equal((await call({...save,quality})).status,202);
    await until(async()=>(await library()).length===index+1);
    assert.equal((await room()).video,null);
  }
  assert.deepEqual(requests,['136+140','137+140','315+140']);
  assert.equal(probes,1);
  assert.deepEqual((await (await call(choices)).json()).saved,[2160,1080,720]);
  assert.deepEqual(await (await call({...save,quality:720})).json(),{cached:true});
  assert.deepEqual(await (await call({...start,quality:'max',target:'queue'})).json(),{cached:true});
  assert.equal(requests.length,3);
  assert.match((await room()).queue[0].name,/2160p/);
  assert.equal((await room()).video,null);
});

test('multiple background additions preserve queue order even when the current movie changes',async t=>{
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const downloads=[];
  const {room,call,host,library}=await setup(t,async function*({id,update}){
    downloads.push(id);update({stage:'download',height:720,title:id});
    if(downloads.length===1)await gate;
    yield Buffer.from(id);
  },probe);
  const enqueue={...start,target:'queue',quality:720};
  try{
    assert.equal((await call(enqueue)).status,202);
    assert.equal((await call({...enqueue,url:'https://youtu.be/abcdefghijk'})).status,202);
    assert.equal((await call({original:1},host,{'X-File-Name':'manual.mp4'},'upload')).status,200);
    assert.equal(downloads.length,1);
  }finally{release();}
  await until(async()=>(await room()).queue?.length===2);
  assert.equal((await library()).length,3);
  assert.deepEqual(downloads,[id,'abcdefghijk']);
  assert.deepEqual((await room()).queue.map(v=>v.name.split(' ')[0]),downloads);
  assert.equal((await room()).video.name,'manual.mp4');
});

test('72-hour expiry removes active and queued YouTube copies and HLS, never a matching manual file',async t=>{
  const {call,host,room,library,dir,prefix}=await setup(t,async function*({update}){
    update({stage:'download',title:'Temporary clip',height:720});yield Buffer.from(JSON.stringify({original:1}));
  },probe);
  const upload=()=>call({original:1},host,{'X-File-Name':'manual.mp4'},'upload');
  await upload();
  const manual=(await library())[0];
  assert.equal((await call({...start,target:'library',quality:720})).status,202);
  await until(async()=>(await library()).length===2);
  const temp=(await library()).find(item=>item.expiresAt);
  assert.notEqual(temp.id,manual.id);
  assert.equal(temp.expiresAt-temp.addedAt,72*60*60*1000);
  assert.equal((await call({action:'add',id:temp.id},host,{},'queue')).status,200);
  assert.equal((await call({id:temp.id},host,{},'select')).status,200);
  await waitForStreams();
  const version=(await room()).video.version;
  const headers={Authorization:'Bearer '+host.token};
  const response=await fetch(prefix+'video?v='+version,{method:'HEAD',headers});
  assert.equal(response.status,200);
  assert.match(response.headers.get('cache-control'),/no-store/);
  const file=path.join(dir,'videos',temp.id+'.video');
  await mkdir(file+'.hls',{recursive:true});
  await writeFile(path.join(file+'.hls','test'),'copy');
  const now=Date.now;
  try{
    Date.now=()=>temp.addedAt+youtubeLifetime-1;
    assert.equal((await library()).length,2);
    Date.now=()=>temp.addedAt+youtubeLifetime;
    assert.deepEqual((await library()).map(v=>v.id),[manual.id]);
    await until(async()=>!(await readdir(path.join(dir,'videos'))).some(f=>f.startsWith(temp.id)));
    assert.equal((await room()).video,null);
    assert.equal((await room()).queue.length,0);
    assert.equal((await readFile(path.join(dir,'videos',manual.id+'.video'),'utf8')),JSON.stringify({original:1}));
  }finally{Date.now=now;}
});

test('old copies with unknown audio remain selectable but are not reused for new downloads',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'together-old-audio-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const item={id:'old',file:'old.video',names:{local:'old.mp4'},type:'video/mp4',youtubeId:id,youtubeHeight:720,addedAt:Date.now()};
  await mkdir(path.join(dir,'videos'));
  await writeFile(path.join(dir,'videos',item.file),'dub');
  await writeFile(path.join(dir,'library.json'),JSON.stringify({videos:[item]}));
  const library=await openVideoLibrary(dir),viewer={key:'local',local:true};
  assert.equal(library.select(item.id,viewer).name,'old.mp4');
  assert.equal(library.findYoutube(id,viewer,720),null);
  assert.deepEqual(await library.inspectYoutube(id,viewer),[]);
});

test('a download with known audio but without a stored resolution is inspected once and expires on startup',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'together-legacy-youtube-'));
  process.env.DATA_DIR=dir;
  const directory=path.join(dir,'videos');
  await mkdir(directory);
  const item={id:'abc',file:'abc.video',names:{local:'video.mp4'},type:'video/mp4',youtubeId:id,youtubeAudio:'original',addedAt:Date.now()};
  const index=path.join(dir,'library.json');
  await writeFile(index,JSON.stringify({videos:[item]}));
  const {execFileSync}=await import('node:child_process');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=blue:size=1280x720','-frames:v','1','-f','mp4',path.join(directory,item.file)]);
  const library=await openVideoLibrary(dir);
  const viewer={key:'local',local:true};
  assert.equal((await library.inspectYoutube(id,viewer))[0].youtubeHeight,720);
  assert.equal((await openVideoLibrary(dir)).findYoutube(id,viewer,720).assetId,item.id);
  await writeFile(index,JSON.stringify({videos:[{...item,addedAt:Date.now()-youtubeLifetime}]}));
  const server=await createApp();
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
  assert.deepEqual(await readdir(directory),[]);
  assert.deepEqual(JSON.parse(await readFile(index)).videos,[]);
});

test('different YouTube IDs or qualities cannot overwrite each other even for identical bytes',async t=>{
  const {call,library}=await setup(t,async function*({update,choice}){
    update({stage:'download',title:'Copy',height:choice.height});
    yield Buffer.from('same bytes');
  },probe);
  const save={...start,target:'library',quality:720};
  const requests=[save,{...save,quality:1080},{...save,url:'https://youtu.be/abcdefghijk'}];
  for(const [i,request] of requests.entries()){
    assert.equal((await call(request)).status,202);
    await until(async()=>(await library()).length===i+1);
  }
  for(const request of requests)assert.deepEqual(await (await call(request)).json(),{cached:true});
  assert.equal((await library()).length,3);
});

test('only the current host and current job can turn a library download into playback',async t=>{
  let calls=0;
  const {call,guest,logs}=await setup(t,async function*({signal}){
    calls++;
    yield Buffer.from('in progress');
    await delay(10000,null,{signal});
  });
  const {job}=await (await call({...start,target:'library'})).json();
  const watch={job,action:'watch',version:null};
  assert.equal((await call(watch,guest)).status,403);
  assert.equal((await call({...watch,version:'old'})).status,409);
  assert.equal((await call({...watch,job:'old'})).status,409);
  assert.equal((await call(watch)).status,200);
  assert.equal((await call(watch)).status,409);
  assert.equal((await call({action:'cancel',job})).status,200);
  await until(async()=>(await logs()).some(e=>e.event==='youtube_cancelled'));
  assert.equal(calls,1);
});

test('search returns three distinct public recordings only to the local leader',async t=>{
  let searches=0;
  const {call,host,guest,logs}=await setup(t,undefined,undefined,async query=>{
    searches++;assert.equal(query,'запрос хоста');
    const first={id,title:'One',duration:92.1,channel:'Демо',url:'private-media'};
    return [null,{...first,id:'not a video'}, {...first,is_live:true},{...first,availability:'private'},first,first,
      {...first,id:'abcdefghijk'}, {...first,id:'12345678901'}, {...first,id:'abc12345678'}];
  });
  const body={action:'search',query:' запрос хоста '};
  assert.equal((await call(body,guest)).status,403);
  assert.equal((await call(body,host,{'X-Forwarded-For':'tuna'})).status,403);
  for(const query of [[],null,'   ','x'.repeat(161)])assert.equal((await call({...body,query})).status,400);
  const {results}=await (await call(body)).json();
  assert.equal(searches,1);
  assert.deepEqual(results.map(x=>x.id),[id,'abcdefghijk','12345678901']);
  assert.deepEqual(results[0],{id,title:'One',channel:'Демо',duration:92});
  assert(!JSON.stringify(await logs()).includes('запрос хоста'));
});

test('YouTube search adds three at a time, skips repeats across windows and expires old cursors',async t=>{
  const entries=Array.from({length:22},(_,i)=>({id:String(i).padStart(11,'0'),title:'Film '+i}));
  const offsets=[];
  const {call}=await setup(t,undefined,undefined,async(query,signal,offset)=>{
    offsets.push(offset);
    return offset?[entries[17],...entries.slice(18)]:entries.slice(0,18);
  });
  const body={action:'search',query:'Film'};
  const page=async cursor=>(await call({...body,cursor})).json();
  const ids=[];
  let cursor,first;
  for(let i=0;i<8;i++){
    const data=await page(cursor);
    assert.equal(data.results.length,i===7?1:3);
    ids.push(...data.results.map(v=>v.id));
    cursor=data.cursor;
    if(!i)first=cursor;
  }
  assert.equal(cursor,null);
  assert.deepEqual(ids,entries.map(e=>e.id));
  assert.equal((await page(first)).results[0].id,entries[3].id);
  assert.deepEqual(offsets,[0,18]);
  assert.equal((await call({...body,query:'New',cursor:first})).status,409);
  await page();
  assert.equal((await call({...body,cursor:first})).status,409);
});
