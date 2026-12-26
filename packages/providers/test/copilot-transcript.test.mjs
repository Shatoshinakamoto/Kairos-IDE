import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync,writeFileSync,appendFileSync,mkdirSync,renameSync,symlinkSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {IS_WINDOWS} from '../../../conformance/lib/system.mjs';
import {createCopilotTranscriptReader,copilotTranscriptPath,loadManifest} from '@kairos/providers';
const entry=loadManifest().find(e=>e.provider==='copilot');
const id='0193a0c0-0000-7000-8000-0000000000aa';
const T=Date.parse('2026-12-07T22:00:00Z');
const ctx={binding:{session_id:id,runtime_epoch:1},cwd:'/owned/checkout',provider_home:'/owned/copilot',provider_session_id:id,spawned_at:T,now:T+100};
const e=(type,data={},at=1,extra={})=>({type,data,id:randomUUID(),timestamp:new Date(T+at).toISOString(),parentId:null,...extra});
const start=()=>e('session.start',{sessionId:id,context:{cwd:ctx.cwd}},0);
function fixture(t,events,context=ctx){const dir=mkdtempSync(join(tmpdir(),'copilot-transcript-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const folder=join(dir,'session-state',id);mkdirSync(folder,{recursive:true});const path=join(folder,'events.jsonl');writeFileSync(path,events.map(x=>typeof x==='string'?x:JSON.stringify(x)).join('\n')+'\n');return {path,reader:createCopilotTranscriptReader(path,{...context,provider_home:dir},entry)};}
test('native parent human prompts captured once, separate from observations, tool iterations do not end the parent',t=>{
  const prompt=e('user.message',{content:'Synthetic PRIVATE human prompt',transformedContent:'PRIVATE injected contract',parentAgentTaskId:'main-turn-lineage'});
  const f=fixture(t,[start(),e('user.message',{source:'memory',content:'INJECTED'}),prompt,e('assistant.message',{content:'PRIVATE assistant',toolRequests:[{name:'bash'}]}),e('assistant.turn_end'),e('assistant.turn_start'),e('tool.execution_complete',{result:{content:'PRIVATE tool output'}}),e('assistant.message',{content:'done'}),e('assistant.turn_end')]);
  const out=f.reader.poll(T+100);
  assert.equal(out.identity,id);assert.deepEqual(out.problems,[]);
  assert.equal(out.prompts.length,1);assert.equal(out.prompts[0].text,'Synthetic PRIVATE human prompt');
  assert.equal(out.observations.filter(o=>o.provider_state==='assistant.turn_end').length,1);
  assert.equal(out.observations.at(-1).state,'waiting_input');
  assert.equal(JSON.stringify(out.observations).includes('PRIVATE'),false);
  appendFileSync(f.path,JSON.stringify(prompt)+'\n');assert.equal(f.reader.poll(T+200).prompts.length,0);
});
test('child/checkpoint/ephemeral/foreign session events and injected user messages never capture or idle the parent',t=>{
  const f=fixture(t,[start(),e('assistant.turn_start'),e('assistant.turn_end',{},2,{agentId:'child'}),e('user.message',{content:'CHILD'},2,{agentId:'child'}),e('user.message',{content:'INJECTED',source:'agent-child'}),e('user.message',{content:'AUTO',isAutopilotContinuation:true}),e('user.message',{content:'CHECKPOINT'},2,{checkpoint:true}),e('assistant.turn_end',{},2,{ephemeral:true})]);
  const out=f.reader.poll(T+100);assert.equal(out.observations.at(-1).state,'running');assert.equal(out.prompts.length,0);
  const bad=fixture(t,[e('session.start',{sessionId:randomUUID(),context:{cwd:ctx.cwd}}),e('user.message',{content:'FOREIGN'})]);
  assert.equal(bad.reader.poll(T+100).observations.length,0);
  const cwd=fixture(t,[e('session.start',{sessionId:id,context:{cwd:'/other'}}),e('assistant.turn_end')]);
  assert.equal(cwd.reader.poll(T+100).identity,null);
  assert.equal(copilotTranscriptPath('/home','../foreign'),null);
});
test('partial/malformed records never throw; prompts are bounded whole UTF-8, questions and approvals stay distinct',t=>{
  const f=fixture(t,[start(),'not-json',e('user.message',{content:'🙂'.repeat(20000)}),e('tool.execution_start',{toolName:'ask_user'}),e('permission.requested',{permissionMode:'manual'})]);
  const out=f.reader.poll(T+100);assert.ok(out.problems.includes('malformed journal JSON'));
  assert.equal(out.prompts.length,1);assert.equal(out.prompts[0].truncated,true);assert.ok(Buffer.byteLength(out.prompts[0].text)<=60*1024);assert.ok(out.prompts[0].text.isWellFormed());
  assert.equal(out.observations.at(-2).provider_state,'tool.execution_start:ask_user');assert.equal(out.observations.at(-2).state,'waiting_input');assert.equal(out.observations.at(-1).state,'waiting_approval');
  const next=JSON.stringify(e('permission.completed',{},101));appendFileSync(f.path,next.slice(0,25));assert.equal(f.reader.poll(T+200).observations.length,0);
  appendFileSync(f.path,next.slice(25)+'\n');assert.equal(f.reader.poll(T+200).observations.at(-1).state,'running');
});
test('bound resume may restore only historical parent idle, never captures/replays history, pending tools cannot bootstrap idle',t=>{
  const history=[start(),e('user.message',{content:'OLD'}),e('assistant.message',{content:'done'}),e('assistant.turn_end')];
  const resumed={...ctx,spawned_at:T+50,resumed_provider_session_id:id};
  const good=fixture(t,history,resumed).reader;const out=good.poll(T+100);
  assert.equal(out.identity,id);assert.equal(out.prompts.length,0);assert.equal(out.observations.at(-1).provider_state,'resume:idle');assert.equal(good.poll(T+200).observations.length,0);
  const busy=fixture(t,[start(),e('assistant.message',{toolRequests:[{name:'bash'}]}),e('assistant.turn_end')],resumed).reader.poll(T+100);
  assert.equal(busy.observations.length,0);
  const fresh=fixture(t,history,{...ctx,spawned_at:T+50}).reader.poll(T+100);assert.equal(fresh.observations.length,0);
});
test('journal confinement refuses symlink/nonregular files, rotations deduplicate prompts, oversize tails cannot splice into events',t=>{
  const old=e('user.message',{content:'old'});
  const f=fixture(t,[start(),old]);assert.equal(f.reader.poll(T+100).prompts.length,1);
  renameSync(f.path,f.path+'.old');writeFileSync(f.path,[start(),old,e('user.message',{content:'new'},10)].map(JSON.stringify).join('\n')+'\n');
  assert.deepEqual(f.reader.poll(T+100).prompts.map(p=>p.text),['new']);
  appendFileSync(f.path,'x'.repeat((1<<20)+1));assert.ok(f.reader.poll(T+100).problems.includes('oversize journal line'));
  appendFileSync(f.path,JSON.stringify(e('user.message',{content:'SPLICED'},11))+'\n'+JSON.stringify(e('user.message',{content:'valid'},12))+'\n');
  assert.deepEqual(f.reader.poll(T+100).prompts.map(p=>p.text),['valid']);
  unlinkSync(f.path);symlinkSync(f.path+'.old',f.path);
  const symlink=f.reader.poll(T+100);assert.equal(symlink.observations.length,0);assert.ok(symlink.problems.some(p=>p.includes('E_JOURNAL_PATH')));
  unlinkSync(f.path);mkdirSync(f.path);assert.ok(f.reader.poll(T+100).problems.some(p=>p.includes('E_JOURNAL_PATH')));
  // Windows has no FIFO in a folder: its named pipes live under \\.\pipe\ and cannot be planted here.
  if(IS_WINDOWS)return;
  rmSync(f.path,{recursive:true});execFileSync('/usr/bin/mkfifo',[f.path]);
  const fifo=f.reader.poll(T+100);assert.equal(fifo.observations.length,0);assert.ok(fifo.problems.some(p=>p.includes('E_JOURNAL_PATH')));
});
test('cancelled approval remains idle after late permission completion and tool iteration end',t=>{
  const f=fixture(t,[start(),e('assistant.message',{toolRequests:[{name:'bash'}]}),e('permission.requested',{permissionMode:'manual'}),e('abort'),e('permission.completed'),e('assistant.turn_end')]);
  const out=f.reader.poll(T+100);assert.equal(out.observations.at(-1).state,'waiting_input');
  assert.equal(out.observations.some(o=>o.provider_state==='permission.completed'),false);
});
test('Windows: a journal that names this folder in another spelling is still this agent\'s own',{skip:!IS_WINDOWS&&'only Windows has several spellings of one folder'},t=>{
  const own={...ctx,cwd:'C:\\Owned\\Checkout'};
  const named=cwd=>[e('session.start',{sessionId:id,context:{cwd}},0),e('user.message',{content:'own'})];
  for(const cwd of ['c:\\owned\\checkout','C:/Owned/Checkout','\\\\?\\C:\\Owned\\Checkout'])assert.deepEqual(fixture(t,named(cwd),own).reader.poll(T+100).prompts.map(p=>p.text),['own'],cwd);
  for(const cwd of ['C:\\Owned\\Checkout2','D:\\Owned\\Checkout','C:\\Owned'])assert.deepEqual(fixture(t,named(cwd),own).reader.poll(T+100).prompts,[],cwd);
});
test('same-inode foreign overwrite/regrow must revalidate header before any new tail or private input',t=>{
  const f=fixture(t,[start(),e('user.message',{content:'own'})]);assert.equal(f.reader.poll(T+100).prompts.length,1);
  const foreign=e('session.start',{sessionId:'0193a0c0-0000-7000-8000-0000000000bb',context:{cwd:ctx.cwd}});
  writeFileSync(f.path,[foreign,e('user.message',{content:'FOREIGN PRIVATE '+ 'x'.repeat(10000)})].map(JSON.stringify).join('\n')+'\n');
  const out=f.reader.poll(T+100);assert.equal(out.prompts.length,0);assert.equal(out.observations.length,0);assert.equal(out.identity,null);assert.ok(out.problems.some(p=>p.includes('E_JOURNAL_IDENTITY')));
});
