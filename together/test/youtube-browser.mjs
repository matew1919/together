// Offline by default. YOUTUBE_TEST_URL enables an opt-in real Docker download.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import os from 'node:os';
import {guestPort} from '../tuna.mjs';
import {createApp} from '../server.mjs';
import {waitForStreams} from '../video-streams.mjs';
import {youtubeId} from '../youtube.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
const dir=await mkdtemp(path.join(os.tmpdir(),'together-youtube-'));
process.env.DATA_DIR=dir;
const real=process.env.YOUTUBE_TEST_URL;
const handoff=!real&&process.env.YOUTUBE_TEST_SEEK==='finish';
const seekTest=handoff||process.env.YOUTUBE_TEST_SEEK==='1';
const previewOnly=real&&process.env.YOUTUBE_TEST_PREVIEW==='1';
let release,attempts=0;
const gate=new Promise(resolve=>{release=resolve;});
const ranges=[];
async function* fixture({update,signal,startTime}){
  if(startTime)ranges.push(startTime);else attempts++;
  const bytes=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=16','-f','lavfi','-i','sine=frequency='+(300+attempts),'-t',handoff&&!startTime?'60':'30',
    '-c:v','libx264','-threads','2','-g','32','-c:a','aac','-movflags','+frag_keyframe+empty_moov+default_base_moof','-f','mp4','pipe:1'],{maxBuffer:5000000});
  if(startTime){
    if(startTime===1198)throw Error('test section error');
    yield bytes;
    if(startTime===2998)await delay(60000,null,{signal});
    return;
  }
  update({stage:'download',title:'Тест YouTube',height:180,duration:handoff?60:seekTest?3600:30});
  const cut=Math.floor(bytes.length*(handoff?.35:.7));
  yield bytes.subarray(0,cut);
  await delay(100);
  update({seconds:20,bytes:cut});
  if(seekTest&&!handoff)await delay(60000,null,{signal});
  else if(attempts===1)await gate;
  else if(attempts===2||attempts===4)await delay(60000,null,{signal});
  signal.throwIfAborted();
  yield bytes.subarray(cut);
  update({stage:'save'});
}
const probe=async id=>({id,title:'Ролик '+id,formats:[180,360,480,720,1080,1440,2160].map(h=>({
  height:h,width:Math.ceil(h*16/9),format_id:String(h),url:'https://example.org/video',protocol:'https',
  vcodec:h>1080?'vp9':'avc1',acodec:'mp4a'
}))});
const server=await createApp({youtubeDownload:real?undefined:fixture,youtubeProbe:real?undefined:probe,
  youtubeSearch:async query=>['YE7VzlLtp-4','abcdefghijk','1234567890a'].map(id=>({id,title:query+' · '+id,channel:'Канал',duration:123}))});
