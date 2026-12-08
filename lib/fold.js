/**
 * The `runstat` session projection: a pure fold from durable session events
 * into per-task execution accounting.
 *
 * Event names, payload fields and timestamps were checked against DSH
 * 0.2.1-rc.2. Two facts shape the design:
 *
 * 1. **Only durable `session/event` facts are folded.** `agent/status` carries
 *    just `idle | running` (`dsh-agent-loop/lib/index.js:790`), so it cannot
 *    distinguish "waiting for the model" from "running a tool". Deriving the
 *    phase from durable events makes the panel survive reloads and replay.
 * 2. **`usage` is absent when the adapter reported none** (`refs/session.md`
 *    §SessionEventMap). Missing token counts are counted as *missing* and
 *    reported as unknown — never coerced to zero.
 *
 * `apply` is synchronous and returns the *same* state reference for events it
 * does not care about, which is what keeps the projection drive cheap
 * (`dsh-session-projection` README, "Performance").
 *
 * @module @local/dsh-runstat/fold
 */

import { describeCall, describeOutcome, describeResponse, describePrompt, exitCodeOf } from './describe.js';

/** Projection key; the Client reads it with `useProjection('runstat')`. */
export const PROJECTION_KEY = 'runstat';

/** Bump when the folded state shape or its semantics change. */
// 3: the process record's retention changed from 40 to 400 entries. Retention is
// applied *at fold time* — older entries are discarded from the state, not merely
// hidden — so a restored v2 state would keep the 40-entry window it was folded
// with and only grow forward from there. Bumping forces one refold from the
// session log, which rebuilds a full window under the new cap.
// 4: batch/eta/todos fields.
// 5: renamed to dsh-runstat (projection key `runstat`); per-turn/per-step log.
export const STATE_VERSION = 7;

/** Slash command this plugin owns. */
export const COMMAND_NAME = 'runstat';

/** Command names whose `done` still confirms a task: the current one plus the
 * pre-rename `insight`, so sessions confirmed before the rename replay the same. */
const CONFIRM_COMMANDS = new Set([COMMAND_NAME, 'insight']);

/** Live phase of the current task. */
export const PHASE = {
  IDLE: 'idle',
  MODEL: 'model',
  /** An attempt failed and the harness is backing off before retrying. */
  RETRY: 'retry',
  TOOL: 'tool',
  APPROVAL: 'approval',
  QUESTION: 'question',
};

/**
 * Retry failure codes -> a short label. The codes themselves come from the
 * harness retry policy (`EMPTY_RESPONSE`, `RATE_LIMIT`, `SERVER`, `TIMEOUT`,
 * `TRANSPORT`); an unfamiliar code is shown verbatim rather than guessed at.
 */
const RETRY_CODE_LABEL = {
  RATE_LIMIT: '限流',
  TIMEOUT: '超时',
  TRANSPORT: '连接失败',
  SERVER: '服务端错误',
  EMPTY_RESPONSE: '空响应',
};

/**
 * @param {string} code - `LLMRetryFailure.code`.
 * @returns {string} a short label in Chinese.
 */
export function describeRetryCode(code) {
  return RETRY_CODE_LABEL[code] ?? code;
}

/**
 * The tool calls a model response asked for.
 *
 * A response lists them as `message.content` parts of type `tool-call`, and each
 * part's `id` is the `callId` the matching `tool/call` event will carry — that is
 * what makes "how many of this batch are done" answerable rather than guessed.
 *
 * @param {object | undefined} message - the settled assistant message.
 * @returns {Array<{ id: string }>} ids of the requested calls.
 */
function batchCallsOf(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return [];
  return content
    .filter((part) => part?.type === 'tool-call' && typeof part.id === 'string')
    .map((part) => ({ id: part.id, name: typeof part.name === 'string' ? part.name : null }));
}

/**
 * The live forward-looking view: what is left of the current batch, how long it
 * is likely to take, and how much of the model's own plan is still open.
 *
 * Everything here is derived from observed facts. DSH exposes no incremental
 * progress and no "remaining steps" field, so:
 *
 *  - the batch's remaining tools come from the calls the last model response
 *    actually asked for;
 *  - the estimate comes from *this task's* own per-tool history, and is null
 *    rather than invented when there is no history to stand on;
 *  - "what is still left" comes from `todo_write`, which is the model's own
 *    plan — the only honest source for it.
 *
 * @param {object} task - the folded task.
 * @returns {object} `{ batch, eta, todos }`.
 */
function progressOf(task) {
  const batch = batchProgressOf(task);
  return { batch, eta: estimateBatch(task, batch), todos: todoProgressOf(task) };
}

/**
 * How much of the last model response's tool batch is done, and what is left.
 *
 * Derived from the recorded ids rather than a counter, so `completed` can never
 * exceed `total` (a re-delivered result cannot double-count).
 *
 * @param {object} task - the folded task.
 * @returns {object | null} `{ total, done, remaining }` or null.
 */
function batchProgressOf(task) {
  const batch = task.open?.batch;
  if (batch == null) return null;
  const completed = Array.isArray(batch.completed) ? batch.completed : [];
  const ids = Array.isArray(batch.ids) ? batch.ids : [];
  const names = batch.names ?? {};
  const remaining = [];
  for (const id of ids) {
    if (completed.includes(id)) continue;
    const started = task.open?.tools?.[id];
    remaining.push({
      id,
      name: started?.name ?? names[id] ?? null,
      hint: started?.hint ?? null,
      short: started?.shortHint ?? null,
      desc: started?.desc ?? null,
      started: started !== undefined,
    });
  }
  return { total: batch.total, done: completed.length, remaining };
}

/**
 * Estimate how long the rest of the batch needs.
 *
 * Two distinct situations, kept apart on purpose:
 *
 *  - tools still to run: estimate from each tool's own average in this task; a
 *    tool with no history borrows the average of the calls already finished in
 *    this batch (else the task-wide tool average); with neither, no number;
 *  - the batch is done: what remains is the model, and the only observable
 *    anchor is this task's average first-token wait.
 *
 * @param {object} task - the folded task.
 * @param {object | null} batch - from `batchProgressOf`.
 * @returns {object | null} the estimate, with the basis it rests on.
 */
function estimateBatch(task, batch) {
  if (batch === null) return null;

  if (batch.remaining.length === 0) {
    const samples = task.model?.ttftSamples ?? 0;
    return {
      kind: 'model',
      ms: samples > 0 ? Math.round((task.model?.ttftMs ?? 0) / samples) : null,
      samples,
      known: [],
      fallbackMs: null,
      fallback: null,
    };
  }

  const byName = task.tools?.byName ?? {};
  const known = [];
  const unknown = [];
  for (const item of batch.remaining) {
    const row = item.name === null ? undefined : byName[item.name];
    if (row !== undefined && row.calls > 0) known.push({ name: item.name, avgMs: row.ms / row.calls, calls: row.calls });
    else unknown.push(item);
  }

  const doneIds = Array.isArray(task.open?.batch?.completed) ? task.open.batch.completed : [];
  const doneDurations = (Array.isArray(task.calls) ? task.calls : [])
    .filter((call) => doneIds.includes(call.callId))
    .map((call) => call.ms ?? 0);
  const batchAvg = doneDurations.length > 0 ? doneDurations.reduce((total, ms) => total + ms, 0) / doneDurations.length : null;
  const taskAvg = (task.tools?.calls ?? 0) > 0 ? task.tools.sumMs / task.tools.calls : null;
  const fallback = batchAvg ?? taskAvg;
  const fallbackSource = batchAvg !== null ? 'batch' : taskAvg !== null ? 'task' : null;

  // Without any history for the unknown tools there is nothing honest to add up.
  if (unknown.length > 0 && fallback === null) {
    return { kind: 'tools', ms: null, samples: known.reduce((total, row) => total + row.calls, 0), known, fallbackMs: null, fallback: null };
  }
  const ms = known.reduce((total, row) => total + row.avgMs, 0) + unknown.length * (fallback ?? 0);
  return {
    kind: 'tools',
    ms: Math.round(ms),
    samples: known.reduce((total, row) => total + row.calls, 0),
    known,
    fallbackMs: fallback === null ? null : Math.round(fallback),
    fallback: fallbackSource,
  };
}

/**
 * How much of the model's own plan is still open.
 *
 * @param {object} task - the folded task.
 * @returns {object | null} `{ total, completed, inProgress, pending }` or null.
 */
function todoProgressOf(task) {
  const todos = task.todos;
  if (todos === null || todos === undefined) return null;
  const items = Array.isArray(todos.items) ? todos.items : [];
  if (items.length === 0) return null;
  return {
    total: items.length,
    completed: items.filter((item) => item.status === 'completed').length,
    inProgress: items.filter((item) => item.status === 'in_progress').map((item) => item.content),
    pending: items.filter((item) => item.status === 'pending').map((item) => item.content),
    at: typeof todos.at === 'number' ? todos.at : null,
  };
}

/** Tool name whose pending call means "waiting for the user to answer". */
const ASK_USER_QUESTION_TOOL = 'ask_user_question';

/** Tool names that count as sub-agent delegation. */
const SUBAGENT_TOOL_PATTERN = /^subagent(\b|[_-])/;

/** Tool-call argument keys worth showing, in priority order. */
const ARG_HINT_KEYS = [
  'command',
  'file_path',
  'path',
  'pattern',
  'query',
  'url',
  'prompt',
  'description',
  'objective',
  'name',
];

/** Longest argument hint kept in the timeline, in characters. */
const ARG_HINT_MAX = 90;

/**
 * Budget for the *row* form of a hint. Much smaller than the panel's: the dock
 * is a single non-wrapping flex row shared with the composer.
 */
const SHORT_HINT_MAX = 28;

/** Tool-call argument accessors we never show: too long to be a hint. */
const ARG_HINT_SKIP = new Set(['content', 'old_string', 'new_string', 'script']);

/** How many confirmed tasks stay summarised in state. */
const HISTORY_LIMIT = 5;

/**
 * @typedef {object} TokenTotals
 * @property {number} input - reported `inputTokens`, summed.
 * @property {number} output - reported `outputTokens`, summed.
 * @property {number} cacheRead - reported `cacheReadTokens`, summed.
 * @property {number} cacheWrite - reported `cacheWriteTokens`, summed.
 * @property {number} total - reported `totalTokens` when present, else input + output.
 * @property {number} reported - settlements that carried usage.
 * @property {number} missing - settlements that carried none.
 * @property {boolean} cacheSeen - at least one settlement reported a cache bucket.
 */

