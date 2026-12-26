import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter,join} from 'node:path';
import {modelCommand,parseReply,childEnvironment,callModel} from '../dist/core-agents/model-call.js';
import {readCoreSettings,updateCoreSettings,placementModel,qchatModel} from '../dist/core-agents/settings.js';
import {qchatCommand,copilotReply} from '../dist/qchat/command.js';
import {qchatLiveLines} from '@kairos/domain/qchat';
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";
const message = (content, extra={}) => ({type:'assistant.message',id:'m1',data:{messageId:'m1',content,...extra}});
const result = (exitCode=0) => ({type:'result',exitCode});
const stream = (...events) => events.map(e=>JSON.stringify(e)).join('\n');
test('Copilot is optional in placement and both QChat modes; existing defaults stay',t=>{
 const dir=mkdtempSync(join(tmpdir(),'kai148-settings-'));t.after(()=>removeFolder(dir));
 assert.equal(placementModel(readCoreSettings(dir)).provider,'claude');
 const s=updateCoreSettings(dir,{'placement.provider':'copilot','qchat.provider':'copilot','qchat.orchestrator.provider':'copilot','permissions.copilot':'ask'});
 assert.deepEqual(placementModel(s),{provider:'copilot',model:'auto',effort:null});
 // KAI-184: QChat names Copilot's Auto router, never the CLI's own default model.
 for(const mode of ['assistant','orchestrator']) assert.deepEqual(qchatModel(s,mode),{provider:'copilot',model:'auto',effort:null});
 const codex=updateCoreSettings(dir,{'qchat.provider':'codex','qchat.orchestrator.provider':'codex'});
 assert.deepEqual(qchatModel(codex,'assistant'),{provider:'codex',model:'gpt-6-luna',effort:'low'});
 assert.deepEqual(qchatModel(codex,'orchestrator'),{provider:'codex',model:'gpt-6.1-terra',effort:'medium'});
});
test('Copilot structured calls explicitly disable tools and nested identities, retaining auth',async()=>{
 const c=modelCommand({provider:'copilot',model:'auto',effort:null},'/bin/copilot','/tmp/core','synthetic',{},'system');
 assert.ok(c.argv.includes('--excluded-tools'));
 for(const tool of ['builtin:*','mcp:*','custom:*']) assert.ok(c.argv.includes(tool));
 assert.ok(c.argv.includes('--disable-builtin-mcps'));assert.ok(c.argv.includes('--no-custom-instructions'));
 assert.equal(c.stdin,null);assert.equal(c.argv.at(-1),'system\n\nReturn only one JSON object matching this schema: {}\n\nsynthetic');
 const env=childEnvironment({COPILOT_GITHUB_TOKEN:'synthetic-auth',COPILOT_CUSTOM_INSTRUCTIONS_DIRS:'/parent',COPILOT_ALLOW_ALL:'true',COPILOT_SESSION_ID:'parent',KAIROS_REPORT_TOKEN:'parent'});
 assert.equal(env.COPILOT_GITHUB_TOKEN,'synthetic-auth'); assert.equal(env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS,undefined); assert.equal(env.COPILOT_ALLOW_ALL,undefined);assert.equal(env.COPILOT_SESSION_ID,undefined);
 const answer=await callModel({settings:{provider:'copilot',model:'auto',effort:null},message:'synthetic',schema:{},systemPrompt:'system'},{env:{},resolve:()=>'/bin/copilot',run:async()=>stream(message('{"ok":true}'),result())});
 assert.deepEqual(answer,{ok:true});
});
test('Copilot structured replies require final success and reject malformed/refusal/tool calls',async()=>{
 assert.deepEqual(await parseReply('copilot',stream(message('{"ok":true}'),result()),'/tmp'),{ok:true});
 for(const text of [stream(message('{"ok":true}')),stream(message('{"ok":true}'),result(1)),stream(message('I refuse.'),result()),stream({type:'tool.execution_start',data:{}},message('{"ok":true}'),result()),stream(message('{"ok":true}',{toolRequests:[{}]}),result()),stream(message('{"ok":true}'),{type:'session.error',data:{message:'blocked'}},result()),'garbage']) await assert.rejects(parseReply('copilot',text,'/tmp'));
});
test('both QChat modes use native action streaming; no partial/auth failure counts as reply',()=>{
 for(const mode of ['assistant','orchestrator']) {
 const c=qchatCommand({provider:'copilot',mode,executable:'/bin/copilot',model:null,effort:null,permission:'ask',cwd:'/project',support:'/support',turnDir:'/turn',prompt:'Synthetic request',kairos:'/bin/kairos'});
 assert.ok(c.argv.includes('--output-format')); assert.ok(c.argv.includes('json'));assert.ok(c.argv.includes('--stream'));assert.ok(c.argv.includes('--no-ask-user'));
 assert.equal(c.cwd,'/turn');
 }
 assert.deepEqual(copilotReply(stream(message('hello'),result()),'',0),{ok:true,text:'hello'});
 assert.equal(copilotReply(stream(result(1)),'No authentication information found.',1).ok,false);
 assert.equal(copilotReply(stream(message('partial')),'',null).ok,false);
 assert.equal(copilotReply(stream(message('hello'),result()),'',1).ok,false);
 const live=qchatLiveLines('copilot',stream({type:'assistant.message_delta',data:{messageId:'m1',deltaContent:'hel'}},{type:'assistant.message_delta',data:{messageId:'m1',deltaContent:'lo'}},message('hello'),result()));
 assert.equal(live.filter(l=>l.kind==='text').length,1);assert.equal(live.find(l=>l.kind==='text').text,'hello');
});

