import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AgentEvent, AgentSettings, TurnOptions } from '../server/types.js';

/**
 * OpenCode over ACP, against a fake `opencode acp` (test/fixtures/fake-acp-hermes.mjs): the permission
 * rules passed in for each autonomy level, sessions and settings, Stop, and its model list.
 */

const scratch = mkdtempSync(join(tmpdir(), 'tts-opencode-'));
const fixture = resolve(fileURLToPath(new URL('./fixtures/fake-acp-hermes.mjs', import.meta.url)));
const logFile = join(scratch, 'acp.log');
const work = join(scratch, 'work');
const team = join(scratch, 'team');
let command = '';
const saved: Record<string, string | undefined> = {};

before(() => {
  mkdirSync(work);
  mkdirSync(team);
  if (process.platform === 'win32') {
    command = join(scratch, 'fake-opencode.cmd');
    writeFileSync(command, `@node "${fixture}" %*\r\n`);
  } else {
    command = join(scratch, 'fake-opencode');
    writeFileSync(command, `#!/bin/sh\nexec node "${fixture}" "$@"\n`);
    chmodSync(command, 0o755);
  }
  // An OpenCode config folder of our own, for its default model.
  const cfgDir = join(scratch, 'oc-config');
  mkdirSync(cfgDir);
  writeFileSync(
    join(cfgDir, 'opencode.jsonc'),
    '{\n  // default\n  "model": "basalt/qwen-local",\n  "provider": {\n    "basalt": {\n      "models": { "qwen-local": { "id": "Qwen" } }\n    }\n  }\n}\n',
  );
  for (const [k, v] of Object.entries({ FAKE_ACP_LOG: logFile, OPENCODE_CONFIG_DIR: cfgDir })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});

after(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // A closed fake OpenCode can take a moment to exit and let go of its folder (Windows).
  await new Promise((r) => setTimeout(r, 1000));
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const lines = () =>
  existsSync(logFile)
    ? readFileSync(logFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const sent = () => lines().filter((m) => !m.started);
const starts = () => lines().filter((m) => m.started);
const clearLog = () => rmSync(logFile, { force: true });

async function adapter(extra: Record<string, unknown> = {}) {
  const { OpenCodeAdapter } = await import('../server/agents/opencode.js');
  return new OpenCodeAdapter({ id: 'oc', name: 'OpenCode', adapter: 'opencode', command, ...extra });
}

function opts(prompt: string, settings: Partial<AgentSettings> = {}, sessionId?: string) {
  const events: AgentEvent[] = [];
  const o: TurnOptions = {
    prompt,
    cwd: work,
    extraDirs: [team],
    settings: { model: '', effort: '', autonomy: 'edits', ...settings },
    sessionId,
    onEvent: (e) => events.push(e),
  };
  return { o, events };
}

test('permission rules for each autonomy level', async () => {
  const { permissionRules } = await import('../server/agents/opencode.js');
  const edits = permissionRules('edits', [team], ['git', 'npm']) as any;
  assert.equal(edits.edit, 'allow');
  assert.deepEqual(edits.bash, { '*': 'deny', git: 'allow', 'git *': 'allow', npm: 'allow', 'npm *': 'allow' });
  assert.equal(edits.external_directory['*'], 'deny', 'nothing outside its folders…');
  assert.equal(edits.external_directory[team], 'allow', '…except its extra folders');
  assert.equal(edits.external_directory[`${team.replaceAll('\\', '/')}/**`], 'allow', 'in forward-slash form too');
  const auto = permissionRules('auto', [team]) as any;
  assert.equal(auto.bash, undefined, "auto: commands follow OpenCode's own rules");
  assert.equal(auto.external_directory['*'], 'deny');
  const ro = permissionRules('read', [team]) as any;
  assert.deepEqual([ro.edit, ro.bash, ro.external_directory, ro.webfetch, ro.doom_loop], ['deny', 'deny', 'allow', 'allow', 'deny']);
  // .env files: denied (an ask would cancel the turn), templates readable; the last matching rule wins.
  assert.deepEqual(Object.entries(ro.read), [['*', 'allow'], ['*.env', 'deny'], ['*.env.*', 'deny'], ['*.env.example', 'allow'], ['*.env.sample', 'allow'], ['*.env.template', 'allow']]);
  assert.equal((permissionRules('edits', [team]) as any).read['*.env'], 'deny');
  assert.equal((permissionRules('edits', [team]) as any).doom_loop, 'deny', 'below Full nothing is left as an ask');
  assert.equal((permissionRules('full', []) as any).bash, 'allow');
  assert.ok((permissionRules('edits', []) as any).bash['python *'], 'the default dev commands');
  // Read-only folders (the helper's view of a project): readable, never editable, at any level.
  const proj = join(scratch, 'project');
  for (const level of ['edits', 'auto', 'full'] as const) {
    const r = permissionRules(level, [team], undefined, [proj], work) as any;
    assert.equal(r.edit['*'], 'allow', level);
    assert.equal(r.edit[`${proj.replaceAll('\\', '/')}/**`], 'deny', `${level}: no edits in a read-only folder`);
    assert.equal(r.edit['../project/**'], 'deny', `${level}: in the form relative to its own folder too`);
    assert.equal(r.edit[team], undefined, `${level}: a writable folder stays editable`);
    if (level !== 'full') {
      assert.equal(r.external_directory[proj], 'allow', `${level}: but it can read there`);
      assert.equal(r.bash, 'deny', `${level}: and runs no commands, which could write there`);
    }
  }
});

test('a turn: rules passed in, project config off, settings sent, reply and usage', async () => {
  clearLog();
  const a = await adapter();
  try {
    const t = opts('hi', { model: 'basalt/other', effort: 'high' });
    const r = await a.runTurn(t.o).done;
    assert.equal(r.text, 'hello there');
    assert.equal(r.sessionId, 's1');
    assert.deepEqual(r.usage, { input: 100, output: 7, cached: 40 });
    const [start] = starts();
    assert.equal(start.noProjectConfig, '1', "a project's own opencode.json can't widen the rules");
    assert.equal(JSON.parse(start.config).permission.bash['*'], 'deny');
    const m = sent();
    assert.deepEqual(m.map((x) => x.method), ['initialize', 'session/new', 'session/set_config_option', 'session/set_config_option', 'session/set_config_option', 'session/prompt']);
    assert.deepEqual(m.slice(2, 5).map((x) => [x.params.configId, x.params.value]), [['mode', 'build'], ['model', 'basalt/other'], ['effort', 'high']]);
    // Same settings again: only the prompt, in the same OpenCode.
    clearLog();
    await a.runTurn(opts('again', { model: 'basalt/other', effort: 'high' }, 's1').o).done;
    assert.deepEqual(sent().map((x) => x.method), ['session/prompt']);
    // Back to the default model and effort.
    clearLog();
    await a.runTurn(opts('again', {}, 's1').o).done;
    assert.deepEqual(sent().filter((x) => x.method === 'session/set_config_option').map((x) => [x.params.configId, x.params.value]), [['model', 'basalt/qwen-local'], ['effort', 'default']]);
  } finally {
    a.dispose();
  }
});

test('another autonomy level starts OpenCode with its rules and resumes the session', async () => {
  clearLog();
  const a = await adapter();
  try {
    const first = await a.runTurn(opts('hi').o).done;
    process.env.FAKE_ACP_SESSIONS = first.sessionId; // the new OpenCode still has it on disk
    clearLog();
    await a.runTurn(opts('hi', { autonomy: 'read' }, first.sessionId).o).done;
    const [start] = starts();
    const perm = JSON.parse(start.config).permission;
    assert.deepEqual([perm.edit, perm.bash, perm.external_directory], ['deny', 'deny', 'allow']);
    const m = sent();
    assert.deepEqual(m.slice(0, 2).map((x) => x.method), ['initialize', 'session/resume']);
    assert.ok(m.some((x) => x.params?.configId === 'mode' && x.params.value === 'plan'), 'read-only: plan mode');
  } finally {
    delete process.env.FAKE_ACP_SESSIONS;
    a.dispose();
  }
});

test('a request that still asks is refused below Full access, allowed at Full', async () => {
  const a = await adapter();
  try {
    const t = opts(`EDIT ${join(work, 'x.txt')}`);
    assert.equal((await a.runTurn(t.o).done).text, 'was refused');
    assert.ok(t.events.some((e) => e.kind === 'log' && e.text.startsWith('✖ refused')));
    assert.ok(t.events.some((e) => e.kind === 'tool_end' && !e.ok));
    const f = opts(`EDIT ${join(work, 'x.txt')}`, { autonomy: 'full' });
    assert.equal((await a.runTurn(f.o).done).text, 'wrote it');
  } finally {
    a.dispose();
  }
});

test('Stop cancels the running turn; a queued one ends without touching it', async () => {
  clearLog();
  const a = await adapter();
  try {
    const first = await a.runTurn(opts('hi').o).done;
    const running = a.runTurn(opts('SLOW', {}, first.sessionId).o);
    const queued = a.runTurn(opts('hi', {}, first.sessionId).o);
    await new Promise((r) => setTimeout(r, 300));
    queued.kill();
    await assert.rejects(queued.done, /killed/);
    assert.ok(!sent().some((m) => m.method === 'session/cancel'));
    running.kill();
    await assert.rejects(running.done, /killed/);
    assert.ok(sent().some((m) => m.method === 'session/cancel'));
    assert.equal((await a.runTurn(opts('hi', {}, first.sessionId).o).done).text, 'hello there');
  } finally {
    a.dispose();
  }
});

test('a session stuck in plan mode fails a working turn with a clear reason', async () => {
  process.env.FAKE_ACP_MODE_STUCK = '1';
  const a = await adapter();
  try {
    await assert.rejects(a.runTurn(opts('hi').o).done, /couldn't switch to build mode/);
    // Read-only only notes it: the rules already allow no edits or commands.
    const r = opts('hi', { autonomy: 'read' });
    assert.equal((await a.runTurn(r.o).done).text, 'hello there');
  } finally {
    delete process.env.FAKE_ACP_MODE_STUCK;
    a.dispose();
  }
});

test('back to "default" with no default in its config: a new conversation, not the old model', async () => {
  const empty = join(scratch, 'oc-config-empty');
  mkdirSync(empty, { recursive: true });
  const before = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = empty;
  const a = await adapter();
  try {
    const first = await a.runTurn(opts('hi', { model: 'local/quota-test' }).o).done;
    const err = await a.runTurn(opts('hi', {}, first.sessionId).o).done.then(() => undefined, (e: Error) => e);
    assert.match(String(err?.message), /no default model in its config/);
    const { classifyFailure } = await import('../server/failures.js');
    assert.equal(classifyFailure(err!.message), 'unknown', 'read as a lost session, so the app retries with a new one');
    // The app's retry: a new conversation, which starts on OpenCode's own default.
    assert.equal((await a.runTurn(opts('hi').o).done).text, 'hello there');
  } finally {
    process.env.OPENCODE_CONFIG_DIR = before;
    a.dispose();
  }
});

test('a session OpenCode no longer has fails the turn, so the app starts a fresh one', async () => {
  const a = await adapter();
  try {
    await assert.rejects(a.runTurn(opts('hi', {}, 'gone').o).done, /couldn't resume session gone/);
  } finally {
    a.dispose();
  }
});

test('model list: the default from its config; config accepts the program', async () => {
  const { modelCatalog } = await import('../server/agents/models.js');
  const cat = modelCatalog('opencode')!;
  assert.equal(cat.cliDefaultModel, 'basalt/qwen-local');
  // OPENCODE_CONFIG's file is loaded over the global config, so its model wins.
  const over = join(scratch, 'override.json');
  writeFileSync(over, '{ "model": "local/model-b" }');
  process.env.OPENCODE_CONFIG = over;
  try {
    assert.equal(modelCatalog('opencode')!.cliDefaultModel, 'local/model-b');
  } finally {
    delete process.env.OPENCODE_CONFIG;
  }
  const { stripJsonc } = await import('../server/agents/models.js');
  const parse = (t: string) => JSON.parse(stripJsonc(t));
  assert.equal(parse('{"model":"a/b"}').model, 'a/b', 'a one-line config');
  assert.equal(parse('{\n  /* c */ "x": { "model": "nested" },\n  "model": "top", // note\n}').model, 'top', 'comments, trailing comma, nested key');
  assert.equal(parse('{"url": "http://x//y", "s": "a /* b */"}').url, 'http://x//y', 'comment marks inside strings are kept');
  assert.equal(parse('{"a": {"name": "Local (beta,)"}, "b": ["x [y,]"], "model": "m",}').a.name, 'Local (beta,)', 'commas inside strings are kept');
  assert.deepEqual(parse('{"b": ["x [y,]", /* c */ ], }').b, ['x [y,]'], 'a trailing comma before a comment');
  assert.deepEqual(cat.efforts, ['low', 'medium', 'high']);
  const { validateAgentConfigs } = await import('../server/config.js');
  assert.equal(validateAgentConfigs([{ id: 'o', name: 'O', adapter: 'opencode', command: 'opencode' }])[0].adapter, 'opencode');
  assert.throws(() => validateAgentConfigs([{ id: 'o', name: 'O', adapter: 'opencode', command: 'opencode', profile: 'x' }]), /Hermes program only/);
});
