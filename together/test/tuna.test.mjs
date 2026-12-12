import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile,readFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {tunaOptions,forwarding,tunaProblem,checkTuna} from '../tuna.mjs';

test('Tuna accepts only the advertised HTTPS endpoint, not hints or lookalike domains',()=>{
  const first='https://test-127-0-0-1.a.2na.am';
  assert.equal(forwarding('\u001b[32mINFO[14:32:00]\u001b[0m Forwarding '+first+' -> 127.0.0.1:8000'),first);
  assert.equal(forwarding('Forwarding https://my-room.a.tuna.free/ → http://localhost:9000'),'https://my-room.a.tuna.free');
  assert.equal(forwarding('Forwarding https://test.ru.tuna.am -> 127.0.0.1:3000'),'https://test.ru.tuna.am');
  for(const text of ['Your permanent free domain: https://reserved.a.tuna.free',
    'Forwarding http://room.a.2na.am','Forwarding https://room.a.tuna.free.other.test',
    'Forwarding https://room.a.2na.am@other.test','Forwarding https://room.a.2na.am?key=test',
    'Forwarding https://my.tuna.am','Forwarding https://127.0.0.1'])assert.equal(forwarding(text),null);
  assert.equal(tunaProblem('Command requires authentication'),'login');
  assert.equal(tunaProblem('Session expired or revoked'),'login');
  assert.equal(tunaProblem('Tunnel limit reached'),'limit');
  assert.equal(tunaProblem('Subdomain already reserved'),'subdomain');
  assert.equal(tunaProblem('network unreachable'),null);
});

test('Tuna CLI supports a saved name or a dynamic address and never puts a key in argv',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'together-options-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const args=await tunaOptions(dir,12345,{TUNA_API_KEY:'sample-key'});
  assert.deepEqual(args.slice(0,2),['http','127.0.0.1:12345']);
  assert(args.includes('--inspect=false'));
  assert(!args.join(' ').includes('sample-key'));
  assert(!args.some(arg=>arg.startsWith('--subdomain')||arg.startsWith('--location')));
  await writeFile(path.join(dir,'tuna-subdomain'),'guest-room\n');
  assert((await tunaOptions(dir,12345,{})).includes('--subdomain=guest-room'));
  assert((await tunaOptions(dir,12345,{TUNA_SUBDOMAIN:'room2'})).includes('--subdomain=room2'));
  await assert.rejects(tunaOptions(dir,12345,{TUNA_SUBDOMAIN:'https://foo.a.tuna.free'}),/поддомена/);
});

test('A valid ping cannot hide a truncated script, a rate limit or a different server',async t=>{
  let status=200,marker='ours',body='short';
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(options.redirect,'error');
    return url.endsWith('/api/time')?Response.json({now:1},{status,headers:{'X-Together-Instance':marker}}):new Response(body);
  });
  const check=()=>checkTuna('https://example.invalid','ours',Buffer.from('complete'));
  assert.equal((await check()).reason,'incomplete_script');
  body='complete';
  assert.equal(await check(),null);
  marker='other';
  assert.equal((await check()).reason,'wrong_instance');
  status=429;
  assert.equal((await check()).status,429);
});

const share=fileURLToPath(new URL('../share.mjs',import.meta.url));
async function until(fn){
  for(let i=0;i<125;i++){
    const result=await fn();
    if(result)return result;
    await wait(50);
  }
  throw new Error('Timed out waiting for launcher');
}

