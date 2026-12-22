// Explicit installed acceptance entry point; excluded from *.test.mjs suites.
// Creates only a synthetic scratch project/task and managed native sessions. Reads only that
// exact provider UUID's journal, never credentials or another conversation. No settings changes.
// Run: node services/kairosd/test/sanity-copilot-installed.mjs [sanitized-result.json]
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';

const SUPPORT=process.env.KAIROS_SANITY_SUPPORT??join(homedir(),'Library/Application Support/KairosFork');
const CLI=process.env.KAIROS_CLI??join(homedir(),'.local/bin/kairos');
const output=process.argv[2];
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('KAIROS_')));
const cli=(...args)=>{
  const split=args.indexOf('--');
  const flags=['--support',SUPPORT,'--json'];
  const argv=split<0?[...args,...flags]:[...args.slice(0,split),...flags,...args.slice(split)];
  const parsed=JSON.parse(execFileSync(CLI,argv,{env,encoding:'utf8',timeout:60_000}));
  if(parsed.response){assert.equal(parsed.response.ok,true,JSON.stringify(parsed.response.error));return parsed.response.body;}
  return parsed;
};
const until=async(read,predicate,ms=90_000)=>{const end=Date.now()+ms;while(Date.now()<end){const value=await read();if(predicate(value))return value;await sleep(100);}throw Error('installed Copilot sanity deadline exceeded');};
const tag=randomUUID().slice(0,8);
const marker=`KAIROS_CONTEXT_${tag}`;
const first=`FIRST_${tag}: Reply with the synthetic context marker from the task facts. Use no tools.`;
const second=`SCHEDULED_${tag}: Reply exactly SECOND_${tag}. Use no tools.`;
const third=`AFTER_RESUME_${tag}: Reply exactly THIRD_${tag}. Use no tools.`;
export function capturePromptsEnabled(settings) {
  const value=settings?.settings?.['capture.store_user_prompts'];
  assert.equal(typeof value,'boolean','settings.get must return the actual capture boolean');
  return value;
}
export async function runInstalledCopilotSanity() {
const checks={};
const result={checks};
let taskId=null;let taskKey=null;let key=null;let scheduleId=null;let failed=null;
try{
  const cache=join(homedir(),'Library/Caches/kairos');mkdirSync(cache,{recursive:true});
  const repo=mkdtempSync(join(cache,'kai148-copilot-'));
  for(const args of [['init','-q','-b','main'],['-c','user.email=sanity@kairos.local','-c','user.name=sanity','commit','-q','--allow-empty','-m','synthetic fixture']])execFileSync('/usr/bin/git',['-C',repo,...args],{env});
  const made=cli('project','create','--name',`KAI-148 Copilot installed sanity ${tag}`);
  const projectId=made.project?.project_id??made.project_id;
  const added=cli('project','add-repository',projectId,'--path',repo);
  const repository=added.repository?.repository_id??added.repository_id;
  const task=cli('task','create','--project',projectId,'--title',`Synthetic Copilot sanity ${tag}`);
  taskId=task.task?.task_id??task.task_id;
  const taskRow=(cli('task','list','--project',projectId).tasks??[]).find(t=>t.task_id===taskId);
  taskKey=taskRow?.key??task.task?.key??task.key;
  assert.ok(taskKey);
  cli('data','place','--scope','task','--target',taskId,'--text',`The synthetic Copilot context marker is ${marker}.`);
  const launched=cli('session','create','--task',taskId,'--provider','copilot','--repository',repository,'--permissions','bypass','--prompt',first,'--cols','120','--rows','40');
  const session=launched.session??launched;
  key={session_id:session.session_id,runtime_epoch:session.runtime_epoch};
  const agentId=session.agent_id;
  result.project_id=projectId;result.task_id=taskId;result.agent_id=agentId;
  const agent=()=>cli('agent','get',agentId).agent;
  const idle=()=>until(agent,a=>a.status?.state==='waiting_input'&&a.status.source==='transcript'&&a.status.wait_reason==='turn_end');
  const initial=await idle();const nativeId=initial.provider_session_id;
  assert.match(nativeId,/^[0-9a-f-]{36}$/i);result.provider_session_id=nativeId;
  const home=process.env.KAIROS_SANITY_COPILOT_HOME??process.env.COPILOT_HOME??join(homedir(),'.copilot');
  const journal=()=>readFileSync(join(home,'session-state',nativeId,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const count=(text)=>journal().filter(e=>e.type==='user.message'&&!e.agentId&&!e.checkpoint&&e.data?.source===undefined&&e.data?.content===text).length;
  assert.ok(journal().some(e=>e.type==='assistant.message'&&e.data?.content?.includes(marker)));
  assert.equal(count(first),1);checks.first_prompt_context_idle=true;
  const scheduled=cli('schedule','add',taskId,'Synthetic Copilot resume',second,'--in','0.02','--resume-agent',agentId,'--grace-minutes','2');
  scheduleId=(scheduled.schedule??scheduled).id??scheduled.schedule_id;
  await until(()=>count(second),n=>n===1);await idle();assert.equal(count(first),1);checks.scheduled_exact_session_input_once=true;
  const stores=capturePromptsEnabled(cli('settings','show'));
  const promptFile=join(SUPPORT,'tasks',taskKey,'prompts.md');
  const countStored=text=>{try{return readFileSync(promptFile,'utf8').split(text).length-1;}catch{return 0;}};
  if(stores){await until(()=>[countStored(first),countStored(second)],n=>n[0]===1&&n[1]===1);checks.prompt_capture_once=true;}
  else{assert.equal(countStored(first)+countStored(second),0);checks.prompt_capture_disabled_respected=true;}
  cli('session','terminate',key.session_id,'--epoch',String(key.runtime_epoch));
  await until(()=>cli('session','list','--task',taskId).sessions.find(s=>s.session_id===key.session_id),s=>s&&['exited','failed'].includes(s.state));
  const previousEpoch=key.runtime_epoch;
  const resumed=cli('session','resume',key.session_id);key.runtime_epoch=(resumed.session??resumed).runtime_epoch;
  assert.ok(Number.isSafeInteger(key.runtime_epoch)&&key.runtime_epoch>previousEpoch);
  const restored=await idle();assert.equal(restored.provider_session_id,nativeId);assert.equal(count(first),1);assert.equal(count(second),1);checks.exact_resume_no_replay=true;
  assert.equal(restored.status_runtime?.session_id,key.session_id);assert.equal(restored.status_runtime?.runtime_epoch,key.runtime_epoch);
  const afterResume=cli('schedule','add',taskId,'Synthetic new-runtime Copilot input',third,'--in','0.02','--resume-agent',agentId,'--grace-minutes','2');
  scheduleId=(afterResume.schedule??afterResume).id??afterResume.schedule_id;
  await until(()=>count(third),n=>n===1);await idle();assert.equal(count(first),1);assert.equal(count(second),1);checks.scheduled_after_resume_input_once=true;
  if(stores)await until(()=>countStored(third),n=>n===1);else assert.equal(countStored(third),0);
  result.runtime=key;
}catch(error){failed=String(error.stack??error);}
finally{
  if(scheduleId){try{cli('schedule','cancel',scheduleId);}catch{/* Already fired. */}}
  if(key){try{cli('session','terminate',key.session_id,'--epoch',String(key.runtime_epoch));}catch{/* Retain failure below. */}}
  if(taskId){try{cli('task','status',taskId,'cancelled');}catch{/* Scratch task remains inspectable. */}}
  result.failed=failed;
  if(output)writeFileSync(output,JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result,null,2));
  if(failed)process.exitCode=1;
}

}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await runInstalledCopilotSanity();
