import assert from 'node:assert/strict';
import {test} from 'node:test';
import {copilotAdapter, copilotSessionIdFor, loadManifest, COPILOT_UNTRUSTED_NOTICE} from '@kairos/providers';
import {uuidv7} from '@kairos/storage';
import {mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {createBody,fakeHost,makePipeline,makeRepo,openLaunchStore,scratch,seedRepo} from './launch-helpers.mjs';
import {HookObservationSink} from '../dist/ksp/observations.js';
import {STORAGE_CODES} from '@kairos/storage';
import {TranscriptDriver} from '../dist/ksp/status-drivers.js';
import {copilotBinding,copilotFolderTrusted} from '../dist/launch/copilot.js';
import {IS_WINDOWS} from '../../../conformance/lib/system.mjs';
import {fakeProgram} from './fake-program.mjs';
const entry=loadManifest().find(e=>e.provider==='copilot');
test('native Copilot managed pipeline selects role/context, keeps owned files out of checkout, and resumes exact ID once',async t=>{
  const store=await openLaunchStore();t.after(()=>store.close());
  const files=scratch('copilot-runtime-');t.after(files.cleanup);
  const seeded=await seedRepo(store,makeRepo(files.dir));const host=fakeHost();const selections=[];
  const verified=structuredClone(entry);verified.launch.context_config_key.state='verified-local';
  const {pipeline}=makePipeline(store,{host,providers:{copilot:{adapter:copilotAdapter,prepare:async()=>({entry:verified,version:'1.0.121',request:{binary:'/opt/homebrew/bin/copilot',runtime_version:'1.0.121'}})}},context:async input=>{selections.push(input);return {text:'Synthetic signed orchestrator contract',characters:38,estimated_tokens:10}}});
  const body=createBody(seeded,{provider:'copilot',provider_options:{argv:['--model','auto'],start_args:['-i','Synthetic prompt'],role:'orchestrator'}});
  const created=await pipeline.create(body,'desktop');
  const spawn=host.spawns[0];
  assert.deepEqual(spawn.argv.slice(-2),['-i','Synthetic prompt']);
  assert.equal(selections[0].role,'orchestrator');assert.equal(selections[0].prompt,'Synthetic prompt');
  const id=copilotSessionIdFor(created.session_id,1);
  assert.equal(spawn.argv[spawn.argv.indexOf('--session-id')+1],id);
  assert.equal(readFileSync(join(spawn.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS,'kairos.instructions.md'),'utf8'),'Synthetic signed orchestrator contract');
  assert.ok(!spawn.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS.startsWith(spawn.cwd));
  await store.sql('UPDATE agents SET provider_session_id = ? WHERE id = ?',id,created.agent_id);
  await store.apply('session.trigger',{session_id:created.session_id,runtime_epoch:1,trigger:{kind:'host_lost'}});host.running.clear();
  await pipeline.resume({command_id:uuidv7(),session_id:created.session_id},'desktop');
  const resumed=host.spawns[1];assert.equal(resumed.argv[resumed.argv.indexOf('--resume')+1],id);
  assert.equal(resumed.argv.includes('Synthetic prompt'),false);assert.equal(resumed.argv.includes('-i'),false);
  assert.equal(selections[1].prompt,null);
  assert.equal((await store.query('launch.own_identity_source',{session_id:created.session_id})).resumed_provider_session_id,id);
});
test('native journal driver commits parent status/capture once and restores explicit resume idle on real launch storage',async t=>{
  const store=await openLaunchStore();const files=scratch('copilot-driver-');
  let sink;let driver;t.after(async()=>{driver?.stop();sink?.stop();await store.close();files.cleanup();});
  const seeded=await seedRepo(store,makeRepo(files.dir));const host=fakeHost();const home=join(files.dir,'copilot-home');mkdirSync(home);
  const {pipeline}=makePipeline(store,{host,providers:{copilot:{adapter:copilotAdapter,prepare:async()=>({entry,version:'1.0.121',provider_home:home,request:{binary:'/fixture/copilot'}})}}});
  const made=await pipeline.create(createBody(seeded,{provider:'copilot',provider_options:{argv:[],start_args:['-i','Synthetic initial']}}),'desktop');
  const key={session_id:made.session_id,runtime_epoch:1};const id=copilotSessionIdFor(made.session_id,1);const captured=[];
  sink=new HookObservationSink({storage:store.storage,codes:STORAGE_CODES,userPrompt:p=>captured.push(p)});sink.launch(key,entry);
  driver=new TranscriptDriver({sink,adapters:{copilot:copilotAdapter},facts:async k=>{const row=await store.query('launch.own_identity_source',{session_id:k.session_id});return row?.runtime_epoch===k.runtime_epoch?row:null;}});
  await driver.start(key,entry);
  const folder=join(home,'session-state',id);mkdirSync(folder,{recursive:true});const path=join(folder,'events.jsonl');
  const event=(type,data,extra={})=>({id:uuidv7(),type,data,timestamp:new Date().toISOString(),parentId:null,...extra});
  const events=[event('session.start',{sessionId:id,context:{cwd:host.spawns[0].cwd}}),event('user.message',{source:'memory',content:'injected'}),event('user.message',{content:'Synthetic PRIVATE initial',parentAgentTaskId:'main-lineage'}),event('assistant.message',{content:'PRIVATE assistant'}),event('assistant.turn_end',{}, {agentId:'child'}),event('assistant.turn_end',{})];
  writeFileSync(path,events.map(JSON.stringify).join('\n')+'\n');driver.hookSeen(key,null);await driver.settled();
  const view=await sink.snapshot(made.agent_id);assert.equal(view.status.state,'waiting_input');assert.equal(view.status.source,'transcript');assert.equal(view.status.wait_reason,'turn_end');
  assert.equal((await store.query('agent.get',{agent_id:made.agent_id})).provider_session_id,id);assert.equal(captured.length,1);
  driver.hookSeen(key,null);await driver.settled();assert.equal(captured.length,1);
  assert.equal(JSON.stringify(await store.all('SELECT * FROM observations WHERE agent_id = ?',made.agent_id)).includes('PRIVATE'),false);
  driver.end(key);sink.end(key);await store.apply('session.trigger',{...key,trigger:{kind:'host_lost'}});host.running.clear();
  await pipeline.resume({command_id:uuidv7(),session_id:made.session_id},'desktop');
  const resumed={session_id:made.session_id,runtime_epoch:2};sink.launch(resumed,entry);await driver.start(resumed,entry);await driver.settled();
  assert.equal((await sink.snapshot(made.agent_id)).status.wait_reason,'turn_end');assert.equal(captured.length,1,'old prompts never replay/capture on resume');
});
test('Copilot hook ingress authenticates runtime/epoch, binds deterministic parent only, drops private prompt from observations',async t=>{
  const store=await openLaunchStore();t.after(()=>store.close());
  const files=scratch('copilot-hook-');t.after(files.cleanup);
  const seeded=await seedRepo(store,makeRepo(files.dir));const host=fakeHost();
  const {pipeline}=makePipeline(store,{host,providers:{copilot:{adapter:copilotAdapter,prepare:async()=>({entry,version:'1.0.121',request:{binary:'/opt/homebrew/bin/copilot'}})}}});
  const created=await pipeline.create(createBody(seeded,{provider:'copilot',provider_options:{argv:[]}}),'desktop');
  const key={session_id:created.session_id,runtime_epoch:1};const binding={kind:'hook',...key};
  const sink=new HookObservationSink({storage:store.storage,codes:STORAGE_CODES,userPrompt:p=>prompts.push(p)});t.after(()=>sink.stop());const prompts=[];sink.launch(key,entry);
  const id=copilotSessionIdFor(created.session_id,1);
  const body=(event,extra={})=>({kind:'observation',...key,observation:{hook_event_name:event,session_id:id,kairos_observed_at:Date.now(),...extra}});
  await assert.rejects(sink.report({...binding,kind:'report'},body('SessionStart')),e=>e.error.code==='E_RUNTIME_TOKEN');
  await assert.rejects(sink.report(binding,{...body('SessionStart'),runtime_epoch:2}),e=>e.error.code==='E_RUNTIME_TOKEN');
  await assert.rejects(sink.report(binding,body('SessionStart',{session_id:uuidv7()})),e=>e.error.code==='E_INVALID_ARGUMENT');
  await sink.report(binding,body('SessionStart',{agent_id:'child',source:'startup'}));
  assert.equal((await store.query('agent.get',{agent_id:created.agent_id})).provider_session_id,null);
  await sink.report(binding,body('SessionStart',{source:'startup'}));
  assert.equal((await store.query('agent.get',{agent_id:created.agent_id})).provider_session_id,id);
  await sink.report(binding,body('UserPromptSubmit',{user_prompt:'Synthetic private parent prompt'}));
  await sink.report(binding,body('UserPromptSubmit',{user_prompt:'Synthetic child prompt',parent_agent_id:'parent'}));
  assert.equal(prompts.length,1);assert.equal(prompts[0].text,'Synthetic private parent prompt');
  assert.equal(JSON.stringify(await store.all('SELECT * FROM observations WHERE agent_id = ?',created.agent_id)).includes('private parent prompt'),false);
  const nativePrompt={provider_session_id:id,event_id:uuidv7(),observed_at:Date.now(),text:'Synthetic native displayed prompt',truncated:false};
  await sink.transcriptPrompt(key,nativePrompt);await sink.transcriptPrompt(key,nativePrompt);
  await sink.transcriptPrompt({...key,runtime_epoch:2},{...nativePrompt,event_id:uuidv7()});
  await sink.transcriptPrompt(key,{...nativePrompt,event_id:uuidv7(),provider_session_id:uuidv7()});
  assert.equal(prompts.length,2);assert.equal(prompts[1].text,'Synthetic native displayed prompt');
  assert.equal(JSON.stringify(await store.all('SELECT * FROM observations WHERE agent_id = ?',created.agent_id)).includes('native displayed prompt'),false);
});

test('Copilot binding passes the same absolute custom home with spaces to probe, child and journal reader',async t=>{
  const files=scratch('copilot home binding ');t.after(files.cleanup);
  const home=join(files.dir,'provider home');const binary=fakeProgram(join(files.dir,'native copilot'),'console.log("1.0.121")');
  const binding=copilotBinding({env:{HOME:files.dir,COPILOT_HOME:home,PATH:'/usr/bin:/bin'},resolveBinary:()=>binary});
  const prepared=await binding.prepare({options:{}});
  assert.equal(prepared.provider_home,home);assert.deepEqual(prepared.env.COPILOT_HOME,{literal:home});
  const invalid=copilotBinding({env:{HOME:files.dir,COPILOT_HOME:'relative'},resolveBinary:()=>binary});
  await assert.rejects(invalid.prepare({options:{}}),/COPILOT_HOME must be an absolute path/);
});

// KAI-148: interactive Copilot asks to trust a folder outside its saved trust before the first prompt.
test('Copilot saved folder trust is read only, covers nested worktrees, and never blocks on a FIFO',async t=>{
  const files=scratch('copilot trust ');t.after(files.cleanup);
  const home=join(files.dir,'home');mkdirSync(home);
  const config=join(home,'config.json');
  assert.equal(copilotFolderTrusted(home,'/repo/.worktrees/a'),null,'no config: unknown');
  writeFileSync(config,'// This file is managed automatically.\n{"firstLaunchAt":"x"}\n');
  assert.equal(copilotFolderTrusted(home,'/repo/.worktrees/a'),false,'no trustedFolders: nothing trusted');
  writeFileSync(config,'// User settings belong in settings.json.\n// This file is managed automatically.\n{"trustedFolders":["/repo/","relative",7,"/other"]}\n');
  const before=readFileSync(config,'utf8');
  assert.equal(copilotFolderTrusted(home,'/repo'),true);
  assert.equal(copilotFolderTrusted(home,'/repo/.worktrees/KAI-1/agents/x'),true,'a folder inside a trusted one');
  assert.equal(copilotFolderTrusted(home,'/repository/.worktrees/x'),false,'a sibling with the same prefix is not inside');
  assert.equal(copilotFolderTrusted(home,'relative'),null);
  assert.equal(readFileSync(config,'utf8'),before,'never written');
  writeFileSync(config,'{"trustedFolders":"/repo"}');
  assert.equal(copilotFolderTrusted(home,'/repo'),null,'malformed: unknown');
  writeFileSync(config,'{not json');
  assert.equal(copilotFolderTrusted(home,'/repo'),null);
  if(IS_WINDOWS){
    // Windows writes the same folders with backslashes, and reads them in any case.
    writeFileSync(config,JSON.stringify({trustedFolders:['C:\\Repos\\App','D:\\']}));
    assert.equal(copilotFolderTrusted(home,'C:\\Repos\\App\\.worktrees\\KAI-1'),true);
    assert.equal(copilotFolderTrusted(home,'c:\\repos\\app'),true);
    assert.equal(copilotFolderTrusted(home,'C:\\Repos\\Apple'),false);
    assert.equal(copilotFolderTrusted(home,'D:\\any'),true,'a whole drive');
    return; // A folder on Windows holds no FIFO: named pipes live under \\.\pipe only.
  }
  rmSync(config);execFileSync('/usr/bin/mkfifo',[config]);
  const start=Date.now();
  assert.equal(copilotFolderTrusted(home,'/repo'),null,'a FIFO is not read');
  assert.ok(Date.now()-start<2000);
});

test('Copilot binding hands the worktree trust to the adapter: Allow all trusts the run, configured default gets a notice',async t=>{
  const files=scratch('copilot trust binding ');t.after(files.cleanup);
  const home=join(files.dir,'home');mkdirSync(home);
  writeFileSync(join(home,'config.json'),JSON.stringify({trustedFolders:['/trusted']}));
  const binary=fakeProgram(join(files.dir,'copilot'),'console.log("GitHub Copilot CLI 1.0.121.")');
  const binding=copilotBinding({env:{HOME:files.dir,COPILOT_HOME:home,PATH:'/usr/bin:/bin'},resolveBinary:()=>binary});
  for (const [cwd,trusted] of [['/trusted/.worktrees/a',true],['/elsewhere/.worktrees/a',false]]) {
    const prepared=await binding.prepare({options:{},cwd});
    assert.equal(prepared.request.folder_trusted,trusted,cwd);
    const req={session_id:'0193a0c0-0000-7000-8000-0000000000aa',runtime_epoch:1,cwd,...prepared.request};
    const ask=copilotAdapter.launchSpec({...req,permissions:'ask'},prepared.entry);
    assert.equal(ask.env.COPILOT_ALLOW_ALL,undefined,'configured default never allows all');
    assert.equal(ask.notices.includes(COPILOT_UNTRUSTED_NOTICE),!trusted);
    const bypass=copilotAdapter.launchSpec({...req,permissions:'bypass'},prepared.entry);
    assert.deepEqual(bypass.env.COPILOT_ALLOW_ALL,{literal:'true'});
    assert.equal(bypass.notices.includes(COPILOT_UNTRUSTED_NOTICE),false);
  }
});
