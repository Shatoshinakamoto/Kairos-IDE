import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { GEMINI_CONTEXT_NAME_NOTICE, GEMINI_TRUSTED_FOLDERS_FILE, geminiAdapter, geminiContextFileName, geminiSessionIdFor, isRefusal, launchPromptText, loadManifest, resolveLaunch, statusPolicyFor, storedArgv, waitReasonsFor } from '@kairos/providers';
const manifest = () => loadManifest().find(e => e.provider === 'gemini');
const req = {session_id:'0193a0c0-0000-7000-8000-0000000000aa', runtime_epoch:1, binary:'/opt/homebrew/bin/gemini', cwd:'/work/agent', runtime_version:'0.73.0'};
const rt = '/Users/test/Library/Application Support/Kairos/runtimes/r1';
const withContext = {...req, runtime_dir:rt, context:{text:'Synthetic engineering contract', path:`${rt}/kairos-context.md`}};
const probe = (stdout, extra = {}) => geminiAdapter.probe({os:'macos', binary:req.binary, run:async () => ({code:0, stdout, stderr:'', timedOut:false, ...extra})});

test('Gemini matches only the qualified 0.73 binary; other versions and failed probes cannot launch', async () => {
  assert.equal((await probe('0.73.0\n')).matched, true);
  for (const out of ['0.74.0\n', '0.72.9\n', 'gemini 0.73.0\n', '']) {
    const p = await probe(out);
    assert.equal(p.matched, false, out);
    assert.match(p.notice, /general\.enableAutoUpdate/);
    assert.equal(isRefusal(geminiAdapter.launchSpec(req, p.entry)), true);
  }
  assert.equal((await probe('0.73.0\n', {timedOut:true})).matched, false);
  assert.equal((await geminiAdapter.probe({os:'linux', binary:req.binary, run:async () => ({code:0, stdout:'0.73.0\n', stderr:'', timedOut:false})})).matched, false);
});

