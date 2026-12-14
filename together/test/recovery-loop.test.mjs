import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const recovery=await readFile(new URL('../public/recovery.js',import.meta.url),'utf8');
function simulate(fetch){
  let next=0,connections=0;
  const timers=new Map(),notice={querySelector:()=>({})};
  const client=vm.createContext({
    window:{addEventListener(){}},document:{body:{classList:{toggle(){}}}},
    $:()=>notice,crypto,fetch,AbortSignal,
    room:{},session:{id:'alice'},events:{close(){}},connected:true,
    startTimer:null,reconnectTimer:null,reconnectReason:null,
    movie:{pause(){}},access(){},renderHostSelector(){},updateBufferDisplay(){},
    mediaUrl:()=>'/session',connect(){connections++;},
    setTimeout(fn,delay){timers.set(++next,{fn,delay});return next;},
    clearTimeout(id){timers.delete(id);},setInterval(){}
  });
  vm.runInContext(recovery,client);
  const tick=async()=>{
    assert.equal(timers.size,1);
    const [id,{fn,delay}]=timers.entries().next().value;
    timers.delete(id);
    await fn();
    return delay;
  };
  return {client,timers,tick,connections:()=>connections};
}

test('при продолжительном сбое остаётся один цикл попыток с интервалом до 8 секунд',async()=>{
  let n=0;
  const room=simulate(async()=>{
    n++;
    if(n===15)return new Response(null,{status:204});
    if(n%2)throw new TypeError('offline');
    return new Response(null,{status:n%4===0?401:503});
  });
  const delays=[];
  for(let i=0;i<15;i++){
    room.client.reconnect('events_closed');
    room.client.reconnect('watch_network');
    delays.push(await room.tick());
  }
  assert.deepEqual(delays,[500,1000,2000,4000,...Array(11).fill(8000)]);
  assert.equal(room.connections(),1);
  assert.equal(room.timers.size,0);
  assert.equal(room.client.session.id,'alice');
});

test('выход отменяет повторный вход даже при запоздавшем ответе сервера',async()=>{
  let finish;
  const room=simulate(()=>new Promise(resolve=>{finish=resolve;}));
  room.client.reconnect();
  const pending=room.tick();
  room.client.cancelRecovery();
  finish(new Response(null,{status:204}));
  await pending;
  assert.equal(room.connections(),0);
  assert.equal(room.timers.size,0);
});

test('удалённый участник при обрыве SSE не входит заново',async()=>{
  const room=simulate(async()=>new Response(null,{status:410,headers:{'X-Together':'1'}}));
  let removed=false;
  room.client.removedFromRoom=()=>{removed=true;room.client.cancelRecovery();};
  room.client.reconnect('events_closed');
  await room.tick();
  assert(removed);assert.equal(room.timers.size,0);assert.equal(room.connections(),0);
});