test('Copilot contract generation is tool-free and carries authority document content',async()=>{
 const {runGeneratorTurn}=await import('../dist/development/tools/contracts.js');
 let seen;
 const reply=await runGeneratorTurn('Generate contracts',{workspace:'/repo',directories:['/repo'],documents:[{path:'/repo/plan.md',text:'SYNTHETIC AUTHORITY'}]},{provider:'copilot',env:{},runId:'synthetic',resolve:()=>'/bin/copilot',run:async(argv,stdin,options)=>{seen={argv,stdin,options};return stream(message('=== agent-contract.md ===\nRules\n=== orchestration.md ===\nMore rules'),result());}});
 assert.match(reply.text,/agent-contract.md/);assert.match(seen.argv.at(-1),/SYNTHETIC AUTHORITY/);assert.notEqual(seen.options.cwd,'/repo');assert.ok(seen.argv.includes('builtin:*'));
});


test('Copilot running QChat turn survives durable store recovery',async t=>{
 const {QChatStore}=await import('../dist/qchat/store.js');
 const dir=mkdtempSync(join(tmpdir(),'kai148-qchat-store-'));t.after(()=>removeFolder(dir));
 const store=new QChatStore(dir);
 const turn={turn_id:'test-copilot',provider:'copilot',started_at:new Date(0).toISOString(),pid:1234,executable:'/bin/copilot',mode:'assistant'};
 store.save("tab-main",{messages:[],last_activity:null,turn});
 assert.deepEqual(new QChatStore(dir).load("tab-main").turn,turn);
});

test('Copilot core usage takes one final snapshot with serving identity; saved totals never inherit requested auto',async()=>{
 const {writeFile}=await import('node:fs/promises');const usage=[];
 await callModel({settings:{provider:'copilot',model:'auto',effort:null},message:'synthetic',systemPrompt:'system',schema:{}},{env:{},resolve:()=>'/bin/copilot',recordCopilotUsage:rows=>usage.push(...rows),run:async(argv,stdin,options)=>{
  await writeFile(join(options.cwd,'usage.json'),JSON.stringify({providerModelMetrics:[{provider:null,modelId:'serving-model',metrics:{usage:{inputTokens:20,outputTokens:4,cacheReadTokens:5,cacheWriteTokens:2}}}],modelMetrics:{auto:{usage:{inputTokens:999,outputTokens:999}}},agentMetrics:{main:{}}}));
  return stream(message('{"ok":true}'),result());
 }});
 assert.equal(usage.length,1);assert.equal(usage[0].model,'serving-model');assert.equal(usage[0].counts.actual_input_tokens,20);assert.equal(usage[0].counts.cached_input_tokens,7);
});

