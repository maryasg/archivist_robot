import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as THREE from '../vendor/three/three.module.js';
const source = fs.readFileSync(new URL('../js/ar.js', import.meta.url), 'utf8');
const start = source.indexOf('function withTimeout(');
const end = source.indexOf('\nfunction makeRobot(');
const disposeStart = source.indexOf('function disposeEngine(');
const disposeEnd = source.indexOf('\nfunction stopSession(', disposeStart);
let mediaHandler;
class Video extends EventTarget {
  constructor(){ super(); this.style={}; this.readyState=1; this.videoWidth=1280; this.videoHeight=720; }
  setAttribute(){} play(){this.played=true; return Promise.resolve();} remove(){this.removed=true;}
}
const context = { AbortController, DOMException, Promise, setTimeout, clearTimeout, console,
  navigator: { mediaDevices: {getUserMedia: (...args)=>mediaHandler(...args)} },
  document: {createElement: ()=>new Video()},
};
vm.createContext(context);
vm.runInContext(source.slice(start,end) + '\n' + source.slice(disposeStart,disposeEnd), context);
class BaseEngine {
  constructor(opts) {Object.assign(this,opts);this.anchors=[];this.scene=new THREE.Scene();this.container={append(){}}; this.renderer={setAnimationLoop(){},dispose(){},forceContextLoss(){},domElement:{remove(){}}};}
  resize(){this.didResize=true;}
}
let ctrl;
class Controller {
  constructor(opts){Object.assign(this,opts); ctrl=this;this.worker=new EventTarget();this.worker.terminate=()=>{this.terminated=true;};}
  addImageTargetsFromBuffer(bytes){assert.equal(bytes.byteLength,3);return{dimensions:[[674,372]]};}
  dummyRun(){return Promise.resolve().then(()=>{this.warmed=true;});} processVideo(){this.started=true;} stopProcessVideo(){this.stopped=true;}
}
const Safe=context.safeEngineClass(BaseEngine,THREE,Controller);
let engine=new Safe({targetBuffer:new ArrayBuffer(3)});
mediaHandler=async()=>{throw new DOMException('no','NotAllowedError');};
await assert.rejects(engine._startVideo(),e=>e.name==='NotAllowedError');
let stopped=0, resolveGrant;
const stream={getTracks:()=>[{stop(){stopped++;}}]};
mediaHandler=()=>new Promise(resolve=>{resolveGrant=resolve;});
engine=new Safe({targetBuffer:new ArrayBuffer(3)});
const pending=engine._startVideo();engine.cancelled=true;engine.videoAbort.abort();resolveGrant(stream);
await assert.rejects(pending,e=>e.name==='AbortError');assert.equal(stopped,1);
mediaHandler=async()=>stream;
engine=new Safe({targetBuffer:new ArrayBuffer(3)});
await engine._startVideo();assert.equal(engine.video.played,true);
let found=0,lost=0;
const anchor={targetIndex:0,group:new THREE.Group(),visible:false,onTargetFound(){found++;},onTargetLost(){lost++;}};
engine.anchors.push(anchor);
await engine._startAR();assert.equal(ctrl.warmed,true);assert.equal(ctrl.started,true);assert.equal(engine.didResize,true);
ctrl.onUpdate({type:'updateMatrix',targetIndex:0,worldMatrix:new THREE.Matrix4().elements});
assert.equal(found,1);assert.equal(anchor.group.visible,true);assert.equal(anchor.group.matrix.elements[0],674);assert.equal(anchor.group.matrix.elements[12],337);assert.equal(anchor.group.matrix.elements[13],186);
ctrl.onUpdate({type:'updateMatrix',targetIndex:0,worldMatrix:null});assert.equal(lost,1);assert.equal(anchor.group.visible,false);
context.disposeEngine(engine);assert.equal(stopped,2);assert.equal(ctrl.stopped,true);assert.equal(ctrl.terminated,true);assert.equal(engine.cancelled,true);
ctrl.onUpdate({type:'updateMatrix',targetIndex:0,worldMatrix:new THREE.Matrix4().elements});assert.equal(found,1);
class BrokenController extends Controller {addImageTargetsFromBuffer(){throw new Error('invalid target');}}
const BrokenSafe=context.safeEngineClass(BaseEngine,THREE,BrokenController);
engine=new BrokenSafe({targetBuffer:new ArrayBuffer(3)});await engine._startVideo();
await assert.rejects(engine._startAR(),/invalid target/);context.disposeEngine(engine);

class DelayedWarmupController extends Controller {
  dummyRun(){return new Promise((resolve,reject)=>{this.finishWarmup=resolve;this.failWarmup=reject;});}
}
const DelayedSafe=context.safeEngineClass(BaseEngine,THREE,DelayedWarmupController);
engine=new DelayedSafe({targetBuffer:new ArrayBuffer(3)});await engine._startVideo();
const waitingForWarmup=engine._startAR();const waitingController=ctrl;
assert.notEqual(waitingController.started,true,'tracking must not start before warm-up resolves');
waitingController.finishWarmup();await waitingForWarmup;
assert.equal(waitingController.started,true);context.disposeEngine(engine);

engine=new DelayedSafe({targetBuffer:new ArrayBuffer(3)});await engine._startVideo();
const failedWarmup=engine._startAR();const failedController=ctrl;
const rejectsWarmup=assert.rejects(failedWarmup,/warm-up failed/);
failedController.failWarmup(new Error('warm-up failed'));await rejectsWarmup;
assert.notEqual(failedController.started,true,'failed warm-up must not start tracking');context.disposeEngine(engine);

engine=new DelayedSafe({targetBuffer:new ArrayBuffer(3)});await engine._startVideo();
const cancelledWarmup=engine._startAR();const cancelledController=ctrl;
const rejectsCancellation=assert.rejects(cancelledWarmup,error=>error.name==='AbortError');
const stopsBeforeCancel=stopped;context.disposeEngine(engine);
await rejectsCancellation; // Must settle even while the GPU Promise is pending.
assert.equal(stopped,stopsBeforeCancel+1);assert.equal(cancelledController.terminated,true);
assert.notEqual(cancelledController.started,true,'cancelled warm-up must not start tracking');
cancelledController.finishWarmup();await Promise.resolve();await Promise.resolve();
assert.notEqual(cancelledController.started,true,'late warm-up resolution must not resurrect tracking');

engine=new DelayedSafe({targetBuffer:new ArrayBuffer(3)});await engine._startVideo();
const lateFailure=engine._startAR();const lateController=ctrl;
const rejectsLateCancellation=assert.rejects(lateFailure,error=>error.name==='AbortError');
context.disposeEngine(engine);await rejectsLateCancellation;
lateController.failWarmup(new Error('late warm-up failure'));await Promise.resolve();await Promise.resolve();
assert.notEqual(lateController.started,true);

const alreadyAborted=new AbortController();alreadyAborted.abort();
await assert.rejects(context.untilAborted(Promise.reject(new Error('already cancelled work')),alreadyAborted.signal),error=>error.name==='AbortError');

console.log('PASS: permission denial preserved; late grant stopped; awaited asynchronous warm-up; warm-up rejection; immediate cancellation during pending warm-up; no resurrection after late resolution; late rejection handled; official matrix transform; target found/lost; tracks/worker stopped; malformed target rejects. These are mock lifecycle tests, not an on-device tracking test.');
