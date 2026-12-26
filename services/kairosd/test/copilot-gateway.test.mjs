import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,symlinkSync,linkSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {gatewayCommandAllowed,callGatewayTool,gatewayTools} from '../dist/qchat/copilot-gateway.js';
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";

test('Copilot gateway preserves mode command policy without shell or provider argument escapes',()=>{
 assert.equal(gatewayCommandAllowed('assistant',['settings','show']),true);
 assert.equal(gatewayCommandAllowed('orchestrator',['agent','message','id','synthetic']),true);
 for(const args of [['agent','message','id','x'],['session','resume','id'],['contract','show','id','engineering']]) assert.equal(gatewayCommandAllowed('assistant',args),false);
 for(const args of [['settings','set','x','y'],['project','create','--name','synthetic']]) assert.equal(gatewayCommandAllowed('orchestrator',args),false);
 for(const mode of ['assistant','orchestrator']) for(const args of [['cleanup','execute'],['session','terminate','id'],['project','setup'],['session','create','--provider','generic'],['session','create','--provider','copilot','--binary','/bin/sh'],['schedule','add','T','x','--command','--','/bin/sh'],['task','list','--socket=/tmp/other'],['session','create','--provider','copilot','--','--allow-all']]) assert.equal(gatewayCommandAllowed(mode,args),false,JSON.stringify(args));
 assert.equal(gatewayCommandAllowed('orchestrator',['session','create','--task','KAI-1','--provider','copilot','--prompt','synthetic']),true);
 assert.equal(gatewayTools('assistant').some(t=>t.name==='web_fetch'),false);assert.equal(gatewayTools('orchestrator').some(t=>t.name==='web_fetch'),true);
});
test('Copilot gateway edits only scoped task files; symlink and traversal cannot escape',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'kai148-gateway-'));t.after(()=>removeFolder(dir));
 mkdirSync(join(dir,'tasks','KAI-1'),{recursive:true});mkdirSync(join(dir,'other'));
 const options={mode:'assistant',support:dir,cwd:dir,kairos:'/bin/false',env:{PATH:'/usr/bin:/bin'}};
 await callGatewayTool(options,'write_task_file',{path:join(dir,'tasks','KAI-1','plan.md'),text:'synthetic'});
 assert.equal(await callGatewayTool(options,'read_file',{path:join(dir,'tasks','KAI-1','plan.md')}),'synthetic');
 for(const path of [join(dir,'other','outside.md'),join(dir,'tasks','..','outside.md')]) await assert.rejects(callGatewayTool(options,'write_task_file',{path,text:'bad'}));
 symlinkSync(join(dir,'other'),join(dir,'tasks','escape'),'junction'); // On Windows the link that needs no administrator rights; other systems ignore the word.
 await assert.rejects(callGatewayTool(options,'write_task_file',{path:join(dir,'tasks','escape','outside.md'),text:'bad'}));
 await assert.rejects(callGatewayTool(options,'kairos_command',{argv:['cleanup','execute']}));
 await assert.rejects(callGatewayTool(options,'unknown',{}));
});

test('owned MCP stdio handles malformed input, handshake, unknown tools and policy refusals without executing a command',async t=>{
 const {spawn}=await import('node:child_process');const {fileURLToPath}=await import('node:url');
 const dir=mkdtempSync(join(tmpdir(),'kai148-mcp-protocol-'));t.after(()=>removeFolder(dir));mkdirSync(join(dir,'tasks'));
 const child=spawn(process.execPath,[fileURLToPath(new URL('../dist/qchat/copilot-gateway.js',import.meta.url)),JSON.stringify({mode:'assistant',cwd:dir,support:dir,kairos:'/bin/false'})],{stdio:['pipe','pipe','pipe']});
 let stdout='',stderr='';child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);
 const exited=new Promise(resolve=>child.on('close',resolve));
 child.stdin.end(['malformed',JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05'}}),JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'}),JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'}),JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'kairos_command',arguments:{argv:['cleanup','execute']}}}),JSON.stringify({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'web_fetch',arguments:{url:'https://example.com'}}}),JSON.stringify({jsonrpc:'2.0',id:5,method:'unknown'})].join('\n')+'\n');
 assert.equal(await exited,0,stderr);const replies=stdout.trim().split('\n').map(JSON.parse);
 assert.equal(replies.find(r=>r.id===1).result.serverInfo.name,'kairos-qchat');assert.equal(replies.find(r=>r.id===2).result.tools.length,6);
 assert.equal(replies.find(r=>r.id===3).result.isError,true);assert.match(replies.find(r=>r.id===3).result.content[0].text,/policy/);
 assert.equal(replies.find(r=>r.id===4).result.isError,true);assert.equal(replies.find(r=>r.id===5).error.code,-32601);
});

test('Orchestrator public research rejects loopback before making a request; assistant cannot invoke it',async t=>{
 const {createServer}=await import('node:http');let method;
 const server=createServer((request,response)=>{method=request.method;response.end('Synthetic research page');});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const options={mode:'orchestrator',support:'/tmp',cwd:'/tmp',kairos:'/bin/false',env:{}};
 const url=`http://127.0.0.1:${server.address().port}/synthetic`;
 await assert.rejects(callGatewayTool(options,'web_fetch',{url}),/public/);assert.equal(method,undefined);
 await assert.rejects(callGatewayTool({...options,mode:'assistant'},'web_fetch',{url}));
 await assert.rejects(callGatewayTool(options,'web_fetch',{url:'file:///private/synthetic'}));
});


