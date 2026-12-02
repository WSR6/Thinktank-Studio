import { relative } from 'node:path';
import type { AgentAdapter, AgentConfig, AgentSettings, Autonomy, Turn, TurnOptions, TurnResult, TurnUsage } from '../types.js';
import { AcpConnection } from './acp.js';
import { summarize, truncate } from './base.js';
import { DEFAULT_ALLOW_COMMANDS } from './catalog.js';
import { imageBlocks } from './hermes-acp.js';
import { modelCatalog } from './models.js';

/**
 * OpenCode over ACP (`opencode acp`): one OpenCode kept running per agent, a turn is a session/prompt.
 *
 * What it may do is set in OpenCode's own permission rules, passed in OPENCODE_CONFIG_CONTENT (added
 * on top of the user's config; their file is not changed). OpenCode enforces them itself, chained
 * commands included, and a denied action comes back to the model as an error it can work around. (An
 * action the app refuses at an "ask" prompt would instead cancel OpenCode's whole turn, so nothing is
 * left to ask, and any request that still comes is refused unless the agent has Full access.)
 *  - read:  no edits, no commands; OpenCode's read-only "plan" mode.
 *  - edits: its file tools edit only in its own folder and its extra folders (team files, the repo's
 *           .git); only the dev commands (allowCommands, default git/npm/node/python/…). A command runs
 *           with the user's own file access, so `python -c …` can still write elsewhere: the same trust
 *           as "Edits + dev commands" for Claude Code and Grok (only Codex sandboxes its commands).
 *  - auto:  as edits, but commands follow OpenCode's own defaults (it has no safety check: any runs).
 *  - full:  everything allowed.
 * Below full, web fetches are allowed and OpenCode's repeated-call guard (doom_loop) denies rather than
 * asks, so neither can end up as an ask that would cancel the turn.
 * A project's own opencode.json is ignored (OPENCODE_DISABLE_PROJECT_CONFIG), so an agent can't widen
 * its rules by writing one.
 */

/** Close OpenCode after this long without a turn; the next turn starts it again and resumes the session. */
const IDLE_CLOSE_MS = 30 * 60_000;
/** After Stop, how long OpenCode gets to end the turn before it is closed. */
const CANCEL_GRACE_MS = 15_000;

/** Path patterns for a folder and everything in it, in both slash forms on Windows. */
function folderRules<A extends string>(dir: string, action: A): Record<string, A> {
  const out: Record<string, A> = {};
  for (const d of new Set([dir, dir.replaceAll('\\', '/')])) {
    const base = d.replace(/[\\/]+$/, '');
    out[base] = action;
    out[`${base}${d.includes('\\') ? '\\' : '/'}**`] = action;
  }
  return out;
}

/**
 * OpenCode's permission rules for an autonomy level. `dirs`: folders outside its own it may change
 * (team files, the repo's .git); `readDirs`: folders it may read but not change (fully only below Full,
 * where commands are off too; at Full its file tools still can't edit there).
 * `cwd`: its own folder, for the relative form of the read-only folders' deny rules.
 */
