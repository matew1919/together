// Local fixtures only. No public room, Docker downloads or live catalogue queries.
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createApp} from '../server.mjs';
import {openWatchlist} from '../watchlist.mjs';
import {createLibria} from '../libria.mjs';

const dir=await mkdtemp(path.join(os.tmpdir(),'together-plans-browser-'));
process.env.DATA_DIR=dir;
const list=openWatchlist(dir);
for(const [id,title] of [[7,'Стальной алхимик'],[8,'Киберпанк: Бегущие по краю']]){
  list.record({host:'me',members:new Map([['me',{local:true}]]),
    playback:{paused:true,phase:'paused',position:id===8?75.5:453},
    video:{duration:1534,libria:{id,videoId:2,title,dub:'AniLibria',number:'2'}}});
}
// A real seekable test stream with a keyframe every two seconds.
execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=10','-f','lavfi','-i','sine=frequency=340',
  '-t','104','-c:v','libx264','-preset','ultrafast','-threads','2','-g','20','-sc_threshold','0','-c:a','aac',
  '-hls_time','4','-hls_list_size','0','index.m3u8'],{cwd:dir});
const libria=createLibria(path.join(dir,'cache'),async url=>{
  const show={id:8,name:{main:'Киберпанк: Бегущие по краю'},episodes:[1,2].map(ordinal=>({
    ordinal,id:'xyz'+ordinal,hls_480:'https://cache.libria.fun/media/index.m3u8'}))};
  if(url.includes('search/releases'))return Response.json([show]);
  if(url.endsWith('/releases/8'))return Response.json(show);
  return new Response(await readFile(path.join(dir,path.basename(url))));
});
const youtubeSearch=async()=>Array.from({length:7},(_,i)=>({id:String(i).padStart(11,'0'),
  title:'Документальное кино о космосе · '+(i+1),duration:930,channel:'Канал'}));
const youtubeProbe=async id=>({id,title:'Космос',formats:[{format_id:'140',vcodec:'none',acodec:'mp4a.40.2'},
  {format_id:'136',vcodec:'avc1',acodec:'none',width:1280,height:720},
  {format_id:'137',vcodec:'avc1',acodec:'none',width:1920,height:1080}].map(f=>({...f,protocol:'https',url:'https://example.invalid/a'}))});
