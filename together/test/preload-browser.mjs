// Local 15 min VOD in two clean profiles. No external hosts or personal library.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {createApp} from '../server.mjs';
import {waitForStreams} from '../video-streams.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
const dir=await mkdtemp(path.join(os.tmpdir(),'together-preload-'));
process.env.DATA_DIR=dir;
const clip=path.join(dir,'long.mp4');
const server=await createApp();
server.listen(0,'127.0.0.1');await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({channel:'chrome',args:['--mute-audio','--autoplay-policy=no-user-gesture-required','--disable-background-timer-throttling']});
const pages=[],errors=[];
const both=fn=>Promise.all(pages.map(fn));
async function join(url,name){
  const page=await browser.newPage();
  pages.push(page);
  page.setDefaultTimeout(30000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/config',r=>r.fulfill({json:{iceServers:[],maxMembers:8,localSourceOwner:name==='Хост',maxBytes:1024**3}}));
  await page.goto(url);await page.fill('#name',name);await page.click('#join-button');
  await page.waitForFunction(()=>connected);
  return page;
}
const stats=()=>both(p=>p.evaluate(()=>({quality:actualQuality(),phase:room.playback.phase,position:movie.currentTime,
  ahead:bufferedAhead(movie),end:preloadPlan?.end,cached:preloadPlan?.queue.length,reads:delivery.disk,
  label:$('preload-state').textContent,requests:foreground.size,errors:$('toast').textContent})));
try{
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=blue:size=640x360:rate=5','-f','lavfi','-i','anullsrc',
    '-t','900','-g','20','-c:v','libx264','-preset','ultrafast','-threads','2','-c:a','aac',clip]);
  const host=await join(base,'Хост'),guest=await join(host.url(),'Друг');
  await guest.evaluate(()=>$('direct-transfer').checked=false);
  await host.setInputFiles('#file',clip);
  await both(p=>p.waitForFunction(()=>streamPlayer&&bufferedAhead(movie)>10));
  await host.click('#play');
  await both(p=>p.waitForFunction(()=>!movie.paused&&preloadPlan?.end>450&&preloadPlan.queue.length>0));
  const before=await stats();
  console.log('playing',before);
  await host.evaluate(()=>seekTo(420));
  await both(p=>p.waitForFunction(()=>!movie.paused&&movie.currentTime>=420&&preloadPlan?.end>899&&delivery.disk>0));
  const after=await stats();
  console.log('seek',after);
  assert(after.every((s,i)=>s.reads>before[i].reads));
  await guest.click('#play');
  await host.waitForFunction(()=>room.playback.phase==='paused');
  await host.evaluate(()=>seekTo(60));
  await both(p=>p.waitForFunction(()=>movie.paused&&Math.abs(movie.currentTime-60)<1&&preloadPlan?.end>899));
  console.log('paused rewind',await stats());
  assert.deepEqual(errors,[]);
} catch(error){
  console.warn(errors,await stats().catch(()=>null));throw error;
} finally{
  await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  await waitForStreams();await rm(dir,{recursive:true,force:true});
}
