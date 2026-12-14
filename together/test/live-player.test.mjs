import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const functionText=source.slice(source.indexOf('async function useQuality('),source.indexOf('function applyCatalog('));
test('growing source never falls back to raw file while HLS is preparing',async()=>{
 const changes=[],c=vm.createContext({nativeHls:false,session:{},version:'v',room:{video:{live:true}},streamCatalog:{variants:[]},currentStream:null,window:{},hlsUnavailable:false,movie:{canPlayType:()=>''},changeSource:(...args)=>changes.push(args),originalVideoUrl:()=>{throw Error('raw source must not be used');}});
 vm.runInContext(functionText,c);await c.useQuality('auto',true);assert.deepEqual(changes,[]);
});
test('loading HLS library for growing source does not request original file',async()=>{
 let loaded=0;
 const c=vm.createContext({nativeHls:false,session:{},version:'v',room:{video:{live:true}},streamCatalog:{variants:[{id:'360',ready:true,height:360}]},currentStream:null,window:{MediaSource:true},hlsUnavailable:false,loadHls:()=>loaded++,changeSource:()=>{throw Error('must wait for HLS library');}});
 vm.runInContext(functionText,c);await c.useQuality('auto',true);assert.equal(loaded,1);
});

test('auto waits for the lightweight rendition without a timer or raw transfer',async()=>{
  const changes=[],c=vm.createContext({nativeHls:false,session:{},version:'v',room:{video:{}},streamCatalog:{status:'queued',variants:[]},
    targetPosition:()=>0,currentStream:null,window:{},hlsUnavailable:false,movie:{canPlayType:()=>''},
    changeSource:(...args)=>changes.push(args),originalVideoUrl:()=>{throw Error('no raw source');}});
  vm.runInContext(functionText,c);await c.useQuality('auto',true);
  c.streamCatalog.variants=[{id:'source',ready:true},{id:'360',height:360,requested:true}];
  await c.useQuality('auto',true);assert.deepEqual(changes,[]);
});

test('native iPhone HLS uses the media playlist without loading HLS.js',async()=>{
  const changes=[],c=vm.createContext({nativeHls:true,streamPlayer:null,session:{},version:'v',room:{video:{live:true}},
    streamCatalog:{variants:[{id:'720',ready:true,height:720}]},currentStream:null,
    window:{ManagedMediaSource:true},movie:{canPlayType:()=> 'maybe'},mediaUrl:path=>path,
    changeSource:(...args)=>changes.push(args)});
  vm.runInContext(functionText,c);await c.useQuality('auto',true);
  assert.deepEqual(changes,[['auto:720','hls/v/720/index.m3u8',true]]);
});
