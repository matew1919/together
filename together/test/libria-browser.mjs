// Opt-in: a real episode, two clean Chrome contexts, no external access on the guest.
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {once} from 'node:events';
import path from 'node:path';
import os from 'node:os';
import {createLibria} from '../libria.mjs';
import {guestPort} from '../tuna.mjs';
import {createApp} from '../server.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
const dir=await mkdtemp(path.join(os.tmpdir(),'together-libria-'));
process.env.DATA_DIR=dir;
const libria=createLibria(path.join(dir,'anime-cache'));
const server=await createApp({libria});
server.listen(0,'127.0.0.1');await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
const proxy=await guestPort(server);
const browser=await chromium.launch({channel:'chrome',args:['--mute-audio','--autoplay-policy=no-user-gesture-required','--disable-background-timer-throttling']});
const pages=[],errors=[];
async function join(url,name){
  const page=await browser.newPage();
  pages.push(page);
  page.setDefaultTimeout(30000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{if(r.status()>=400)console.warn(name,r.status(),new URL(r.url()).pathname.split('/').pop());});
  if(name==='Друг')await page.route('https://**',route=>{errors.push(new URL(route.request().url()).hostname);return route.abort();});
  await page.route('**/api/config',r=>r.fulfill({json:{iceServers:[],maxMembers:8,localSourceOwner:name==='Хост'}}));
  await page.goto(url);await page.fill('#name',name);await page.click('#join-button');
  await page.waitForFunction(()=>connected);
  return page;
}
const both=fn=>Promise.all(pages.map(fn));
const running=async at=>{
  await both(p=>p.waitForFunction(t=>connected&&!animePlayer&&room.video?.libria&&room.playback.phase==='playing'&&!movie.paused&&movie.currentTime>t+1,at,{timeout:76000}));
  const times=await both(p=>p.evaluate(()=>movie.currentTime));
  console.log('times',times);
  assert(Math.abs(times[0]-times[1])<.8);
};
try{
  const host=await join(base,'Хост'),guest=await join(host.url().replace(base,'http://127.0.0.1:'+proxy.port),'Друг');
  await guest.evaluate(()=>$('direct-transfer').checked=false);
  const guestId=await guest.evaluate(()=>session.id);
  await host.click('#anime-open');await host.fill('#anime-query','Киберпанк');
  await host.locator('#anime-results button').first().click();
  await host.selectOption('#anime-episode',{label:'2'});
  await host.setViewportSize({width:360,height:740});
  assert(await host.evaluate(()=>$('anime').scrollWidth<=$('anime').clientWidth+1));
  await host.setViewportSize({width:1300,height:900});
  const start=Date.now();
  await host.click('#anime-select');
  await running(0);
  console.log('selected to 1s played',Date.now()-start,'ms');
  assert(await guest.evaluate(()=>delivery.http>0&&!delivery.direct));
  assert(await guest.isDisabled('#seek'));
  assert(await guest.isHidden('#anime-open'));
  assert(await guest.isHidden('.kick-member >> nth=0'));
  await guest.click('#play');
  await both(p=>p.waitForFunction(()=>room.playback.phase==='paused'&&movie.paused));
  await host.evaluate(()=>seekTo(88.5));
  await guest.waitForFunction(()=>room.playback.position===88.5);
  await guest.click('#play');await running(88.5);
  await host.evaluate(()=>seekTo(35));await guest.waitForFunction(()=>room.playback.position===35);await running(35);
  await guest.click('#connection');await guest.waitForFunction(()=>!connected);
  await guest.waitForFunction(()=>connected);assert.equal(await guest.evaluate(()=>session.id),guestId);
  await guest.reload();await guest.waitForFunction(()=>connected);
  assert.equal(await guest.evaluate(()=>session.id),guestId);
  await running(35);
  console.log('guest play/pause, bidirectional seeks and reload OK');
  host.once('dialog',dialog=>dialog.accept());
  await host.click('.kick-member:visible');
  await guest.waitForFunction(()=>!session&&$('welcome').open&&$('welcome-copy').textContent.includes('удалил'));
  await host.waitForFunction(()=>room.members.length===1&&cards.size===1&&peers.size===0);
  await guest.waitForTimeout(2000);
  assert.equal(await guest.evaluate(()=>!!session),false);
  assert.deepEqual(errors,[]);
  console.log('kick and no reconnect OK');
} catch(e){
  console.log(errors,await both(p=>p.evaluate(()=>[room?.playback,connected,currentStream,movie.readyState,movie.error?.message,$('anime-status').textContent,$('toast').textContent]).catch(()=>null)));
  throw e;
} finally{
  await browser.close();proxy.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  await libria.close();
  await rm(dir,{recursive:true,force:true});
}