/**
 * @param {object} header - the session header.
 * @returns {object} the initial projection state.
 */
export function initState(header) {
  const createdAt = typeof header?.createdAt === 'number' ? header.createdAt : 0;
  return {
    v: STATE_VERSION,
    /**
     * Session id, kept so the Host can look up this task's stored cloud
     * analysis (the platform's durable event types are a closed set, so the
     * analysis lives in the plugin's own store keyed by session + task start).
     */
    sessionId: typeof header?.id === 'string' ? header.id : (typeof header?.sessionId === 'string' ? header.sessionId : null),
    /** Sequence of the last event that counted as execution activity. */
    lastSeq: 0,
    lastTime: createdAt,
    /** Last committed event of any kind; drives "no updates for N seconds". */
    seenSeq: 0,
    seenTime: createdAt,
    /** Enclosing turn, tracked before a task exists so a task can adopt its start. */
    pendingTurn: null,
    /** Currently open step, tracked independently of the task. */
    currentStep: null,
    /** Live task; `null` before the first real prompt. */
    task: null,
    /** Compact summaries of confirmed tasks, newest last. */
    history: [],
    /**
     * 复盘重算次数。任务已经确认过时，再次 `/runstat done` 不会改变任务本身，
     * 投影驱动就认为「状态没变」而不推送新视图 —— 而云端分析结果是在命令
     * 收尾之后才落盘的，于是面板永远看不到它。这里在 `command/done` 上记一笔，
     * 让状态真的变一次，驱动才会把新报告推给客户端。
     */
    analysisRevision: 0,
    /** 已发出 `command/run`、正在等 `command/done` 的复盘命令 id。 */
    pendingRerun: null,
  };
}

/**
 * @returns {TokenTotals} zeroed totals.
 */
function emptyTokens() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    reported: 0,
    missing: 0,
    cacheSeen: false,
  };
}

/**
 * @param {number} startSeq - sequence the task starts at.
 * @param {number} startTime - epoch ms the task starts at.
 * @returns {object} a fresh task.
 */
function newTask(startSeq, startTime) {
  return {
    startSeq,
    startTime,
    endSeq: null,
    endTime: null,
    confirmed: false,
    confirmedAt: null,
    note: null,
    prompts: 0,
    turns: 0,
    steps: 0,
    model: {
      /** Settled attempts: every `assistant/message` plus every `assistant/attempt`. */
      attempts: 0,
      /** Attempts that produced no assistant message (failed, retried, cancelled). */
      failedAttempts: 0,
      /** Summed attempt intervals: step start (or last settlement) to settlement. */
      ms: 0,
      /** Summed first-token latency over attempts whose stream carried timing. */
      ttftMs: 0,
      ttftSamples: 0,
      /** Chunk-generating wall time derived from the embedded timed stream. */
      decodeMs: 0,
      decodeTokens: 0,
      interrupted: 0,
      tokens: emptyTokens(),
      routes: {},
    },
    tools: {
      calls: 0,
      failed: 0,
      cancelled: 0,
      /** Summed per-call (call -> result) intervals; overlaps when parallel. */
      sumMs: 0,
      /** Union of tool-busy intervals: parallel calls counted once. */
      busyMs: 0,
      byName: {},
    },
    retries: {
      count: 0,
      delayMs: 0,
      byCode: {},
      lastCode: null,
      lastMessage: null,
    },
    approvals: {
      count: 0,
      waitMs: 0,
      byTool: {},
      rejected: 0,
    },
    questions: {
      count: 0,
      waitMs: 0,
    },
    subagents: {
      calls: 0,
      failed: 0,
      /** Parent-observed call -> result time of the delegating tool call. */
      ms: 0,
    },
    /**
     * Per-call facts for the advice engine, capped at `maxTimeline` like the
     * display timeline. The point of keeping them at all is that a suggestion can
     * then name the concrete file, command or failure reason instead of a
     * category. Raw arguments are deliberately NOT kept — a `write` carries a
     * whole file — only a short digest for exact-repeat detection plus the
     * summarised hint.
     *
     * Each record: `{ callId, tool, ms, status, path, argsKey, hint, resultChars,
     * totalLines, lines, truncated, error }`.
     */
    calls: [],
    /**
     * The model's own plan, as last written by `todo/write`: `{ items, at, seq }`
     * or null. This is the only honest source for "what is still left", so the
     * live view and the advice engine both read it from here.
     */
    todos: null,
    /** Open items used for the live phase and for interval accounting. */
    open: {
      step: null,
      activeTools: 0,
      busySince: null,
      approval: null,
      question: null,
      /** callId -> { name, startTime, bumpsBusy, hint } for in-flight tool calls. */
      tools: {},
      /**
       * The tool calls the last model response asked for, so the panel can say
       * how much of that batch is done: `{ total, ids, completed }`. Cleared at
       * every step boundary, so it can never describe an older step. `ids` and
       * `completed` are arrays rather than a Set because the whole state is
       * persisted as JSON.
       */
      batch: null,
      /**
       * Set while an attempt has failed and the harness is backing off, cleared
       * on the next settlement or step boundary: `{ code, count, maxRetries,
       * delayMs, started }`.
       */
      retry: null,
      /**
       * True while the tool-busy union is suspended because the only running
       * tool is blocked on user input (approval). Keeps user thinking time out
       * of the execution attribution measure.
       */
      busyPaused: false,
    },
    /** Last abnormal turn end, if any. */
    lastTurnEnd: null,
    /**
     * Surface replacements that were deliberately not folded, because they
     * re-publish content already counted under an earlier seq.
     */
    replayed: 0,
    /**
     * Model settlements with no matching in-flight step: ignored rather than
     * counted with an invented duration.
     */
    unanchored: 0,
    timeline: [],
    /**
     * Per-turn, per-step record: `{ turns: [{ turn, startTime, prompt, steps:
     * [{ step, modelMs, toolMs, waitMs, usage, reasoning, text, calls, ... }] }],
     * dropped }`. Durations here are the same intervals the task totals sum, so
     * a step's model + tool + wait adds up exactly to what it contributed.
     */
    log: emptyLog(),
  };
}

/**
 * Immutably replace the live task.
 * @param {object} state - projection state.
 * @param {object} task - the replacement task.
 * @returns {object} the next state.
 */
function setTask(state, task) {
  return { ...state, task };
}

/**
 * Immutably patch one nested section of the live task.
 * @param {object} state - projection state.
 * @param {string} section - nested section key.
 * @param {object} patch - fields to merge into that section.
 * @returns {object} the next state.
 */
function patchSection(state, section, patch) {
  const task = state.task;
  return setTask(state, { ...task, [section]: { ...task[section], ...patch } });
}

/**
 * Immutably patch the task itself.
 * @param {object} state - projection state.
 * @param {object} patch - fields to merge into the task.
 * @returns {object} the next state.
 */
function patchTask(state, patch) {
  return setTask(state, { ...state.task, ...patch });
}

/**
 * Append a timeline entry, trimming to the configured cap.
 * @param {object} state - projection state.
 * @param {number} max - maximum retained entries.
 * @param {object} entry - `{ time, seq, kind, text, status? }`.
 * @returns {object} the next state.
 */
function pushTimeline(state, max, entry) {
  const task = state.task;
  const appended = [...task.timeline, entry];
  const timeline = appended.length > max ? appended.slice(appended.length - max) : appended;
  return setTask(state, { ...task, timeline });
}

/* ------------------------------------------------------------------ */
/* per-turn / per-step log                                             */
/* ------------------------------------------------------------------ */

/** Default cap on steps kept in the log when the config does not say. */
const DEFAULT_MAX_STEPS = 200;

/**
 * @returns {object} an empty log.
 */
function emptyLog() {
  return { turns: [], dropped: 0 };
}

/**
 * @param {number} step - step number.
 * @param {number} time - step start.
 * @returns {object} a fresh step entry.
 */
function newLogStep(step, time) {
  return {
    step,
    startTime: time,
    /** Model attempt time, the same intervals `task.model.ms` sums. */
    modelMs: 0,
    /** Tool-busy union time attributed to this step's calls. */
    toolMs: 0,
    /** Waiting on the user: approvals plus `ask_user_question`. */
    waitMs: 0,
    attempts: 0,
    failed: 0,
    ttftMs: null,
    usage: null,
    route: null,
    reasoning: null,
    text: null,
    calls: [],
    notes: [],
  };
}

/**
 * Make sure the log holds `turn` (and `step`, when given), creating entries as
 * needed and trimming the oldest steps past the cap.
 *
 * @param {object} state - projection state with a live task.
 * @param {number | null} turn - turn number.
 * @param {number | null} step - step number, or null for the turn only.
 * @param {number} time - event time.
 * @param {object} config - resolved config.
 * @returns {object} the next state.
 */
function ensureLogEntry(state, turn, step, time, config) {
  if (typeof turn !== 'number') return state;
  const log = state.task.log ?? emptyLog();
  const turns = log.turns.slice();
  let turnIndex = turns.length - 1;
  while (turnIndex >= 0 && turns[turnIndex].turn !== turn) turnIndex -= 1;
  if (turnIndex < 0) {
    turns.push({ turn, startTime: time, prompt: null, steps: [] });
    turnIndex = turns.length - 1;
  }
  if (typeof step === 'number' && !turns[turnIndex].steps.some((entry) => entry.step === step)) {
    turns[turnIndex] = { ...turns[turnIndex], steps: [...turns[turnIndex].steps, newLogStep(step, time)] };
  }
  // Trim the oldest steps (whole turns once empty) beyond the cap.
  const max = Math.max(1, config?.maxSteps ?? DEFAULT_MAX_STEPS);
  let total = turns.reduce((sum, entry) => sum + entry.steps.length, 0);
  let dropped = log.dropped;
  while (total > max && turns.length > 0) {
    const first = turns[0];
    if (first.steps.length <= 1 && turns.length > 1) {
      dropped += first.steps.length;
      total -= first.steps.length;
      turns.shift();
    } else {
      turns[0] = { ...first, steps: first.steps.slice(1) };
      dropped += 1;
      total -= 1;
    }
  }
  return patchTask(state, { log: { turns, dropped } });
}

/**
 * Patch one turn entry, when present.
 *
 * @param {object} state - projection state with a live task.
 * @param {number | null | undefined} turn - turn number.
 * @param {(entry: object) => object} fn - entry transform.
 * @returns {object} the next state.
 */
