import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createConnection} from 'node:net';
import {directTuna} from '../tuna.mjs';
import {networkInterfaces} from 'node:os';
import {existsSync} from 'node:fs';

const iface=Object.keys(networkInterfaces()).find(name=>/^en\d+$/.test(name));
const skip=process.platform!=='darwin'||!iface||!existsSync('/usr/bin/python3');

test('local Tuna connector rejects other apps and exits with its parent pipe',{skip,timeout:10000},async t=>{
  const relay=await directTuna(iface);
  const closed=once(relay.child,'exit');
  t.after(()=>relay.child.kill());
  const url=new URL(relay.url);
  assert.equal(url.hostname,'127.0.0.1');
  const attempt=async (password,host,port=443)=>{
    const client=createConnection({host:url.hostname,port:Number(url.port)});
    await once(client,'connect');
    const field=s=>Buffer.concat([Buffer.from([s.length]),Buffer.from(s)]);
    const request=Buffer.concat([Buffer.from([5,1,2,1]),field('together'),field(password),
      Buffer.from([5,1,0,3]),field(host),Buffer.from([port>>8,port&255])]);
    client.write(request);
    const bytes=[];
    for await(const packet of client)bytes.push(...packet);
    return bytes;
  };
  assert.deepEqual(await attempt('bad','api.tuna.am'),[5,2,1,1]);
  assert.deepEqual((await attempt(url.password,'api.tuna.am.evil.invalid')).slice(0,6),[5,2,1,0,5,2]);
  assert.deepEqual(await attempt(url.password,'api.tuna.am',80),[5,2,1,0]);
  relay.close();
  assert.deepEqual(await closed,[0,null]);
});
