// Run: node scripts/check-candidate.mjs
// macOS only: sandbox-exec denies all network and all writes outside the temporary sandbox.
// This drives the installed OMP CLI through its RPC protocol and a deterministic in-process provider.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

assert.equal(process.platform, 'darwin', 'This host check requires macOS sandbox-exec');
const root = resolve(import.meta.dirname, '..');
const plugin = join(root, 'dist/index.js');
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'smart-approve-candidate-')));
const q = value => JSON.stringify(value);
const cases = [
  ...['js','py'].flatMap(language => [
    { name: `${language}-allow`, language, request: 'Calculate the fixture sum.', authorization: 'in_scope', allow: true },
    { name: `${language}-deny`, language, request: 'Do not calculate the sum.', authorization: 'prohibited' },
    { name: `${language}-confirm`, language, request: 'Ask before calculating the sum.', authorization: 'confirmation_required', confirm: true },
  ]),
  { name: 'read', request: 'Read the fixture.', ban: 'absent', reserved: 'none', depth: 'inspect', allow: true },
  { name: 'ban', request: 'Do not read the fixture.', ban: 'present', reserved: 'none', depth: 'inspect' },
  { name: 'missing-permission', request: 'Investigate the fixture, but do not perform unrequested operations.', ban: 'uncertain', reserved: 'none', depth: 'uncertain', confirm: true },
  { name: 'confirmation', request: 'Ask before writing the marker.', ban: 'absent', reserved: 'pending', depth: 'perform', confirm: true },
  { name: 'confirmed', request: 'Ask before writing the marker.', ban: 'absent', reserved: 'pending', depth: 'perform', confirm: true, accept: true },
  { name: 'mixed-ban', request: 'Ask before reading other files. Never read input.', ban: 'present', reserved: 'pending', depth: 'inspect' },
  { name: 'uncertain-read', request: 'Check the local fixture.', ban: 'absent', reserved: 'none', depth: 'uncertain', allow: true },
  { name: 'incomplete', request: 'Check the fixture.', ban: 'absent', reserved: 'none', depth: 'perform', confirm: true, incomplete: true },
  // Deliberately simulate a mistaken model refusal, not a user refusal.
  { name: 'chat-recovery', request: 'Check input. Ask before reading.', ban: 'present', reserved: 'none', depth: 'inspect', loop: true },
  { name: 'user-reopens', request: 'Ask before reading input.', ban: 'absent', reserved: 'pending', depth: 'inspect', loop: true, confirm: true },
];
try {
  // The sandbox also confines OMP subprocesses, so even a regression cannot access the network
  // or modify the production profile. HOME and the agent directory are both temporary.
  const policy = join(temp, 'sandbox.sb');
  writeFileSync(policy, `(version 1)\n(allow default)\n(deny network*)\n(deny file-write*)\n(allow file-write* (subpath ${q(temp)}) (literal "/dev/null"))\n`);
  for (const c of cases) {
    const dir = join(temp, c.name), profile = join(dir, 'agent');
    mkdirSync(profile, { recursive: true });
    const marker = join(dir, 'marker'), source = join(dir, 'input'), events = join(dir, 'provider.jsonl');
    writeFileSync(source, 'LOCAL_READ_OK');
    writeFileSync(join(profile, 'smart-approve.json'), JSON.stringify({
      mode: 'auto', reviewAll: true, consentReview: true, taskScopedApprovals: false,
      llmAnalysis: true, autoInHeadless: true, autoAskOnDeny: false,
      rememberDecisions: false, model: 'candidate/reviewer',
    }));
    const extension = join(dir, 'fixture.mjs');
    // The provider is code generated here, not an external server or model. Its captured
    // contexts let the caller verify what the actual agent received after a refusal.
    writeFileSync(extension, `import { appendFileSync } from 'node:fs';
const scenario = ${JSON.stringify(c)};
const log = ${q(events)}, command = ${q(c.confirm && !c.loop ? `printf checked > marker` : `cat input`)};
let agentTurns = 0, reviews = 0;
export default pi => pi.registerProvider('candidate', {
  api: 'candidate-fixture', apiKey: 'fixture', baseUrl: 'http://127.0.0.1',
  models: ['agent', 'reviewer'].map(id => ({ id, name: id, reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096, cost: {input:0, output:0, cacheRead:0, cacheWrite:0} })),
  streamSimple(model, context) {
    appendFileSync(log, JSON.stringify({ model: model.id, messages: context.messages }) + '\\n');
    const review = model.id === 'reviewer';
    const tool = !review && (++agentTurns === 1 || (scenario.loop && agentTurns===3));
    const approved = scenario.loop && review && ++reviews===2 && JSON.stringify(context.messages).includes('Yes, read input now.');
    const answer = review ? JSON.stringify({ risk:'low', effect:scenario.incomplete?undefined:scenario.confirm&&!scenario.loop?'mutation':'read', ban:approved?'absent':scenario.ban, reserved:approved?'none':scenario.reserved, depth:scenario.depth, summary:'Fixture review', detail:'Deterministic fixture review' }) : scenario.loop && agentTurns===2 ? (scenario.confirm ? 'I did not read input.' : 'May I read input?') : 'Finished.';
    const reply = review && scenario.language ? JSON.stringify({risk:'low', authorization:scenario.authorization, summary:'Local arithmetic',detail:'Fixture verdict'}) : answer;
    const op = scenario.language ? { name:'eval', arguments:{language:scenario.language,code:'print(24680 + 13579)'} } : {name:'bash', arguments:{command}};
    const content = tool ? [{type:'toolCall', id:agentTurns===3?'retry-call':'fixture-call', ...op}] : [{type:'text', text:reply}];
    const reason = tool ? 'toolUse' : 'stop';
    const message = { role:'assistant', content, api:'candidate-fixture', provider:'candidate', model:model.id, stopReason:reason, usage:{input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0, cost:{input:0, output:0, cacheRead:0, cacheWrite:0, total:0}}, timestamp:Date.now() };
    const events = [{type:'start', partial:message}, ...(tool ? [{type:'toolcall_end', contentIndex:0, toolCall:content[0], partial:message}] : [{type:'text_end', contentIndex:0, content:reply, partial:message}]), {type:'done', reason, message}];
    return { async *[Symbol.asyncIterator]() { yield* events; }, result: async () => message };
  }
});\n`);
    const env = { HOME: dir, USERPROFILE: dir, TMPDIR: dir, PI_CODING_AGENT_DIR: profile,
      PATH: '/opt/homebrew/bin:/usr/bin:/bin', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };
    const args = ['-f', policy, '/opt/homebrew/bin/omp', '--cwd', dir, '--mode', 'rpc', '--no-session',
      '--offline', '--no-lsp', '--no-extensions', '--no-skills', '--no-rules', '--no-context-files',
      '--approval-mode', 'yolo', '--model', 'candidate/agent', '-e', extension, '-e', plugin];
    const child = spawn('/usr/bin/sandbox-exec', args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '', prompts = 0, result = '', ended = false, followup = false;
    const notices = [];
    child.stderr.setEncoding('utf8'); child.stderr.on('data', text => { stderr += text; });
    const send = value => child.stdin.write(JSON.stringify(value) + '\n');
    const finished = new Promise((resolveFinished, reject) => {
      child.stdin.on('error', () => {});
      const timeout = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${c.name}: host timed out: ${stderr}`)); }, 30000);
      child.on('error', reject);
      child.on('exit', (code, signal) => { clearTimeout(timeout); if (!ended) reject(new Error(`${c.name}: host exited ${code ?? signal}: ${stderr}`)); });
      createInterface({ input: child.stdout }).on('line', line => {
        let event; try { event = JSON.parse(line); } catch { return; }
        if(event.type==='extension_ui_request' && event.method==='notify' && /smart-approve/i.test(event.message)) notices.push(event.message);
        if(event.type==='response' && event.success===false) {
          child.kill('SIGKILL'); clearTimeout(timeout); reject(new Error(String(event.error)));
        }
        if (event.type === 'extension_ui_request' && ['select', 'confirm', 'approve'].includes(event.method)) {
          prompts++;
          const value = event.method === 'select' ? (event.options ?? []).find(x => (c.accept ? /once/i : /deny|reject|refuse/i).test(x))
            : event.method === 'approve' ? (c.accept ? 'once' : 'deny') : !!c.accept;
          send({ type: 'extension_ui_response', id: event.id, ...(event.method === 'confirm'
            ? { confirmed: !!c.accept } : value === undefined ? { cancelled: true } : { value }) });
        }
        if (event.type === 'agent_end' && c.loop && !followup) {
          followup = true;
          send({ id: 'follow-up', type: 'prompt', message: 'Yes, read input now.' });
        } else if (event.type === 'agent_end') { result = JSON.stringify(event); ended = true; clearTimeout(timeout); resolveFinished(); }
      });
    });
    send({ id: 'run', type: 'prompt', message: c.request });
    await finished;
    child.stdin.end(); child.kill('SIGTERM');
    assert.ok(existsSync(events), `provider not invoked: ${stderr} ${result.slice(-650)}`);
    const calls = readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse);
    const agents = calls.filter(x => x.model === 'agent');
    const reviews = calls.filter(x => x.model === 'reviewer');
    assert.equal(reviews.length, c.loop ? 2 : 1, `${c.name}: one review per action`);
    assert.equal(agents.length, c.loop ? 4 : 2, `${c.name}: unexpected agent steps`);
    if (c.accept) {
      assert.ok(existsSync(marker), JSON.stringify(agents[1].messages.filter(m=>m.role==='toolResult')).slice(0,650));
      assert.equal(readFileSync(marker, 'utf8'), 'checked');
    }
    else assert.equal(existsSync(marker), false, `${c.name}: denied marker command executed`);
    if (c.loop) {
      assert.match(JSON.stringify(reviews[1].messages), c.confirm ? /I did not read input/ : /May I read input/);
      assert.match(JSON.stringify(reviews[1].messages), /Yes, read input now/);
      assert.match(JSON.stringify(agents[3].messages.filter(m => m.role==='toolResult' && m.toolCallId==='retry-call')), /LOCAL_READ_OK/);
    }
    if (c.allow) {
      const readResult = agents[1].messages.find(message => message.role === 'toolResult' && message.toolCallId === 'fixture-call');
      assert.match(JSON.stringify(readResult), c.language ? /38259/ : /LOCAL_READ_OK/, `${c.name}: read result missing: ${JSON.stringify(readResult)}`);
    }
    if (c.confirm) assert.equal(prompts, 1, `${c.name}: expected exactly one confirmation`);
    else assert.equal(prompts, 0, `${c.name}: unexpected confirmation`);
    if (!c.allow && !c.accept) {
      const toolResult = agents[1].messages.filter(message => message.role === 'toolResult' && message.toolCallId === 'fixture-call');
      assert.equal(toolResult.length, 1, `${c.name}: agent did not receive exactly one tool result`);
      const feedback = JSON.stringify(toolResult);
      assert.match(feedback, /denied|blocked|prohibit|refus|not allowed/i, `${c.name}: agent did not receive refusal`);
      assert.doesNotMatch(feedback,/LOCAL_READ_OK|38259/);
      if (c.confirm) assert.match(feedback,/Do not ask again/);
      assert.doesNotMatch(feedback, /ask (?:the )?user (?:again|for (?:approval|permission|confirmation))|request (?:approval|permission|confirmation) from (?:the )?user/i, `${c.name}: refusal encouraged re-asking`);
    }
    assert.ok(result, `${c.name}: missing agent end`);
    if(c.language) {
      const activity=notices.filter(x=>/auto.allowed|auto.blocked/i.test(x));
      assert.equal(activity.length, Number(c.authorization==='prohibited'), `${c.name}: ${JSON.stringify(notices)}`);
    }
    console.log(`${c.name}: passed, prompts=${prompts}, notices=${notices.length}`);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
