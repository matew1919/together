import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const rtc=source.slice(source.indexOf('function summarizeCandidate('),source.indexOf('async function connectionReport()'))+source.slice(source.indexOf('function outgoingMedia()'),source.indexOf('\nfunction deviceError('));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
class Stream {getTracks(){return [];}getVideoTracks(){return [];}addTrack(){}removeTrack(){}}
class Peer {
  constructor(){this.signalingState='stable';this.connectionState='new';this.transceivers=[];this.candidates=[];}
  addTransceiver(kind){this.transceivers.push({receiver:{track:{kind}},sender:{async replaceTrack(){},setStreams(){}}});}
  getTransceivers(){return this.transceivers;}
  async setLocalDescription(){this.localDescription={type:this.remoteDescription?.type==='offer'?'answer':'offer',sdp:'test'};this.signalingState=this.localDescription.type==='offer'?'have-local-offer':'stable';}
  async setRemoteDescription(value){assert.equal(this.busy,undefined,'remote descriptions must not overlap');this.busy=true;await delay(5);this.remoteDescription=value;this.signalingState=value.type==='offer'?'have-remote-offer':'stable';if(value.type==='offer'&&!this.transceivers.length){for(const kind of ['audio','video','video','audio'])this.addTransceiver(kind);}delete this.busy;}
  async addIceCandidate(candidate){assert.equal(this.busy,undefined,'ICE must wait for remote description');assert.ok(this.remoteDescription);this.candidates.push(candidate);}
}
function client(id,deliver){const context={session:{id},config:{iceServers:[]},peers:new Map(),displayCapture:null,media:new Stream(),MediaStream:Stream,RTCPeerConnection:Peer,console,setInterval(){},refreshPeerStatus(){},attach(){},command:async(action,payload)=>{deliver(id,payload);}};vm.createContext(context);vm.runInContext(rtc,context);return context;}
test('потерянное сообщение до подключения друга не мешает согласованию',async()=>{
 const contexts={},pending=[],sent=[];let error;
 const deliver=(from,{to,signal})=>{sent.push({from,to,signal});if(!contexts[to])return;queueMicrotask(()=>{const promise=contexts[to].signal(from,signal).catch(e=>{error=e;});pending.push(promise);});};
 contexts.a=client('a',deliver);contexts.a.makePeer('b');
 // Old participant's initial hello is dropped because the friend is not connected yet.
 await contexts.a.peers.get('b').pc.onnegotiationneeded();
 assert.equal(sent.filter(message=>message.signal.description).length,0);
 contexts.b=client('b',deliver);contexts.b.makePeer('a');
 for(let i=0;i<30;i++){await delay(5);if(contexts.b.peers.get('a').pc.localDescription?.type==='answer')break;}
 await Promise.all(pending);if(error)throw error;
 assert.equal(sent.filter(message=>message.signal.description?.type==='offer').length,1);
 assert.equal(contexts.a.peers.get('b').pc.remoteDescription.type,'answer');
 assert.equal(contexts.b.peers.get('a').pc.getTransceivers().length,4);
});
test('кандидат ICE ждёт завершения установки удалённого описания',async()=>{
 const c=client('z',()=>{});const p=c.makePeer('a');
 await Promise.all([c.signal('a',{description:{type:'offer',sdp:'test'}}),c.signal('a',{candidate:{candidate:'test-candidate'}})]);
 assert.equal(p.pc.candidates.length,1);
});

test('запоздалое начало стрима не отменяет остановку, повторы получают подтверждение',async()=>{
  const acks=[];
  const c=client('z',(_, {signal})=>{if(signal.screenAck)acks.push(signal.screenAck);});
  const peer=c.makePeer('a');
  await c.signal('a',{screenActive:true,screenRevision:1});
  assert.equal(peer.screenActive,true);
  await c.signal('a',{screenActive:false,screenRevision:2});
  await c.signal('a',{screenActive:false,screenRevision:2});
  await c.signal('a',{screenActive:true,screenRevision:1});
  await c.signal('a',{hello:true,screenActive:true});
  assert.equal(peer.screenActive,false);
  assert.deepEqual(acks,[1,2,2,1]);

  peer.pendingScreen={screenActive:false,screenRevision:4};
  await c.signal('a',{screenAck:3});
  assert.equal(peer.pendingScreen.screenRevision,4);
  await c.signal('a',{screenAck:4});
  assert.equal(peer.pendingScreen,null);
});

test('позднее сообщение о включении камеры не скрывает аватар после выключения',async()=>{
  const c=client('z',()=>{}),peer=c.makePeer('a');
  await c.signal('a',{screenActive:false,screenRevision:5,cameraActive:true});
  assert.equal(peer.cameraActive,true);
  await c.signal('a',{screenActive:false,screenRevision:6,cameraActive:false});
  await c.signal('a',{screenActive:false,screenRevision:5,cameraActive:true});
  await c.signal('a',{hello:true,screenActive:false,cameraActive:true});
  assert.equal(peer.cameraActive,false);
});
