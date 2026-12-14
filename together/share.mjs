import {spawn} from 'node:child_process';
import {once} from 'node:events';
import http from 'node:http';
import {existsSync} from 'node:fs';
import {createInterface as prompt} from 'node:readline/promises';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {checkTuna,directTuna,forwarding,guestPort,tunaOptions,tunaProblem} from './tuna.mjs';
import path from 'node:path';
import {createApp} from './server.mjs';

function openBrowser(url) {
  if(!process.argv.includes('--open'))return;
  const command=process.platform==='darwin'?'open':process.platform==='linux'?'xdg-open':null;
  if(!command)return;
  spawn(command,[url],{stdio:'ignore'}).on('error',()=>console.warn('Открой адрес в браузере вручную: '+url));
}
const data=path.resolve(process.env.DATA_DIR||fileURLToPath(new URL('.data',import.meta.url)));
const port=Number(process.env.PORT||3000);
const host='127.0.0.1';
const interactive=process.argv.includes('--open')&&process.stdin.isTTY;
const bin=path.join(data,'bin');
const installed=path.join(bin,process.platform==='win32'?'tuna.exe':'tuna');
let executable=process.env.TUNA_BIN||(existsSync(installed)?installed:'tuna');
let publicUrl=null,notice='Проверяем публичную ссылку Tuna…';
let tunnel,retry,guest,args,script,setup,question,stopping=false,attempt=0;
const offered=new Set();
const server=http.createServer();
const listening=once(server,'listening');
server.listen(port,host);
try {
  await listening;
} catch(error) {
  if(error.code!=='EADDRINUSE')throw error;
  const localUrl='http://'+host+':'+port;
  const existing=await fetch(localUrl+'/api/address',{signal:AbortSignal.timeout(2000)})
    .then(response=>response.ok?response.json():null).catch(()=>null);
  if(existing?.sharing===true) {
    console.log('Together уже запущен → '+localUrl+'\nДля обновления останови сервер в его окне через Ctrl+C и запусти снова.');
    openBrowser(localUrl);
    process.exitCode=0;
  } else {
    console.error('Порт '+port+' занят другим процессом. Освободи его или запусти Together с другим PORT.');
    process.exitCode=1;
  }
}

const messages={
  missing:'Клиент Tuna не найден. Установи tuna CLI и перезапусти Together.',
  login:'Нужно войти в Tuna. Выполни tuna login или проверь TUNA_API_KEY с правом запуска туннелей.',
  subdomain:'Имя Tuna недоступно. Проверь TUNA_SUBDOMAIN или файл .data/tuna-subdomain.',
  config:'Проверь версию tuna CLI и доступ к системному хранилищу ключей.',
  limit:'Достигнут лимит туннелей Tuna. Повторю попытку через минуту.'
};
async function offerSetup(problem){
  notice=messages[problem];
  console.warn(notice);
  if(problem==='missing')console.warn('https://tuna.am/docs/guides/install/install-cli/');
  if(!interactive||offered.has(problem)||stopping)return;
  const install=problem==='missing';
  if(install&&(process.platform!=='darwin'||process.env.TUNA_BIN))return;
  if(!install&&(problem!=='login'||process.env.TUNA_API_KEY))return;
  offered.add(problem);
  const terminal=question=prompt({input:process.stdin,output:process.stdout});
  terminal.on('SIGINT',stop);
  const answer=await terminal.question(install?
    'Скачать подписанный клиент Tuna в каталог '+bin+'? [д/Н] ':
    'Открыть вход в Tuna в браузере? [д/Н] ');
  terminal.close();question=null;
  if(stopping||!/^(д|да|y|yes)$/i.test(answer.trim()))return;
  const installer=fileURLToPath(new URL('install-tuna-mac.sh',import.meta.url));
  setup=install?spawn('/bin/sh',[installer,bin],{stdio:'inherit'}):spawn(executable,['login'],{stdio:'inherit'});
  const [code]=await once(setup,'close');
  setup=null;
  if(stopping)return;
  if(code!==0){console.warn(notice);return;}
  if(install)executable=installed;
  connect();
}

