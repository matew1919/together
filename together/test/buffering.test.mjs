import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {playbackPosition,setPlayback,updateGroupPlayback,readiness} from '../playback.mjs';

const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');

function setup() {
  const host={stream:true},friend={stream:true};
  const room={host:'host',members:new Map([['host',host],['friend',friend]])};
  setPlayback(room,'buffering',20,1000);
  function report(member,changes={}) {
    member.watch={sequence:room.playback.sequence,position:room.playback.position,duration:100,
      at:1000,bufferAhead:8,paused:true,blocked:false,waiting:false,...changes};
  }
  return {room,host,friend,report};
}

test('считаются только непрерывные загруженные данные вокруг текущей позиции',()=>{
  const values=[[0,22],[40,80]];
  const c=vm.createContext({movie:{currentTime:20,buffered:{length:2,start:i=>values[i][0],end:i=>values[i][1]}}});
  vm.runInContext(source.slice(source.indexOf('function bufferedAhead('),source.indexOf('function localTime(')),c);
  assert.equal(c.bufferedAhead(c.movie),2);
  values[1]=[22.1,29];
  assert.equal(c.bufferedAhead(c.movie),9);
});

test('старт ждёт всех подключённых зрителей и планируется на одно серверное время',()=>{
  const {room,host,friend,report}=setup();
  report(host);
  report(friend,{bufferAhead:2});
  assert.equal(updateGroupPlayback(room,1000),false);
  report(friend);
  assert.equal(updateGroupPlayback(room,1100),true);
  assert.equal(room.playback.phase,'playing');
  assert.ok(room.playback.at>1100);
  assert.equal(playbackPosition(room.playback,1100),20);
  assert.equal(playbackPosition(room.playback,room.playback.at+2000),22);
});

test('при небольшом запасе фильм идёт, при остановке у друга комната ждёт',()=>{
  const {room,host,friend,report}=setup();
  setPlayback(room,'playing',20,1000);
  report(host,{position:22,paused:false,at:3650});
  report(friend,{position:22,paused:false,at:3650,bufferAhead:2});
  assert.equal(updateGroupPlayback(room,3650),false);
  report(friend,{position:21.8,paused:false,at:3650,waiting:true,bufferAhead:0});
  assert.equal(updateGroupPlayback(room,3650),true);
  assert.equal(room.playback.phase,'buffering');
  assert.equal(room.playback.position,21.8);
});

test('повторная перемотка ждёт отчёты для новой позиции, даже если предыдущий отчёт был свежим',()=>{
  const {room,host,friend,report}=setup();
  report(friend);
  setPlayback(room,'buffering',91,1100);
  report(host,{at:1200});
  assert.equal(updateGroupPlayback(room,1200),false);
  report(friend,{position:20,at:1200});
  assert.equal(updateGroupPlayback(room,1200),false);
  report(friend,{at:1200});
  assert.equal(updateGroupPlayback(room,1200),true);
});

test('в конце учитывается оставшееся время, а вышедший зритель не блокирует просмотр',()=>{
  const {room,host,friend,report}=setup();
  friend.stream=null;
  setPlayback(room,'buffering',98,1000);
  report(host,{bufferAhead:2});
  assert.equal(updateGroupPlayback(room,1000),true);
});

test('комната ждёт, пока зритель разрешит воспроизведение в браузере',()=>{
  const {room,host,friend,report}=setup();
  report(host);
  report(friend,{blocked:true});
  assert.equal(updateGroupPlayback(room,1200),false);
  report(friend);
  assert.equal(updateGroupPlayback(room,1200),true);
});

test('пауза у зрителя ставит на ожидание всю комнату',()=>{
  const {room,host,friend,report}=setup();
  setPlayback(room,'playing',20,1000);
  report(host,{position:23,paused:false,at:4650});
  report(friend,{position:22.8,paused:true,at:4650});
  assert.equal(updateGroupPlayback(room,4650),true);
  assert.equal(room.playback.phase,'buffering');
  assert.equal(room.playback.position,22.8);
});

test('обрыв у зрителя удерживает комнату до нового отчёта после переподключения',()=>{
  const {room,host,friend,report}=setup();
  setPlayback(room,'playing',20,1000);
  friend.present=true;
  friend.stream=null;
  assert.equal(updateGroupPlayback(room,3000),true);
  report(host,{at:3000});
  report(friend,{at:3000});
  assert.equal(updateGroupPlayback(room,3000),false);
  friend.stream=true;
  friend.watch=null;
  assert.equal(updateGroupPlayback(room,3100),false);
  report(friend,{at:3200});
  assert.equal(updateGroupPlayback(room,3200),true);
});

test('комната ждёт зрителя, переставшего отправлять отчёты при открытом канале',()=>{
  const {room,host,friend,report}=setup();
  setPlayback(room,'playing',20,1000);
  report(host,{position:27,paused:false,at:8650});
  report(friend,{position:21,paused:false,at:2650});
  assert.equal(updateGroupPlayback(room,8650),true);
  assert.equal(room.playback.phase,'buffering');
  assert.equal(room.playback.position,21);
});