test('failed native core calls never put streamed user content into error traces',async t=>{
 const {writeFileSync,chmodSync}=await import('node:fs');const {runModel}=await import('../dist/core-agents/model-call.js');
 const dir=mkdtempSync(join(tmpdir(),'kai148-native-failure-'));t.after(()=>removeFolder(dir));
 // Windows starts no scripts: there the CLI is npm's .cmd file, and Kairos starts the program behind it.
 const executable=join(dir,IS_WINDOWS?'copilot.cmd':'copilot'),event='{"type":"user.message","data":{"content":"CANARY-PRIVATE"}}';
 if(IS_WINDOWS){writeFileSync(join(dir,'copilot.js'),`console.log(${JSON.stringify(event)});process.exitCode=1;`);writeFileSync(executable,'@ECHO off\r\nSETLOCAL\r\nSET "_prog=node"\r\n"%_prog%"  "%~dp0\\copilot.js" %*\r\n');}
 else writeFileSync(executable,`#!/bin/sh\nprintf '${event}\\n'\nexit 1\n`);
 chmodSync(executable,0o700);
 await assert.rejects(runModel([executable],null,{cwd:dir,env:IS_WINDOWS?{SystemRoot:process.env.SystemRoot}:{PATH:'/usr/bin:/bin'},timeoutMs:30000}),error=>!error.message.includes('CANARY-PRIVATE')&&/exited 1/.test(error.message));
});

test('Copilot child discovery includes gh sibling paths even with minimal daemon PATH',async()=>{
 const {copilotEnvironment}=await import('../dist/core-agents/copilot.js');
 const [path,home,brew]=IS_WINDOWS?['C:\\Windows\\System32','C:\\Users\\synthetic','C:\\Users\\synthetic\\AppData\\Roaming\\npm']:['/usr/bin:/bin','/Users/synthetic','/opt/homebrew/bin'];
 const env=copilotEnvironment({PATH:path,HOME:home,COPILOT_GITHUB_TOKEN:'synthetic'},join(brew,'copilot'));
 assert.equal(env.PATH.split(delimiter)[0],brew);assert.ok(env.PATH.split(delimiter).includes(join(home,'.local','bin')));assert.equal(env.COPILOT_GITHUB_TOKEN,'synthetic');
});
test('extraction effort follows placement only when provider AND effective model match',async()=>{
 const {extractionModel}=await import('../dist/core-agents/settings.js');
 const base={...readCoreSettings('/nonexistent-kai148-settings'), 'placement.provider':'copilot','placement.model':'model-a','placement.effort':'max','extraction.provider':'copilot','extraction.model':'model-b'};
 assert.deepEqual(extractionModel(base),{provider:'copilot',model:'model-b',effort:null});
 assert.equal(extractionModel({...base,'extraction.model':'model-a'}).effort,'max');
 assert.equal(extractionModel({...base,'extraction.effort':'low'}).effort,'low');
});

test('malformed successful structured replies and fenced malformed replies never leak content',async()=>{
 for(const content of ['{"bad": CANARY148}','```json\n{"bad": CANARY148}\n```']) await assert.rejects(parseReply('copilot',stream(message(content),result()),'/tmp'),error=>!error.message.includes('CANARY148'));
});
test('Copilot native prompt transport rejects oversized byte payloads without truncation',()=>{
 assert.throws(()=>modelCommand({provider:'copilot',model:'auto',effort:null},'/bin/copilot','/tmp','😀'.repeat(300000),{},'system'),/request exceeds/);
});