test('gateway refuses FIFO and hardlinked write targets without altering existing content',async t=>{
 const {spawnSync}=await import('node:child_process');const dir=mkdtempSync(join(tmpdir(),'kai148-descriptor-'));t.after(()=>removeFolder(dir));
 mkdirSync(join(dir,'tasks'));const outside=join(dir,'outside');writeFileSync(outside,'PRESERVE');linkSync(outside,join(dir,'tasks','hardlink'));
 const options={mode:'assistant',support:dir,cwd:dir,kairos:'/bin/false',env:{}};
 await assert.rejects(callGatewayTool(options,'write_task_file',{path:join(dir,'tasks','hardlink'),text:'bad'}));assert.equal(readFileSync(outside,'utf8'),'PRESERVE');
 if(IS_WINDOWS)return; // No program can put a pipe into a folder there.
 const fifo=join(dir,'tasks','fifo');assert.equal(spawnSync('/usr/bin/mkfifo',[fifo]).status,0);
 await assert.rejects(callGatewayTool(options,'write_task_file',{path:fifo,text:'bad'}));
 await assert.rejects(callGatewayTool(options,'read_file',{path:fifo}));
});

test('a parent swapped after open cannot redirect or truncate either file',async t=>{
 const {renameSync}=await import('node:fs');const dir=mkdtempSync(join(tmpdir(),'kai148-parent-race-'));t.after(()=>removeFolder(dir));
 const parent=join(dir,'tasks','scope'),outside=join(dir,'outside');mkdirSync(parent,{recursive:true});mkdirSync(outside);writeFileSync(join(parent,'plan.md'),'ORIGINAL');writeFileSync(join(outside,'plan.md'),'PRESERVE');
 await assert.rejects(callGatewayTool({mode:'assistant',support:dir,cwd:dir,kairos:'/bin/false',env:{},afterWriteOpen:()=>{renameSync(parent,`${parent}-moved`);symlinkSync(outside,parent,'junction');}},'write_task_file',{path:join(parent,'plan.md'),text:'bad'}));
 assert.equal(readFileSync(join(outside,'plan.md'),'utf8'),'PRESERVE');
 // Windows does not rename a folder while a file in it is open, so there the swap itself fails and the file is where it was.
 assert.equal(readFileSync(join(IS_WINDOWS?parent:`${parent}-moved`,'plan.md'),'utf8'),'ORIGINAL');
});

test('public research pins approved DNS answers and rechecks every redirect including DNS changes',async()=>{
 const {fetchPublicResearch,isPublicResearchAddress}=await import('../dist/qchat/copilot-research.js');
 for(const ip of ['127.0.0.1','10.0.0.1','172.16.0.1','192.168.1.1','169.254.169.254','100.64.0.1','0.0.0.0','224.0.0.1','::','::1','::ffff:127.0.0.1','fe80::1','fc00::1','2001:db8::1'])assert.equal(isPublicResearchAddress(ip),false,ip);
 for(const ip of ['8.8.8.8','1.1.1.1','2606:4700:4700::1111'])assert.equal(isPublicResearchAddress(ip),true,ip);
 let calls=0;const pinned=[];
 const publicOptions={lookup:async()=>[{address:'1.1.1.1',family:4}],request:async(url,address,remaining)=>{pinned.push({host:url.hostname,address:address.address});assert.ok(remaining>0&&remaining<=30000);return{status:200,body:'Synthetic public page'};}};
 assert.equal(await fetchPublicResearch('https://public.example/',publicOptions),'Synthetic public page');assert.deepEqual(pinned,[{host:'public.example',address:'1.1.1.1'}]);
 await assert.rejects(fetchPublicResearch('https://public.example/',{...publicOptions,request:async()=>({status:302,location:'http://127.0.0.1/private',body:''})}),/public/);
 await assert.rejects(fetchPublicResearch('https://public.example/',{lookup:async()=>++calls===1?[{address:'1.1.1.1',family:4}]:[{address:'10.0.0.1',family:4}],request:async()=>({status:302,location:'/next',body:''})}),/public/);assert.equal(calls,2);
 await assert.rejects(fetchPublicResearch('https://public.example/',{...publicOptions,lookup:async()=>[{address:'1.1.1.1',family:4},{address:'10.0.0.1',family:4}]}),/public/);
 await assert.rejects(fetchPublicResearch('https://public.example/',{...publicOptions,request:async()=>({status:302,location:'/loop',body:''})}),/five redirects/);
 await assert.rejects(fetchPublicResearch('https://public.example/',{...publicOptions,request:async()=>({status:200,body:'x'.repeat(1024*1024+1)})}),/exceeds/);
});

test('multibyte task writes and edits enforce the byte cap without truncating the original',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'kai148-gateway-bytes-'));t.after(()=>removeFolder(dir));mkdirSync(join(dir,'tasks'));
 const path=join(dir,'tasks','plan.md');writeFileSync(path,'original');
 const options={mode:'assistant',support:dir,cwd:dir,kairos:'/bin/false',env:{}};
 const large='界'.repeat(400000);
 await assert.rejects(callGatewayTool(options,'write_task_file',{path,text:large}),/1 MiB/);
 assert.equal(readFileSync(path,'utf8'),'original');
 await assert.rejects(callGatewayTool(options,'edit_task_file',{path,old_text:'original',new_text:large}),/1 MiB/);
 assert.equal(readFileSync(path,'utf8'),'original');
});
