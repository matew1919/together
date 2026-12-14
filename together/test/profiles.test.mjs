import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {identity,ponies} from '../ponies.mjs';
import {createApp} from '../server.mjs';

test('портрет закреплён за персонажем, занятые и предыдущий пони исключены',()=>{
  assert.ok(ponies.size>=16&&ponies.size<=24);
  assert.equal(new Set([...ponies.values()].map(p=>p.name)).size,ponies.size);
  const members=new Map();
  for(const {key,name,frame} of ponies.values()){
    assert.match(key,/^\d+\.(png|jpg)$/);
    assert.match(name,/^[A-Za-z '’.-]+$/);
    assert.ok(frame.every(Number.isFinite));
    assert.deepEqual(identity(members,{name:'  ',avatar:key}),{name,avatar:key,pony:true});
    assert.notEqual(identity(members,{avoid:key,avatar:key}).avatar,key);
  }
  const typed=identity(members,{name:'  fLuttershy  '});
  assert.equal(ponies.get(typed.avatar).name,'Fluttershy');
  assert.equal(typed.pony,false);
  members.set(1,typed);
  assert.notEqual(identity(members,{avatar:typed.avatar}).name,'Fluttershy');
  assert.notEqual(identity(members,{},typed).avatar,typed.avatar);
});

test('explicit portrait stays put for custom and automatic names',()=>{
  const members=new Map();
  const original=identity(members,{name:'Rarity'});
  members.set(1,original);
  const avatar=[...ponies.keys()].find(key=>key!==original.avatar);
  const named=identity(members,{name:'Rarity',avatar},original);
  assert.deepEqual(named,{name:'Rarity',avatar,pony:false});
  assert.deepEqual(identity(members,{name:'',avatar},original),{avatar,name:ponies.get(avatar).name,pony:true});
  assert.deepEqual(identity(new Map(),named),named);
});

test('ведущий и семь одновременных входов, смена имени, удаление и перезапуск',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'together-profiles-'));
  process.env.DATA_DIR=dir;
  let server,base;
  async function start(){
    server=await createApp();
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    base='http://127.0.0.1:'+server.address().port;
  }
  async function stop(){
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
  t.after(async()=>{if(server?.listening)await stop();await rm(dir,{recursive:true,force:true});});
  await start();
  async function post(route,data,member,status=200){
    const headers={'Content-Type':'application/json'};
    if(member)headers.Authorization='Bearer '+member.token;
    const res=await fetch(base+route,{method:'POST',headers,body:JSON.stringify(data)});
    assert.equal(res.status,status,route);
    return res.json();
  }
  const host=await post('/api/rooms',{},null,201);
  const prefix='/api/rooms/'+host.room;
  const guests=await Promise.all(Array.from({length:7},()=>post(prefix+'/join',{avatar:host.avatar})));
  const all=[host,...guests];
  assert.equal(new Set(all.map(m=>m.name)).size,8);
  assert.equal(new Set(all.map(m=>m.avatar)).size,8);
  assert.ok(all.every(m=>m.pony&&m.name===ponies.get(m.avatar).name));
  await post(prefix+'/join',{},null,409);
  await post(prefix+'/profile',{name:'Alice'},null,401);
  await post(prefix+'/profile',{name:host.name.toLowerCase()},guests[0],409);
  await post(prefix+'/profile',{name:{}},guests[0],400);
  const renamed=await post(prefix+'/profile',{name:'  Алиса  ',id:host.id},guests[0]);
  assert.equal(renamed.name,'Алиса');
  assert.equal(renamed.pony,false);
  assert.equal(renamed.avatar,guests[0].avatar);
  const next=await post(prefix+'/profile',{name:''},guests[0]);
  assert.ok(next.pony&&!all.some(m=>m.avatar===next.avatar));
  await post(prefix+'/profile',{name:'Alice',avatar:host.avatar},guests[0],409);
  await post(prefix+'/profile',{name:'Alice',avatar:'bogus'},guests[0],400);
  const changed=await post(prefix+'/profile',{name:'Alice',avatar:guests[0].avatar},guests[0]);
  assert.deepEqual(changed,{name:'Alice',avatar:guests[0].avatar,pony:false});
  assert.deepEqual(await post(prefix+'/profile',{name:'',avatar:next.avatar},guests[0]),next);
  const removed=guests[1];
  await post(prefix+'/kick',{id:removed.id},host);
  await post(prefix+'/join',{token:removed.token},null,410);
  await stop();
  await start();
  const resumed=await post(prefix+'/join',{token:guests[0].token});
  assert.deepEqual(resumed,{...guests[0],...next});
  assert.deepEqual(await post(prefix+'/join',{token:host.token}),host);
  await post(prefix+'/join',{token:removed.token},null,410);
  for(const {key} of ponies.values()){
    const url=base+'/avatars/'+key;
    const res=await fetch(url);
    assert.equal(res.status,200);
    assert.equal(res.headers.get('content-type'),key.endsWith('.png')?'image/png':'image/jpeg');
    assert.match(res.headers.get('cache-control'),/max-age/);
    const bytes=Buffer.from(await res.arrayBuffer());
    assert.ok(bytes.length>1000);
    assert.equal(bytes[0],key.endsWith('.png')?137:255);
    assert.equal((await fetch(url,{headers:{'If-None-Match':res.headers.get('etag')}})).status,304);
  }
  assert.equal((await fetch(base+'/avatars/unknown.png')).status,404);
});