server.listen(0,'127.0.0.1');await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
const proxy=await guestPort(server);
const browser=await chromium.launch({channel:'chrome',args:['--mute-audio','--autoplay-policy=no-user-gesture-required','--disable-background-timer-throttling']});
const pages=[],errors=[];
async function join(url,name){
  const page=await browser.newPage();
  pages.push(page);
  page.setDefaultTimeout(real?100000:22000);
  page.on('pageerror',e=>errors.push(e.message));
  if(name==='Друг')await page.route('https://**',route=>{errors.push(new URL(route.request().url()).hostname);return route.abort();});
  await page.route('**/api/config',async r=>{
    const config=await (await r.fetch()).json();
    await r.fulfill({json:{...config,iceServers:[]}});
  });
  await page.goto(url);await page.fill('#name',name);await page.click('#join-button');
  await page.waitForFunction(()=>connected);
  return page;
}
const both=fn=>Promise.all(pages.map(fn));
try{
  const host=await join(base,'Хост'),guest=await join(host.url().replace(base,'http://127.0.0.1:'+proxy.port),'Друг');
  assert(await guest.isHidden('#youtube-open'));
  await guest.evaluate(()=>$('direct-transfer').checked=false);
  const url=real||'https://www.youtube.com/watch?v=YE7VzlLtp-4';
  await host.setViewportSize({width:360,height:740});
  await host.click('#youtube-open');
  assert(await host.evaluate(()=>$('youtube-form').scrollWidth<=$('youtube-form').clientWidth+1));
  if(!real){
    await host.route('https://i.ytimg.com/**',r=>r.abort());
    await host.fill('#youtube-url','Тестовый запрос');
    await host.press('#youtube-url','Enter');
    await host.waitForSelector('#youtube-results button');
    assert.equal(await host.locator('#youtube-results button').count(),3);
    await host.locator('#youtube-results button').nth(1).click();
    await host.waitForFunction(()=>lookup?.data&&lookup.url.endsWith('abcdefghijk'));
    assert(await host.evaluate(()=>$('youtube-form').scrollWidth<=$('youtube-form').clientWidth+1));
    assert.equal(attempts,0);
  }
  await host.fill('#youtube-url',url);
  assert(await host.isHidden('#youtube-results'));
  await host.waitForFunction(()=>!$('youtube-quality').disabled||$('youtube-hint').classList.contains('error'));
  console.log('formats',await host.locator('#youtube-quality option').allTextContents());
  if(!real){
    assert.equal(await host.inputValue('#youtube-quality'),'1080');
    await host.selectOption('#youtube-quality','180');
  }
  await host.press('#youtube-url','Enter');
  const started=Date.now();
  if(seekTest){
    await host.waitForFunction(()=>room.video?.youtubeDuration>50&&streamCatalog?.duration>50);
    const total=await host.evaluate(()=>room.video.youtubeDuration);
    const goal=total===3600?3000:total-28;
    const scrub=pos=>host.evaluate(t=>{
      $('seek').value=String(t);
      $('seek').dispatchEvent(new Event('input'));
      $('seek').dispatchEvent(new Event('change'));
    },pos);
    await host.waitForFunction(t=>Number($('seek').max)===t,total);
    await scrub(goal);
    await both(p=>p.waitForFunction(t=>room.video?.offset===t-2&&room.playback.phase==='playing'&&
      !movie.paused&&movie.currentTime>2.25&&Number($('seek').value)>=t,goal));
    const stamps=await both(p=>p.evaluate(()=>[movie.currentTime+room.video.offset,room.youtube?.seconds,$('time').textContent]));
    console.log('jump',goal,'in',Date.now()-started,'ms',stamps);
    assert(Math.abs(stamps[0][0]-stamps[1][0])<.8);
    assert(stamps.every(([pos,progress])=>pos>=goal&&pos<goal+6&&(progress||0)<goal));
    if(handoff){
      release();
      await both(p=>p.waitForFunction(t=>!room.youtube&&!room.video.offset&&!room.video.growing&&movie.currentTime>=t&&movie.currentTime<t+8&&
        room.playback.phase==='playing'&&!movie.paused,goal));
      const saved=await host.evaluate(async()=> (await (await fetch(endpoint('library'),{headers:{Authorization:'Bearer '+session.token}})).json()).videos);
      assert.equal(saved.length,1);
      console.log('handoff to full recording at the same position, one library entry OK');
    }
    await guest.click('#play');
    await both(p=>p.waitForFunction(()=>room.playback.phase==='paused'));
    await scrub(1);
    await both(p=>p.waitForFunction(()=>!room.video?.offset&&Math.abs(movie.currentTime-1)<.25&&movie.readyState>=2&&movie.paused));
    if(!real&&!handoff){
      assert.deepEqual(ranges,[2998]);
      await scrub(1200);
      await both(p=>p.waitForFunction(()=>$('toast').textContent.includes('Вернулись')&&!room.video?.offset&&room.playback.phase==='paused'));
      assert.deepEqual(ranges,[2998,1198]);
      await scrub(1000);
      await host.waitForFunction(()=>room.video?.offset===998);
      await scrub(goal);
      await both(p=>p.waitForFunction(()=>room.video?.offset===2998&&movie.readyState>=2));
      assert.equal(ranges.at(-1),2998);
    }
    if(!handoff){
      await host.click('#youtube-cancel');
      await both(p=>p.waitForFunction(()=>!room.youtube&&!room.video&&!version));
    }
    console.log('full timeline, synchronized jump, guest pause and rewind OK');
  }else{
    await both(p=>p.waitForFunction(()=>room.youtube?.error||room.video&&room.playback.phase==='playing'&&!movie.paused&&movie.currentTime>1));
    const times=await both(p=>p.evaluate(()=>movie.currentTime));
    console.log('start',Date.now()-started,times,'growing',await guest.evaluate(()=>room.video?.growing));
    assert.equal(await host.evaluate(()=>room.youtube?.error),undefined);
    assert(Math.abs(times[0]-times[1])<.8);
    if(!real||previewOnly)assert(await guest.evaluate(()=>room.video.growing&&room.youtube.bytes>0));
    const before=await host.evaluate(()=>version);
    await guest.click('#play');
    await both(p=>p.waitForFunction(()=>room.playback.phase==='paused'&&movie.paused));
    if(previewOnly){
      console.log('early playback paused',await host.evaluate(()=>[room.youtube.height,room.youtube.bytes,room.youtube.seconds,room.youtube.duration]));
      await host.click('#youtube-cancel');
      await both(p=>p.waitForFunction(()=>!room.youtube&&!room.video&&!version));
      console.log('early playback, guest pause and cancel OK');
    }else{
      release();
      await both(p=>p.waitForFunction(()=>room.youtube?.error||!room.youtube&&!room.video.growing,null,{timeout:real?720000:22000}));
      assert.equal(await host.evaluate(()=>room.youtube?.error),undefined);
      console.log('saved',Date.now()-started);
      assert.equal(await host.evaluate(()=>version),before);
      assert(await guest.evaluate(()=>room.playback.phase==='paused'&&movie.currentTime>0));
      assert.equal(await host.evaluate(async()=> (await (await fetch(endpoint('library'),{headers:{Authorization:'Bearer '+session.token}})).json()).videos.length),1);
      await host.click('#youtube-open');await host.fill('#youtube-url','https://youtu.be/'+youtubeId(url));
      if(!real)await host.selectOption('#youtube-quality','180');
      await host.click('#youtube-start');
      await host.waitForFunction(v=>v!==version&&!room.video.live,before,{timeout:4000});
      await guest.waitForFunction(()=>room.playback.phase==='playing'&&movie.currentTime>1&&!movie.paused);
      assert.equal(attempts,real?0:1);
      if(!real){
        const old=await guest.evaluate(()=>room.video.key);
        await host.click('#youtube-open');await host.fill('#youtube-url','https://youtu.be/abcdefghijk');
        await host.selectOption('#youtube-quality','180');
        await host.click('#youtube-enqueue');
        await guest.waitForFunction(()=>room.queue.length===1&&room.queue[0].pending&&room.youtube?.bytes>0);
        assert.equal(await guest.evaluate(()=>room.video.key),old);
        if(process.env.YOUTUBE_MANUAL_NEXT)await host.click('#next');
        else await host.evaluate(()=>seekTo(28));
        await both(p=>p.waitForFunction(()=>room.video.growing&&room.youtube?.bytes>0&&room.playback.phase==='playing'&&!movie.paused&&movie.currentTime>1));
        console.log('queued stream playing during download OK');
        await host.reload();
        await host.waitForFunction(()=>connected&&room.youtube?.bytes>0);
        await host.click('#youtube-cancel');
        await both(p=>p.waitForFunction(key=>!room.youtube&&room.video?.key===key&&room.playback.phase==='paused',old));
        assert.equal(attempts,2);
        console.log('cancel during playback after reconnect and restore previous film OK');
        const restored=await host.evaluate(()=>version);
        await host.click('#youtube-open');await host.fill('#youtube-url','https://youtu.be/1234567890a');
        await host.selectOption('#youtube-quality','180');
        await host.click('#youtube-save');
        await host.waitForFunction(()=>room.youtube?.target==='library');
        await both(p=>p.waitForFunction(()=>!room.youtube));
        assert.equal(attempts,3);
        for(const p of pages)assert(await p.evaluate(v=>version===v&&room.playback.phase==='paused',restored));
        await host.evaluate(()=>openLibrary());
        assert.equal(await host.locator('#library-list small').filter({hasText:'удалится'}).count(),2);
        assert.equal(await host.locator('#library-list small').filter({hasText:'оригинальная дорожка'}).count(),2);
        console.log('save without interrupting previous film and expiry labels OK');
        await host.click('#library-close');
        await host.click('#youtube-open');await host.fill('#youtube-url','https://youtu.be/9876543210a');
        await host.selectOption('#youtube-quality','180');
        await host.click('#youtube-save');
        await host.waitForFunction(()=>room.youtube?.bytes>0);
        assert(await guest.isHidden('#youtube-watch'));
        await host.click('#youtube-watch');
        await both(p=>p.waitForFunction(()=>room.video.growing&&room.youtube?.target==='play'&&!movie.paused&&movie.currentTime>1));
        assert.equal(attempts,4);
        await host.click('#youtube-cancel');
        await both(p=>p.waitForFunction(key=>!room.youtube&&room.video?.key===key,old));
        console.log('switched from save to playback without restarting download OK');
      }
      console.log('guest, pause, library and reuse OK');
    }
  }
  assert.deepEqual(errors,[]);
}catch(e){
  console.log(errors,await both(p=>p.evaluate(()=>[room?.playback,connected,currentStream,movie.readyState,movie.error?.message,room?.youtube,$('toast').textContent]).catch(()=>null)));
  throw e;
}finally{
  release();
  await browser.close();proxy.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  await waitForStreams();await rm(dir,{recursive:true,force:true});
}

