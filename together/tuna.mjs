import http from 'node:http';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {stripVTControlCharacters} from 'node:util';

const label=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const zones=['a.2na.am','a.tuna.free','ru.tuna.am','nl.tuna.am'];

// The only consumer of this one-time URL is our own Tuna process.
export async function directTuna(iface='en0'){
  const file=fileURLToPath(new URL('./macos/tuna-direct.py',import.meta.url));
  const child=spawn('/usr/bin/python3',['-I','-B','-X','utf8',file,iface],{
    env:{PATH:'/usr/bin:/bin'},stdio:['pipe','pipe','inherit']
  });
  const lines=createInterface({input:child.stdout});
  const timer=setTimeout(()=>child.kill(),5000);
  try{
    const url=await new Promise((resolve,reject)=>{
      lines.once('line',resolve);
      child.once('error',reject);
      child.once('exit',()=>reject(new Error('Tuna direct unavailable')));
    });
    if(!/^socks5:\/\/together:[a-f0-9]{48}@127\.0\.0\.1:\d+$/.test(url))throw new Error('Invalid connector');
    return {url,child,close:()=>child.stdin.end()};
  }catch(error){
    child.kill();
    throw error;
  }finally{
    lines.close();
    clearTimeout(timer);
  }
}

export async function tunaOptions(data,port,env=process.env){
  let name=env.TUNA_SUBDOMAIN;
  if(name===undefined){
    try{name=await readFile(path.join(data,'tuna-subdomain'),'utf8');}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
  name=name?.trim().toLowerCase();
  if(name&&!label.test(name))throw new Error('Укажи только имя поддомена Tuna без https:// и доменной зоны.');
  const args=['http','127.0.0.1:'+port,'--inspect=false','--https-redirect','--log=stdout','--log-level=info','--log-format=text'];
  if(name)args.push('--subdomain='+name);
  return args;
}

// Only the Forwarding record is an invitation. The CLI also prints links to
// the dashboard, documentation and an unused permanent domain.
export function forwarding(line){
  const match=stripVTControlCharacters(line).match(/\bForwarding\s+(https:\/\/[a-z0-9.-]+)\/?(?=\s|$)/i);
  if(!match)return null;
  const host=match[1].slice(8).toLowerCase();
  const [name,...rest]=host.split('.');
  if(!label.test(name)||!zones.includes(rest.join('.')))return null;
  return 'https://'+host;
}

export function tunaProblem(line){
  if(/not logged in|requires authentication|login required|run ['`"]?tuna login|session expired|session .{0,12}revoked|token (expired|deleted)|(?:incorrect|unknown|invalid) (?:token|api key)|cannot start tunnels|api key (?:required|is required)|unauthenticated|не выполнен вход|войдите в аккаунт/i.test(line))return 'login';
  if(/tunnel limit reached|token limit reached|too many tunnels|active tunnels limit|исчерпан лимит по туннелям/i.test(line))return 'limit';
  if(/(?:subdomain|domain).{0,50}(?:reserved|already|unavailable|not found|not allowed|invalid|taken|in use)|not your (?:sub)?domain/i.test(line))return 'subdomain';
  if(/unknown flag|unknown command|system keyring (is unavailable|did not respond)|client version is too old/i.test(line))return 'config';
  return null;
}

// A tunnel client can rewrite Host to localhost. Keep public requests on a
// separate listener so even a rewritten request never owns the Mac's library.
export async function guestPort(server){
  const instance=randomUUID();
  const guest=http.createServer((req,res)=>{
    req.headers['x-forwarded-for']='tuna';
    if(req.url==='/api/time')res.setHeader('X-Together-Instance',instance);
    server.emit('request',req,res);
  });
  guest.requestTimeout=0;
  guest.listen(0,'127.0.0.1');
  await once(guest,'listening');
  return {port:guest.address().port,instance,close(){
    guest.close();
    guest.closeAllConnections();
  }};
}

export async function checkTuna(origin,instance,expectedScript,signal){
  // Fail closed if an old link now points at a different instance.
  const options={redirect:'error',cache:'no-store',headers:{'tuna-skip-browser-warning':'1'},signal};
  let stage='time';
  try{
    const time=await fetch(origin+'/api/time',options);
    if(!time.ok||time.headers.get('x-together-instance')!==instance){
      await time.body?.cancel();
      return {stage,status:time.status,reason:time.ok?'wrong_instance':'http'};
    }
    if(!Number.isFinite((await time.json()).now))return {stage,reason:'invalid_time'};
    // A tiny JSON response can succeed while scripts are cut off mid-download.
    if(expectedScript){
      stage='app';
      const script=await fetch(origin+'/app.js',options);
      if(!script.ok){await script.body?.cancel();return {stage,status:script.status,reason:'http'};}
      const bytes=Buffer.from(await script.arrayBuffer());
      if(!expectedScript.equals(bytes))return {stage,reason:'incomplete_script',bytes:bytes.length};
    }
    return null;
  }catch(error){return {stage,reason:error.cause?.code||error.name};}
}