function patchLogTurn(state, turn, fn) {
  const log = state.task?.log;
  if (log == null || typeof turn !== 'number') return state;
  for (let index = log.turns.length - 1; index >= 0; index -= 1) {
    if (log.turns[index].turn !== turn) continue;
    const turns = log.turns.slice();
    turns[index] = fn(turns[index]);
    return patchTask(state, { log: { ...log, turns } });
  }
  return state;
}

/**
 * Patch one step entry, when present.
 *
 * @param {object} state - projection state with a live task.
 * @param {number | null | undefined} turn - turn number.
 * @param {number | null | undefined} step - step number.
 * @param {(entry: object) => object} fn - entry transform.
 * @returns {object} the next state.
 */
function patchLogStep(state, turn, step, fn) {
  if (typeof step !== 'number') return state;
  return patchLogTurn(state, turn, (entry) => {
    const index = entry.steps.findIndex((candidate) => candidate.step === step);
    if (index < 0) return entry;
    const steps = entry.steps.slice();
    steps[index] = fn(steps[index]);
    return { ...entry, steps };
  });
}

/**
 * Patch one call inside a step entry.
 *
 * @param {object} state - projection state.
 * @param {number | null | undefined} turn - turn number.
 * @param {number | null | undefined} step - step number.
 * @param {string} callId - call id.
 * @param {(call: object) => object} fn - call transform.
 * @returns {object} the next state.
 */
function patchLogCall(state, turn, step, callId, fn) {
  return patchLogStep(state, turn, step, (entry) => ({
    ...entry,
    calls: entry.calls.map((call) => (call.callId === callId ? fn(call) : call)),
  }));
}

/**
 * The (turn, step) an event belongs to: its own fields first, else the open step.
 *
 * @param {object} state - projection state with a live task.
 * @param {object} data - event data.
 * @returns {{ turn: number | null, step: number | null }} the location.
 */
function locate(state, data) {
  const open = state.task?.open?.step ?? null;
  return {
    turn: typeof data?.turn === 'number' ? data.turn : (open?.turn ?? state.currentStep?.turn ?? null),
    step: typeof data?.step === 'number' ? data.step : (open?.step ?? state.currentStep?.step ?? null),
  };
}

/**
 * Add durations to a step entry.
 *
 * @param {object} state - projection state.
 * @param {{ turn: number | null, step: number | null }} where - location.
 * @param {{ modelMs?: number, toolMs?: number, waitMs?: number }} add - deltas.
 * @returns {object} the next state.
 */
function addStepTime(state, where, add) {
  const model = add.modelMs ?? 0;
  const tool = add.toolMs ?? 0;
  const wait = add.waitMs ?? 0;
  if (model === 0 && tool === 0 && wait === 0) return state;
  return patchLogStep(state, where.turn, where.step, (entry) => ({
    ...entry,
    modelMs: entry.modelMs + model,
    toolMs: entry.toolMs + tool,
    waitMs: entry.waitMs + wait,
  }));
}

/**
 * Stamp the last meaningful execution activity.
 *
 * Everything routed through here already advanced `seenSeq`/`seenTime` (which
 * track *any* event); `lastSeq`/`lastTime` deliberately track only progress, so
 * background traffic cannot reset the silence clock.
 *
 * @param {object} state - projection state.
 * @param {object} event - the session event.
 * @returns {object} the next state.
 */
function touch(state, event) {
  return { ...state, lastSeq: event.seq, lastTime: event.time, seenSeq: event.seq, seenTime: event.time };
}

/**
 * Compact one tool argument value into a readable hint.
 * @param {unknown} value - the argument value.
 * @returns {string | null} the hint, or null when unusable.
 */
