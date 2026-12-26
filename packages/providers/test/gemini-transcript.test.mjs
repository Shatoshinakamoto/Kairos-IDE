import assert from 'node:assert/strict';
import {test} from 'node:test';
import {appendFileSync,mkdirSync,mkdtempSync,renameSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {IS_WINDOWS} from '../../../conformance/lib/system.mjs';
import {createGeminiTranscriptReader,geminiProject,geminiResumedSessionId,geminiTranscriptPath,geminiTranscriptSource,loadManifest} from '@kairos/providers';
const entry=loadManifest().find(e=>e.provider==='gemini');
const id='0193a0c0-0000-4000-8000-0000000000aa';
const T=Date.parse('2026-12-14T18:46:00Z');
const cwd='/owned/checkout';
const ENV_ID='d04923d38bb0f6017037e74183378ef4';
const iso=at=>new Date(T+at).toISOString();
const header=(sessionId=id,root=cwd)=>({sessionId,projectHash:createHash('sha256').update(root).digest('hex'),startTime:iso(0),lastUpdated:iso(0),kind:'main'});
const user=(text,at,extra={})=>({id:randomUUID(),timestamp:iso(at),type:'user',content:[{text}],...extra});
const reply=(content,at,extra={})=>({id:randomUUID(),timestamp:iso(at),type:'gemini',content,...extra});
const tool=(status,at)=>({id:randomUUID(),name:'run_shell_command',status,timestamp:iso(at)});
const lines=records=>records.map(r=>typeof r==='string'?r:JSON.stringify(r)).join('\n')+'\n';
function fixture(t,records,{context={},logs=[],slug='checkout'}={}){
  const home=mkdtempSync(join(tmpdir(),'gemini-transcript-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
  const project=join(home,'tmp',slug);mkdirSync(join(project,'chats'),{recursive:true});
  writeFileSync(join(home,'projects.json'),JSON.stringify({projects:{[cwd]:slug}}));
  writeFileSync(join(project,'.project_root'),cwd);
  const path=join(project,'chats',`session-2026-12-14T18-46-${id.slice(0,8)}.jsonl`);
  writeFileSync(path,lines([header(),...records]));
  const log=items=>writeFileSync(join(project,'logs.json'),JSON.stringify(items.map((m,i)=>({sessionId:id,messageId:i,type:'user',message:m[0],timestamp:iso(m[1])}))));
  log(logs);
  const ctx={binding:{session_id:'0193a0c0-0000-7000-8000-0000000000bb',runtime_epoch:1},cwd,provider_home:home,provider_session_id:id,spawned_at:T,now:T+100,...context};
  return {home,project,path,log,ctx,reader:createGeminiTranscriptReader(path,ctx,entry)};
}

test('typed prompts are captured once after logs.json confirms them; context, tool results and synthetic turns never are',t=>{
  const typed=user('Synthetic PRIVATE human prompt',10);
  const text=reply('PRIVATE thinking',20);
  const f=fixture(t,[
    {id:ENV_ID,timestamp:iso(5),type:'user',content:[{text:'<session_context> PRIVATE contract'}]},{$set:{lastUpdated:iso(5)}},
    typed,
    // A reply's text comes first, then the same id with its tool calls: one batch never ends the turn early.
    text,{...text,toolCalls:[tool('scheduled',21)]},
    {id:randomUUID(),timestamp:iso(30),type:'user',content:[{functionResponse:{name:'run_shell_command',response:{output:'PRIVATE tool output'}}}]},
    user('- **Workspace Directories:**\n  - /PRIVATE/extra',31),
    {...text,toolCalls:[tool('success',35)]},
    reply('PRIVATE done',40),
    {$patch:{updates:[]}},
  ],{logs:[['Synthetic PRIVATE human prompt',9]]});
  const out=f.reader.poll(T+100);
  assert.deepEqual(out.problems,[]);assert.equal(out.identity,id);
  assert.deepEqual(out.prompts.map(p=>[p.text,p.event_id,p.observed_at]),[['Synthetic PRIVATE human prompt',typed.id,T+10]]);
  assert.deepEqual(out.observations.map(o=>[o.provider_state,o.state,o.ends]),[['user','running',null],['gemini.tool_calls','running',null],['gemini','waiting_input','turn']]);
  assert.equal(out.observations[1].observed_at,T+35);
  assert.equal(JSON.stringify(out.observations).includes('PRIVATE'),false);
  // The same typed record re-read (or a second copy of the same text) is never captured twice.
  appendFileSync(f.path,lines([typed,user('Synthetic PRIVATE human prompt',50)]));
  assert.equal(f.reader.poll(T+200).prompts.length,0);
});

test('a prompt written before its logs.json line is confirmed on a later poll; one confirmed late does not report running',t=>{
  const f=fixture(t,[user('first',10)]);
  const early=f.reader.poll(T+100);
  assert.deepEqual([early.prompts.length,early.observations.length],[0,0]);
  f.log([['first',11]]);
  const late=f.reader.poll(T+200);
  assert.deepEqual(late.prompts.map(p=>p.text),['first']);
  assert.deepEqual(late.observations.map(o=>o.provider_state),['user']);
  // The reply lands before the log line: the prompt is captured, but running never follows the idle.
  appendFileSync(f.path,lines([user('second',300),reply('answer',310)]));
  assert.deepEqual(f.reader.poll(T+400).observations.map(o=>o.state),['waiting_input']);
  f.log([['first',11],['second',305]]);
  const after=f.reader.poll(T+500);
  assert.deepEqual([after.prompts.map(p=>p.text),after.observations.length],[['second'],0]);
  // An unconfirmed record expires instead of waiting forever.
  appendFileSync(f.path,lines([user('never logged',600)]));
  assert.equal(f.reader.poll(T+700).prompts.length,0);
  f.reader.poll(T+40_000);
  f.log([['first',11],['second',305],['never logged',601]]);
  assert.equal(f.reader.poll(T+41_000).prompts.length,0);
});

test('cancelled requests, cancelled tools and errors end the turn; empty, synthetic and warning records do not',t=>{
  const f=fixture(t,[
    reply('',10),reply([{text:'synthetic ack'}],11),{id:randomUUID(),timestamp:iso(12),type:'warning',content:'slow'},
    {id:randomUUID(),timestamp:iso(13),type:'info',content:'Request cancelled.'},
    reply('',20,{toolCalls:[tool('cancelled',21)]}),
    {id:randomUUID(),timestamp:iso(30),type:'error',content:'[API Error: quota]'},
    {id:randomUUID(),timestamp:iso(31),type:'info',content:'Compressed history'},
  ]);
  const out=f.reader.poll(T+100);
  assert.deepEqual(out.observations.map(o=>[o.provider_state,o.state,o.ends]),[['info.cancelled','waiting_input','turn'],['gemini.tool_calls.cancelled','waiting_input','turn'],['error','waiting_input','turn']]);
});

test('bound resume restores only a finished historical turn as idle and never replays or captures history',t=>{
  const history=[user('OLD',-100),reply('done',-90)];
  const resumed={spawned_at:T,resumed_provider_session_id:id};
  const good=fixture(t,history,{context:resumed,logs:[['OLD',-100]]});
  const out=good.reader.poll(T+100);
  assert.deepEqual([out.identity,out.prompts.length,out.observations.map(o=>o.provider_state)],[id,0,['resume:idle']]);
  assert.equal(good.reader.poll(T+200).observations.length,0);
  assert.equal(fixture(t,[user('OLD',-100),reply('',-90,{toolCalls:[tool('scheduled',-89)]})],{context:resumed}).reader.poll(T+100).observations.length,0);
  assert.equal(fixture(t,history).reader.poll(T+100).observations.length,0);
  assert.equal(geminiResumedSessionId(['/bin/gemini','-r',id],id),id);
  for (const argv of [['/bin/gemini','--session-id',id],['/bin/gemini','-r',id,'--session-id',id],['/bin/gemini','-r','latest'],'-r']) assert.equal(geminiResumedSessionId(argv,id),null);
});

test('the transcript is found only through the worktree registry, its owner marker and a matching header',t=>{
  const f=fixture(t,[]);
  assert.equal(geminiTranscriptPath(f.home,cwd,id),f.path);
  assert.deepEqual(geminiProject(f.home,cwd),{slug:'checkout',root:cwd});
  const source=geminiTranscriptSource(entry);
  assert.equal(source.watchDir(f.ctx),join(f.home,'tmp','checkout','chats'));
  assert.deepEqual(source.locate(f.ctx),{ok:true,path:f.path,provider_session_id:id});
  assert.equal(geminiTranscriptPath(f.home,'/other',id),null);
  assert.equal(geminiTranscriptPath(f.home,cwd,randomUUID()),null);
  assert.equal(geminiTranscriptPath(f.home,cwd,'latest'),null);
  writeFileSync(f.path,lines([header(id,'/other')]));assert.equal(geminiTranscriptPath(f.home,cwd,id),null);
  writeFileSync(f.path,lines([{...header(),kind:'subagent'}]));assert.equal(geminiTranscriptPath(f.home,cwd,id),null);
  writeFileSync(f.path,lines([header()]));writeFileSync(join(f.project,'.project_root'),'/other');
  assert.equal(geminiTranscriptPath(f.home,cwd,id),null);
  assert.equal(source.watchDir(f.ctx),f.home);
  writeFileSync(join(f.home,'projects.json'),JSON.stringify({projects:{[cwd]:'../escape'}}));assert.equal(geminiProject(f.home,cwd),null);
});

test('confinement refuses links, folders and FIFOs; a rewrite deduplicates; a foreign header or oversize tail exposes nothing',t=>{
  const old=user('old',10);
  const f=fixture(t,[old],{logs:[['old',10],['new',20],['valid',40]]});
  assert.equal(f.reader.poll(T+100).prompts.length,1);
  // Gemini's resume fallback rewrites the file through a temporary file and rename.
  writeFileSync(f.path+'.tmp',lines([header(),old,user('new',20)]));renameSync(f.path+'.tmp',f.path);
  assert.deepEqual(f.reader.poll(T+100).prompts.map(p=>p.text),['new']);
  appendFileSync(f.path,'x'.repeat((1<<20)+1));assert.ok(f.reader.poll(T+100).problems.includes('oversize transcript line'));
  appendFileSync(f.path,JSON.stringify(user('SPLICED',30))+'\n'+JSON.stringify(user('valid',40))+'\n');
  assert.deepEqual(f.reader.poll(T+100).prompts.map(p=>p.text),['valid']);
  writeFileSync(f.path,lines([header(randomUUID()),user('FOREIGN PRIVATE',50)]));
  const foreign=f.reader.poll(T+100);
  assert.deepEqual([foreign.prompts.length,foreign.observations.length,foreign.identity],[0,0,null]);
  assert.ok(foreign.problems.some(p=>p.includes('E_JOURNAL_IDENTITY')));
  writeFileSync(f.path+'.real',lines([header()]));unlinkSync(f.path);symlinkSync(f.path+'.real',f.path);
  assert.ok(f.reader.poll(T+100).problems.some(p=>p.includes('E_JOURNAL_PATH')));
  unlinkSync(f.path);mkdirSync(f.path);assert.ok(f.reader.poll(T+100).problems.some(p=>p.includes('E_JOURNAL_PATH')));
  rmSync(f.path,{recursive:true});
  // Windows has no FIFO in a folder: its named pipes live under \\.\pipe\ and cannot be planted here.
  if(!IS_WINDOWS){
    execFileSync('/usr/bin/mkfifo',[f.path]);
    const fifo=f.reader.poll(T+100);assert.equal(fifo.observations.length,0);assert.ok(fifo.problems.some(p=>p.includes('E_JOURNAL_PATH')));
  }
  const outside=mkdtempSync(join(tmpdir(),'gemini-outside-'));t.after(()=>rmSync(outside,{recursive:true,force:true}));
  const stray=join(outside,`session-2026-12-14T18-46-${id.slice(0,8)}.jsonl`);writeFileSync(stray,lines([header(),reply('x',10)]));
  assert.ok(createGeminiTranscriptReader(stray,f.ctx,entry).poll(T+100).problems.some(p=>p.includes('E_JOURNAL_PATH')));
});

test('Windows: Gemini\'s lower-case project key and its hash of the path as given both find this agent\'s chat',{skip:!IS_WINDOWS&&'Gemini writes the key in lower case only on Windows'},t=>{
  const own='C:\\Owned\\Checkout';
  const f=fixture(t,[user('own',10)],{logs:[['own',10]],context:{cwd:own}});
  const project=root=>{writeFileSync(join(f.home,'projects.json'),JSON.stringify({projects:{[root]:'checkout'}}));writeFileSync(join(f.project,'.project_root'),root);};
  const chat=root=>writeFileSync(f.path,lines([header(id,root),user('own',10)]));
  project(own.toLowerCase());
  for(const root of [own,own.toLowerCase()]){
    chat(root);assert.equal(geminiTranscriptPath(f.home,own,id),f.path,root);
    assert.deepEqual(createGeminiTranscriptReader(f.path,f.ctx,entry).poll(T+100).prompts.map(p=>p.text),['own'],root);
  }
  // Another folder stays another folder.
  chat('C:\\Owned\\Other');assert.equal(geminiTranscriptPath(f.home,own,id),null);
  chat(own);project('c:\\owned\\other');assert.equal(geminiTranscriptPath(f.home,own,id),null);
});

test('a partial line waits for its end; a prompt over 60 KiB is cut at a UTF-8 boundary',t=>{
  const big='🙂'.repeat(20000);
  const f=fixture(t,['not-json',user(big,10)],{logs:[[big,10]]});
  const out=f.reader.poll(T+100);
  assert.ok(out.problems.includes('malformed transcript JSON'));
  assert.equal(out.prompts[0].truncated,true);assert.ok(Buffer.byteLength(out.prompts[0].text)<=60*1024);assert.ok(out.prompts[0].text.isWellFormed());
  const next=JSON.stringify(reply('done',20));
  appendFileSync(f.path,next.slice(0,25));assert.equal(f.reader.poll(T+200).observations.length,0);
  appendFileSync(f.path,next.slice(25)+'\n');assert.equal(f.reader.poll(T+200).observations.at(-1).state,'waiting_input');
});
