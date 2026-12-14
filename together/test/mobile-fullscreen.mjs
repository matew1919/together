// Chrome with an emulated phone and a second independent browser context.
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createApp} from '../server.mjs';
import {waitForStreams} from '../video-streams.mjs';

const dir=await mkdtemp(path.join(os.tmpdir(),'together-touch-'));
process.env.DATA_DIR=dir;
const {chromium}=createRequire(import.meta.url)('playwright');
const browser=await chromium.launch({channel:'chrome',args:['--mute-audio']});
const server=await createApp();
try{
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port;
  const page=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:390,height:844}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/config',r=>r.fulfill({json:{iceServers:[],maxMembers:8,maxBytes:1024**3}}));
  const clip=path.join(dir,'movie.mp4');
  execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','testsrc2=size=320x180:rate=20','-f','lavfi','-i','sine=frequency=340','-t','48','-g','40','-c:v','libx264','-c:a','aac',clip]);
  const peer=await browser.newPage();
  peer.on('pageerror',e=>errors.push(e.message));
  await peer.route('**/api/config',r=>r.fulfill({json:{iceServers:[],maxMembers:8,maxBytes:1024**3}}));
  await peer.goto(url);
  await peer.fill('#name','Ведущий');await peer.click('#join-button');
  await peer.waitForFunction(()=>connected);
  await peer.setInputFiles('#file',clip);
  await peer.waitForFunction(()=>movie.readyState>=3);
  await peer.click('#play');
  await peer.waitForFunction(()=>!movie.paused&&movie.currentTime>1.3);
  const playingSequence=await peer.evaluate(()=>room.playback.sequence);
  await page.goto(peer.url());
  // A phone browser which rejects playback with sound must start muted.
  await page.evaluate(()=>{
    movie.play=function(){
      if(!this.muted)return Promise.reject(new DOMException('Gesture required','NotAllowedError'));
      return HTMLMediaElement.prototype.play.call(this);
    };
  });
  await page.fill('#name','Зритель');await page.tap('#join-button');
  await page.waitForFunction(()=>connected&&!host()&&movie.muted&&!movie.paused&&movie.currentTime>2.3);
  assert(await page.isHidden('#enable-play'));
  assert.equal(await peer.evaluate(()=>room.playback.sequence),playingSequence);
  assert(await page.evaluate(()=>Math.abs(movie.currentTime-targetPosition())<.65));
  await page.evaluate(()=>{delete movie.play;window.sameVideo=movie;window.srcBefore=movie.currentSrc;});
  await page.tap('#unmute-film');
  assert(await page.evaluate(()=>!movie.muted&&!movie.paused));
  const button=page.locator('#fullscreen');
  for(const [width,height] of [[320,568],[375,812],[412,915],[844,390],[390,844]]){
    await page.setViewportSize({width,height});
    assert(await page.evaluate(()=>{
      const rect=id=>$(id).getBoundingClientRect();
      const button=rect('fullscreen');
      return button.height>=44&&button.right<=innerWidth&&button.left>=rect('time').right-1&&
        rect('rate').right<=rect('volume').left+1&&(rect('volume').right<=rect('mute').left+1||rect('mute').right<=rect('volume').left+1)&&
        $('fullscreen').innerText.includes('На весь экран');
    }),String(width));
  }
  await button.tap();
  await page.waitForFunction(()=>document.fullscreenElement===player);
  await page.waitForFunction(()=>player.classList.contains('idle-controls'));
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('.stage-tools')).opacity==='0',null,{timeout:4000});
  const hiddenButton=await page.locator('#show-cameras').boundingBox();
  await page.touchscreen.tap(hiddenButton.x+hiddenButton.width/2,hiddenButton.y+hiddenButton.height/2);
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('.stage-tools')).opacity==='1');
  assert(await page.isHidden('#floating-cameras'),'The first tap should only reveal the hidden toolbar');
  await page.tap('#show-cameras');
  assert(await page.isVisible('#floating-cameras'),'The second tap opens the cameras');
  await page.tap('#float-hide');
  await button.tap();
  await page.waitForFunction(()=>!fullscreen());
  // Simulate the video-only API and a browser without either API.
  await page.evaluate(()=>{
    player.requestFullscreen=undefined;
    movie.webkitEnterFullscreen=()=>{window.entered=true;};
  });
  await button.tap();
  assert(await page.evaluate(()=>!window.entered&&player.classList.contains('fullscreen-fallback')&&player.contains(movie)));
  assert.equal(await button.innerText(),'Свернуть');
  await page.setViewportSize({width:844,height:390});
  await page.waitForFunction(()=>fullscreen()&&player.clientHeight===innerHeight&&player.clientWidth===innerWidth);
  await button.tap();
  await page.waitForFunction(()=>!fullscreen()&&!document.body.classList.contains('fullscreen-open'));
  console.log('Mobile layout and inline fullscreen OK');
  await page.setViewportSize({width:390,height:844});
  const before=await peer.evaluate(()=>[room.playback.sequence,movie.currentTime]);
  await page.tap('#call-mode');
  await page.evaluate(()=>movie.pause()); // a browser-induced suspension while the view moves
  await page.waitForFunction(()=>!movie.paused&&callView&&movie.offsetWidth>0);
  if(process.env.PREVIEW_DIR)await page.screenshot({path:path.join(process.env.PREVIEW_DIR,'call-mode.png')});
  for(const [width,height] of [[320,568],[844,390],[390,844]]){
    await page.setViewportSize({width,height});
    assert(await page.evaluate(()=>movie.offsetWidth>0&&$('play').getBoundingClientRect().right<=$('time').getBoundingClientRect().left&&
      $('time').getBoundingClientRect().right<=$('fullscreen').getBoundingClientRect().left&&$('fullscreen').getBoundingClientRect().right<=innerWidth),String(width));
  }
  await page.evaluate(()=>{
    const canvas=document.createElement('canvas');
    const capture=canvas.captureStream(10);
    canvas.getContext('2d').fillRect(0,0,300,150);
    attachScreen(session.id,capture);
    renderStage();
  });
  await page.tap('#watch-stream');
  await page.waitForFunction(()=>callView&&focusedTile?.classList.contains('screen-tile')&&!movie.paused);
  assert(await page.isVisible('#movie'));
  await page.tap('#movie-mode');
  await button.tap();
  await page.evaluate(()=>{movie.pause();window.dispatchEvent(new Event('offline'));});
  await page.waitForFunction(()=>!movie.paused&&fullscreen()&&connected);
  await button.tap();
  await peer.waitForFunction(t=>movie.currentTime>t+2.5,before[1]);
  assert.equal(await peer.evaluate(()=>room.playback.sequence),before[0]);
  assert(await page.evaluate(()=>movie===window.sameVideo&&movie.currentSrc===window.srcBefore&&!window.entered&&!movie.paused));
  console.log('Guest autoplay, call, screen share, fullscreen and transient offline event OK');
  // A real pause command always wins, even inside the view-change window.
  await page.tap('#call-mode');
  await page.tap('#play');
  await peer.waitForFunction(()=>room.playback.phase==='paused'&&movie.paused);
  await page.tap('#movie-mode');
  await page.waitForTimeout(1700);
  assert(await page.evaluate(()=>room.playback.phase==='paused'&&movie.paused));
  await page.tap('#play');
  await peer.waitForFunction(()=>!movie.paused&&serverNow()-room.playback.at>2100);
  await peer.evaluate(()=>movie.pause()); // native media control, no layout change
  await page.waitForFunction(()=>room.playback.phase==='paused'&&movie.paused);
  await page.waitForTimeout(2100);
  assert(await peer.evaluate(()=>room.playback.phase==='paused'&&movie.paused));
  assert.deepEqual(errors,[]);
  console.log('Explicit and native pauses persist on both devices OK');
  await testIphone(peer);
  assert.deepEqual(errors,[]);

  // Chromium decodes the real test film. Emulate only the Safari presentation API.
  async function testIphone(hostPage){
    const phone=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:390,height:844},
      userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'});
    phone.setDefaultTimeout(10000);
    phone.on('pageerror',e=>errors.push(e.message));
    await phone.route('**/api/config',r=>r.fulfill({json:{iceServers:[],maxMembers:8,maxBytes:1024**3}}));
    await phone.addInitScript(()=>{
      const video=HTMLVideoElement.prototype,canPlay=video.canPlayType;
      video.canPlayType=function(type){return type.includes('mpegurl')?'':canPlay.call(this,type);};
      video.webkitSupportsPresentationMode=mode=>['fullscreen','picture-in-picture'].includes(mode);
      video.webkitSetPresentationMode=function(mode){
        this.webkitPresentationMode=mode;
        this.dispatchEvent(new Event('webkitpresentationmodechanged'));
      };
      video.webkitEnterFullscreen=function(){
        this.webkitSetPresentationMode('fullscreen');
        this.dispatchEvent(new Event('webkitbeginfullscreen'));
      };
    });
    await phone.goto(hostPage.url());
    await phone.fill('#name','Телефон');await phone.tap('#join-button');
    await phone.waitForFunction(()=>connected&&movie.readyState>=3&&!$('film-pip').hidden);
    for(const [width,height] of [[320,568],[375,812],[844,390],[390,844]]){
      await phone.setViewportSize({width,height});
      assert(await phone.evaluate(()=>{
        const rect=id=>$(id).getBoundingClientRect();
        return rect('time').right<=rect('film-pip').left+1&&rect('film-pip').right<=rect('fullscreen').left+1&&
          rect('fullscreen').right<=innerWidth&&rect('film-pip').height>=44&&rect('rate').right<=rect('volume').left+1;
      }),String(width));
    }
    if(process.env.PREVIEW_DIR)await phone.screenshot({path:path.join(process.env.PREVIEW_DIR,'iphone.png')});
    await phone.tap('#fullscreen');
    assert(await phone.evaluate(()=>nativeFilmControls()&&!fullscreen()&&movie.webkitPresentationMode==='fullscreen'));
    const togetherPlaying=()=>Promise.all([phone,hostPage].map(p=>p.waitForFunction(()=>!movie.paused&&
      room.playback.phase==='playing'&&serverNow()-room.playback.at>250)));
    const togetherPaused=()=>Promise.all([phone,hostPage].map(p=>p.waitForFunction(()=>movie.paused&&room.playback.phase==='paused')));
    await phone.evaluate(()=>{movie.play().catch(()=>{});});
    await togetherPlaying();
    // Put the guest ahead in the buffered range. Only its local clock should
    // move back, without changing speed or sending the other two into buffering.
    await phone.waitForFunction(()=>serverNow()-room.playback.at>2000&&bufferedAhead(movie)>4);
    const sequence=await hostPage.evaluate(()=>room.playback.sequence);
    await phone.evaluate(()=>{
      window.driftProbe={rates:[],seeks:0,events:new AbortController()};
      const {signal}=driftProbe.events;
      movie.addEventListener('ratechange',()=>driftProbe.rates.push(movie.playbackRate),{signal});
      movie.addEventListener('seeking',()=>driftProbe.seeks++,{signal});
      movie.currentTime=targetPosition()+.65;
    });
    await phone.waitForFunction(()=>driftProbe.seeks>=2&&!movie.seeking&&Math.abs(movie.currentTime-targetPosition())<.2);
    assert.deepEqual(await phone.evaluate(()=>{
      driftProbe.events.abort();
      return [driftProbe.rates,driftProbe.seeks,movie.playbackRate];
    }),[[],2,1]);
    assert.equal(await hostPage.evaluate(()=>room.playback.sequence),sequence);
    console.log('iPhone drift corrected locally with no speed changes or group pause OK');
    const exitPlayer=()=>phone.evaluate(()=>{
      movie.webkitSetPresentationMode('inline');
      movie.dispatchEvent(new Event('webkitendfullscreen'));
    });
    // Safari can pause the element on either side of the fullscreen exit.
    // Neither the playback command nor a 'waiting' report may stall the host.
    for(const order of ['exit-first','pause-first']){
      const before=await hostPage.evaluate(()=>({sequence:room.playback.sequence,time:movie.currentTime}));
      if(order==='exit-first'){
        await exitPlayer();
        await phone.waitForTimeout(300);
        await phone.evaluate(()=>movie.pause());
      }else{
        await phone.evaluate(()=>movie.pause());
        await phone.waitForTimeout(120);
        // Even a sync tick between the two events must leave the decision pending.
        assert(await phone.evaluate(()=>{syncPlayback();return movie.paused;}));
        await exitPlayer();
      }
      await phone.waitForTimeout(1000);
      assert.equal(await hostPage.evaluate(()=>room.playback.sequence),before.sequence,order+' must not change the room');
      assert(await hostPage.evaluate(t=>!movie.paused&&movie.currentTime>t+.7,before.time));
      assert(await phone.evaluate(()=>!nativeFilmControls()&&!movie.paused&&Math.abs(movie.currentTime-targetPosition())<.6),order);
      await phone.tap('#fullscreen');
    }
    console.log('Fullscreen exit keeps both players running in either event order OK');
    // A native pause with no transition must survive the eventual exit.
    await phone.evaluate(()=>movie.pause());
    await togetherPaused();
    await exitPlayer();
    await phone.waitForTimeout(1100);
    assert(await phone.evaluate(()=>movie.paused&&!nativeFilmControls()&&room.playback.phase==='paused'));
    // An explicit Together pause takes priority even during the exit grace period.
    await phone.tap('#play');
    await togetherPlaying();
    await phone.tap('#fullscreen');
    await exitPlayer();
    await phone.tap('#play');
    await togetherPaused();
    await phone.waitForTimeout(900);
    assert(await hostPage.evaluate(()=>movie.paused&&room.playback.phase==='paused'));
    console.log('Native pause before exit and Together pause right after exit persist OK');
    await phone.tap('#film-pip');
    assert.equal(await phone.getAttribute('#film-pip','aria-pressed'),'true');
    const phoneId=await phone.evaluate(()=>session.id);
    await hostPage.waitForFunction(id=>watchPositions.get(id)?.pictureInPicture===true,phoneId,{timeout:5000});
    await phone.evaluate(()=>{movie.play().catch(()=>{});});
    await togetherPlaying();
    await phone.evaluate(()=>movie.pause());
    await togetherPaused();
    await phone.tap('#film-pip');
    assert.equal(await phone.getAttribute('#film-pip','aria-pressed'),'false');
    await hostPage.waitForFunction(id=>watchPositions.get(id)?.pictureInPicture===false,phoneId,{timeout:5000});
    console.log('iPhone API emulation, native fullscreen and PiP with shared play/pause OK');
    await phone.tap('#fullscreen');
    await phone.evaluate(()=>{movie.currentTime=32;});
    await phone.waitForFunction(()=>!movie.seeking&&Math.abs(movie.currentTime-targetPosition())<.2);
    assert(await hostPage.evaluate(()=>movie.currentTime<30),'a guest cannot seek the room');
    await hostPage.selectOption('#host-selector',phoneId);
    await phone.waitForFunction(()=>host());
    await phone.evaluate(()=>{movie.currentTime=32;});
    await hostPage.waitForFunction(()=>movie.paused&&Math.abs(movie.currentTime-32)<.3,null,{timeout:5000});
    await phone.evaluate(()=>{movie.play().catch(()=>{});});
    await togetherPlaying();
    // A remote pause also wins when the iPhone is the host. Simulate an
    // older WebKit reporting only webkitendfullscreen on the way out.
    await phone.evaluate(()=>{
      movie.webkitPresentationMode='inline';
      movie.dispatchEvent(new Event('webkitendfullscreen'));
      movie.pause();
    });
    await phone.waitForTimeout(120);
    assert(await phone.evaluate(()=>!movie.paused&&room.playback.phase==='playing'));
    await hostPage.click('#play');
    await togetherPaused();
    await phone.waitForTimeout(900);
    assert(await phone.evaluate(()=>movie.paused&&room.playback.phase==='paused'));
    console.log('Only the host can seek natively, guest pause during host exit still works OK');
    await phone.evaluate(()=>{
      movie.webkitEnterFullscreen=()=>{throw new Error('Unsupported');};
      player.requestFullscreen=undefined;
      movie.webkitSupportsPresentationMode=()=>false;
      Object.defineProperty(document,'pictureInPictureEnabled',{value:false});
      movie.dispatchEvent(new Event('webkitpresentationmodechanged'));
    });
    assert(await phone.isHidden('#film-pip'));
    await phone.tap('#fullscreen');
    assert(await phone.evaluate(()=>player.classList.contains('fullscreen-fallback')&&movie.paused));
    await phone.tap('#fullscreen');
    await togetherPaused();
    console.log('iPhone without system player support retains Together controls OK');
  }
} finally {
  await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  await waitForStreams();await rm(dir,{recursive:true,force:true});
}
