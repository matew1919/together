// Optional, local-only Chrome test with independent browser storage and fake media.
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createApp} from '../server.mjs';
import {ponies} from '../ponies.mjs';

const {chromium}=createRequire(import.meta.url)('playwright');
const dir=await mkdtemp(path.join(os.tmpdir(),'together-profiles-browser-'));
process.env.DATA_DIR=dir;
const server=await createApp();
const browser=await chromium.launch({channel:'chrome',args:['--mute-audio','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--disable-background-timer-throttling']});
const errors=[];
async function client(options={}){
  const p=await browser.newPage(options);
  p.setDefaultTimeout(8000);
  p.on('pageerror',e=>{errors.push(e.message);console.error(e.message);});
  await p.route('**/api/config',r=>r.fulfill({json:{iceServers:[],maxMembers:8,maxBytes:1e9}}));
  await p.addInitScript(()=>{
    window.captures=0;
    const start=navigator.mediaDevices?.getUserMedia.bind(navigator.mediaDevices);
    if(start)navigator.mediaDevices.getUserMedia=(...args)=>{window.captures++;return start(...args);};
  });
  return p;
}
async function ready(p){
  await p.waitForFunction(()=>connected&&room&&cards.get(session.id)?.querySelector('.avatar img')?.naturalWidth>0);
  return p.evaluate(()=>({id:session.id,name:session.name,avatar:session.avatar,pony:session.pony}));
}
const preference=p=>p.evaluate(()=>JSON.parse(localStorage.getItem('together-profile')));
async function leave(p){
  const done=p.waitForResponse(r=>r.url().endsWith('/leave')&&r.request().method()==='POST');
  await p.click('#leave-room');
  await done;
  await p.waitForSelector('#welcome[open]');
}
async function checkPortraits(page,selector,square=false){
  const tiles=await page.locator(selector).evaluateAll(elements=>elements.map(tile=>{
    const avatar=tile.querySelector('.avatar,b').getBoundingClientRect();
    const label=getComputedStyle(tile.querySelector('.person-name, b ~ span'));
    const status=tile.querySelector('.person-time')?.offsetHeight||0;
    return {width:tile.clientWidth,height:tile.clientHeight-status,face:avatar.width,
      diameter:avatar.height,background:label.backgroundColor,image:label.backgroundImage};
  }));
  assert.equal(tiles.length,2);
  for(const t of tiles){
    if(square)assert.ok(Math.abs(t.width-t.height)<1,JSON.stringify(t));
    assert.ok(t.diameter>0&&Math.abs(t.diameter-Math.min(t.width,t.height))<1,JSON.stringify(t));
    assert.ok(Math.abs(t.diameter-t.face)<1,'portrait should be circular');
    assert.equal(t.background,'rgba(0, 0, 0, 0)');
    assert.equal(t.image,'none');
  }
}
async function shot(locator,name){
  if(process.env.PREVIEW_DIR)await locator.screenshot({animations:'disabled',path:path.join(process.env.PREVIEW_DIR,name+'.png')});
}
try{
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port;
  const host=await client(),guest=await client({isMobile:true,hasTouch:true,viewport:{width:375,height:812}});
  await host.goto(url);
  assert.equal(await host.innerText('#join-button'),'Создать комнату как пони');
  await host.fill('#name','Матвей');await host.click('#join-button');
  const owner=await ready(host);
  let tries=0;
  await guest.route('**/avatars/'+owner.avatar+'*',route=>++tries===1?route.abort():route.continue());
  const invite=host.url();
  await guest.goto(invite);
  await shot(guest,'invitation');
  for(const width of [320,390,430,375]){
    await guest.setViewportSize({width,height:812});
    assert.ok(await guest.evaluate(()=>{
      const rect=$('welcome').getBoundingClientRect();
      return rect.left>=0&&rect.right<=visualViewport.width&&$('join-button').scrollWidth<=$('join-button').clientWidth;
    }), 'mobile invite at '+width);
  }
  assert.equal(await guest.innerText('#join-button'),'Присоединиться как пони');
  await guest.fill('#name','А');
  assert.equal(await guest.innerText('#join-button'),'Присоединиться');
  await guest.fill('#name','  ');
  assert.equal(await guest.innerText('#join-button'),'Присоединиться как пони');
  await guest.tap('#join-button');
  const pony=await ready(guest);
  await guest.waitForFunction(id=>cards.get(id)?.querySelector('.avatar img')?.naturalWidth>0&&
    $('host-portrait').querySelector('img')?.naturalWidth>0,owner.id);
  assert.ok(tries>=2);
  assert.ok(pony.pony&&ponies.get(pony.avatar).name===pony.name);
  assert.notEqual(pony.avatar,owner.avatar);
  const expected={name:pony.name,avatar:pony.avatar,pony:true};
  assert.deepEqual(await preference(guest),expected);
  await leave(guest);
  await guest.goto(invite);
  const returned=await ready(guest);
  assert.notEqual(returned.id,pony.id);
  assert.deepEqual(returned,{id:returned.id,...expected});
  assert.equal(await guest.evaluate(()=>window.captures),0);
  await host.waitForFunction(avatar=>[...cards.values()].some(c=>c.querySelector('.avatar')?.dataset.avatar===avatar&&c.querySelector('.avatar img')?.naturalWidth>0),pony.avatar);
  await checkPortraits(host,'#sidebar-tiles .person',true);
  await checkPortraits(guest,'#sidebar-tiles .person',true);
  await shot(host.locator('#people'),'participants');
  await shot(guest.locator('#people'),'guest-cards');
  await host.click('#camera');
  await guest.waitForFunction(id=>{
    const v=cards.get(id).querySelector('video');
    return !v.hidden&&v.videoWidth>0;
  },owner.id);
  await host.click('#camera');
  await guest.waitForFunction(id=>peers.get(id)?.cameraActive===false&&cards.get(id).querySelector('video').hidden&&
    cards.get(id).querySelector('.avatar img').getBoundingClientRect().width>0,owner.id);
  // Exercise the secondary document without opening a real always-on-top window.
  await host.evaluate(async()=>{
    const iframe=document.createElement('iframe');
    document.body.append(iframe);
    Object.defineProperty(window,'documentPictureInPicture',{configurable:true,
      value:{requestWindow:async()=>iframe.contentWindow}});
    await toggleCameraWindow();
  });
  await host.waitForFunction(()=>cameraWindowCards.size===2&&[...cameraWindowCards.values()].every(tile=>
    tile.querySelector('video').hidden&&tile.querySelector('b img')?.naturalWidth>0));
  await host.evaluate(()=>{
    closeCameraWindow();
    document.querySelector('iframe:last-child')?.remove();
    delete window.documentPictureInPicture;
  });
  await host.click('#call-mode');
  await checkPortraits(host,'#call-tiles .person');
  await shot(host.locator('#people'),'call');
  await host.evaluate(()=>{
    navigator.mediaDevices.getDisplayMedia=async()=>navigator.mediaDevices.getUserMedia({video:true});
  });
  await host.click('#share-screen');
  await host.waitForSelector('.screen-tile.is-main');
  await host.click('#show-cameras');
  await host.waitForFunction(()=>floatCards.size===2&&[...floatCards.values()].every(tile=>
    tile.querySelector('video').hidden&&tile.querySelector('b img')?.naturalWidth>0));
  await checkPortraits(host,'.float-tile');
  await shot(host.locator('#floating-cameras'),'floating');
  await host.keyboard.press('KeyF');
  await host.waitForFunction(()=>expandedScreen&&document.fullscreenElement===expandedScreen);
  await host.keyboard.press('KeyF');
  await host.waitForFunction(()=>!expandedScreen&&!document.fullscreenElement);
  // Reproduce a fast double F while the first request is still in flight.
  await host.evaluate(()=>{
    const tile=focusedTile;
    const native=tile.requestFullscreen.bind(tile);
    tile.requestFullscreen=()=>{
      window.fullscreenTask=native();
      return window.fullscreenTask;
    };
    window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyF'}));
    window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyF'}));
    delete tile.requestFullscreen;
    return window.fullscreenTask;
  });
  await host.waitForFunction(()=>!expandedScreen&&!document.fullscreenElement);
  await host.click('#show-cameras');await host.click('#share-screen');
  await guest.goto(url);
  await guest.evaluate(()=>sessionStorage.clear()); // simulate reopening the link in a fresh tab
  await host.waitForFunction(key=>room.reserved.includes(key),returned.avatar);
  await host.click('#edit-profile');
  assert.equal(await host.getByRole('radio',{name:returned.name,exact:true}).isDisabled(),true);
  await host.click('#profile-cancel');
  await guest.goto(invite);
  assert.deepEqual(await ready(guest),returned);
  await guest.reload();assert.deepEqual(await ready(guest),returned);
  await guest.tap('#camera');
  await guest.waitForFunction(()=>!cards.get(session.id).querySelector('video').hidden);
  assert.equal(await guest.locator('.avatar:has(+video.self)').isVisible(),false);
  await guest.tap('#camera');
  await guest.waitForFunction(()=>cards.get(session.id).querySelector('video').hidden);
  assert.ok(await guest.locator('.avatar:has(+video.self)').isVisible());
  await shot(guest.locator('footer'),'profile-footer');
  await guest.tap('footer #edit-profile');
  await guest.waitForFunction(()=>[...document.querySelectorAll('#portrait-grid img')].every(i=>i.naturalWidth>0));
  assert.equal(await guest.locator('#portrait-grid input').count(),ponies.size);
  assert.equal(await guest.locator('#portrait-grid input:checked').inputValue(),pony.avatar);
  assert.equal(await guest.locator('#portrait-grid input:disabled').inputValue(),owner.avatar);
  await shot(guest.locator('#profile'),'profile-mobile');
  for(const width of [320,390,430,375]){
    await guest.setViewportSize({width,height:width===320?568:812});
    assert.ok(await guest.evaluate(()=>$('profile').scrollWidth<=$('profile').clientWidth&&
      $('edit-profile').getBoundingClientRect().right<=visualViewport.width&&
      $('edit-profile').clientWidth>=$('edit-profile').scrollWidth),'mobile profile at '+width);
  }
  await guest.tap('#profile-random');
  assert.notEqual(await guest.locator('#portrait-grid input:checked').inputValue(),pony.avatar);
  await guest.tap('#profile-cancel');
  assert.deepEqual(await preference(guest),expected);
  await guest.tap('button.person-name');
  const target=[...ponies.values()].find(p=>![owner.avatar,pony.avatar].includes(p.key));
  await guest.getByRole('radio',{name:target.name,exact:true}).tap();
  assert.equal(await guest.getAttribute('#profile-name','placeholder'),target.name);
  await guest.tap('#profile-save');
  await guest.waitForFunction(key=>session.pony&&session.avatar===key,target.key);
  assert.deepEqual(await preference(guest),{name:target.name,avatar:target.key,pony:true});
  await host.waitForFunction(avatar=>room.members.some(m=>m.avatar===avatar&&m.pony),target.key);
  await host.click('#edit-profile');
  await shot(host.locator('#profile'),'profile-desktop');
  // A second participant can take the draft selection while the editor is open.
  const contested={name:pony.name,exact:true};
  await host.getByRole('radio',contested).click();
  await guest.tap('#edit-profile');
  await guest.getByRole('radio',contested).tap();
  await guest.fill('#profile-name','Ася');
  await guest.tap('#profile-save');
  await guest.waitForFunction(()=>session.name==='Ася');
  assert.deepEqual(await preference(guest),{name:'Ася',avatar:pony.avatar,pony:false});
  await host.waitForFunction(key=>room.members.some(m=>m.name==='Ася'&&!m.pony&&m.avatar===key),pony.avatar);
  assert.ok(await host.getByRole('radio',contested).isDisabled());
  assert.ok(await host.locator('#profile-save').isDisabled());
  await host.click('#profile-random');
  assert.ok(await host.locator('#profile-save').isEnabled());
  await host.click('#profile-cancel');
  await leave(guest);
  await guest.goto(invite);
  const named=await ready(guest);
  assert.equal(named.avatar,pony.avatar);assert.equal(named.name,'Ася');assert.equal(named.pony,false);
  assert.equal(await guest.evaluate(()=>window.captures),0);
  await host.waitForFunction(id=>room.members.some(m=>m.id===id&&m.online),named.id);
  await host.evaluate(id=>command('kick',{id}),named.id);
  await guest.waitForSelector('#welcome[open]');
  await guest.goto(invite);
  assert.equal(await guest.inputValue('#name'),'Ася');
  assert.equal(await guest.evaluate(()=>!!session||joining),false);
  await guest.fill('#name','');await guest.tap('#join-button');
  const anonymous=await ready(guest);
  const preferred=await preference(guest);
  assert.equal(preferred.pony,true);
  await leave(guest);
  await host.click('#edit-profile');
  await host.getByRole('radio',{name:anonymous.name,exact:true}).click();
  await host.click('#profile-save');
  await host.waitForFunction(key=>session.avatar===key,anonymous.avatar);
  await guest.goto(invite);
  const other=await ready(guest);
  assert.ok(other.pony&&anonymous.avatar!==other.avatar);
  await guest.reload();assert.deepEqual(await ready(guest),other);
  await guest.goto(url);
  await guest.evaluate(()=>sessionStorage.clear());
  await host.waitForFunction(key=>room.reserved.includes(key),other.avatar);
  await guest.goto(invite);
  assert.deepEqual(await ready(guest),other);
  assert.deepEqual(await preference(guest),preferred);
  await leave(guest);
  assert.equal(await guest.inputValue('#name'),preferred.name);
  await guest.tap('#join-button');
  const newHost=await ready(guest);
  assert.deepEqual(newHost,{id:newHost.id,...preferred});
  const migrated=await client();
  await migrated.goto(url);
  const legacyKey=target.key===anonymous.avatar?owner.avatar:target.key;
  await migrated.evaluate(key=>localStorage.setItem('together-last-pony',key),legacyKey);
  await migrated.goto(invite);
  const legacy=await ready(migrated);
  assert.equal(legacy.avatar,legacyKey);
  assert.deepEqual(await preference(migrated),{name:ponies.get(legacyKey).name,avatar:legacyKey,pony:true});
  assert.deepEqual(errors,[]);
  console.log('Guest and host profiles, mobile, cameras, restore, rename, kick, temporary portrait OK');
}finally{
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  await rm(dir,{recursive:true,force:true});
}