export function permissionRules(
  autonomy: Autonomy,
  dirs: string[],
  allowCommands: string[] = DEFAULT_ALLOW_COMMANDS,
  readDirs: string[] = [],
  cwd = '',
): Record<string, unknown> {
  // Edits are allowed (inside the folders below) except in the read-only folders. Some OpenCode versions
  // match edit rules against the path relative to its own folder ("../project/x"), so both forms.
  const relForms = (d: string) => (cwd && relative(cwd, d) ? [relative(cwd, d)] : []);
  const denied = readDirs.flatMap((d) => [d, ...relForms(d)]);
  const edit = readDirs.length ? Object.assign({ '*': 'allow' }, ...denied.map((d) => folderRules(d, 'deny'))) : 'allow';
  if (autonomy === 'full') return { edit, bash: 'allow', external_directory: 'allow', webfetch: 'allow', doom_loop: 'allow' };
  // Never an "ask" below full (a refused ask cancels the turn): fetching is fine, a loop is stopped.
  // OpenCode asks before reading .env files: deny them instead (secrets stay out of the model, the turn goes
  // on), except the usual templates. The last matching rule wins, so the specific ones come after '*'.
  const read = { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny', '*.env.example': 'allow', '*.env.sample': 'allow', '*.env.template': 'allow' };
  const quiet = { read, webfetch: 'allow', doom_loop: 'deny' };
  if (autonomy === 'read') return { edit: 'deny', bash: 'deny', external_directory: 'allow', ...quiet };
  const outside = Object.assign({ '*': 'deny' }, ...[...dirs, ...readDirs].map((d) => folderRules(d, 'allow')));
  // A command runs with the user's own file access (`node -e …` can write anywhere), so with read-only
  // folders in reach no command runs below Full access: the edit rule alone can't keep them read-only.
  if (readDirs.length) return { edit, bash: 'deny', external_directory: outside, ...quiet };
  if (autonomy === 'auto') return { edit, external_directory: outside, ...quiet };
  const bash: Record<string, string> = { '*': 'deny' };
  for (const c of allowCommands) {
    bash[c] = 'allow';
    bash[`${c} *`] = 'allow';
  }
  return { edit, bash, external_directory: outside, ...quiet };
}

/** What we last set on a session; `undefined` = not known (a resumed session). */
interface SessionState {
  model?: string;
  effort?: string;
  mode?: string;
}

interface ActiveTurn {
  sessionId: string;
  onUpdate(u: any): void;
  onPermission(p: any): unknown;
}

export class OpenCodeAdapter implements AgentAdapter {
  readonly supportsResume = true;
  private conn?: AcpConnection;
  /** The permission rules the running OpenCode was started with (they're fixed per process). */
  private connRules = '';
  private ready?: Promise<void>;
  private sessions = new Map<string, SessionState>();
  private active?: ActiveTurn;
  /** One turn at a time on this agent's OpenCode. */
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer?: NodeJS.Timeout;

  constructor(private cfg: AgentConfig) {}

  /** End this agent's OpenCode (the agent was removed or replaced). */
  dispose(): void {
    clearTimeout(this.idleTimer);
    this.conn?.close();
    this.conn = undefined;
    this.sessions.clear();
  }

  private connect(rules: string, cwd: string): AcpConnection {
    if (this.conn && !this.conn.closed && this.connRules === rules) return this.conn;
    // New rules (another autonomy level): a new OpenCode; the session is resumed in it.
    this.conn?.close();
    this.sessions.clear();
    const env = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: JSON.parse(rules) }),
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
    };
    const conn = new AcpConnection(this.cfg.command, ['acp', ...(this.cfg.args ?? [])], cwd, {
      onNotification: (method, params) => {
        const a = this.active;
        if (method === 'session/update' && a && params?.sessionId === a.sessionId) a.onUpdate(params.update ?? {});
      },
      onRequest: (method, params) => {
        const a = this.active;
        if (method === 'session/request_permission') {
          if (!a || params?.sessionId !== a.sessionId) return { outcome: { outcome: 'cancelled' } };
          return a.onPermission(params);
        }
        throw new Error(`${method} is not supported by this app`);
      },
    }, env);
    this.conn = conn;
    this.connRules = rules;
    this.ready = conn
      .request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'thinktank-studio', version: '0.1.0' },
      })
      .then(() => undefined);
    void conn.exited.then(() => {
      if (this.conn === conn) {
        this.conn = undefined;
        this.sessions.clear();
      }
    });
    return conn;
  }

  runTurn(o: TurnOptions): Turn {
    clearTimeout(this.idleTimer);
    const autonomy = o.settings.autonomy;
    const rules = JSON.stringify(permissionRules(autonomy, o.extraDirs, this.cfg.allowCommands, o.readDirs ?? [], o.cwd));
    // Taken when this turn's place in the queue comes up, so a waiting turn never touches the running one.
    let conn: AcpConnection | undefined;
    let killed = false;
    let cancelTimer: NodeJS.Timeout | undefined;
    let sessionId: string | undefined;
    let stopQueued: (e: Error) => void = () => {};
    const stoppedWhileQueued = new Promise<never>((_, reject) => (stopQueued = reject));
    stoppedWhileQueued.catch(() => {}); // only read through the race below

    const kill = () => {
      if (killed) return;
      killed = true;
      if (!conn) return stopQueued(new Error('killed')); // still queued: ends now, skipped when its turn comes
      if (sessionId && this.active?.sessionId === sessionId) {
        conn.notify('session/cancel', { sessionId });
        const c = conn;
        cancelTimer = setTimeout(() => c.close(), CANCEL_GRACE_MS);
      } else {
        conn.close(); // starting up or opening the session: nothing to cancel yet
      }
    };

    const run = async (): Promise<TurnResult> => {
      if (killed) throw new Error('killed');
      clearTimeout(this.idleTimer);
      const before = this.conn;
      const c = (conn = this.connect(rules, o.cwd));
      // A new process: say so now, which also has the app save its pid for crash recovery before the
      // (slow) start-up, instead of at the turn's first event.
      if (c !== before) o.onEvent({ kind: 'log', text: `starting OpenCode (pid ${c.pid ?? '?'})` });
      await this.ready;
      if (killed) throw new Error('killed');

      sessionId = o.sessionId;
      if (sessionId && !this.sessions.has(sessionId)) {
        try {
          await c.request('session/resume', { sessionId, cwd: o.cwd, mcpServers: [] });
          this.sessions.set(sessionId, {});
        } catch (e) {
          if (killed) throw new Error('killed');
          // The orchestrator answers a failed resume with a fresh session that resends the recent chat.
          throw new Error(`OpenCode couldn't resume session ${sessionId}: ${(e as Error).message}`);
        }
      }
      if (!sessionId) {
        const r = await c.request('session/new', { cwd: o.cwd, mcpServers: [] });
        sessionId = String(r?.sessionId ?? '');
        if (!sessionId) throw new Error('OpenCode did not return a session id');
        this.sessions.set(sessionId, { model: '' }); // a new session starts on OpenCode's default model
        o.onEvent({ kind: 'session', id: sessionId });
      }
      if (killed) throw new Error('killed');

      // The text since the last tool call: the reply is what comes after the last one.
      let segment = '';
      let lastSegment = '';
      const tools = new Map<string, { name: string; shown: boolean }>();
      const flush = () => {
        if (segment.trim()) {
          o.onEvent({ kind: 'text', text: segment });
          lastSegment = segment;
        }
        segment = '';
      };
      const show = (id: string, u: any) => {
        const t = tools.get(id);
        if (!t || t.shown) return;
        t.shown = true;
        const title = typeof u.title === 'string' && u.title !== t.name ? u.title : '';
        const loc = Array.isArray(u.locations) && typeof u.locations[0]?.path === 'string' ? u.locations[0].path : '';
        o.onEvent({ kind: 'tool', name: t.name, detail: truncate(title || loc || summarize(u.rawInput ?? ''), 200) });
      };
      const turn: ActiveTurn = {
        sessionId,
        onUpdate: (u) => {
          switch (u.sessionUpdate) {
            case 'agent_message_chunk':
              if (u.content?.type === 'text' && typeof u.content.text === 'string') segment += u.content.text;
              break;
            case 'tool_call': {
              flush();
              const id = String(u.toolCallId ?? '');
              if (id) tools.set(id, { name: String(u.name ?? u.title ?? u.kind ?? 'tool'), shown: false });
              // The first update carries no input yet; it's shown once the input arrives.
              if (u.status && u.status !== 'pending') show(id, u);
              break;
            }
            case 'tool_call_update': {
              const id = String(u.toolCallId ?? '');
              const t = tools.get(id);
              if (!t) break;
              if (u.status === 'in_progress' || u.status === 'completed' || u.status === 'failed') show(id, u);
              if (u.status === 'completed' || u.status === 'failed') {
                tools.delete(id);
                const why = u.status === 'failed' && typeof u.rawOutput?.error === 'string' ? `: ${truncate(u.rawOutput.error, 120)}` : '';
                o.onEvent({ kind: 'tool_end', name: t.name, ok: u.status === 'completed', text: `${t.name} ${u.status === 'completed' ? 'finished' : `failed${why}`}` });
              }
              break;
            }
          }
        },
        onPermission: (p) => {
          // The rules leave nothing to ask; what still comes is allowed only at Full access.
          const options: any[] = Array.isArray(p?.options) ? p.options : [];
          const want = autonomy === 'full' ? 'allow_once' : 'reject_once';
          const optionId = options.find((x) => x?.kind === want)?.optionId;
          const what = truncate(String(p?.toolCall?.title ?? p?.toolCall?.kind ?? 'request'), 120);
          o.onEvent({ kind: 'log', text: `${want === 'allow_once' ? '✓ allowed (full access)' : '✖ refused'}: ${what}` });
          return optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } };
        },
      };
      this.active = turn;
      try {
        await this.applySettings(c, sessionId, o.settings, (text) => o.onEvent({ kind: 'log', text }));
        if (killed) throw new Error('killed');
        const res = await c.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: o.prompt }, ...imageBlocks(o.images)] });
        flush();
        if (killed || res?.stopReason === 'cancelled') throw new Error(killed ? 'killed' : 'OpenCode cancelled the turn');
        if (res?.stopReason === 'refusal') throw new Error('OpenCode refused to continue this turn');
        const u = res?.usage;
        const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
        const usage: TurnUsage | undefined = u ? { input: n(u.inputTokens), output: n(u.outputTokens), cached: n(u.cachedReadTokens) } : undefined;
        return { text: lastSegment.trim(), sessionId, usage };
      } catch (e) {
        if (killed) throw new Error('killed');
        throw e;
      } finally {
        if (this.active === turn) this.active = undefined;
      }
    };

    const queued = (this.queue = this.queue.then(run, run)).finally(() => {
      clearTimeout(cancelTimer);
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this.dispose(), IDLE_CLOSE_MS);
      this.idleTimer.unref?.();
    }) as Promise<TurnResult>;
    queued.catch(() => {}); // the caller reads it through `done`
    const done = Promise.race([queued, stoppedWhileQueued]);
    const thisConn = () => conn ?? this.conn;
    return {
      done,
      kill,
      get pid() {
        return thisConn()?.pid;
      },
    };
  }

  /** Send only what changed: mode (plan for read-only, else build), model, effort. */
  private async applySettings(c: AcpConnection, sessionId: string, s: AgentSettings, log: (text: string) => void): Promise<void> {
    const st = this.sessions.get(sessionId) ?? {};
    this.sessions.set(sessionId, st);
    const set = (configId: string, value: string) => c.request('session/set_config_option', { sessionId, configId, value });
    // A session keeps its mode across a restart, so a session that was read-only stays in "plan" (no
    // write or shell tools at all) until it is switched back: that switch must work, or the turn fails.
    // "plan" itself is a second line of defence (the rules already deny edits and commands at "read").
    const mode = s.autonomy === 'read' ? 'plan' : 'build';
    if (st.mode !== mode) {
      const r = await set('mode', mode).catch((e: Error) => ({ error: e }));
      const now = Array.isArray((r as any)?.configOptions) ? (r as any).configOptions.find((o: any) => o?.id === 'mode')?.currentValue : undefined;
      if ((r as any)?.error || (now !== undefined && now !== mode)) {
        const why = (r as any)?.error?.message ?? `it stayed in ${now}`;
        if (mode === 'build') throw new Error(`OpenCode couldn't switch to build mode (${why}), so it would have no write or shell tools`);
        log(`OpenCode couldn't switch to plan mode (${why}); its rules still allow no edits or commands`);
      }
      st.mode = mode;
    }
    // An empty model is OpenCode's own default; a known session already has it unless we changed it.
    if (s.model && st.model !== s.model) {
      await set('model', s.model);
      st.model = s.model;
    } else if (!s.model && st.model !== '') {
      const def = modelCatalog('opencode')?.cliDefaultModel;
      if (def) {
        await set('model', def);
        st.model = '';
      } else if (st.model) {
        // No default model in its config to switch back to, and only a new conversation starts on
        // OpenCode's own default. Failing the turn has the app start one, with the recent chat resent.
        // (No model id in the message: an id like "x/quota-test" would make it read as a usage limit, with no retry.)
        throw new Error("OpenCode has no default model in its config to switch back to; starting a new conversation for its own default");
      }
    }
    const effort = s.effort || 'default';
    if (st.effort !== effort) {
      // A model without effort levels has no effort option: say so, but don't fail the turn.
      const ok = await set('effort', effort).then(() => true, (e: Error) => (log(`effort ${effort} not set: ${truncate(e.message, 160)}`), false));
      if (ok) st.effort = effort; // a failed one is tried again next turn
    }
  }
}