async function connect(){
  if(stopping||tunnel)return;
  notice='Проверяем публичную ссылку Tuna…';
  const env={...process.env,TUNA_TUI:'0'};
  // Keep options from a separate Tuna file server out of the Together tunnel.
  for(const name of ['TUNA_FILE_SERVER','TUNA_FILE_SERVER_SPA','TUNA_WEBDAV','TUNA_DOMAIN','TUNA_SUBDOMAIN'])delete env[name];
  let direct;
  if(process.platform==='darwin'&&executable===installed&&!env.TUNA_PROXY&&env.TOGETHER_TUNA_DIRECT!=='0'){
    try{
      direct=await directTuna(env.TOGETHER_TUNA_INTERFACE||'en0');
      if(stopping){direct.close();return;}
      env.TUNA_PROXY=direct.url;
    }catch{
      if(stopping)return;
      console.warn('Прямой маршрут недоступен. Проверь Python 3.9+ и интерфейс сети. Tuna использует обычный маршрут macOS.');
    }
  }
  const child=tunnel=spawn(executable,args,{stdio:['ignore','pipe','pipe'],env});
  if(direct){
    const interrupted=()=>{if(!stopping&&tunnel===child)child.kill();};
    if(direct.child.exitCode!==null||direct.child.signalCode)interrupted();
    else direct.child.once('exit',interrupted);
  }
  let candidate,problem,healthTimer,probe,failures=0;
  const deadline=setTimeout(()=>{
    console.warn('Tuna не выдала адрес за 45 секунд. Проверь подключение и вход в Tuna.');
    child.kill();
  },45000);
  async function check(){
    const current=probe=new AbortController();
    const timeout=setTimeout(()=>current.abort(new DOMException('Timeout','TimeoutError')),publicUrl?7000:20000);
    const error=await checkTuna(candidate,guest.instance,publicUrl?null:script,current.signal);
    clearTimeout(timeout);
    if(stopping||child!==tunnel||current!==probe)return;
    if(!error){
      failures=0;attempt=0;
      if(publicUrl!==candidate){
        publicUrl=candidate;notice=null;
        server.emit('diagnostic','tunnel_connected',{provider:'tuna',address:candidate});
        console.log('Публичный адрес → '+candidate+'\nСкопируй приглашение из комнаты.');
      }
    }else{
      server.emit('diagnostic','tunnel_health_failed',{address:candidate,...error});
      failures++;
      if(!publicUrl||error.reason==='wrong_instance'||failures>=3){
        publicUrl=null;
        notice=error.stage==='app'?'Скрипт Together не загрузился целиком через Tuna. Проверь сеть и DNS.':
          'Публичная ссылка Tuna временно недоступна. Повторяем проверку…';
        if(failures===1||failures===3)console.warn(notice);
      }
      // Give the CLI time to recover its session without losing the URL.
      // A client-side DNS failure or truncated script won't improve on restart.
      if(failures>=6&&(error.reason==='wrong_instance'||[404,502,503,504].includes(error.status))){child.kill();return;}
    }
    healthTimer=setTimeout(check,error?.status===429?60000:error?Math.min(15000,3000*failures):15000);
  }
  function receive(line){
    if(stopping||tunnel!==child)return;
    // Never log raw CLI output: it may contain credentials or room tokens.
    const next=forwarding(line);
    if(!next){
      if(!candidate||/error|fatal/i.test(line))problem??=tunaProblem(line);
      return;
    }
    if(next===candidate)return;
    clearTimeout(deadline);
    clearTimeout(healthTimer);
    probe?.abort();
    candidate=next;publicUrl=null;failures=0;problem=null;
    notice='Проверяем публичную ссылку Tuna…';
    check();
  }
  for(const input of [child.stdout,child.stderr])createInterface({input}).on('line',receive);
  child.on('error',error=>{
    problem=error.code==='ENOENT'?'missing':'config';
    server.emit('diagnostic','tunnel_error',{code:error.code});
  });
  child.on('close',(code,signal)=>{
    clearTimeout(deadline);
    clearTimeout(healthTimer);
    probe?.abort();
    tunnel=null;publicUrl=null;
    direct?.close();
    server.emit('diagnostic','tunnel_closed',{address:candidate,code,signal,problem,stopping});
    if(stopping)return;
    if(problem&&problem!=='limit'){
      offerSetup(problem).catch(()=>{if(!stopping)console.warn('Настройка Tuna не завершилась. '+messages[problem]);});
      return;
    }
    const delay=problem==='limit'?60000:Math.min(30000,1000*2**Math.min(5,attempt++));
    notice=messages[problem]||'Tuna отключилась. Следующая попытка через '+delay/1000+' с.';
    console.warn(notice);
    retry=setTimeout(connect,delay);
  });
}

function stop(){
  if(stopping)return;
  stopping=true;
  clearTimeout(retry);
  question?.close();
  setup?.kill();
  tunnel?.kill();
  guest?.close();
  server.close();
  server.closeAllConnections();
}
async function start(){
  try{
    await createApp({server,publicOrigin:()=>publicUrl,shareNotice:()=>notice,sharing:true});
    process.once('SIGINT',stop);
    process.once('SIGTERM',stop);
    const localUrl='http://'+host+':'+server.address().port;
    console.log('На этом компьютере → '+localUrl);
    openBrowser(localUrl);
    guest=await guestPort(server);
    const response=await fetch(localUrl+'/app.js',{signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw new Error('Не удалось прочитать локальный app.js');
    script=Buffer.from(await response.arrayBuffer());
    try{args=await tunaOptions(data,guest.port);}
    catch{notice=messages.subdomain;console.warn(notice);return;}
    console.log('Открываю публичную HTTPS-ссылку через Tuna…');
    connect();
  }catch(error){
    stop();
    throw error;
  }
}

if(server.listening)await start();