function hintOf(value) {
  if (typeof value === 'string') {
    const collapsed = value.replace(/\s+/gu, ' ').trim();
    if (collapsed.length === 0) return null;
    return collapsed.length > ARG_HINT_MAX ? `${collapsed.slice(0, ARG_HINT_MAX)}…` : collapsed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.length === 0 ? null : `${value.length} 项`;
  return null;
}

/**
 * Trailing path segment, without surrounding quotes or a trailing slash.
 *
 * @param {string} value - a path-like string.
 * @returns {string} its last segment.
 */
function baseName(value) {
  const trimmed = String(value).replace(/["']/gu, '').replace(/\/+$/u, '');
  const cut = trimmed.lastIndexOf('/');
  return cut < 0 ? trimmed : trimmed.slice(cut + 1);
}

/**
 * Whether a token is a plain filesystem path.
 *
 * Prose and URLs are excluded: anything carrying a scheme (`https:`, `file:`)
 * keeps its own form, because a URL's meaning is not its last segment.
 *
 * @param {string} value - the token.
 * @returns {boolean} true when it reads as a path.
 */
function isPathToken(value) {
  return !/\s/u.test(value) && value.includes('/') && !/^[a-z][a-z0-9+.-]*:/iu.test(value);
}

/**
 * Build the dock row's short form of a hint.
 *
 * A plain prefix clamp is useless here: measured over real sessions, the
 * `file_path` hints collapse to a single identical string and the `command`
 * hints to the same `cd /Users/<user>/...` opening. Knowing which argument produced the
 * hint lets this keep what actually distinguishes one call from another - the
 * file being touched, or the command being run.
 *
 * The panel keeps the full hint; only the row is shortened.
 *
 * @param {string | null} key - the argument key the hint came from.
 * @param {unknown} value - the raw argument value.
 * @returns {string | null} the short hint, or null when unusable.
 */
function shortHint(key, value) {
  if (typeof value !== 'string') return null;
  const collapsed = value.replace(/\s+/gu, ' ').trim();
  if (collapsed.length === 0) return null;

  if (key === 'file_path' || key === 'path') {
    return clampTo(baseName(collapsed), SHORT_HINT_MAX);
  }
  if (key === 'command') {
    // A leading `cd <dir> &&` is directory bookkeeping, not the action; the same
    // directory opens nearly every command in a session, so it carries no signal.
    const stripped = collapsed.replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/u, '');
    const match = /^(\S+)\s+(.+)$/u.exec(stripped);
    if (match !== null && isPathToken(match[2])) {
      return clampTo(`${match[1]} ${baseName(match[2])}`, SHORT_HINT_MAX);
    }
    return clampTo(stripped, SHORT_HINT_MAX);
  }
  return clampTo(collapsed, SHORT_HINT_MAX);
}

/**
 * @param {string} value - the string to clamp.
 * @param {number} max - maximum characters.
 * @returns {string} the clamped string.
 */
function clampTo(value, max) {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * Derive a factual one-line description of what a tool call is doing, from its
 * own arguments. This never guesses at intent: it only echoes what the model
 * actually passed.
 *
 * @param {string} rawArguments - the raw JSON argument string from `tool/call`.
 * @returns {string | null} the hint, or null when nothing usable is present.
 */
export function describeArguments(rawArguments) {
  if (typeof rawArguments !== 'string' || rawArguments.length === 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  // The full and the short form are derived from the same chosen argument, so
  // they can never describe different things.
  for (const key of ARG_HINT_KEYS) {
    if (ARG_HINT_SKIP.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) continue;
    const hint = hintOf(parsed[key]);
    if (hint !== null) {
      return { key, hint, short: shortHint(key, parsed[key]) ?? hint };
    }
  }
  const keys = Object.keys(parsed);
  if (keys.length === 0) return null;
  const fallback = `参数：${keys.slice(0, 4).join(', ')}`;
  return { key: null, hint: fallback, short: fallback };
}

/**
 * One-line description of a tool call, from its own arguments.
 *
 * @param {string} rawArguments - the raw JSON argument string from `tool/call`.
 * @returns {string | null} the hint, or null when nothing usable is present.
 */
export function summariseArguments(rawArguments) {
  const described = describeArguments(rawArguments);
  return described === null ? null : described.hint;
}

/**
 * Accumulate one settled attempt's token usage.
 *
 * Cache buckets are recorded but never added into `total`: they may be a
 * subset of the input count, and double-counting them would overstate spend.
 *
 * @param {TokenTotals} tokens - running totals.
 * @param {object | undefined} usage - the reported `TokenUsage`, when present.
 * @returns {TokenTotals} the next totals.
 */
export function accumulateTokens(tokens, usage) {
  if (usage === undefined || usage === null) {
    return { ...tokens, missing: tokens.missing + 1 };
  }
  const input = num(usage.inputTokens);
  const output = num(usage.outputTokens);
  const cacheRead = num(usage.cacheReadTokens);
  const cacheWrite = num(usage.cacheWriteTokens);
  const reportedTotal = typeof usage.totalTokens === 'number' ? usage.totalTokens : input + output;
  const cacheSeen = tokens.cacheSeen || usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined;
  return {
    input: tokens.input + input,
    output: tokens.output + output,
    cacheRead: tokens.cacheRead + cacheRead,
    cacheWrite: tokens.cacheWrite + cacheWrite,
    total: tokens.total + reportedTotal,
    reported: tokens.reported + 1,
    missing: tokens.missing,
    cacheSeen,
  };
}

/**
 * @param {unknown} value - candidate number.
 * @returns {number} the value when it is a finite number, else 0.
 */
function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Read first-token and end time from an embedded compact assistant stream.
 *
 * A durable `assistant/message` carries its stream in *compact* form: each
 * record is either a single `{ type: 'chunk', time, chunk }` with an absolute
 * timestamp, or a packed delta run
 * `{ type: 'text-chunks' | 'reasoning-chunks' | 'tool-call-chunks', time0, dt, texts }`
 * where member `i`'s time is `time0 + sum(dt[0..i-1])`
 * (`dsh-llm/lib/types/assistant-stream.js`, `firstRunMemberTime`).
 *
 * The first-token rule mirrors the shipped helper
 * `assistantStreamFirstTokenTime`: a name-bearing tool-call run starts at its
 * first member, otherwise the first non-empty fragment.
 *
 * @param {readonly object[] | undefined} stream - the embedded stream records.
 * @returns {{ firstTokenTime: number | null, endTime: number }} timing, or null
 *   when the adapter reported nothing timeable.
 */
export function streamTiming(stream) {
  if (!Array.isArray(stream) || stream.length === 0) return null;
  let firstTokenTime = null;
  let endTime = null;

  for (const record of stream) {
    if (record === null || typeof record !== 'object') continue;

    if (record.type === 'chunk') {
      const time = record.time;
      if (typeof time !== 'number') continue;
      if (endTime === null || time > endTime) endTime = time;
      const chunk = record.chunk;
      const isTokenDelta = chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta';
      if (isTokenDelta && firstTokenTime === null && typeof chunk.text === 'string' && chunk.text !== '') {
        firstTokenTime = time;
      }
      continue;
    }

    const time0 = record.time0;
    if (typeof time0 !== 'number') continue;
    const dt = Array.isArray(record.dt) ? record.dt : [];
    const runEnd = time0 + dt.reduce((sum, delta) => sum + num(delta), 0);
    if (endTime === null || runEnd > endTime) endTime = runEnd;

    if (record.type === 'tool-call-chunks' && record.name !== undefined) {
      if (firstTokenTime === null) firstTokenTime = time0;
      continue;
    }
    if (firstTokenTime !== null) continue;

    const texts = record.texts;
    if (!Array.isArray(texts)) continue;
    let time = time0;
    for (let index = 0; index < texts.length; index += 1) {
      if (index > 0) time += num(dt[index - 1]);
      if (typeof texts[index] === 'string' && texts[index] !== '') {
        firstTokenTime = time;
        break;
      }
    }
  }

  if (endTime === null) return null;
  return { firstTokenTime, endTime };
}

/**
 * Fold one committed session event into the projection state.
 *
 * @param {object} state - current state.
 * @param {object} event - a committed `SessionEvent`.
 * @param {{ maxTimeline: number }} config - resolved plugin config.
 * @returns {object} the next state, or the same reference when the event is irrelevant.
 */
export function applyEvent(state, event, config) {
  const time = event?.time;
  const seq = event?.seq;
  if (typeof time !== 'number' || typeof seq !== 'number') return state;

  // Surface events (`user/message`, `assistant/message`, `tool/result`) carry a
  // `surfaceOp`. `'append'` is new content; a `replace` op re-publishes content
  // that already occupies `[startSeq, endSeq]` so the compacted surface keeps
  // it — compaction does exactly this. Folding a replacement again would double
  // count real work, so it is only tallied. Verified against real logs: every
  // replacement there is either a `tool/result` echo or a `compact-checkpoint`
  // `user/message`; the type system additionally allows `assistant/message`
  // replacements, which no state guard alone would catch.
  const surfaceOp = event.surfaceOp;
  if (surfaceOp !== undefined && surfaceOp !== 'append') {
    const seen = { ...state, seenSeq: seq, seenTime: time };
    if (state.task === null || state.task.confirmed) return seen;
    return patchTask(seen, { replayed: state.task.replayed + 1 });
  }

  // `request/header`, `request/context`, `system/message` and friends are
  // high-frequency and carry nothing this projection needs: returning the same
  // reference here is what keeps the drive cheap.
  return settle(state, event, config);
}

/**
 * Event types that count as execution progress.
 *
 * `touch` stamps `lastTime`, which is what the "no update for N seconds" figure
 * measures. Injected context (`working-directory`, `plan-mode`, ...) must NOT
 * count: it arrives independently of execution and would mask real silence.
 */
const EXECUTION_ACTIVITY_TYPES = new Set([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'assistant/message',
  'assistant/attempt',
  'tool/call',
  'tool/result',
  'approval/asked',
  'approval/decided',
  'llm/retry',
  'command/run',
]);

/**
 * Whether one event is execution progress rather than background traffic.
 * @param {object} event - the session event.
 * @returns {boolean} true when it should advance the activity clock.
 */
function isExecutionActivity(event) {
  // Only a human prompt is progress; injected context and compaction
  // checkpoints share the `user/message` type but are not work.
  if (event.type === 'user/message') return event.data?.source?.kind === 'user';
  return EXECUTION_ACTIVITY_TYPES.has(event.type);
}

/**
 * Fold one event, then stamp the activity clock when it was real progress.
 *
 * Ignored events must keep the same state reference (the projection drive
 * contract), so the stamp is applied only to a state that already changed.
 *
 * @param {object} state - state.
 * @param {object} event - the session event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function settle(state, event, config) {
  const next = dispatchEvent(state, event, config);
  if (next === state) return next;
  return isExecutionActivity(event) ? touch(next, event) : next;
}

/**
 * @param {object} state - state.
 * @param {object} event - the session event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function dispatchEvent(state, event, config) {
  switch (event.type) {
    case 'turn/start':
      return onTurnStart(state, event, config);
    case 'turn/end':
      return onTurnEnd(state, event, config);
    case 'step/start':
      return onStepStart(state, event, config);
    case 'step/end':
      return onStepEnd(state, event, config);
    case 'user/message':
      return onUserMessage(state, event, config);
    case 'assistant/message':
      return onAssistantMessage(state, event, config);
    case 'assistant/attempt':
      return onAssistantAttempt(state, event, config);
    case 'todo/write':
      return onTodoWrite(state, event);
    case 'tool/call':
      return onToolCall(state, event, config);
    case 'tool/result':
      return onToolResult(state, event, config);
    case 'approval/asked':
      return onApprovalAsked(state, event, config);
    case 'approval/decided':
      return onApprovalDecided(state, event, config);
    case 'llm/retry':
      return onLlmRetry(state, event, config);
    case 'llm/retry-started':
      return onLlmRetryStarted(state, event);
    case 'command/run':
      return onCommandRun(state, event, config);
    case 'command/done':
      return onCommandDone(state, event, config);
    case 'job/settled':
      return onJobSettled(state, event);
    default:
      return state;
  }
}

/**
 * 复盘命令收尾：此刻云端分析已经写入本地存储，改一次状态好让面板刷新。
 *
 * 只有本插件自己发出的那次 `command/run` 对应的 `command/done` 才算数；
 * 其它命令（包括 `/runstat status`）走到这里直接原样返回，不产生多余渲染。
 *
 * @param {object} state - state.
 * @param {object} event - the `command/done` event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onCommandDone(state, event, config) {
  const data = event.data ?? {};
  if (state.pendingRerun === null || data.commandId !== state.pendingRerun) return state;
  if (state.task === null) return { ...state, pendingRerun: null };
  let next = { ...state, pendingRerun: null, analysisRevision: (state.analysisRevision ?? 0) + 1 };
  next = pushTimeline(next, config.maxTimeline, {
    time: event.time,
    seq: event.seq,
    kind: 'rerun',
    text: '重新生成复盘',
    status: 'ok',
  });
  return next;
}

/**
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onTurnStart(state, event, config) {
  let next = { ...state, pendingTurn: { turn: event.data?.turn, seq: event.seq, time: event.time } };
  if (next.task !== null && !next.task.confirmed) {
    next = patchTask(next, { turns: next.task.turns + 1 });
  }
  return { ...next, seenSeq: event.seq, seenTime: event.time };
}

/**
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onTurnEnd(state, event, config) {
  const kind = event.data?.reason?.kind;
  let next = { ...state, pendingTurn: null, seenSeq: event.seq, seenTime: event.time };
  if (next.task !== null) {
    // A step or tool left open when the turn ends was cut off; record the reason
    // but do not fabricate a duration for it.
    const broken = next.task.open.step !== null || next.task.open.activeTools > 0;
    next = patchTask(next, {
      lastTurnEnd: { turn: event.data?.turn ?? null, kind: kind ?? null, time: event.time, broken },
    });
    if (broken && kind !== 'completed') {
      next = pushTimeline(next, config.maxTimeline, {
        time: event.time,
        seq: event.seq,
        kind: 'turn-end',
        text: `第 ${event.data?.turn ?? '?'} 轮中断（${describeTurnEnd(kind)}）`,
        status: 'warn',
      });
    }
    // Close anything left dangling. Durations for cut-off intervals are left
    // out of the totals rather than estimated, so the report never invents time.
    next = patchSection(next, 'open', {
      step: null,
      busySince: null,
      activeTools: 0,
      tools: {},
      approval: null,
      question: null,
      busyPaused: false,
      batch: null,
      retry: null,
    });
  }
  return next;
}

/**
 * @param {string | undefined} kind - `TurnEndReason.kind`.
 * @returns {string} a human label.
 */
export function describeTurnEnd(kind) {
  switch (kind) {
    case 'completed':
      return '正常结束';
    case 'aborted':
      return '已取消';
    case 'blocked':
      return '被拦截';
    case 'error':
      return '出错';
    case 'max-tokens':
      return '达到最大 Token';
    case 'interrupted':
      return '被打断';
    case 'forked':
      return '已分叉';
    default:
      return kind === undefined || kind === null ? '未知原因' : String(kind);
  }
}

/**
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onStepStart(state, event, config) {
  const turn = event.data?.turn ?? null;
  const step = event.data?.step ?? null;
  let next = {
    ...state,
    currentStep: { turn, step, seq: event.seq, time: event.time, attemptStart: event.time },
    seenSeq: event.seq,
    seenTime: event.time,
  };
  if (next.task !== null && !next.task.confirmed) {
    next = patchTask(next, { steps: next.task.steps + 1 });
    next = ensureLogEntry(next, turn, step, event.time, config);
    next = patchSection(next, 'open', {
      step: { turn, step, startTime: event.time, attemptStart: event.time },
      // A new step invalidates both: the previous batch belongs to the previous
      // response, and the previous retry belongs to the previous attempt.
      batch: null,
      retry: null,
    });
  }
  return next;
}

/**
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onStepEnd(state, event, config) {
  let next = { ...state, currentStep: null, seenSeq: event.seq, seenTime: event.time };
  if (next.task !== null && next.task.open.step !== null) {
    next = patchSection(next, 'open', { step: null });
  }
  return next;
}

/**
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onUserMessage(state, event, config) {
  const source = event.data?.source;
  const isHuman = source?.kind === 'user';
  let next = { ...state, seenSeq: event.seq, seenTime: event.time };
  if (!isHuman) return next;

  const needsNewTask = next.task === null || next.task.confirmed;
  if (needsNewTask) {
    // Keep a compact summary of the finished task so the panel can show what
    // this session already ran; the full report lives in the chat row.
    if (next.task !== null && next.task.confirmed) next = archiveConfirmed(next);

    // Adopt the enclosing turn's start so the task duration covers the turn the
    // prompt entered, not just the moment the message was appended.
    const adopt = next.pendingTurn;
    const base = newTask(adopt === null ? event.seq : adopt.seq, adopt === null ? event.time : adopt.time);
    base.prompts = 1;
    base.turns = 1;
    if (next.currentStep !== null) {
      base.steps = 1;
      base.open.step = {
        turn: next.currentStep.turn,
        step: next.currentStep.step,
        startTime: next.currentStep.time,
        attemptStart: next.currentStep.attemptStart,
      };
    }
    next = setTask(next, base);
    const promptTurn = adopt?.turn ?? next.currentStep?.turn ?? null;
    next = ensureLogEntry(next, promptTurn, next.currentStep?.turn === promptTurn ? next.currentStep.step : null, base.startTime, config);
    next = patchLogTurn(next, promptTurn, (entry) => ({ ...entry, prompt: describePrompt(event.data) }));
    next = pushTimeline(next, config.maxTimeline, {
      time: event.time,
      seq: event.seq,
      kind: 'task-start',
      text: '任务开始',
      status: 'ok',
    });
    return next;
  }

  next = patchTask(next, { prompts: next.task.prompts + 1 });
  const followTurn = next.pendingTurn?.turn ?? next.currentStep?.turn ?? null;
  next = ensureLogEntry(next, followTurn, null, event.time, config);
  next = patchLogTurn(next, followTurn, (entry) => (entry.prompt === null ? { ...entry, prompt: describePrompt(event.data) } : entry));
  return pushTimeline(next, config.maxTimeline, {
    time: event.time,
    seq: event.seq,
    kind: 'prompt',
    text: '补充要求',
    status: 'ok',
  });
}

/**
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onAssistantMessage(state, event, config) {
  const data = event.data ?? {};
  const usage = data.usage;
  let next = { ...state, seenSeq: event.seq, seenTime: event.time };
  if (next.task === null) return next;

  // Require the step this settlement claims to belong to. This is the same
  // guard the shipped `dsh-session-stats` uses
  // (`dsh-session-stats/lib/index.js`, `assistant/message` case): without it a
  // duplicated settlement would add a model request, its duration and its
  // tokens a second time. An unanchored settlement is tallied, not counted.
  const open = next.task.open;
  if (
    open.step === null ||
    open.step.turn !== data.turn ||
    open.step.step !== data.step
  ) {
    next = patchTask(next, { unanchored: next.task.unanchored + 1 });
    next = pushTimeline(next, config.maxTimeline, {
      time: event.time,
      seq: event.seq,
      kind: 'model-unanchored',
      text: '收到无对应在途步骤的模型返回，未计入统计',
      status: 'warn',
    });
    return next;
  }

  const attemptStart = open.step.attemptStart ?? open.step.startTime;
  const elapsed = Math.max(0, event.time - attemptStart);

  const model = next.task.model;
  const tokens = accumulateTokens(model.tokens, usage);
  const routes = { ...model.routes };
  const provider = data.message?.source?.provider;
  const modelName = data.message?.source?.model;
  if (typeof provider === 'string' && typeof modelName === 'string') {
    const routeKey = `${provider}/${modelName}`;
    routes[routeKey] = (routes[routeKey] ?? 0) + 1;
  }

  // First-token and decode times are derived the same way the shipped
  // `sessionStats` projection derives them: first token is relative to the
  // attempt start, decode spans first token -> settlement, and decode is only
  // counted when the settlement also reports output tokens (otherwise the
  // generation window has no trustworthy size).
  const timing = streamTiming(data.stream);
  const firstTokenTime = timing === null ? null : timing.firstTokenTime;
  const outputTokens = typeof usage?.outputTokens === 'number' ? usage.outputTokens : null;
  const countsDecode = firstTokenTime !== null && outputTokens !== null;
  next = patchSection(next, 'model', {
    attempts: model.attempts + 1,
    ms: model.ms + elapsed,
    interrupted: model.interrupted + (data.interrupted === true ? 1 : 0),
    tokens,
    routes,
    ttftMs: model.ttftMs + (firstTokenTime === null ? 0 : Math.max(0, firstTokenTime - attemptStart)),
    ttftSamples: model.ttftSamples + (firstTokenTime === null ? 0 : 1),
    decodeMs: model.decodeMs + (countsDecode ? Math.max(0, event.time - firstTokenTime) : 0),
    decodeTokens: model.decodeTokens + (countsDecode ? outputTokens : 0),
  });

  // The next attempt in this step starts measuring from this settlement.
  const batchCalls = batchCallsOf(data.message);
  next = patchSection(next, 'open', {
    step: { ...open.step, attemptStart: event.time },
    // Settling ends any retry episode...
    retry: null,
    // ...and defines the batch the tool calls that follow belong to.
    batch:
      batchCalls.length === 0
        ? null
        : {
            total: batchCalls.length,
            ids: batchCalls.map((call) => call.id),
            // The names let the panel say what is *still* to come, including the
            // calls that have not started yet and so have no live record.
            names: Object.fromEntries(batchCalls.map((call) => [call.id, call.name])),
            completed: [],
          },
  });

  const response = describeResponse(data.message);
  next = patchLogStep(next, open.step.turn, open.step.step, (entry) => ({
    ...entry,
    modelMs: entry.modelMs + elapsed,
    attempts: entry.attempts + 1,
    ttftMs: firstTokenTime === null ? entry.ttftMs : Math.max(0, firstTokenTime - attemptStart),
    usage:
      usage === undefined || usage === null
        ? entry.usage
        : {
            input: num(usage.inputTokens),
            output: num(usage.outputTokens),
            cacheRead: num(usage.cacheReadTokens),
            cacheWrite: num(usage.cacheWriteTokens),
          },
    route: typeof modelName === 'string' ? modelName : entry.route,
    reasoning: response.reasoning ?? entry.reasoning,
    text: response.text ?? entry.text,
    notes: data.interrupted === true ? [...entry.notes, '已中断，仅交付前缀'] : entry.notes,
  }));

  const label = modelName === undefined ? '模型返回' : `模型返回（${modelName}）`;
  const usageNote = usage === undefined ? '，用量未知' : '';
  next = pushTimeline(next, config.maxTimeline, {
    time: event.time,
    seq: event.seq,
    kind: 'model',
    text: `${label}${data.interrupted === true ? '（已中断，仅交付前缀）' : ''}${usageNote}`,
    durationMs: elapsed,
    status: data.interrupted === true ? 'warn' : 'ok',
  });
  return next;
}

/**
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onAssistantAttempt(state, event, config) {
  const data = event.data ?? {};
  let next = { ...state, seenSeq: event.seq, seenTime: event.time };
  if (next.task === null) return next;

  // Same anchoring requirement as a settlement: an attempt must belong to the
  // step that is actually open, otherwise it is a duplicate or out-of-window
  // record and counting it would inflate the request count.
  const open = next.task.open;
  if (open.step === null || open.step.turn !== data.turn || open.step.step !== data.step) {
    return patchTask(next, { unanchored: next.task.unanchored + 1 });
  }

  const elapsed = Math.max(0, event.time - (open.step.attemptStart ?? open.step.startTime));
  const model = next.task.model;
  next = patchSection(next, 'model', {
    attempts: model.attempts + 1,
    failedAttempts: model.failedAttempts + 1,
    ms: model.ms + elapsed,
  });
  // The retry that follows starts measuring from here.
  next = patchSection(next, 'open', { step: { ...open.step, attemptStart: event.time } });
  next = patchLogStep(next, open.step.turn, open.step.step, (entry) => ({
    ...entry,
    modelMs: entry.modelMs + elapsed,
    attempts: entry.attempts + 1,
    failed: entry.failed + 1,
  }));
  next = pushTimeline(next, config.maxTimeline, {
    time: event.time,
    seq: event.seq,
    kind: 'model-failed',
    text: '模型调用未产生回复（失败或被取消）',
    durationMs: elapsed,
    status: 'warn',
  });
  return next;
}

/**
 * The model's own plan.
 *
 * `todo/write` carries the whole list every time (the platform replaces rather
 * than patches), so keeping the latest snapshot is the whole fold. It is NOT
 * cleared at a turn boundary: the retrospective wants the plan as the model last
 * saw it, and an explicit empty list already means "no plan".
 *
 * @param {object} state - state.
 * @param {object} event - event.
 * @returns {object} next state.
 */
function onTodoWrite(state, event) {
  // Same contract as every other handler: nothing to attach to means the very
  // same state reference, so the projection driver stays cold.
  if (state.task === null) return state;
  const data = event.data ?? {};
  const items = Array.isArray(data.todos) ? data.todos : [];
  const next = { ...state, seenSeq: event.seq, seenTime: event.time };
  const kept = items
    .filter((item) => item !== null && typeof item === 'object' && typeof item.content === 'string')
    .map((item) => ({ content: item.content.slice(0, 200), status: typeof item.status === 'string' ? item.status : 'pending' }));
  return patchTask(next, { todos: { items: kept, at: event.time, seq: event.seq } });
}

/**
 * A short, stable digest of a tool call's raw arguments.
 *
 * Used to recognise "the exact same call again" without keeping the arguments
 * themselves: a `write` or `edit` argument can be a whole file, and the state is
 * persisted as JSON. djb2 is enough — this only ever groups equal strings.
 *
 * @param {string} text - raw arguments (or '').
 * @returns {string} a base-36 digest.
 */
function digest(text) {
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0;
  }
  return hash.toString(36);
}

/**
 * The file path a call is about, from its arguments.
 *
 * @param {unknown} rawArguments - the raw JSON string, if any.
 * @returns {string | null} the path, or null.
 */
function callPathOf(rawArguments) {
  if (typeof rawArguments !== 'string') return null;
  try {
    const parsed = JSON.parse(rawArguments);
    for (const key of ['file_path', 'path', 'notebook_path']) {
      if (typeof parsed?.[key] === 'string' && parsed[key].length > 0) return parsed[key];
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * How much text a tool result carried, in characters.
 *
 * The platform reports no byte or token count for a tool result, so this is the
 * only size signal there is. It is used for ranking, never presented as tokens.
 *
 * @param {object | undefined} message - the result message.
 * @returns {number} summed text length.
 */
function resultCharsOf(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  let total = 0;
  for (const part of content) {
    if (typeof part?.text === 'string') total += part.text.length;
  }
  return total;
}

/**
 * The first non-empty line of a text, trimmed and length-capped.
 *
 * Tools that report failure as prose (a sandbox denial, "read it first") carry
 * the reason in the result body rather than in `error`, so this is what makes
 * those failures quotable in a suggestion.
 *
 * @param {object | undefined} message - the result message.
 * @returns {string | null} the line, or null.
 */
function firstLineOf(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  for (const part of content) {
    if (typeof part?.text !== 'string') continue;
    for (const line of part.text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length > 0) return trimmed.slice(0, 160);
    }
  }
  return null;
}

/**
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onToolCall(state, event, config) {
  const data = event.data ?? {};
  const callId = data.callId;
  if (typeof callId !== 'string') return state;

  let next = { ...state, seenSeq: event.seq, seenTime: event.time };
  if (next.task === null) return next;

  const name = typeof data.name === 'string' ? data.name : '(unknown)';
  const tools = next.task.tools;
  const byName = { ...tools.byName };
  const entry = byName[name] ?? { calls: 0, failed: 0, cancelled: 0, ms: 0 };
  byName[name] = { ...entry, calls: entry.calls + 1 };

  const open = next.task.open;
  const described = describeArguments(data.arguments);
  const plain = describeCall(name, data.arguments);
  const isSubagent = SUBAGENT_TOOL_PATTERN.test(name);
  const isQuestion = name === ASK_USER_QUESTION_TOOL;
  // An `ask_user_question` call is a *wait*, not execution: its whole
  // call -> result interval is the user thinking. It still counts as a call,
  // but it must not inflate the tool-busy union used for time attribution.
  const bumpsBusy = !isQuestion;
  next = patchSection(next, 'tools', { calls: tools.calls + 1, byName });
  next = patchSection(next, 'open', {
    tools: {
      ...open.tools,
      [callId]: {
        name,
        startTime: event.time,
        bumpsBusy,
        hint: described === null ? null : described.hint,
        shortHint: described === null ? null : described.short,
        // Kept so the settlement can record a comparable analysis fact without
        // holding on to the arguments themselves.
        argsKey: typeof data.arguments === 'string' ? `${name}:${digest(data.arguments)}` : null,
        path: callPathOf(data.arguments),
        desc: plain.desc,
        cls: plain.cls,
        fp: plain.fp,
        scriptLines: plain.scriptLines,
        turn: typeof data.turn === 'number' ? data.turn : (open.step?.turn ?? null),
        step: typeof data.step === 'number' ? data.step : (open.step?.step ?? null),
      },
    },
    activeTools: bumpsBusy ? open.activeTools + 1 : open.activeTools,
    busySince: bumpsBusy && open.busySince === null ? event.time : open.busySince,
    ...(isQuestion ? { question: { callId, startTime: event.time } } : {}),
  });
  if (isQuestion) {
    next = patchSection(next, 'questions', { count: next.task.questions.count + 1 });
  }
  if (isSubagent) {
    next = patchSection(next, 'subagents', { calls: next.task.subagents.calls + 1 });
  }

  const where = locate(next, data);
  next = ensureLogEntry(next, where.turn, where.step, event.time, config);
  next = patchLogStep(next, where.turn, where.step, (entry) => ({
    ...entry,
    calls: [
      ...entry.calls,
      { callId, tool: name, desc: plain.desc, cls: plain.cls, status: 'running', startTime: event.time, ms: null, outcome: null, exitCode: null },
    ],
  }));

  const hint = described === null ? null : described.hint;
  next = pushTimeline(next, config.maxTimeline, {
    time: event.time,
    seq: event.seq,
    kind: 'tool-call',
    text: hint === null ? `${name} 开始` : `${name} 开始：${hint}`,
    tool: name,
    callId,
    status: 'running',
  });
  return next;
}

/**
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onToolResult(state, event, config) {
  const data = event.data ?? {};
  const callId = data.message?.source?.callId;
  if (typeof callId !== 'string') return state;

  let next = { ...state, seenSeq: event.seq, seenTime: event.time };
  if (next.task === null) return next;

  const open = next.task.open;
  const started = open.tools[callId];
  if (started === undefined) {
    // A result whose call predates the task window: not this task's cost.
    return next;
  }

  const elapsed = Math.max(0, event.time - started.startTime);
  const remainingTools = { ...open.tools };
  delete remainingTools[callId];
  const activeTools = started.bumpsBusy === false ? open.activeTools : Math.max(0, open.activeTools - 1);
  // `sumMs` stays a plain call -> result measure (factual, and it does include
  // user wait when the call itself was a wait); `busyMs` is the union used for
  // attribution, so it closes only when no executing tool remains.
  const busyMs =
    activeTools === 0 && open.busySince !== null
      ? next.task.tools.busyMs + Math.max(0, event.time - open.busySince)
      : next.task.tools.busyMs;

  const errorCode = data.error?.code;
  const isError = data.message?.isError === true || typeof errorCode === 'string';
  const isCancelled = errorCode === 'ABORTED' || errorCode === 'ABORTED_BEFORE_DISPATCH';
  const isSubagent = SUBAGENT_TOOL_PATTERN.test(started.name);

  const byName = { ...next.task.tools.byName };
  const entry = byName[started.name] ?? { calls: 1, failed: 0, cancelled: 0, ms: 0 };
  byName[started.name] = {
    ...entry,
    ms: entry.ms + elapsed,
    failed: entry.failed + (isError && !isCancelled ? 1 : 0),
    cancelled: entry.cancelled + (isCancelled ? 1 : 0),
  };

  next = patchSection(next, 'tools', {
    sumMs: next.task.tools.sumMs + elapsed,
    busyMs,
    failed: next.task.tools.failed + (isError && !isCancelled ? 1 : 0),
    cancelled: next.task.tools.cancelled + (isCancelled ? 1 : 0),
    byName,
  });
  // Idempotent: a callId already marked complete is not counted twice, so a
  // re-delivered result cannot push the batch past its own total.
  const batch = open.batch;
  const inBatch = batch != null && batch.ids.includes(callId);
  next = patchSection(next, 'open', {
    tools: remainingTools,
    activeTools,
    busySince: activeTools === 0 ? null : open.busySince,
    batch:
      inBatch && !batch.completed.includes(callId)
        ? { ...batch, completed: [...batch.completed, callId] }
        : batch,
  });

  if (isSubagent) {
    next = patchSection(next, 'subagents', {
      ms: next.task.subagents.ms + elapsed,
      failed: next.task.subagents.failed + (isError ? 1 : 0),
    });
  }

  // A pending `ask_user_question` resolving is the only way to observe the end of
  // "waiting for the user to answer": DSH has no dedicated event for it, so the
  // wait is bounded by the tool call's own call -> result interval.
  if (started.name === ASK_USER_QUESTION_TOOL && open.question !== null && open.question.callId === callId) {
    const waitMs = Math.max(0, event.time - open.question.startTime);
    next = patchSection(next, 'questions', {
      waitMs: next.task.questions.waitMs + waitMs,
    });
    next = patchSection(next, 'open', { question: null });
  }

  const status = isCancelled ? 'cancelled' : isError ? 'error' : 'ok';
  const { outcome, exitCode } = describeOutcome(started.name, {
    message: data.message,
    meta: data.meta,
    error: data.error,
    isError,
    cancelled: isCancelled,
  });
  const where = {
    turn: started.turn ?? locate(next, data).turn,
    step: started.step ?? locate(next, data).step,
  };
  next = patchLogCall(next, where.turn, where.step, callId, (call) => ({ ...call, status, ms: elapsed, outcome, exitCode }));
  next = addStepTime(next, where, {
    toolMs: busyMs - state.task.tools.busyMs,
    waitMs: started.name === ASK_USER_QUESTION_TOOL && open.question !== null && open.question.callId === callId
      ? Math.max(0, event.time - open.question.startTime)
      : 0,
  });

  // One analysis fact per call. `error` prefers the platform's own reason; when
  // a tool reports failure as prose the first result line is the quotable part.
  // `reason` first (the platform's own message), then the body's first line —
  // a sandbox denial or a "read it first" refusal carries the actionable text
  // there, while `name` is only ever a class like `FsError`.
  const errorReason =
    typeof data.error?.reason === 'string' && data.error.reason.length > 0
      ? data.error.reason.slice(0, 200)
      : isError && !isCancelled && firstLineOf(data.message) !== null
        ? firstLineOf(data.message)
        : typeof data.error?.name === 'string' && data.error.name.length > 0
          ? data.error.name.slice(0, 200)
          : null;
  const meta = data.meta ?? {};
  const record = {
    callId,
    tool: started.name,
    ms: elapsed,
    status,
    path: typeof meta.path === 'string' && meta.path.length > 0 ? meta.path : (started.path ?? null),
    argsKey: started.argsKey ?? null,
    hint: started.hint ?? null,
    resultChars: resultCharsOf(data.message),
    totalLines: typeof meta.totalLines === 'number' ? meta.totalLines : null,
    lines: typeof meta.lines === 'number' ? meta.lines : null,
    truncated: meta.truncated === true,
    error: errorReason,
    desc: started.desc ?? null,
    cls: started.cls ?? null,
    fp: started.fp ?? null,
    scriptLines: started.scriptLines ?? null,
    outcome,
    exitCode,
    turn: where.turn,
    step: where.step,
    startTime: started.startTime,
  };
  // Capped exactly like the display timeline: the advice covers the most recent
  // slice of a task, which is what a retrospective can act on anyway.
  // `Array.isArray` rather than a plain spread: a state restored from before
  // these fields existed must still fold without throwing.
  const existing = Array.isArray(next.task.calls) ? next.task.calls : [];
  const calls = [...existing, record].slice(-Math.max(1, config.maxTimeline));
  // `patchTask`, not `patchSection`: the latter merges objects, and merging into
  // an array would turn it into a keyed object.
  next = patchTask(next, { calls });

  const parts = [`${started.name} ${status === 'ok' ? '成功' : status === 'cancelled' ? '已取消' : '失败'}`];
  if (isError && typeof errorCode === 'string') parts.push(`错误码 ${errorCode}`);
  if (isError && typeof data.error?.reason === 'string' && data.error.reason.length > 0) {
    parts.push(data.error.reason.slice(0, 80));
  }
  next = pushTimeline(next, config.maxTimeline, {
    time: event.time,
    seq: event.seq,
    kind: 'tool-result',
    text: parts.join('；'),
    tool: started.name,
    callId,
    durationMs: elapsed,
    status,
  });
  return next;
}

/**
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onApprovalAsked(state, event, config) {
  const data = event.data ?? {};
  const id = data.id;
  if (typeof id !== 'string') return state;

  let next = { ...state, seenSeq: event.seq, seenTime: event.time };
  if (next.task === null) return next;

  const toolName = typeof data.toolName === 'string' ? data.toolName : '(unknown)';
  const approvals = next.task.approvals;
  const byTool = { ...approvals.byTool };
  const entry = byTool[toolName] ?? { count: 0, waitMs: 0 };
  byTool[toolName] = { ...entry, count: entry.count + 1 };

  // Pause the busy union while the user is deciding, but only when the blocked
  // tool is the sole executing tool — otherwise pausing would drop concurrent
  // tools' time, and an undercount is worse than an explained overlap.
  const pausable = next.task.open.activeTools === 1 && next.task.open.busySince !== null;
  const pausedBusyMs = pausable
    ? next.task.tools.busyMs + Math.max(0, event.time - next.task.open.busySince)
    : next.task.tools.busyMs;

  next = patchSection(next, 'approvals', { count: approvals.count + 1, byTool });
  next = addStepTime(next, locate(next, data), { toolMs: pausedBusyMs - next.task.tools.busyMs });
  next = patchSection(next, 'tools', { busyMs: pausedBusyMs });
  next = patchSection(next, 'open', {
    approval: { id, toolName, askedTime: event.time },
    busySince: pausable ? null : next.task.open.busySince,
    busyPaused: pausable,
  });
  next = pushTimeline(next, config.maxTimeline, {
    time: event.time,
    seq: event.seq,
    kind: 'approval-asked',
    text: `等待用户审批：${toolName}`,
    tool: toolName,
    status: 'waiting',
  });
  return next;
}

/**
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onApprovalDecided(state, event, config) {
  const id = event.data?.id;
  const outcome = event.data?.outcome;
  let next = { ...state, seenSeq: event.seq, seenTime: event.time };
  if (next.task === null) return next;

  const open = next.task.open;
  if (open.approval === null || open.approval.id !== id) return next;

  const waitMs = Math.max(0, event.time - open.approval.askedTime);
  const approvals = next.task.approvals;
  const byTool = { ...approvals.byTool };
  const entry = byTool[open.approval.toolName] ?? { count: 1, waitMs: 0 };
  byTool[open.approval.toolName] = { ...entry, waitMs: entry.waitMs + waitMs };

  next = addStepTime(next, locate(next, event.data), { waitMs });
  next = patchSection(next, 'approvals', {
    waitMs: approvals.waitMs + waitMs,
    byTool,
    rejected: approvals.rejected + (outcome === 'rejected' ? 1 : 0),
  });
  const resumeBusy = next.task.open.busyPaused === true && next.task.open.activeTools > 0;
  next = patchSection(next, 'open', {
    approval: null,
    busySince: resumeBusy ? event.time : next.task.open.busySince,
    busyPaused: false,
  });
  next = pushTimeline(next, config.maxTimeline, {
    time: event.time,
    seq: event.seq,
    kind: 'approval-decided',
    text: `审批结束：${describeApproval(outcome)}`,
    tool: open.approval.toolName,
    durationMs: waitMs,
    status: outcome === 'allowed-once' ? 'ok' : 'warn',
  });
  return next;
}

/**
 * @param {string | undefined} outcome - `ApprovalOutcome`.
 * @returns {string} a human label.
 */
export function describeApproval(outcome) {
  switch (outcome) {
    case 'allowed-once':
      return '已批准';
    case 'rejected':
      return '已拒绝';
    case 'cancelled':
      return '已取消';
    case 'unavailable':
      return '无可用审批人';
    default:
      return outcome === undefined ? '未知结果' : String(outcome);
  }
}

/**
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onLlmRetry(state, event, config) {
  const data = event.data ?? {};
  let next = { ...state, seenSeq: event.seq, seenTime: event.time };
  if (next.task === null) return next;

  const retries = next.task.retries;
  const delayMs = num(data.delayMs);
  const code = typeof data.failure?.code === 'string' ? data.failure.code : 'UNKNOWN';
  const byCode = { ...retries.byCode };
  byCode[code] = (byCode[code] ?? 0) + 1;

  next = patchSection(next, 'retries', {
    count: retries.count + 1,
    delayMs: retries.delayMs + delayMs,
    byCode,
    lastCode: code,
    lastMessage:
      typeof data.failure?.message === 'string' ? data.failure.message.slice(0, 200) : retries.lastMessage,
  });
  // Surface the episode live, but only while it belongs to the step that is
  // actually open: an unanchored retry is still counted above, never displayed
  // as the current state.
  const open = next.task.open;
  const anchored =
    open.step !== null &&
    (data.turn === undefined || open.step.turn === data.turn) &&
    (data.step === undefined || open.step.step === data.step);
  if (anchored) {
    next = patchSection(next, 'open', {
      retry: {
        code,
        count: num(data.retry),
        maxRetries: num(data.maxRetries),
        delayMs,
        started: false,
      },
    });
  }

  const retryAt = locate(next, data);
  next = patchLogStep(next, retryAt.turn, retryAt.step, (entry) => ({
    ...entry,
    notes: [...entry.notes, `重试 ${num(data.retry)}${num(data.maxRetries) > 0 ? `/${num(data.maxRetries)}` : ''}（${describeRetryCode(code)}${delayMs > 0 ? `，退避 ${Math.round(delayMs / 100) / 10}s` : ''}）`],
  }));
  next = pushTimeline(next, config.maxTimeline, {
    time: event.time,
    seq: event.seq,
    kind: 'retry',
    text: `第 ${num(data.retry)} 次重试，退避 ${delayMs}ms（${code}）`,
    status: 'warn',
  });
  return next;
}

/**
 * The harness has finished backing off and is issuing the retry.
 *
 * This only flips a flag: the retry episode and its reason were already recorded
 * by `llm/retry`, and re-stating them here would duplicate a timeline entry for
 * one failure.
 *
 * @param {object} state - state.
 * @param {object} event - event.
 * @returns {object} next state.
 */
function onLlmRetryStarted(state, event) {
  const data = event.data ?? {};
  let next = { ...state, seenSeq: event.seq, seenTime: event.time };
  if (next.task === null) return next;

  const open = next.task.open;
  const anchored =
    open.step !== null &&
    open.retry != null &&
    (data.turn === undefined || open.step.turn === data.turn) &&
    (data.step === undefined || open.step.step === data.step);
  if (!anchored) return next;

  return patchSection(next, 'open', { retry: { ...open.retry, started: true } });
}

/**
 * Handle the `/runstat` command's own durable lifecycle events.
 *
 * Confirmation is anchored on `command/run`, which is the only durable marker
 * this task boundary uses — the bundle deliberately appends no event type of
 * its own, because a live `Session.append()` cannot set the `ignorable` marker
 * that unknown stored events require to survive a reopen.
 *
 * @param {object} state - state.
 * @param {object} event - event.
 * @param {object} config - config.
 * @returns {object} next state.
 */
function onCommandRun(state, event, config) {
  const data = event.data ?? {};
  if (!CONFIRM_COMMANDS.has(data.name)) return state;

  const rawArgs = typeof data.args === 'string' ? data.args.trim() : '';
  const verb = rawArgs.split(/\s+/u)[0] ?? '';

  if (verb === 'done' || verb === 'confirm') {
    let next = { ...state, seenSeq: event.seq, seenTime: event.time };
    // 记下这次复盘命令：无论任务是否已经确认过，收尾时都要重算一次视图，
    // 否则「已确认任务 + 新落盘的云端分析」这条组合永远刷不出来。
    if (data.name === COMMAND_NAME && typeof data.commandId === 'string') {
      next = { ...next, pendingRerun: data.commandId };
    }
    if (next.task === null || next.task.confirmed) return next;
    const note = rawArgs.slice(verb.length).trim();
    next = patchTask(next, {
      confirmed: true,
      confirmedAt: event.time,
      endSeq: event.seq,
      endTime: event.time,
      note: note.length > 0 ? note : null,
      open: { step: null, activeTools: 0, busySince: null, approval: null, question: null, tools: {}, batch: null, retry: null },
    });
    next = pushTimeline(next, config.maxTimeline, {
      time: event.time,
      seq: event.seq,
      kind: 'confirmed',
      text: '用户确认任务完成',
      status: 'ok',
    });
    return next;
  }

  return { ...state, seenSeq: event.seq, seenTime: event.time };
}

/**
 * A background job finished: the platform reports the shell exit code here, not
 * in the tool result, so attach it to the call that started the job.
 *
 * @param {object} state - state.
 * @param {object} event - event.
 * @returns {object} next state (same reference when nothing matches).
 */
function onJobSettled(state, event) {
  const task = state.task;
  const callId = event.data?.toolCall?.callId;
  if (task === null || typeof callId !== 'string') return state;
  const exitCode = exitCodeOf(event.data?.detail ?? '');
  if (exitCode === null) return state;
  const calls = Array.isArray(task.calls) ? task.calls : [];
  const index = calls.findIndex((call) => call.callId === callId);
  if (index < 0) return state;
  if (calls[index].exitCode === exitCode) return state;
  const record = calls[index];
  const nextCalls = calls.slice();
  nextCalls[index] = { ...record, exitCode };
  let next = patchTask(state, { calls: nextCalls });
  next = patchLogCall(next, record.turn, record.step, callId, (call) => ({
    ...call,
    exitCode,
    outcome:
      typeof call.outcome === 'string' && !call.outcome.startsWith('退出码')
        ? `退出码 ${exitCode}；${call.outcome}`
        : call.outcome,
  }));
  return next;
}

/**
 * Build the client-visible view.
 *
 * The view carries *timestamps*, never pre-computed elapsed values: the panel
 * ticks its own clock against `startedAt`, so a projection frame stays valid
 * while the page sits idle.
 *
 * @param {object} state - projection state.
 * @returns {object} a JSON-pure view model.
 */
export function viewState(state) {
  const task = state.task;
  const live = describeLive(state);
  return {
    v: STATE_VERSION,
    seenSeq: state.seenSeq,
    seenTime: state.seenTime,
    live,
    task: task === null ? null : summariseTask(task),
    // The process record: what actually happened, in order, trimmed to the
    // configured cap. Entries only ever echo observed events.
    // The flat event record is superseded by `log` and kept in state only for
    // `/runstat status`; shipping it too would double every frame's payload.
    timeline: [],
    // Per-turn, per-step record that the panel's process log is drawn from.
    log: task === null ? null : viewLog(task.log),
    history: state.history,
  };
}

/** Steps whose full detail rides on every view frame. */
const VIEW_RECENT_STEPS = 40;

/**
 * The log as shipped to the panel: every turn keeps its totals (so each turn's
 * "total = model + tool + wait" line is always available), but only the most
 * recent steps carry their detail. The view is re-sent on every event, so this
 * is what keeps a long task's frame small.
 *
 * @param {object | undefined} log - the folded log.
 * @returns {object | null} the view log.
 */
export function viewLog(log) {
  if (log == null || !Array.isArray(log.turns)) return null;
  let budget = VIEW_RECENT_STEPS;
  const turns = [];
  for (let index = log.turns.length - 1; index >= 0; index -= 1) {
    const entry = log.turns[index];
    const sums = entry.steps.reduce(
      (acc, step) => {
        acc.modelMs += step.modelMs;
        acc.toolMs += step.toolMs;
        acc.waitMs += step.waitMs;
        acc.calls += step.calls.length;
        return acc;
      },
      { modelMs: 0, toolMs: 0, waitMs: 0, calls: 0 },
    );
    const keep = Math.max(0, Math.min(budget, entry.steps.length));
    budget -= keep;
    turns.unshift({
      turn: entry.turn,
      startTime: entry.startTime,
      prompt: entry.prompt,
      stepCount: entry.steps.length,
      ...sums,
      hiddenSteps: entry.steps.length - keep,
      steps: keep === 0 ? [] : entry.steps.slice(entry.steps.length - keep),
    });
  }
  return { turns, dropped: log.dropped ?? 0 };
}

/**
 * Derive the live phase and its start time from open items.
 *
 * Priority is deliberate: a user-blocked call is *not* progress, so approval and
 * question outrank the tool that is technically still open.
 *
 * @param {object} state - projection state.
 * @returns {object} `{ phase, startedAt, toolName, detail, sinceActivityAt, stepOpen }`.
 */
export function describeLive(state) {
  const live = describeLiveCore(state);
  const task = state.task;
  const open = task?.open ?? null;
  const running = Array.isArray(live.running) ? live.running : [];
  const samples = task?.model?.ttftSamples ?? 0;
  return {
    ...live,
    // Rule-based one-liner of the oldest running call ("运行测试 npm test").
    toolDesc: running[0]?.desc ?? (open?.approval ? runningHint(open, open.approval.callId, 'desc') : null),
    // Where the task is: the open step, else the last one seen.
    step: open?.step != null ? { turn: open.step.turn, step: open.step.step } : null,
    // This task's average wait for the first token, the anchor for "等首包".
    ttftAvgMs: samples > 0 ? Math.round(task.model.ttftMs / samples) : null,
  };
}

/**
 * The live phase proper; `describeLive` adds the shared extras.
 *
 * @param {object} state - projection state.
 * @returns {object} the live view without the extras.
 */
function describeLiveCore(state) {
  const task = state.task;
  const sinceActivityAt = state.lastTime;
  if (task === null) {
    return {
      phase: PHASE.IDLE,
      startedAt: null,
      toolName: null,
      toolHint: null,
      toolShort: null,
      detail: null,
      retry: null,
      batch: null,
      eta: null,
      todos: null,
      sinceActivityAt,
      stepOpen: false,
    };
  }

  const open = task.open;
  // Computed once per frame: the batch, what is left of it, its estimate, and
  // the model's own plan.
  const progress = progressOf(task);

  // How much of the last model response's tool batch is done. Derived from the
  // recorded ids rather than a counter, so it is always `completed ⊆ total`.
  // `== null` rather than `=== null`: a restored state is version-gated and
  // refolded when it is not, but the fold should still not throw if it ever
  // meets a state written before these fields existed.
  const batch =
    open.batch == null ? null : { total: open.batch.total, done: open.batch.completed.length };

  if (open.approval !== null) {
    return {
      phase: PHASE.APPROVAL,
      startedAt: open.approval.askedTime,
      toolName: open.approval.toolName,
      toolHint: runningHint(open, open.approval.callId),
      toolShort: runningHint(open, open.approval.callId, 'shortHint'),
      detail: `等待用户审批 ${open.approval.toolName}`,
      retry: null,
      batch: progress.batch,
      eta: progress.eta,
      todos: progress.todos,
      sinceActivityAt,
      stepOpen: open.step !== null,
    };
  }

  if (open.question !== null) {
    return {
      phase: PHASE.QUESTION,
      startedAt: open.question.startTime,
      toolName: ASK_USER_QUESTION_TOOL,
      toolHint: null,
      toolShort: null,
      detail: '等待用户回答',
      retry: null,
      batch: progress.batch,
      eta: progress.eta,
      todos: progress.todos,
      sinceActivityAt,
      stepOpen: open.step !== null,
    };
  }

  // Several tools may be in flight at once: report each one, never a single
  // "current" call standing in for the whole task.
  const running = Object.entries(open.tools)
    .map(([callId, value]) => ({
      callId,
      name: value.name,
      startedAt: value.startTime,
      hint: value.hint ?? null,
      shortHint: value.shortHint ?? null,
      desc: value.desc ?? null,
    }))
    .sort((a, b) => a.startedAt - b.startedAt);

  if (running.length > 0) {
    const oldest = running[0];
    const suffix = oldest.hint === null ? '' : `（${oldest.hint}）`;
    return {
      phase: PHASE.TOOL,
      startedAt: oldest.startedAt,
      toolName: oldest.name,
      toolHint: oldest.hint,
      toolShort: oldest.shortHint ?? oldest.hint,
      detail: running.length === 1 ? `运行中：${oldest.name}${suffix}` : `${running.length} 个工具并行运行`,
      running,
      retry: null,
      batch: progress.batch,
      eta: progress.eta,
      todos: progress.todos,
      sinceActivityAt,
      stepOpen: open.step !== null,
    };
  }

  // A retry episode is a distinguishable kind of waiting: the request already
  // failed once and the harness is backing off. It outranks the plain model wait
  // because it is strictly more informative, and it can only occur while no tool
  // is running (tools run after a response settles).
  if (open.step !== null && open.retry != null) {
    const reason = describeRetryCode(open.retry.code);
    // 名字里带 attempt：早先这里叫 progress，正好遮住了外层的进度对象，
    // 于是重试帧的 batch/eta/todos 全成了 undefined（键在、值为空，最难查的一种）。
    const attemptLabel = open.retry.maxRetries > 0 ? `第 ${open.retry.count}/${open.retry.maxRetries} 次` : `第 ${open.retry.count} 次`;
    return {
      phase: PHASE.RETRY,
      startedAt: open.step.attemptStart ?? open.step.startTime,
      toolName: null,
      toolHint: null,
      toolShort: null,
      detail: `${open.retry.started ? '重试中' : '准备重试'}：${attemptLabel}（${reason}）`,
      // `codeLabel` is presentation for the pill; the raw `code` stays so a
      // consumer can still branch on the exact failure.
      retry: { ...open.retry, codeLabel: reason },
      batch: progress.batch,
      eta: progress.eta,
      todos: progress.todos,
      sinceActivityAt,
      stepOpen: true,
    };
  }

  if (open.step !== null) {
    return {
      phase: PHASE.MODEL,
      startedAt: open.step.attemptStart ?? open.step.startTime,
      toolName: null,
      toolHint: null,
      toolShort: null,
      detail: '等待模型返回',
      retry: null,
      batch: progress.batch,
      eta: progress.eta,
      todos: progress.todos,
      sinceActivityAt,
      stepOpen: true,
    };
  }

  return {
    phase: PHASE.IDLE,
    startedAt: null,
    toolName: null,
    toolHint: null,
    toolShort: null,
    detail: task.confirmed ? '任务已确认完成' : '空闲',
    retry: null,
    // Carried here too: on a confirmed task this is the frame the panel shows, and
    // it is exactly where the model's plan (6/6 done) is worth reading back.
    batch: progress.batch,
    eta: progress.eta,
    todos: progress.todos,
    sinceActivityAt,
    stepOpen: false,
  };
}

/**
 * The recorded argument hint for one call, when that call is still in flight.
 *
 * @param {object} open - the open section.
 * @param {string | undefined} callId - the call to look up.
 * @param {'hint' | 'shortHint'} [field] - which form to read.
 * @returns {string | null} the hint or null.
 */
function runningHint(open, callId, field = 'hint') {
  if (typeof callId !== 'string') return null;
  return open.tools[callId]?.[field] ?? null;
}

/**
 * Reduce a task to the client-visible summary.
 *
 * @param {object} task - the folded task.
 * @returns {object} a JSON-pure summary.
 */
export function summariseTask(task) {
  return {
    startSeq: task.startSeq,
    startTime: task.startTime,
    endSeq: task.endSeq,
    endTime: task.endTime,
    confirmed: task.confirmed,
    confirmedAt: task.confirmedAt,
    note: task.note,
    prompts: task.prompts,
    turns: task.turns,
    steps: task.steps,
    model: {
      attempts: task.model.attempts,
      failedAttempts: task.model.failedAttempts,
      ms: task.model.ms,
      ttftMs: task.model.ttftMs,
      ttftSamples: task.model.ttftSamples,
      decodeMs: task.model.decodeMs,
      decodeTokens: task.model.decodeTokens,
      interrupted: task.model.interrupted,
      tokens: task.model.tokens,
      routes: task.model.routes,
    },
    tools: {
      calls: task.tools.calls,
      failed: task.tools.failed,
      cancelled: task.tools.cancelled,
      sumMs: task.tools.sumMs,
      busyMs: task.tools.busyMs,
      byName: task.tools.byName,
    },
    retries: task.retries,
    approvals: task.approvals,
    questions: task.questions,
    subagents: task.subagents,
    lastTurnEnd: task.lastTurnEnd,
    // Statistical hygiene: what was seen but deliberately not counted.
    replayed: task.replayed,
    unanchored: task.unanchored,
  };
}

/**
 * Summarise a confirmed task for the bounded history list.
 *
 * @param {object} task - the confirmed task.
 * @returns {object} a compact summary.
 */
export function historyEntry(task) {
  return {
    startTime: task.startTime,
    endTime: task.endTime,
    confirmedAt: task.confirmedAt,
    note: task.note,
    steps: task.steps,
    toolCalls: task.tools.calls,
    toolFailed: task.tools.failed,
    retries: task.retries.count,
    tokensTotal: task.model.tokens.total,
    tokensMissing: task.model.tokens.missing,
  };
}

/**
 * Push a confirmed task into the bounded history list.
 *
 * @param {object} state - projection state.
 * @returns {object} the next state.
 */
export function archiveConfirmed(state) {
  if (state.task === null || !state.task.confirmed) return state;
  const entry = historyEntry(state.task);
  const history = [...state.history, entry];
  return { ...state, history: history.length > HISTORY_LIMIT ? history.slice(history.length - HISTORY_LIMIT) : history };
}

export { ASK_USER_QUESTION_TOOL, SUBAGENT_TOOL_PATTERN };