// Public URLs are mapped to a second loopback port in the test process.
// No Tuna binary, login, internet access or live Together data is needed.
async function launcher(t,program){
  const dir=await mkdtemp(path.join(tmpdir(),'together-share-'));
  const cli=path.join(dir,'mock-tuna.mjs'),shim=path.join(dir,'network.mjs');
  await writeFile(cli,'#!/usr/bin/env node\n'+program,{mode:0o700});
  await writeFile(shim,[
    "import {readFileSync} from 'node:fs';",
    "const request=globalThis.fetch;",
    "globalThis.fetch=(input,opts)=>{",
    "  const url=new URL(input);",
    "  if(url.hostname.endsWith('.a.2na.am'))return request('http://'+readFileSync('target','utf8')+url.pathname,opts);",
    "  if(url.hostname!=='127.0.0.1')throw new Error('unexpected host');",
    "  return request(input,opts);",
    "};"
  ].join('\n'));
  const env={...process.env,DATA_DIR:dir,PORT:'0',TUNA_BIN:cli,TUNA_SUBDOMAIN:'',TUNA_API_KEY:'fake-key',TUNA_WEBDAV:dir};
  delete env.ICE_SERVERS;
  const proc=spawn(process.execPath,['--import',shim,share],{cwd:dir,env,stdio:['ignore','pipe','pipe']});
  const closed=once(proc,'close');
  t.after(async()=>{
    if(proc.exitCode===null&&proc.signalCode===null)proc.kill();
    await closed;
    await rm(dir,{recursive:true,force:true});
  });
  let output='';
  for(const stream of [proc.stdout,proc.stderr])stream.on('data',part=>output+=part);
  const local=await until(()=>output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]);
  return {local,dir,output:()=>output,address:()=>fetch(local+'/api/address').then(r=>r.json())};
}

test('Two Tuna sessions, a local owner and guest SSE on the same server',{skip:process.platform==='win32'},async t=>{
  const app=await launcher(t,[
    "import {writeFileSync,existsSync} from 'node:fs';",
    "if(process.env.TUNA_WEBDAV||process.argv[2]!=='http'||!process.argv.includes('--inspect=false'))process.exit(2);",
    "const retry=existsSync('target');",
    "writeFileSync('target',process.argv[3]);",
    "console.error('not for logs',process.env.TUNA_API_KEY);",
    "console.log('INFO Forwarding https://'+(retry?'second':'first')+'.a.2na.am -> '+process.argv[3]);",
    "const timer=setInterval(()=>{if(!retry&&existsSync('disconnect'))clearInterval(timer);},50);"
  ].join('\n'));
  await until(async()=>(await app.address()).url==='https://first.a.2na.am');
  const second=spawn(process.execPath,[share],{
    cwd:app.dir,env:{...process.env,DATA_DIR:app.dir,PORT:new URL(app.local).port,TUNA_BIN:path.join(app.dir,'missing')},
    timeout:5000
  });
  let message='';
  second.stdout.on('data',chunk=>message+=chunk);
  assert.equal((await once(second,'close'))[0],0);
  assert.match(message,/Together уже запущен/);
  const guest='http://'+await readFile(path.join(app.dir,'target'),'utf8');
  assert.notEqual(guest,app.local);
  const config=origin=>fetch(origin+'/api/config').then(r=>r.json());
  assert.equal((await config(app.local)).localSourceOwner,true);
  assert.equal((await config(guest)).localSourceOwner,false);
  const owner=await fetch(app.local+'/api/rooms',{method:'POST',body:'{}'}).then(r=>r.json());
  const room=guest+'/api/rooms/'+owner.room;
  const friend=await fetch(room+'/join',{method:'POST',headers:{Origin:'https://first.a.2na.am'},body:'{}'}).then(r=>r.json());
  const controller=new AbortController();
  try{
    const events=await fetch(room+'/events',{headers:{Authorization:'Bearer '+friend.token},signal:controller.signal});
    assert.equal(events.status,200);
    const first=await events.body.getReader().read();
    assert.match(Buffer.from(first.value).toString(),/event: state/);
    await writeFile(path.join(app.dir,'disconnect'),'');
    await until(async()=>!(await app.address()).url);
    await until(async()=>(await app.address()).url==='https://second.a.2na.am');
    assert.equal((await fetch(room+'/session',{method:'HEAD',headers:{Authorization:'Bearer '+friend.token}})).status,204);
  }finally{controller.abort();}
  assert(!app.output().includes('fake-key'));
  for(const file of await readdir(path.join(app.dir,'logs'))){
    assert(!(await readFile(path.join(app.dir,'logs',file),'utf8')).includes('fake-key'));
  }
});

test('A missing login keeps local Together usable and does not publish a broken link',{skip:process.platform==='win32'},async t=>{
  const app=await launcher(t,"console.error('Not logged in');process.exitCode=1;");
  await until(async()=>/tuna login/.test((await app.address()).notice));
  assert.equal((await app.address()).url,null);
  assert.equal((await fetch(app.local+'/app.js')).status,200);
});
