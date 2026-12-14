// Optional integration test. Requires Playwright, Chrome, FFmpeg and FFprobe.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createApp} from '../server.mjs';
import {waitForStreams} from '../video-streams.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
const dir=await mkdtemp(path.join(os.tmpdir(),'together-browser-'));
process.env.DATA_DIR=dir;
delete process.env.ICE_SERVERS;
const clip=path.join(dir,'demo.mp4'),second=path.join(dir,'next.mp4');
const clients=[],errors=[];
let server;
try{
  for(const file of [clip,second]){
    execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i',file===clip?'testsrc2=size=854x480:rate=20':'color=blue:size=640x360:rate=15',
      '-f','lavfi','-i','sine=frequency=340','-f','lavfi','-i','sine=frequency=600','-map','0','-map','1','-map','2',
      '-t',file===clip?'42':'10','-g','60','-c:v','libx264','-preset','ultrafast','-c:a','aac','-threads','2',file]);
  }
  server=await createApp();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  const launch=async name=>{
    const browser=await chromium.launch({channel:'chrome',headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required','--disable-background-timer-throttling']});
    const page=await browser.newPage({viewport:{width:1366,height:900}});
    clients.push({browser,page});
    page.setDefaultTimeout(15000);
    page.on('pageerror',error=>{errors.push(error.message);console.error(name,error.stack?.split('\n').slice(0,3).join(' ').replace(/\?token=\S+/g,''));});
    await page.route('**/api/config',route=>route.fulfill({json:{iceServers:[],localSourceOwner:name==='Матвей',maxMembers:8,maxBytes:1024**3}}));
    await page.addInitScript(()=>{
      if(!navigator.mediaDevices)return;
      navigator.mediaDevices.getDisplayMedia=async()=>navigator.mediaDevices.getUserMedia({video:true,audio:false});
    });
    return page;
  };
  const host=await launch('Матвей'),guest=await launch('Друг');
  async function enter(page,url,name){
    await page.goto(url);
    await page.fill('#name',name);await page.click('#join-button');
    await page.waitForFunction(()=>connected);
  }
  await enter(host,base,'Матвей');await enter(guest,host.url(),'Друг');
  await guest.waitForFunction(()=>[...peers.values()].some(p=>p.channel?.readyState==='open'&&p.canShare));
  console.log('connected over WebRTC');
  await host.click('#camera');await guest.click('#camera');
  await host.click('#mic');
  // Simulate higher latency for the guest without changing the computer's network.
  await guest.route('**/watch',async route=>{
    await new Promise(resolve=>setTimeout(resolve,110));
    await route.continue().catch(()=>{});
  });
  await host.setInputFiles('#file',clip);
  await guest.waitForFunction(()=>version&&streamPlayer&&bufferedAhead(movie)>6&&delivery.direct>0);
  await host.waitForFunction(()=>bufferedAhead(movie)>6);
  await guest.keyboard.press('KeyC');
  await guest.waitForFunction(()=>document.querySelectorAll('.float-tile video:not([hidden])').length===2);
  // A parked pointer over a pressed button must not leave the toolbar over the film.
  await guest.hover('#show-cameras');
  await guest.waitForFunction(()=>getComputedStyle(document.querySelector('.stage-tools')).opacity==='0',null,{timeout:5000});
  assert.equal(await guest.locator('.stage-tools').evaluate(el=>getComputedStyle(el).pointerEvents),'none');
  assert(await guest.isVisible('#floating-cameras'));
  await guest.mouse.move(350,380);
  await guest.waitForFunction(()=>getComputedStyle(document.querySelector('.stage-tools')).opacity==='1');
  console.log('Idle toolbar fades completely, cameras stay visible and mouse movement restores controls OK');
  await guest.click('.float-tile');
  await guest.waitForSelector('.float-tile[aria-pressed=true]');
  const grip=guest.locator('#float-grip');
  const handle=await grip.boundingBox();
  await guest.mouse.move(handle.x+8,handle.y+8);
  await guest.mouse.down();
  await guest.mouse.move(handle.x-100,handle.y+50,{steps:8});
  await guest.mouse.up();
  assert((await grip.boundingBox()).x<handle.x-50);
  if(process.env.SHOTS)await guest.screenshot({path:path.join(process.env.SHOTS,'film.png')});
  await guest.click('#fullscreen');
  await guest.waitForFunction(()=>fullscreen()&&document.getElementById('player').contains(document.getElementById('floating-cameras')));
  await guest.click('#fullscreen');
  await guest.waitForFunction(()=>!fullscreen());
  // An out-of-order waiting event must not hold a room with decoded frames.
  await guest.waitForFunction(()=>movie.readyState>=3&&bufferedAhead(movie)>5);
  await guest.evaluate(()=>movie.dispatchEvent(new Event('waiting')));
  // The permission prompt must remain reachable while the cinema is hidden.
  await guest.click('#call-mode');
  await guest.evaluate(()=>{
    movie.play=()=>Promise.reject(new DOMException('Autoplay disabled','NotAllowedError'));
  });
  await host.click('#play');
  await guest.waitForFunction(()=>callView&&autoplayBlocked&&room.playback.phase==='playing');
  const unblockedSequence=await host.evaluate(()=>room.playback.sequence);
  await host.waitForFunction(()=>movie.currentTime>2.2&&!movie.paused);
  assert.equal(await host.evaluate(()=>room.playback.sequence),unblockedSequence);
  await guest.waitForSelector('#enable-play');
  await guest.evaluate(()=>{delete movie.play;});
  await guest.click('#enable-play');
  // play() can temporarily unpause the element while the permission click is still pending.
  await guest.waitForFunction(()=>!unlocking&&!movie.seeking&&room.playback.phase==='playing'&&movie.currentTime>1&&!movie.paused&&Math.abs(movie.currentTime-targetPosition())<.2);
  assert(await guest.evaluate(()=>callView&&!autoplayBlocked));
  await guest.click('#movie-mode');
  assert.equal(await host.evaluate(()=>room.playback.sequence),unblockedSequence);
  console.log('autoplay recovery inside the call OK');
  // A transient clock offset must not flush the guest's buffered HLS frames.
  await guest.evaluate(()=>{
    window.driftSeeks=0;
    window.countSeek=()=>window.driftSeeks++;
    movie.addEventListener('seeking',window.countSeek);
    clockOffset+=420;
    syncPlayback();
  });
  await guest.waitForFunction(()=>movie.playbackRate>1);
  await guest.waitForFunction(()=>movie.playbackRate===1&&!movie.paused&&Math.abs(movie.currentTime-targetPosition())<.1);
  assert.equal(await guest.evaluate(()=>{
    movie.removeEventListener('seeking',window.countSeek);
    clockOffset-=420;
    return window.driftSeeks;
  }),0);
  console.log('guest clock corrected without seeking OK');
  // Space must control the room even if clicking fullscreen left a button focused.
  await guest.click('#fullscreen');
  await guest.waitForFunction(()=>fullscreen());
  await guest.keyboard.down('Space');
  await guest.keyboard.down('Space'); // auto-repeat must not start playback again
  await guest.keyboard.up('Space');
  await guest.waitForFunction(()=>!fullscreen()||room.playback.phase==='paused');
  assert(await guest.evaluate(()=>fullscreen()),'Space after click must keep fullscreen');
  await host.waitForFunction(()=>movie.paused&&room.playback.phase==='paused');
  const sequence=await guest.evaluate(()=>room.playback.sequence);
  await guest.keyboard.press('ArrowRight');
  await guest.keyboard.press('ArrowDown');
  assert.equal(await guest.evaluate(()=>movie.volume),.95);
  await guest.keyboard.press('ArrowUp');
  assert.equal(await guest.evaluate(()=>movie.volume),1);
  await guest.keyboard.press('KeyF');
  await guest.waitForFunction(()=>!fullscreen());
  await guest.focus('#chat-input');
  await guest.keyboard.type('f k m c');
  assert.equal(await guest.inputValue('#chat-input'),'f k m c');
  await guest.fill('#chat-input','');
  assert(await guest.evaluate(()=>!fullscreen()&&!media.getAudioTracks().some(t=>t.enabled)));
  assert.equal(await guest.evaluate(()=>room.playback.sequence),sequence);
  await guest.focus('#volume');
  await guest.keyboard.press('KeyF');
  await guest.waitForFunction(()=>fullscreen());
  await guest.keyboard.press('KeyK');
  await guest.waitForFunction(()=>room.playback.phase==='playing'&&!movie.paused);
  await guest.keyboard.press('KeyF');
  await guest.waitForFunction(()=>!fullscreen());
  console.log('Fullscreen click, guest pause, repeat, volume, chat and keyboard resume OK');
  await host.selectOption('#rate','1.25');
  await guest.waitForFunction(()=>movie.playbackRate===1.25&&!movie.paused);
  await host.evaluate(()=>seekTo(23));
  await guest.waitForFunction(()=>movie.currentTime>22&&!movie.paused);
  await host.focus('#seek');
  await host.keyboard.press('ArrowLeft');
  await guest.waitForFunction(()=>movie.currentTime>12&&movie.currentTime<19&&!movie.paused);
  console.log('play, speed, seek and cameras OK');
  await host.click('#play');await guest.waitForFunction(()=>movie.paused&&room.playback.phase==='paused');
  await host.waitForFunction(()=>room.playback.phase==='paused'&&!pendingSeek);
  const paused=await guest.evaluate(()=>room.playback);
  await host.keyboard.press('ArrowRight');
  await guest.waitForFunction(seq=>room.playback.sequence>seq,paused.sequence);
  assert.equal(await guest.evaluate(()=>room.playback.position),paused.position+10);
  await host.keyboard.press('ArrowLeft');
  await guest.waitForFunction(seq=>room.playback.sequence>seq,paused.sequence+1);
  assert.ok(Math.abs(await guest.evaluate(()=>room.playback.position)-paused.position)<.001);
  await guest.selectOption('#quality','360');
  await guest.waitForFunction(()=>actualQuality()==='360'&&bufferedAhead(movie)>3&&movie.currentTime>10);
  await guest.selectOption('#soundtrack','1');
  await guest.waitForFunction(()=>actualQuality()==='360-a1'&&bufferedAhead(movie)>3&&movie.currentTime>10);
  await guest.setInputFiles('#caption-file',{name:'clip.srt',mimeType:'text/plain',buffer:Buffer.from('1\n00:00:01,000 --> 00:00:30,000\nПроверка\n')});
  await guest.waitForFunction(()=>movie.textTracks[0]?.cues?.length===1);
  await guest.click('#downloads summary');
  await guest.check('#preload');
  await guest.waitForFunction(()=>document.getElementById('preload-state').textContent.includes('100%'));
  await guest.uncheck('#preload');
  await guest.uncheck('#direct-transfer');
  await guest.click('#downloads summary');
  const cacheCount=await guest.evaluate(()=>delivery.disk);
  await guest.selectOption('#soundtrack','0');
  await guest.waitForFunction(before=>delivery.disk>before&&movie.currentTime>10,cacheCount);
  await guest.hover('#movie');
  await guest.click('#stage-chat');await guest.fill('#chat-input','Привет');await guest.press('#chat-input','Enter');
  await host.getByText('Привет',{exact:true}).waitFor();
  await guest.click('#close-chat');
  // The guest misses the announcement while its event stream is disconnected.
  await guest.context().setOffline(true);
  await guest.evaluate(()=>window.dispatchEvent(new Event('offline')));
  await host.waitForFunction(()=>room.members.some(m=>!m.online));
  await host.click('#share-screen');
  await host.waitForSelector('.screen-tile');
  await guest.context().setOffline(false);
  await guest.waitForFunction(()=>connected);
  await guest.waitForSelector('.screen-tile');
  console.log('screen share started during guest outage OK');
  await guest.click('#watch-stream');
  await guest.waitForSelector('.screen-tile.is-main #show-cameras');
  await guest.click('.screen-expand');
  await guest.click('#show-cameras');
  await guest.waitForSelector('.screen-tile .float-tile');
  await guest.waitForFunction(()=>getComputedStyle(document.getElementById('floating-cameras')).opacity==='1'&&
    document.querySelectorAll('.screen-tile .float-tile video:not([hidden])').length===2);
  if(process.env.SHOTS)await guest.screenshot({path:path.join(process.env.SHOTS,'cast.png'),animations:'disabled'});
  await guest.click('#floating-cameras',{button:'right',position:{x:4,y:5}});
  assert(await guest.isHidden('#floating-cameras'));
  await guest.click('.screen-collapse');
  await host.click('#share-screen');await host.click('#movie-mode');
  const responder=await host.evaluate(()=>[...peers.values()][0].initiator)?guest:host;
  for(const page of [host,guest]){
    await page.evaluate(()=>{
      const peer=[...peers.values()][0];
      window.previousCall=peer.pc;
      peer.createdAt=Date.now()-30000;
    });
  }
  // Only the answerer detects a lost call. Fast-forward its repair deadline.
  await responder.evaluate(()=>{
    const peer=[...peers.values()][0];
    peer.pc.close();peer.lostAt=Date.now()-21000;repairCalls();
  });
  for(const page of [host,guest])await page.waitForFunction(()=>[...peers.values()].some(p=>
    p.pc!==window.previousCall&&p.pc.connectionState==='connected'&&p.stream.getVideoTracks().some(t=>!t.muted)));
  console.log('one-way call recovery OK');
  await guest.setViewportSize({width:390,height:844});
  await guest.click('#movie-mode');
  await guest.click('#show-cameras');
  assert(await guest.evaluate(()=>{
    const rect=document.getElementById('floating-cameras').getBoundingClientRect(),screen=document.getElementById('screen').getBoundingClientRect();
    return rect.left>=screen.left-1&&rect.top>=screen.top-1&&rect.right<=screen.right+1&&rect.bottom<=screen.bottom+1;
  }));
  assert(await guest.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  if(process.env.SHOTS)await guest.screenshot({path:path.join(process.env.SHOTS,'mobile.png'),animations:'disabled'});
  console.log('cache, chat, screen, mobile OK');
  await host.click('#play');await guest.waitForFunction(()=>!movie.paused);
  const before=await guest.evaluate(()=>session.id);
  await guest.context().setOffline(true);
  await guest.evaluate(()=>window.dispatchEvent(new Event('offline')));
  await host.waitForFunction(()=>room.playback.phase==='buffering');
  await guest.waitForFunction(()=>reconnectAttempt>=2);
  if(process.env.SHOTS)await host.screenshot({path:path.join(process.env.SHOTS,'waiting.png'),animations:'disabled'});
  await host.waitForFunction(()=>room.members.length===1&&!movie.paused,null,{timeout:30000});
  assert(await guest.evaluate(()=>reconnectAttempt>=5));
  console.log('20s disconnected guest grace and automatic resume OK');
  await guest.context().setOffline(false);
  await guest.waitForFunction(()=>connected&&!movie.paused);
  assert.equal(await guest.evaluate(()=>session.id),before);
  let joinAttempts=0;
  await guest.route('**/join',route=>{
    const status=[503,401][joinAttempts++];
    return status?route.fulfill({status,body:'Temporary proxy failure'}):route.continue();
  });
  await guest.reload();
  await guest.waitForFunction(()=>connected&&[...peers.values()].some(p=>p.pc.connectionState==='connected'));
  await host.waitForFunction(()=>room.members.length===2&&room.members.every(m=>m.online));
  assert.equal(await guest.evaluate(()=>session.id),before);
  assert(joinAttempts>=3);
  console.log('offline recovery and tab reload OK');
  await guest.setViewportSize({width:1366,height:900});
  // Invalidate only the test identity, as happens when the grace period expires.
  await guest.click('#camera');
  await guest.waitForFunction(()=>media.getVideoTracks().some(t=>t.readyState==='live'));
  await guest.click('#share-screen');
  await host.waitForSelector('.screen-tile');
  const previousId=await guest.evaluate(()=>session.id);
  let checks=0;
  await guest.route('**/session?*',route=>++checks===1?route.fulfill({status:401}):route.continue());
  await guest.evaluate(()=>command('leave',{}));
  await guest.waitForFunction(old=>connected&&session.id!==old&&room.members.length===2&&
    [...peers.values()].some(p=>p.pc.connectionState==='connected'),previousId);
  await host.waitForFunction(()=>room.members.length===2&&room.members.every(m=>m.online));
  assert(checks>=2);
  assert(await guest.evaluate(()=>media.getVideoTracks().some(t=>t.readyState==='live')));
  await guest.waitForFunction(()=>screenCards.size===1&&screenCards.has(session.id));
  await host.waitForFunction(()=>screenCards.size===1&&[...screenCards.keys()][0]===room.members.find(m=>m.id!==session.id).id);
  await guest.click('#share-screen');await guest.click('#movie-mode');
  await host.waitForFunction(()=>!screenCards.size);
  console.log('proxy error, expired token, stream and call recovery OK');
  await host.setInputFiles('#file',second);
  for(const page of [host,guest]){
    await page.waitForFunction(()=>room.video?.name==='next.mp4'&&movie.readyState>=3);
    await page.selectOption('#quality','original');
    await page.waitForFunction(()=>actualQuality()==='original'&&bufferedAhead(movie)>5);
  }
  await host.click('#replace');
  const firstMovie=host.locator('.library-item').filter({hasText:'demo.mp4'});
  await firstMovie.getByText('＋ В очередь',{exact:true}).click();
  await host.waitForFunction(()=>room.queue.length===1&&room.queue[0].name==='demo.mp4');
  await host.locator('.library-item').filter({hasText:'next.mp4'}).getByText('＋ В очередь',{exact:true}).click();
  if(process.env.SHOTS)await host.screenshot({path:path.join(process.env.SHOTS,'library.png')});
  await host.click('#library-close');
  await host.waitForFunction(()=>room.queue.length===2);
  await host.evaluate(()=>seekTo(7));
  await host.waitForFunction(()=>room.playback.position===7&&bufferedAhead(movie)>1);
  let endedAttempts=0;
  await host.route('**/playback',route=>{
    if(route.request().postDataJSON().action==='ended'&&++endedAttempts===1){
      return route.fulfill({status:503,body:'Lost end notification'});
    }
    return route.continue();
  });
  await host.click('#play');
  await guest.waitForFunction(()=>room.video?.name==='demo.mp4'&&!movie.paused);
  await host.waitForFunction(()=>room.video?.name==='demo.mp4'&&!movie.paused&&movie.currentTime>1);
  assert(endedAttempts>=1);
  assert.deepEqual(await host.evaluate(()=>room.queue.map(item=>item.name)),['next.mp4']);
  console.log('lost end notification and single auto-advance OK');

  // Fail one whole segment, including all retries, only for this guest.
  await host.click('#play');
  await guest.waitForFunction(()=>room.playback.phase==='paused'&&movie.paused);
  await host.evaluate(()=>seekTo(0));
  await guest.waitForFunction(()=>room.playback.position===0&&movie.currentTime<.3&&!movie.seeking);
  await guest.click('#downloads summary');
  await guest.uncheck('#direct-transfer');
  await guest.uncheck('#disk-cache');
  await guest.click('#downloads summary');
  const missing=url=>url.pathname.endsWith('/480/part-000001.m4s');
  await guest.route(missing,route=>route.fulfill({status:404,body:'Missing segment'}));
  const failedFragment=guest.waitForResponse(r=>missing(new URL(r.url()))&&r.status()===404);
  await guest.selectOption('#quality','480');
  await failedFragment;
  await host.click('#play');
  await guest.waitForFunction(()=>actualQuality()!=='480'&&!movie.paused&&movie.currentTime>8,null,{timeout:30000});
  await host.waitForFunction(()=>room.video?.name==='demo.mp4'&&!movie.paused&&movie.currentTime>8);
  console.log('missing fragment fallback and synchronized playback OK');
  await guest.goto('about:blank');
  await host.waitForFunction(()=>room.members.length===1&&cards.size===1&&!peers.size,null,{timeout:5500});
  console.log('departed tab disappears without a stale card OK');
  assert.deepEqual(errors,[]);
} catch(error) {
  for(const {page} of clients){
    console.error(await page.evaluate(()=>({status:document.getElementById('connection').textContent,
      phase:room?.playback?.phase,currentStream,video:!!version,position:movie.currentTime,loading:sourceLoading,
      ready:movie.readyState,buffer:bufferedAhead(movie),msg:document.getElementById('buffer-message').textContent,
      toast:document.getElementById('toast').textContent,delivery:[delivery.http,delivery.direct,delivery.disk],
      levels:streamPlayer?.levels?.length,peers:[...peers.values()].map(p=>[p.pc.connectionState,p.channel?.readyState,p.canShare,p.relay,p.congested,p.slowSamples,p.metrics,p.retryAfter])})).catch(()=>null));
  }
  throw error;
} finally {
  for(const {browser} of clients)await browser.close();
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  await waitForStreams();
  await rm(dir,{recursive:true,force:true});
}