const server=await createApp({libria,youtubeSearch,youtubeProbe});
const {chromium}=createRequire(import.meta.url)('playwright');
const browser=await chromium.launch({channel:'chrome',args:['--mute-audio']});
const errors=[];
const shot=async(page,file)=>{
  if(process.env.PREVIEW_DIR)await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  if(process.env.PREVIEW_DIR)await page.screenshot({path:path.join(process.env.PREVIEW_DIR,file+'.png')});
};
try{
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  async function join(url,guest=false){
    const p=await browser.newPage({viewport:{width:1150,height:780},...guest?{extraHTTPHeaders:{'X-Forwarded-For':'tuna'}}:{}});
    p.setDefaultTimeout(7500);
    p.on('pageerror',e=>errors.push(e.message));
    await p.route('**/api/config',r=>r.fulfill({json:{iceServers:[],maxMembers:8,maxBytes:1024**3,localSourceOwner:!guest,youtube:!guest}}));
    await p.route('https://**',r=>r.abort());
    await p.goto(url);
    await p.fill('#name',guest?'Друг':'Ведущий');await p.click('#join-button');
    await p.waitForFunction(()=>connected);
    return p;
  }
  const page=await join(base);
  const items=page.locator('#youtube-results button');
  await page.click('#youtube-open');
  await page.fill('#youtube-url','космос');
  await page.press('#youtube-url','Enter');
  await page.waitForSelector('#youtube-results button:nth-child(3)');
  assert.equal(await items.count(),3);
  await items.first().click();
  await page.selectOption('#youtube-quality','720');
  await page.click('#youtube-more');
  await page.waitForSelector('#youtube-results button:nth-child(6)');
  assert.equal(await items.count(),6);
  assert.equal(await items.first().getAttribute('aria-pressed'),'true');
  assert.equal(await page.inputValue('#youtube-quality'),'720');
  await page.click('#youtube-more');
  await page.waitForSelector('#youtube-results button:nth-child(7)');
  assert(await page.isHidden('#youtube-more'));
  await page.click('#youtube-plan');
  await page.waitForFunction(()=>$('toast').textContent.includes('добавлен'));
  await page.setViewportSize({width:320,height:680});
  await shot(page,'youtube-more');
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&$('youtube-form').scrollWidth<=$('youtube-form').clientWidth));
  await page.fill('#youtube-url','другое');
  assert.equal(await items.count(),0);
  await page.click('#youtube-open');
  await page.click('#anime-open');
  await page.fill('#anime-query','Киберпанк');
  await page.press('#anime-query','Enter');
  await page.click('#anime-results button');
  await page.click('#anime-plan');
  await page.waitForFunction(()=>$('anime-plan').textContent.includes('✓'));
  await page.click('#anime-close');
  await page.click('#watchlist-open');
  await page.waitForSelector('.plan-row:nth-child(2)');
  await page.fill('#plan-input','Интерстеллар');
  await page.press('#plan-input','Enter');
  await page.waitForSelector('.plan-row:nth-child(3)');
  await page.click('.plan-check');
  await page.waitForFunction(()=>$('plan-items').children.length===2);
  await page.click('#plan-toggle');
  assert.equal(await page.textContent('.plan-label strong'),'Интерстеллар');
  await page.click('.plan-check');
  await page.waitForSelector('#plan-items .shelf-empty');
  await page.click('#plan-toggle');
  for(const [width,height] of [[320,680],[390,844],[1150,780]]){
    await page.setViewportSize({width,height});
    await shot(page,'watchlist-'+width);
    assert(await page.evaluate(()=>$('watchlist').scrollWidth<=$('watchlist').clientWidth&&
      [...document.querySelectorAll('.continue-card,.plan-row')].every(node=>node.scrollWidth<=node.clientWidth)),String(width));
  }
  await page.setViewportSize({width:390,height:844});
  await page.click('#continue-next');
  await page.waitForFunction(()=>$('continue-prev').disabled===false&&$('continue-next').disabled);
  await page.click('#continue-prev');
  await page.waitForFunction(()=>$('continue-prev').disabled);
  await page.setViewportSize({width:1150,height:780});
  await page.click('.plan-remove');
  await page.click('.plan-remove[data-confirm=yes]');
  await page.waitForFunction(()=>$('plan-items').children.length===2);
  await page.click('.plan-row:last-child .plan-actions button');
  assert.equal(await page.inputValue('#youtube-url'),'https://youtu.be/00000000000');
  await page.click('#watchlist-open');
  await page.click('.continue-card:first-child .continue-actions button:last-child');
  await page.waitForSelector('#anime-resume');
  assert.equal(await page.inputValue('#anime-episode'),'2');
  assert.match(await page.textContent('#anime-resume'),/01:15/);
  await page.selectOption('#anime-episode','1');
  assert(await page.isHidden('#anime-resume'));
  await page.click('#anime-close');
  const guest=await join(page.url(),true);
  await guest.click('#watchlist-open');
  assert(await guest.isHidden('#continue-section'));
  assert(await guest.isHidden('#plan-items'));
  await page.click('#watchlist-open');
  await guest.fill('#plan-input','Планета Земля');
  await guest.click('#plan-add');
  await page.waitForFunction(()=>$('plan-items').textContent.includes('от Друг'));
  await guest.click('#watchlist-close');
  await page.click('.continue-card:first-child .continue-actions button:first-child');
  await page.waitForFunction(()=>room?.video?.libria?.videoId===2&&!$('watchlist').open);
  assert.equal(await page.evaluate(()=>room.playback.position),75.5);
  for(const p of [page,guest])await p.waitForFunction(()=>!movie.paused&&movie.currentTime>76);
  const positions=await Promise.all([page,guest].map(p=>p.evaluate(()=>movie.currentTime)));
  assert(positions.every(n=>n<84)&&Math.abs(positions[1]-positions[0])<0.7,JSON.stringify(positions));
  console.log('Resumed local HLS for both participants',positions);
  await page.click('#play');
  await guest.waitForFunction(()=>room.playback.phase==='paused'&&movie.paused);
  await page.click('#watchlist-open');
  await page.waitForSelector('.continue-card');
  assert.match(await page.textContent('.episode-time'),/^01:[12]/);
  assert.deepEqual(errors,[]);
  console.log('Search 3 + 3 + 1, quality, plan actions, phone layout, private guest suggestion, episode picker and resume OK');
}catch(e){
  for(const p of browser.contexts().flatMap(c=>c.pages())){
    console.log(errors,await p.locator('body').innerText().then(s=>s.slice(-460)).catch(()=>'-'));
    await shot(p,'watchlist-error');
  }
  throw e;
}finally{
  await browser.close();server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  await rm(dir,{recursive:true,force:true});
}
