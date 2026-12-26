import assert from 'node:assert/strict';
import {test} from 'node:test';
import {geminiAdapter,geminiSessionIdFor,loadManifest} from '@kairos/providers';
import {uuidv7,STORAGE_CODES} from '@kairos/storage';
import {existsSync,mkdirSync,readFileSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {dirname,join} from 'node:path';
import {createBody,fakeHost,makePipeline,makeRepo,openLaunchStore,scratch,seedRepo} from './launch-helpers.mjs';
import {HookObservationSink} from '../dist/ksp/observations.js';
import {TranscriptDriver} from '../dist/ksp/status-drivers.js';
import {geminiBinding,geminiContextFileNames,stripJsonComments} from '../dist/launch/gemini.js';
import {geminiTurnState,transcriptPathFor} from '../dist/launch/restart.js';
import {IS_WINDOWS} from '../../../conformance/lib/system.mjs';
import {fakeProgram} from './fake-program.mjs';
const entry=loadManifest().find(e=>e.provider==='gemini');
const includeDir=argv=>argv.filter(a=>a.startsWith('--include-directories=')).map(a=>a.slice('--include-directories='.length));

test('native Gemini pipeline puts the context in a Kairos-owned folder, trusts only that folder, and resumes the exact ID with refreshed context',async t=>{
  const store=await openLaunchStore();t.after(()=>store.close());
  const files=scratch('gemini-runtime-');t.after(files.cleanup);
  const seeded=await seedRepo(store,makeRepo(files.dir));const host=fakeHost();const selections=[];
  const {pipeline}=makePipeline(store,{host,providers:{gemini:{adapter:geminiAdapter,prepare:async()=>({entry,version:'0.73.0',request:{binary:'/opt/homebrew/bin/gemini',runtime_version:'0.73.0'}})}},
    context:async input=>{selections.push(input);const text=`Synthetic signed orchestrator contract v${selections.length}`;return {text,characters:text.length,estimated_tokens:10}}});
  const created=await pipeline.create(createBody(seeded,{provider:'gemini',provider_options:{argv:['--model','auto'],start_args:['-i','Synthetic prompt'],role:'orchestrator'}}),'desktop');
  const spawn=host.spawns[0];const id=geminiSessionIdFor(created.session_id,1);
  assert.equal(spawn.argv[1],'--session-id');assert.equal(spawn.argv[2],id);
  assert.deepEqual(spawn.argv.slice(-2),['-i','Synthetic prompt']);
  assert.equal(selections[0].role,'orchestrator');assert.equal(selections[0].prompt,'Synthetic prompt');
  const [dir]=includeDir(spawn.argv);
  assert.equal(includeDir(spawn.argv).length,1);assert.ok(!dir.startsWith(spawn.cwd),'the context folder is outside the checkout');
  assert.equal(readFileSync(join(dir,'GEMINI.md'),'utf8'),'Synthetic signed orchestrator contract v1');
  assert.deepEqual(JSON.parse(readFileSync(spawn.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH,'utf8')),{[dir]:'TRUST_FOLDER'});
  assert.equal(dirname(spawn.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH),dirname(dir));
  assert.equal(spawn.env.GEMINI_CLI_TRUST_WORKSPACE,'true');
  assert.equal(execFileSync('git',['status','--porcelain','--ignored'],{cwd:spawn.cwd,encoding:'utf8'}),'','nothing is written into the worktree');
  await store.sql('UPDATE agents SET provider_session_id = ? WHERE id = ?',id,created.agent_id);
  await store.apply('session.trigger',{session_id:created.session_id,runtime_epoch:1,trigger:{kind:'host_lost'}});host.running.clear();
  await pipeline.resume({command_id:uuidv7(),session_id:created.session_id},'desktop');
  const resumed=host.spawns[1];
  assert.deepEqual(resumed.argv.slice(1,3),['-r',id]);assert.equal(resumed.argv.includes('--session-id'),false);
  assert.equal(resumed.argv.includes('Synthetic prompt'),false);assert.equal(resumed.argv.includes('-i'),false);
  assert.equal(selections[1].prompt,null);
  const [again]=includeDir(resumed.argv);
  assert.equal(includeDir(resumed.argv).length,1);assert.notEqual(again,dir,'each runtime gets its own folder');
  assert.equal(readFileSync(join(again,'GEMINI.md'),'utf8'),'Synthetic signed orchestrator contract v2','refreshed, not appended');
  assert.equal((await store.query('launch.own_identity_source',{session_id:created.session_id})).resumed_provider_session_id,id);
});

test('Gemini chat driver commits status and one confirmed prompt capture, then restores explicit resume idle without replay',async t=>{
  const store=await openLaunchStore();const files=scratch('gemini-driver-');
  let sink;let driver;t.after(async()=>{driver?.stop();sink?.stop();await store.close();files.cleanup();});
  const seeded=await seedRepo(store,makeRepo(files.dir));const host=fakeHost();const home=join(files.dir,'gemini-home','.gemini');mkdirSync(home,{recursive:true});
  const {pipeline}=makePipeline(store,{host,providers:{gemini:{adapter:geminiAdapter,prepare:async()=>({entry,version:'0.73.0',provider_home:home,request:{binary:'/fixture/gemini'}})}}});
  const made=await pipeline.create(createBody(seeded,{provider:'gemini',provider_options:{argv:[],start_args:['-i','Synthetic initial']}}),'desktop');
  const key={session_id:made.session_id,runtime_epoch:1};const id=geminiSessionIdFor(made.session_id,1);const captured=[];
  sink=new HookObservationSink({storage:store.storage,codes:STORAGE_CODES,userPrompt:p=>captured.push(p)});sink.launch(key,entry);
  driver=new TranscriptDriver({sink,adapters:{gemini:geminiAdapter},facts:async k=>{const row=await store.query('launch.own_identity_source',{session_id:k.session_id});return row?.runtime_epoch===k.runtime_epoch?row:null;}});
  await driver.start(key,entry);
  const cwd=host.spawns[0].cwd;const project=join(home,'tmp','checkout');mkdirSync(join(project,'chats'),{recursive:true});
  writeFileSync(join(home,'projects.json'),JSON.stringify({projects:{[cwd]:'checkout'}}));writeFileSync(join(project,'.project_root'),cwd);
  const now=new Date().toISOString();
  const typed={id:randomUUID(),timestamp:now,type:'user',content:[{text:'Synthetic PRIVATE initial'}]};
  const records=[{sessionId:id,projectHash:createHash('sha256').update(cwd).digest('hex'),startTime:now,lastUpdated:now,kind:'main'},
    {id:'d04923d38bb0f6017037e74183378ef4',timestamp:now,type:'user',content:[{text:'<session_context> PRIVATE contract'}]},typed,
    {id:randomUUID(),timestamp:now,type:'gemini',content:'PRIVATE reply'}];
  writeFileSync(join(project,'logs.json'),JSON.stringify([{sessionId:id,messageId:0,type:'user',message:'Synthetic PRIVATE initial',timestamp:now}]));
  const path=join(project,'chats',`session-${now.slice(0,16).replace(':','-')}-${id.slice(0,8)}.jsonl`);
  writeFileSync(path,records.map(r=>JSON.stringify(r)).join('\n')+'\n');driver.hookSeen(key,null);await driver.settled();
  const view=await sink.snapshot(made.agent_id);
  assert.equal(view.status.state,'waiting_input');assert.equal(view.status.source,'transcript');assert.equal(view.status.wait_reason,'turn_end');
  assert.equal((await store.query('agent.get',{agent_id:made.agent_id})).provider_session_id,id);
  assert.equal(captured.length,1);assert.equal(captured[0].text,'Synthetic PRIVATE initial');assert.equal(captured[0].provider,'gemini');
  driver.hookSeen(key,null);await driver.settled();assert.equal(captured.length,1);
  assert.equal(JSON.stringify(await store.all('SELECT * FROM observations WHERE agent_id = ?',made.agent_id)).includes('PRIVATE'),false);
  assert.equal(transcriptPathFor({provider:'gemini',provider_session_id:id,provider_home:home,cwd,session_id:made.session_id,runtime_epoch:1}),path);
  assert.equal(geminiTurnState(readFileSync(path,'utf8').split('\n')),'idle');
  driver.end(key);sink.end(key);await store.apply('session.trigger',{...key,trigger:{kind:'host_lost'}});host.running.clear();
  await pipeline.resume({command_id:uuidv7(),session_id:made.session_id},'desktop');
  const resumed={session_id:made.session_id,runtime_epoch:2};sink.launch(resumed,entry);await driver.start(resumed,entry);await driver.settled();
  const after=await sink.snapshot(made.agent_id);
  assert.equal(after.status.state,'waiting_input');assert.equal(after.status.wait_reason,'turn_end');
  assert.equal(captured.length,1,'old prompts never replay/capture on resume');
  const channels=(await store.all('SELECT payload_json FROM observations WHERE agent_id = ?',made.agent_id)).map(o=>JSON.parse(o.payload_json)).filter(o=>o.runtime_epoch===2).map(o=>o.channel);
  assert.ok(channels.includes('gemini:chat:resume_idle'),channels.join());
});

test('Gemini restart turn state reads the newest status record',()=>{
  const at=new Date().toISOString();
  const rec=(type,extra={})=>JSON.stringify({id:randomUUID(),timestamp:at,type,...extra});
  const call=(name,status)=>({id:randomUUID(),name,status,timestamp:at});
  assert.equal(geminiTurnState([rec('user',{content:[{text:'go'}]})]),'mid_turn');
  assert.equal(geminiTurnState([rec('user',{content:[{text:'go'}]}),rec('gemini',{content:'',toolCalls:[call('run_shell_command','scheduled')]})]),'mid_turn','a tool awaiting approval or about to run');
  assert.equal(geminiTurnState([rec('gemini',{content:'',toolCalls:[call('ask_user','executing')]})]),'question');
  assert.equal(geminiTurnState([rec('gemini',{content:'',toolCalls:[call('ask_user','success')]})]),'mid_turn','an answered question continues the turn');
  assert.equal(geminiTurnState([rec('user',{content:[{text:'go'}]}),rec('info',{content:'Request cancelled.'}),JSON.stringify({$patch:{removeIds:[]}})]),'idle');
  assert.equal(geminiTurnState([rec('user',{content:[{text:'go'}]}),rec('error',{content:'quota'})]),'idle');
  assert.equal(geminiTurnState([rec('gemini',{content:'',toolCalls:[call('run_shell_command','cancelled')]})]),'idle');
  assert.equal(geminiTurnState(['{"sessionId":"x","kind":"main"}']),'unknown');
  // The folder list Gemini records when a folder joins the workspace is not a prompt.
  assert.equal(geminiTurnState([rec('user',{content:[{text:'go'}]}),rec('gemini',{content:'Done.'}),rec('user',{content:[{text:'- **Workspace Directories:**\n  - /Users/x/lib\n- **Directory Structure:**\n\n/Users/x/lib/'}]})]),'idle');
});

test('Gemini binding passes the same absolute custom home to the child and journal reader, and probes in a scratch home',async t=>{
  const files=scratch('gemini home binding ');t.after(files.cleanup);
  const home=join(files.dir,'provider home');const seen=join(files.dir,'probe-home');
  const binary=fakeProgram(join(files.dir,'native gemini'),`require("node:fs").writeFileSync(${JSON.stringify(seen)},process.env.GEMINI_CLI_HOME);console.log("0.73.0");`);
  const binding=geminiBinding({env:{HOME:files.dir,GEMINI_CLI_HOME:home,PATH:'/usr/bin:/bin'},resolveBinary:()=>binary});
  const prepared=await binding.prepare({session_id:uuidv7(),runtime_epoch:1,cwd:files.dir,options:{}});
  assert.equal(prepared.version,'0.73.0');assert.equal(prepared.entry.provider,'gemini');
  assert.equal(prepared.provider_home,join(home,'.gemini'));assert.deepEqual(prepared.env.GEMINI_CLI_HOME,{literal:home});
  assert.equal(prepared.request.context_file_names,null);
  const probeHome=readFileSync(seen,'utf8');
  assert.notEqual(probeHome,home,'the probe never registers in the real home');assert.equal(existsSync(probeHome),false,'the scratch home is removed');
  assert.equal(existsSync(home),false,'nothing is created in the provider home');
  const plain=await geminiBinding({env:{HOME:files.dir,PATH:'/usr/bin:/bin'},resolveBinary:()=>binary}).prepare({session_id:uuidv7(),runtime_epoch:1,cwd:files.dir,options:{}});
  assert.equal(plain.provider_home,join(files.dir,'.gemini'));assert.equal(plain.env.GEMINI_CLI_HOME,undefined);
  assert.equal(plain.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH,undefined);
  // System settings overrides reach Gemini too, so it reads the files the context file name came from.
  const sys=await geminiBinding({env:{HOME:files.dir,PATH:'/usr/bin:/bin',GEMINI_CLI_SYSTEM_SETTINGS_PATH:'/etc/gemini/settings.json',GEMINI_CLI_SYSTEM_DEFAULTS_PATH:'relative.json'},resolveBinary:()=>binary}).prepare({session_id:uuidv7(),runtime_epoch:1,cwd:files.dir,options:{}});
  assert.deepEqual(sys.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH,{literal:'/etc/gemini/settings.json'});
  assert.equal(sys.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH,undefined,'a relative path is neither read nor forwarded');
  const invalid=geminiBinding({env:{HOME:files.dir,GEMINI_CLI_HOME:'relative'},resolveBinary:()=>binary});
  await assert.rejects(invalid.prepare({session_id:uuidv7(),runtime_epoch:1,cwd:files.dir,options:{}}),/GEMINI_CLI_HOME must be an absolute path/);
});

test('Gemini context.fileName follows its settings precedence, read only, and never blocks on a FIFO',async t=>{
  const files=scratch('gemini settings ');t.after(files.cleanup);
  const home=join(files.dir,'.gemini');const cwd=join(files.dir,'repo');mkdirSync(home);mkdirSync(join(cwd,'.gemini'),{recursive:true});
  const system=join(files.dir,'system.json');const env={GEMINI_CLI_SYSTEM_SETTINGS_PATH:system};
  assert.equal(geminiContextFileNames(home,cwd,env),null,'no settings: Gemini reads GEMINI.md');
  const user=join(home,'settings.json');
  writeFileSync(user,'// user\n{"context":{/* names */"fileName":"AGENTS.md"},"x":"http://a"}\n');
  const before=readFileSync(user,'utf8');
  assert.deepEqual(geminiContextFileNames(home,cwd,env),['AGENTS.md']);
  writeFileSync(join(cwd,'.gemini','settings.json'),'{"context":{"fileName":["CONTEXT.md","GEMINI.md"]}}');
  assert.deepEqual(geminiContextFileNames(home,cwd,env),['CONTEXT.md','GEMINI.md'],'the worktree overrides the user');
  writeFileSync(system,'{"context":{"fileName":"SYSTEM.md"}}');
  assert.deepEqual(geminiContextFileNames(home,cwd,env),['CONTEXT.md','GEMINI.md'],'a user-owned system file is skipped, as Gemini does');
  assert.equal(readFileSync(user,'utf8'),before,'never written');
  rmSync(join(cwd,'.gemini','settings.json'));
  if(!IS_WINDOWS){ // A folder on Windows holds no FIFO: named pipes live under \\.\pipe only.
    execFileSync('/usr/bin/mkfifo',[join(cwd,'.gemini','settings.json')]);
    const start=Date.now();
    assert.deepEqual(geminiContextFileNames(home,cwd,env),['AGENTS.md'],'a FIFO is not read');
    assert.ok(Date.now()-start<2000);
  }
  assert.equal(stripJsonComments('{"a":"//x","b":"/*y*/"} // z'),'{"a":"//x","b":"/*y*/"} \n');
});

test('the pipeline writes one plain generated subfolder and refuses nested, hidden or symlinked ones',async t=>{
  const store=await openLaunchStore();t.after(()=>store.close());
  const files=scratch('gemini-folder-');t.after(files.cleanup);
  const seeded=await seedRepo(store,makeRepo(files.dir));const host=fakeHost();const runtimesDir=join(files.dir,'runtimes');
  let name;let plant=null;
  const adapter={...geminiAdapter,launchSpec(req,m){const spec=geminiAdapter.launchSpec(req,m);if(spec.files)spec.files=[{name,contents:'x',mode:0o600}];plant?.(req.runtime_dir);return spec;}};
  const {pipeline}=makePipeline(store,{host,runtimesDir,providers:{gemini:{adapter,prepare:async()=>({entry,version:'0.73.0',request:{binary:'/opt/homebrew/bin/gemini'}})}},context:async()=>({text:'ctx',characters:3,estimated_tokens:1})});
  const launch=async()=>pipeline.create(createBody(seeded,{provider:'gemini',provider_options:{argv:[]}}),'desktop');
  name='gemini/GEMINI.md';
  await launch();assert.equal(host.spawns.length,1);
  const written=host.spawns[0];const [dir]=includeDir(written.argv);
  if(!IS_WINDOWS)assert.equal(statSync(dir).mode & 0o777,0o700); // Windows has no modes: the folder is in the user's profile, which other accounts cannot read.
  assert.equal(readFileSync(join(dir,'GEMINI.md'),'utf8'),'x');
  for (const bad of ['a/b/c','.hidden/x','gemini/.x','/abs','../up/x']) {
    name=bad;const before=host.spawns.length;
    await launch().catch(()=>null);
    assert.equal(host.spawns.length,before,`${bad} never reaches a spawn`);
  }
  name='gemini/GEMINI.md';await launch();assert.equal(host.spawns.length,2,'a plain name still launches after the refusals');
  plant=runtime=>{mkdirSync(runtime,{recursive:true});symlinkSync(files.dir,join(runtime,'gemini'),'junction');};
  const before=host.spawns.length;await launch().catch(()=>null);
  assert.equal(host.spawns.length,before,'a planted symlinked folder is refused');
});
