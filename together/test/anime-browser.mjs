// Opt-in integration test, requires Chrome and network access to YummyAnime/Aksor.
import {execFileSync} from 'node:child_process';
import {waitForStreams} from '../video-streams.mjs';
import {createRequire} from 'node:module';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {createApp} from '../server.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
const dir=await mkdtemp(path.join(os.tmpdir(),'anime-browser-'));
process.env.DATA_DIR=dir;
const server=await createApp(),pages=[],errors=[];
server.listen(0,'127.0.0.1');
await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
const ext=process.argv.includes('--extension'),extension=path.resolve('aksor-extension');
const browser=ext?null:await chromium.launch({channel:'chrome',args:['--mute-audio','--disable-background-timer-throttling']});
const contexts=[];
async function enter(url,name){
  const context=ext?await chromium.launchPersistentContext('',{channel:'chromium',executablePath:process.env.TEST_CHROMIUM,headless:true,
    args:['--mute-audio','--disable-background-timer-throttling','--disable-extensions-except='+extension,'--load-extension='+extension]}):await browser.newContext();
  contexts.push(context);
  const page=await context.newPage();
  await page.setViewportSize({width:1220,height:820});
  pages.push(page);
  page.on('pageerror',e=>{console.log('error',e.message);errors.push(e.message);});
  page.on('response',r=>{if(r.url().includes('/anime')&&r.status()>399)console.log('anime',r.status());});
  page.setDefaultTimeout(15000);
  await page.route('**/api/config',route=>route.fulfill({json:{iceServers:[],maxMembers:8,maxBytes:1024**3}}));
  await page.goto(url);await page.fill('#name',name);await page.click('#join-button');
  await page.waitForFunction(()=>connected);
  return page;
}
const all=fn=>Promise.all(pages.map(fn));
const sample=()=>all(p=>p.frameLocator('#anime-frame iframe').locator('video').first().evaluate(v=>[v.currentTime,v.paused,v.playbackRate,v.muted]));
async function running(t){
  await all(p=>p.waitForFunction(t=>room.playback.phase==='playing'&&animePlayer.report().position>t+2&&!animePlayer.report().paused,t,{timeout:60000}));
  const states=await sample();console.log('after',t,states);
  assert(states.every(([time,paused])=>time>t+1&&!paused));
  assert(Math.abs(states[0][0]-states[1][0])<.85);
}
try{
  const host=await enter(base,'Ведущий'),guest=await enter(host.url(),'Друг');
  assert(await guest.isHidden('#anime-open'));
  await host.click('#anime-open');await host.selectOption('#anime-source','aksor');await host.fill('#anime-query','Киберпанк');
  await host.locator('#anime-results button').first().click();
  await host.selectOption('#anime-dub','AniLibria');
  await host.selectOption('#anime-episode',{label:'2'});
  if(process.env.SHOTS)await host.screenshot({path:path.join(process.env.SHOTS,'yani.png')});
  await host.setViewportSize({width:360,height:740});
  assert(await host.locator('#anime').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  if(process.env.SHOTS)await host.screenshot({path:path.join(process.env.SHOTS,'yani-small.png')});
  await host.setViewportSize({width:1220,height:820});
  await host.click('#anime-select');
  await all(p=>p.waitForFunction(()=>room.video?.anime?.number==='2'));
  await running(0);
  await host.click('#play');
  await all(p=>p.waitForFunction(()=>room.playback.phase==='paused'&&animePlayer.report().paused));
  console.log('pause',await sample());
  await host.evaluate(()=>seekTo(88.5));
  await guest.waitForFunction(()=>room.playback.position===88.5);
  await host.click('#play');await running(88.5);
  await host.evaluate(()=>seekTo(35));
  await guest.waitForFunction(()=>room.playback.position===35);await running(35);
  if(ext){
    await host.selectOption('#rate','1.25');
    await all(p=>p.waitForFunction(()=>room.playback.phase==='playing'&&room.playback.rate===1.25));
    await guest.waitForTimeout(2200);
    const states=await sample();console.log('speed',states);
    assert(states.every(v=>v[2]===1.25&&!v[1]));
  }
  // An interrupted participant must stop the entire room and rejoin at the same point.
  await guest.frameLocator('#anime-frame iframe').locator('video').first().evaluate(v=>v.pause());
  await host.waitForFunction(()=>room.playback.phase==='buffering');
  const anchor=await host.evaluate(()=>room.playback.position);
  console.log('held for guest',anchor);
  await running(anchor);
  await host.click('#play');
  await guest.waitForFunction(()=>room.playback.phase==='paused');
  const clip=path.join(dir,'local.mp4');
  execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','color=green:size=320x240:rate=20','-t','12','-c:v','libx264',clip]);
  await host.setInputFiles('#file',clip);
  await all(p=>p.waitForFunction(()=>!animePlayer&&!document.querySelector('#anime-frame iframe')&&movie.readyState>=3));
  await host.click('#play');
  await guest.waitForFunction(()=>movie.currentTime>1&&!movie.paused);
  console.log('local film after anime OK');
  assert.deepEqual(errors,[]);
} catch(e){
  console.log(await all(p=>p.evaluate(()=>[room?.playback,animePlayer?.report(),$('anime-status').textContent]).catch(()=>null)));
  console.log(await sample().catch(()=>null));
  throw e;
} finally{
  for(const context of contexts)await context.close();
  await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  await waitForStreams();
  await rm(dir,{recursive:true,force:true});
}