function frameFixture(){
  const movie={currentTime:0,paused:true,readyState:2,buffered:{length:1,start:()=>0,end:()=>30.8}};
  const c=vm.createContext({movie,room:{video:{},playback:{phase:'buffering',sequence:2,position:0,rate:1}},
    sourceLoading:false,sourceFailed:false,autoplayBlocked:false,unlocking:false,frameRecovery:null});
  vm.runInContext(source.slice(source.indexOf('function bufferedAhead('),source.indexOf('function localTime('))+
    source.slice(source.indexOf('function needsFrameClick('),source.indexOf('async function shareWatchPosition(')),c);
  return c;
}

test('полный буфер без декодированного кадра не запускает группу до фактической готовности',()=>{
  const {room,host,friend,report}=setup();
  report(host);
  report(friend,{waiting:true,readyState:2,bufferAhead:30.8});
  assert.equal(readiness(room.playback,friend.watch,1000),'decoding');
  assert.equal(updateGroupPlayback(room,1000),false);
  report(friend,{waiting:false,readyState:4,bufferAhead:30.8});
  assert.equal(updateGroupPlayback(room,1100),true);
});

test('если кадр не появляется, одна локальная перемотка и затем кнопка запуска',()=>{
  const c=frameFixture();
  c.recoverBufferedFrame(1534,0);
  c.recoverBufferedFrame(1534,1300);
  assert.equal(c.movie.currentTime,.08);
  assert.equal(c.room.playback.position,0);
  c.movie.currentTime=.09;
  c.recoverBufferedFrame(1534,5200);
  assert.equal(c.movie.currentTime,.09);
  assert.equal(c.needsFrameClick(),true);
  c.movie.readyState=4;
  c.recoverBufferedFrame(1534,5400);
  assert.equal(c.needsFrameClick(),false);
  assert.equal(c.frameRecovery,null);
});

test('неподготовленный буфер, пауза и перемотка не вызывают попытку сдвига',()=>{
  for(const modify of [c=>c.movie.buffered.end=()=>2,c=>c.movie.seeking=true,c=>c.room.playback.phase='paused',
    c=>c.autoplayBlocked=true,c=>c.sourceLoading=true,c=>c.movie.readyState=4]){
    const c=frameFixture();
    modify(c);
    for(const now of [0,1300,6000])c.recoverBufferedFrame(1534,now);
    assert.equal(c.movie.currentTime,0);
    assert.equal(c.needsFrameClick(),false);
  }
});

test('запрет автозапуска гостю не останавливает остальных, потеря связи всё ещё учитывается',()=>{
  const {room,host,friend,report}=setup();
  room.video={version:'v'};
  const blocked={blocked:true,gestureRequired:true,version:'v',paused:true};
  report(host);
  report(friend,blocked);
  assert.equal(updateGroupPlayback(room,1100),true);
  assert.equal(room.playback.phase,'playing');
  report(host,{paused:false,at:4000});
  report(friend,{...blocked,at:4000});
  assert.equal(updateGroupPlayback(room,4000),false);
  friend.present=true;friend.stream=null;
  assert.equal(updateGroupPlayback(room,4050),true);
  assert.equal(room.playback.phase,'buffering');
  friend.stream=true;
  report(friend,{at:5000});
  report(host,{...blocked,at:5000});
  assert.equal(updateGroupPlayback(room,5100),false);
});

test('новый зритель догоняет текущий просмотр до 10 секунд, общий старт всё равно синхронный',()=>{
  const {room,host,friend,report}=setup();
  setPlayback(room,'playing',20,1000);
  friend.joiningPlayback={sequence:room.playback.sequence,until:14000};
  report(host,{paused:false,at:12000});
  report(friend,{waiting:true,bufferAhead:0,at:12000});
  assert.equal(updateGroupPlayback(room,12000),false);
  assert.equal(updateGroupPlayback(room,14000),true);
  assert.equal(room.playback.phase,'buffering');
  report(host,{at:14100});
  assert.equal(updateGroupPlayback(room,14100),false);
});

test('приостановка вкладки зрителя в PiP не останавливает остальных, обычное ожидание возвращается после выхода',()=>{
  const {room,host,friend,report}=setup();
  room.video={version:'v1'};
  report(host);
  report(friend,{pictureInPicture:true,version:'v1',waiting:true,bufferAhead:0});
  assert.equal(updateGroupPlayback(room,1000),true);
  report(host,{at:9000,paused:false,position:27});
  assert.equal(updateGroupPlayback(room,9000),false);
  friend.stream=null;friend.present=true;friend.disconnectedAt=9000;
  assert.equal(updateGroupPlayback(room,9100),false);
  friend.stream=true;
  report(friend,{pictureInPicture:false,version:'v1',waiting:true,bufferAhead:0,at:9150});
  assert.equal(updateGroupPlayback(room,9150),true);
  assert.equal(room.playback.phase,'buffering');
});
test('PiP не отменяет ожидание ведущего и не переносится на новый фильм',()=>{
  const {room,host,friend,report}=setup();
  room.video={version:'v2'};
  report(host,{pictureInPicture:true,version:'v2',waiting:true});
  report(friend);
  assert.equal(updateGroupPlayback(room,1000),false);
  report(host);
  report(friend,{pictureInPicture:true,version:'v1',waiting:true});
  assert.equal(updateGroupPlayback(room,1000),false);
});