test('Gemini first prompt is interactive, the UUID is per epoch, and resume never replays it', () => {
  const m = manifest();
  const argv = storedArgv(geminiAdapter.launchSpec({...req, start_args:['-i', 'synthetic prompt']}, m));
  assert.deepEqual(argv.slice(0, 3), [req.binary, '--session-id', geminiSessionIdFor(req.session_id, 1)]);
  assert.deepEqual(argv.slice(-2), ['-i', 'synthetic prompt']);
  assert.equal(storedArgv(geminiAdapter.launchSpec({...req, start_args:['-i', '-dash prompt']}, m)).at(-1), '--prompt-interactive=-dash prompt');
  assert.equal(storedArgv(geminiAdapter.launchSpec({...req, start_args:['--prompt-interactive=-edge']}, m)).at(-1), '--prompt-interactive=-edge');
  assert.notEqual(geminiSessionIdFor(req.session_id, 1), geminiSessionIdFor(req.session_id, 2));
  assert.match(geminiSessionIdFor(req.session_id, 1), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  const recorded = geminiSessionIdFor(req.session_id, 1);
  const resume = storedArgv(geminiAdapter.resumeSpec({...req, provider_session_id:recorded, start_args:['-i', 'MUST NOT REPLAY']}, m));
  assert.deepEqual(resume.slice(1, 3), ['-r', recorded]);
  assert.equal(resume.includes('MUST NOT REPLAY') || resume.includes('-i') || resume.includes('--session-id'), false);
  for (const id of ['latest', '1', '../other', null]) assert.equal(geminiAdapter.resumeSpec({...req, provider_session_id:id}, m).code, 'E_RESUME_NOT_AVAILABLE');
  assert.equal(launchPromptText('gemini', ['-i', '-hello']), '-hello');
  assert.equal(launchPromptText('gemini', ['--prompt-interactive=-hello']), '-hello');
  assert.equal(launchPromptText('gemini', ['-p', 'hello']), null);
});

test('Gemini refuses session stealing, headless modes, Kairos-owned options, unreviewed words and malformed inputs', () => {
  const m = manifest();
  for (const argv of [['-p', 'hi'], ['--prompt=hi'], ['-i', 'hi'], ['--session-id', 'x'], ['-r', 'latest'], ['--resume=latest'], ['--acp'], ['-o', 'json'], ['--approval-mode', 'yolo'], ['-y'], ['--yolo'], ['-w'], ['--list-sessions'], ['--no-debug'], ['--invented'], ['positional prompt'], ['--model'], ['--model', '-d'], ['-m', 'x', 'extra']]) {
    assert.equal(geminiAdapter.launchSpec({...req, argv}, m).refused, true, JSON.stringify(argv));
  }
  assert.equal(geminiAdapter.launchSpec({...req, argv:['--sandbox']}, m).code, 'E_LAUNCH_UNSUPPORTED');
  assert.equal(geminiAdapter.launchSpec({...req, argv:['-s']}, m).code, 'E_LAUNCH_UNSUPPORTED');
  const ok = geminiAdapter.launchSpec({...req, argv:['-m', 'gemini-pro', '--allowed-tools=read_file', '--debug', '--screen-reader']}, m);
  assert.equal(isRefusal(ok), false);
  for (const start_args of [['hello'], ['-p', 'hello'], ['-i', 'a', 'b'], ['-i', '   '], ['-i', 'a\0b']]) assert.equal(geminiAdapter.launchSpec({...req, start_args}, m).refused, true, JSON.stringify(start_args));
  for (const bad of [{binary:'gemini'}, {cwd:'relative'}, {session_id:'nope'}, {runtime_epoch:0}]) assert.equal(geminiAdapter.launchSpec({...req, ...bad}, m).code, 'E_INVALID_ARGUMENT');
  // The included folder becomes a workspace folder, and its flag splits on commas.
  for (const runtime_dir of ['relative/rt', '/work/agent', '/work/agent/rt', '/work', '/rt,extra']) assert.equal(geminiAdapter.launchSpec({...withContext, runtime_dir}, m).code, 'E_INVALID_ARGUMENT', runtime_dir);
  assert.equal(geminiAdapter.launchSpec({...withContext, runtime_dir:undefined}, m).code, 'E_INVALID_ARGUMENT');
});

test('Kairos context reaches Gemini through an owned trusted folder; the worktree and user trust file stay untouched', () => {
  const m = manifest();
  const spec = geminiAdapter.launchSpec(withContext, m);
  assert.deepEqual(spec.files.map(f => f.name), ['gemini/GEMINI.md', GEMINI_TRUSTED_FOLDERS_FILE]);
  assert.equal(spec.files[0].contents, 'Synthetic engineering contract');
  assert.deepEqual(JSON.parse(spec.files[1].contents), {[join(rt, 'gemini')]:'TRUST_FOLDER'});
  assert.ok(spec.files.every(f => f.mode === 0o600));
  assert.deepEqual(spec.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH, {literal:join(rt, GEMINI_TRUSTED_FOLDERS_FILE)});
  assert.deepEqual(spec.env.GEMINI_CLI_TRUST_WORKSPACE, {literal:'true'});
  assert.deepEqual(spec.env.GEMINI_CLI_NO_RELAUNCH, {literal:'true'});
  assert.ok(storedArgv(spec).includes(`--include-directories=${join(rt, 'gemini')}`));
  assert.equal(storedArgv(spec).some(a => a.includes('Synthetic engineering contract')), false);
  assert.equal(spec.runtime.hooks, 'none');
  // Resume refreshes the context turn from the current file (G4), so it gets the context again.
  const resumed = geminiAdapter.resumeSpec({...withContext, provider_session_id:geminiSessionIdFor(req.session_id, 1)}, m);
  assert.deepEqual(resumed.files.map(f => f.name), ['gemini/GEMINI.md', GEMINI_TRUSTED_FOLDERS_FILE]);
  // Gemini reads only the names in its context.fileName setting.
  assert.equal(geminiAdapter.launchSpec({...withContext, context_file_names:['AGENTS.md', 'GEMINI.md']}, m).files[0].name, 'gemini/GEMINI.md');
  assert.equal(geminiAdapter.launchSpec({...withContext, context_file_names:['AGENTS.md']}, m).files[0].name, 'gemini/AGENTS.md');
  const unusable = geminiAdapter.launchSpec({...withContext, context_file_names:['../x.md', 'sub/AGENTS.md', '.hidden']}, m);
  assert.deepEqual([unusable.files, unusable.notices.includes(GEMINI_CONTEXT_NAME_NOTICE), storedArgv(unusable).some(a => a.startsWith('--include-directories'))], [[], true, false]);
  assert.equal(geminiContextFileName(null), 'GEMINI.md');
  assert.equal(geminiContextFileName([]), 'GEMINI.md');
  const unqualified = structuredClone(m); unqualified.launch.context_file_flag.state = 'documented';
  const gated = geminiAdapter.launchSpec(withContext, unqualified);
  assert.deepEqual([gated.files, gated.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH, gated.notices.length], [[], undefined, 1]);
  assert.equal(geminiAdapter.launchSpec(req, m).files.length, 0);
  const resolved = resolveLaunch(spec, m, {HOME:'/Users/test', GEMINI_CLI_HOME:'/Users/test/alt', KAIROS_HOOK_TOKEN:'stale'}, {reportToken:'report', hookToken:'a'.repeat(64), secret:() => { throw Error('unexpected secret'); }});
  assert.equal(resolved.env.KAIROS_HOOK_TOKEN, undefined);
  assert.equal(resolved.env.GEMINI_CLI_HOME, '/Users/test/alt');
  assert.equal(resolved.env.KAIROS_SESSION_ID, req.session_id);
  // Another included folder would stop at Gemini's trust dialog, since this run trusts only Kairos's (G15).
  for (const argv of [['--include-directories=/Users/x/lib'], ['--include-directories', '/Users/x/lib']]) {
    assert.equal(geminiAdapter.launchSpec({...withContext, argv}, m).code, 'E_FORBIDDEN_FLAG', argv.join(' '));
    assert.equal(geminiAdapter.resumeSpec({...withContext, argv, provider_session_id:geminiSessionIdFor(req.session_id, 1)}, m).code, 'E_FORBIDDEN_FLAG');
  }
  assert.ok(storedArgv(geminiAdapter.launchSpec({...req, argv:['--include-directories=/Users/x/lib']}, m)).includes('--include-directories=/Users/x/lib'), 'without Kairos context the user trust file applies');
  assert.equal(gated.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH, undefined);
  assert.ok(storedArgv(geminiAdapter.launchSpec({...withContext, argv:['--include-directories=/Users/x/lib']}, unqualified)).includes('--include-directories=/Users/x/lib'), 'nor when the context flag is not qualified');
});

test('Gemini permission modes pass an explicit approval mode; status is transcript-only with Gemini turn ends', () => {
  const m = manifest();
  for (const [mode, value] of [['ask', 'default'], ['acceptEdits', 'auto_edit'], ['plan', 'plan'], ['bypass', 'yolo']]) {
    const argv = storedArgv(geminiAdapter.launchSpec({...req, permissions:mode}, m));
    assert.equal(argv[argv.indexOf('--approval-mode') + 1], value, mode);
    assert.equal(argv.filter(a => a === '--approval-mode').length, 1);
  }
  assert.equal(storedArgv(geminiAdapter.launchSpec(req, m)).includes('--approval-mode'), true);
  assert.equal(statusPolicyFor(m).sources.hook.enabled, false);
  assert.equal(statusPolicyFor(m).sources.transcript.enabled, true);
  assert.equal(geminiAdapter.transcriptSource(m) !== null, true);
  assert.equal(geminiAdapter.normalizeHook({}, m, {}).rejected, true);
  const reasons = waitReasonsFor('gemini');
  for (const key of ['gemini', 'gemini.tool_calls.cancelled', 'info.cancelled', 'error', 'resume:idle']) assert.equal(reasons[key], 'turn_end', key);
  assert.equal(reasons['gemini.tool_calls'], undefined);
});
