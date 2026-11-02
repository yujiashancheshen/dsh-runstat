/**
 * `@local/dsh-runstat` — Host half.
 *
 * Two responsibilities:
 *
 * 1. Register the `runstat` session projection, which folds durable session
 *    events into live execution status and per-task accounting. The Client
 *    panel reads it through `useProjection('runstat')`.
 * 2. Register the `/runstat` slash command, which owns the task boundary
 *    ("confirm the task is done") and renders the retrospective.
 *
 * The task boundary deliberately rides on `command/run`, the only durable
 * marker available for a user action. This bundle appends no event type of its
 * own on purpose: a live `Session.append()` cannot set the `ignorable` marker
 * that stored unknown event types need in order to survive a session reopen, so
 * inventing one would risk breaking session history replay.
 *
 * @module @local/dsh-runstat
 */

import {
  PROJECTION_KEY,
  STATE_VERSION,
  COMMAND_NAME,
  applyEvent,
  initState,
  viewState,
  summariseTask,
  describeLive,
} from './lib/fold.js';
import { defineConfig, identitySchema } from './lib/schema.js';
import { readHistory, recordRun } from './lib/history.js';
import { detectSkillRuns } from './lib/advice.js';
import { DIGEST_CHAR_LIMIT, buildDigest, digestSections } from './lib/digest.js';
import { analysisKey, readAnalysis, runAnalysis, writeAnalysis, writeDigestPreview } from './lib/analysis.js';
import {
  buildReport,
  formatDuration,
  formatCount,
  DEFAULT_THRESHOLDS,
} from './lib/report.js';

/** Cordis plugin name; the short package name, matching shipped plugins. */
const name = 'runstat';

/**
 * Both services ship in `dsh-base`, which every profile includes. Optional
 * collaborators (`sessionQuery`, `llm`) are reached through `ctx.get(...)`
 * instead, so a profile without them degrades instead of failing to load.
 */
const inject = ['sessionProjections', 'commands'];

/** Config shape, declared as a Standard Schema V1 object. */
const Config = defineConfig({
  slowModelMs: { type: 'number', default: DEFAULT_THRESHOLDS.slowModelMs, min: 0 },
  slowToolMs: { type: 'number', default: DEFAULT_THRESHOLDS.slowToolMs, min: 0 },
  repeatToolCalls: { type: 'integer', default: DEFAULT_THRESHOLDS.repeatToolCalls, min: 2 },
  highInputTokens: { type: 'number', default: DEFAULT_THRESHOLDS.highInputTokens, min: 0 },
  // How many process-record entries the Host keeps. This is both the retained
  // history and what the view carries, so it is a straight size/cost trade:
  // measured at ~154 bytes per entry, 400 entries is roughly 62 KB of
  // checkpoint and of per-frame view payload. Entries beyond it are gone, which
  // the panel states plainly rather than pretending the record is complete.
  maxTimeline: { type: 'integer', default: 400, min: 1, max: 2000 },
  // How many model steps the per-turn log keeps (each step carries its calls).
  maxSteps: { type: 'integer', default: 200, min: 1, max: 1000 },
  trackSubagents: { type: 'boolean', default: true },
  // Keep per-skill script fingerprints (hashes only) across runs for rule 12.
  history: { type: 'boolean', default: true },
  // 优化建议默认交给当前模型判断；处理敏感任务时可设为 false，只保留本地规则。
  includeModelAssist: { type: 'boolean', default: true },
  // 普通会话/一次性任务下，「盘点最近几轮」的窗口大小。
  adviceWindowTurns: { type: 'integer', default: 5, min: 1, max: 10 },
  reportLanguage: { type: 'string', default: 'zh', enum: ['zh', 'en'] },
});

/**
 * Resolve the effective config.
 *
 * cordis validates through `Config['~standard']` and fills defaults, but this
 * re-applies defaults so the plugin behaves identically when it is loaded by a
 * host that passes the raw config straight through.
 *
 * @param {object | undefined} config - raw plugin config.
 * @returns {object} the resolved config.
 */
function resolveConfig(config) {
  const source = config === null || typeof config !== 'object' ? {} : config;
  const number = (key, fallback, min) => {
    const value = source[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return min === undefined ? value : Math.max(min, value);
  };
  const integer = (key, fallback, min, max) => {
    const value = source[key];
    const base = Number.isSafeInteger(value) ? value : fallback;
    return Math.min(max, Math.max(min, base));
  };
  return {
    slowModelMs: number('slowModelMs', DEFAULT_THRESHOLDS.slowModelMs, 0),
    slowToolMs: number('slowToolMs', DEFAULT_THRESHOLDS.slowToolMs, 0),
    repeatToolCalls: integer('repeatToolCalls', DEFAULT_THRESHOLDS.repeatToolCalls, 2, 1000),
    highInputTokens: number('highInputTokens', DEFAULT_THRESHOLDS.highInputTokens, 0),
    maxTimeline: integer('maxTimeline', 400, 1, 2000),
    maxSteps: integer('maxSteps', 200, 1, 1000),
    trackSubagents: source.trackSubagents !== false,
    history: source.history !== false,
    includeModelAssist: source.includeModelAssist !== false,
    adviceWindowTurns: integer('adviceWindowTurns', 5, 1, 10),
    reportLanguage: source.reportLanguage === 'en' ? 'en' : 'zh',
    thresholds: {
      slowModelMs: number('slowModelMs', DEFAULT_THRESHOLDS.slowModelMs, 0),
      slowToolMs: number('slowToolMs', DEFAULT_THRESHOLDS.slowToolMs, 0),
      repeatToolCalls: integer('repeatToolCalls', DEFAULT_THRESHOLDS.repeatToolCalls, 2, 1000),
      highInputTokens: number('highInputTokens', DEFAULT_THRESHOLDS.highInputTokens, 0),
      dominantToolShare: DEFAULT_THRESHOLDS.dominantToolShare,
      retryOverheadMs: DEFAULT_THRESHOLDS.retryOverheadMs,
      idleGapMs: DEFAULT_THRESHOLDS.idleGapMs,
    },
  };
}

/**
 * Build (and memoise) the retrospective for a confirmed task.
 *
 * A projection fold cannot cross sessions, so the wire view always reports
 * `subagents: null`. That is not a limitation to hide: the report says so
 * explicitly and points at `/runstat done`, which does have the rollup.
 *
 * @param {object} state - projection state.
 * @param {object} resolved - resolved plugin config.
 * @returns {object | null} the report, or null while the task is still open.
 */
const reportMemo = new WeakMap();

/**
 * Memo generation. Bumped whenever an analysis lands on disk: `WeakMap` has no
 * `clear()`, and a stale cached report would hide the freshly stored advice
 * (the task object itself does not change when only the analysis file does).
 */
let memoEpoch = 0;

function reportFor(state, resolved) {
  const task = state.task;
  if (task === null || task.confirmed !== true) return null;
  const cached = reportMemo.get(task);
  if (cached !== undefined && cached.epoch === memoEpoch) return cached.report;
  const identity = runIdentity(task, 'view');
  // 云端深度分析的结果存在插件自己的存储里（平台的事件类型是封闭集合，插件不
  // 能追加自定义持久事件）。写盘之后我们会清掉 reportMemo，所以这里读到的一定
  // 是这一轮最新的那份。
  const assist = resolved.includeModelAssist
    ? readAnalysis(analysisKey(state.sessionId, task.startTime))
    : null;
  const report = buildReport(summariseTask(task), {
    history: resolved.history === false ? null : readHistory(identity.skill, identity.runKey),
    language: resolved.reportLanguage,
    thresholds: resolved.thresholds,
    subagents: null,
    assist,
    // Per-call facts and the model's own plan: what makes the advice name a
    // file or a failure reason instead of a category.
    calls: task.calls ?? [],
    steps: stepsOf(task),
    todos: task.todos ?? null,
  });
  reportMemo.set(task, { report, epoch: memoEpoch });
  return report;
}

/**
 * The task's log steps, flattened, each carrying its turn number.
 *
 * @param {object} task - the folded task.
 * @returns {object[]} steps.
 */
export function stepsOf(task) {
  const turns = Array.isArray(task?.log?.turns) ? task.log.turns : [];
  return turns.flatMap((turn) => turn.steps.map((step) => ({ ...step, turn: turn.turn })));
}

/**
 * Each turn's number and the opening of the user's request, for the digest.
 *
 * @param {object} task - the folded task.
 * @returns {{ turn: number, prompt: string | null }[]} turns.
 */
function turnsOf(task) {
  const turns = Array.isArray(task?.log?.turns) ? task.log.turns : [];
  return turns.map((turn) => ({ turn: turn.turn, prompt: turn.prompt ?? null }));
}

/**
 * `/runstat done` 的一句话回执：生成了什么、去哪里看。
 *
 * @param {object} report - the built report.
 * @returns {string} the receipt.
 */
function doneReceipt(report) {
  const clueCount = Array.isArray(report?.localCandidates) ? report.localCandidates.length : 0;
  const assist = report.assist;
  if (assist == null) {
    return `本次只跑了本地规则，未生成优化建议：${formatCount(clueCount)} 条线索已准备在面板里，点开输入框下方的运行状态查看；要成型建议请先开启模型分析（includeModelAssist）。`;
  }
  const counts = (report.suggestionsByDestination ?? [])
    .filter((group) => group.destination != null && group.items.length > 0)
    .map((group) => `${group.label} ${group.items.length}`)
    .join(' · ');
  if (assist.ok !== true) {
    return `模型分析未完成（${assist.error ?? '原因未知'}），本次没有成型建议；本地规则 ${formatCount(clueCount)} 条线索见面板。可再次执行 /runstat done 重试。`;
  }
  return `已生成优化建议：${counts === '' ? '没有需要改的' : counts}（模型分析，${formatDuration(assist.ms ?? 0)}）。点开输入框下方的运行状态查看详情。`;
}

/**
 * The skill this task ran (if one was recognised) and the key that identifies
 * this run in the cross-run fingerprint history.
 *
 * @param {object} task - the folded task.
 * @param {string} sessionKey - session id or similar.
 * @returns {{ skill: string | null, skills: string[], runKey: string, fps: string[] }} identity.
 */
function runIdentity(task, sessionKey) {
  const calls = Array.isArray(task.calls) ? task.calls : [];
  const skills = [...new Set(detectSkillRuns(calls).map((run) => run.name).filter((name) => typeof name === 'string'))];
  return {
    skill: skills[0] ?? null,
    skills,
    runKey: `${sessionKey}:${task.startSeq}`,
    fps: calls.map((call) => call.fp).filter((fp) => typeof fp === 'string'),
  };
}

/**
 * 优化建议的输入范围：skill 任务取整个任务（一次任务跑了多个技能就一起看）；
 * chat 任务只取最近 `adviceWindowTurns` 轮。
 *
 * @param {object} task - the folded task.
 * @param {object} resolved - resolved plugin config.
 * @param {object} identity - {@link runIdentity} 的结果。
 * @returns {{ runKind: 'skill' | 'chat', skillNames: string[], turns: object[], steps: object[], calls: object[] }} the scope.
 */
function adviceScope(task, resolved, identity) {
  const runKind = identity.skills.length > 0 ? 'skill' : 'chat';
  const allTurns = turnsOf(task);
  const allSteps = stepsOf(task);
  const allCalls = Array.isArray(task.calls) ? task.calls : [];
  if (runKind === 'skill') {
    return { runKind, skillNames: identity.skills, turns: allTurns, steps: allSteps, calls: allCalls };
  }
  const recent = allTurns.slice(-Math.max(1, resolved.adviceWindowTurns));
  const turnSet = new Set(recent.map((turn) => turn.turn));
  return {
    runKind,
    skillNames: identity.skills,
    turns: recent,
    steps: allSteps.filter((step) => turnSet.has(step.turn)),
    calls: allCalls.filter((call) => turnSet.has(call.turn)),
  };
}

/**
 * Read an optional service without failing when it is absent.
 *
 * @param {object} ctx - plugin context.
 * @param {string} serviceName - service key.
 * @returns {any} the service, or undefined.
 */
function optionalService(ctx, serviceName) {
  try {
    if (typeof ctx.get === 'function') return ctx.get(serviceName);
  } catch {
    /* fall through to the direct read below */
  }
  try {
    return ctx[serviceName];
  } catch {
    return undefined;
  }
}

/**
 * Plug the projection in and register the command.
 *
 * @param {object} ctx - plugin context.
 * @param {object | undefined} config - raw plugin config.
 */
function apply(ctx, config) {
  const resolved = resolveConfig(config);

  // `Config` is validated by cordis before apply runs; store the resolved copy
  // so the command handler and the fold agree on thresholds.
  ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateVersion: STATE_VERSION,
    stateSchema: identitySchema('runstat.state'),
    init: (header) => initState(header),
    apply: (state, event) => applyEvent(state, event, resolved),
    wire: {
      viewSchema: identitySchema('runstat.view'),
      view: (state) => {
        const view = viewState(state);
        // Attaching the finished report here is what lets the panel show the
        // retrospective without shipping a second copy of the report rules to
        // the browser.
        view.report = reportFor(state, resolved);
        return view;
      },
    },
  });

  ctx.commands.register({
    definitionId: '@local/dsh-runstat',
    name: COMMAND_NAME,
    description: '查看执行状态；用 /runstat done 确认任务完成，并让当前模型分析出优化建议',
    input: {
      hint: '[status|digest|done [备注]]',
      attachments: false,
    },
    handler: (invocation) => handleRunstatCommand(ctx, invocation, resolved),
  });

  ctx.logger?.info?.('runstat 已加载：投影键 %s，命令 /%s', PROJECTION_KEY, COMMAND_NAME);
}

/**
 * Implement `/runstat`.
 *
 * @param {object} ctx - plugin context.
 * @param {object} invocation - `CommandInvocation`.
 * @param {object} resolved - resolved plugin config.
 * @returns {Promise<object>} a `CommandResult`.
 */
async function handleRunstatCommand(ctx, invocation, resolved) {
  const session = invocation.agent?.session;
  if (session === undefined) {
    return { kind: 'error', text: '无法取得当前会话。' };
  }

  const raw = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : '';
  const verb = (raw.split(/\s+/u)[0] ?? '').toLowerCase();

  const state = ctx.sessionProjections.stateOf(session, PROJECTION_KEY);
  if (state === undefined) {
    return { kind: 'error', text: `投影 ${PROJECTION_KEY} 未注册，无法生成统计。` };
  }

  if (verb === '' || verb === 'status') {
    return { kind: 'success', text: renderStatus(state, session) };
  }

  if (verb === 'digest') {
    return { kind: 'success', text: renderDigestPreview(state, resolved) };
  }

  if (verb !== 'done' && verb !== 'confirm') {
    return {
      kind: 'error',
      text: `未知参数「${verb}」。用法：/runstat status 查看实时状态；/runstat digest 预览将要发给模型的摘要；/runstat done [备注] 确认任务完成并生成复盘。`,
    };
  }

  const task = state.task;
  if (task === null) {
    return {
      kind: 'error',
      text: '本会话还没有任务记录：任务从第一条用户消息开始，当前还没有可复盘的内容。',
    };
  }

  const note = raw.slice(verb.length).trim();
  const summary = summariseTask(task);
  // When the fold has already consumed this very `command/run`, `endTime` is
  // set to it; otherwise the task is still open and we close it at "now".
  const endTime = summary.endTime ?? Date.now();

  const subagents = resolved.trackSubagents
    ? await collectSubagents(ctx, session, invocation.signal)
    : null;

  // Rule 12 compares this run's script shapes with earlier runs of the same
  // skill; this run is recorded afterwards so a later run can compare with it.
  const identity = runIdentity(task, String(session.id ?? session.sessionId ?? 'session'));
  const history = resolved.history === false ? null : readHistory(identity.skill, identity.runKey);

  const baseReport = buildReport(summary, {
    endTime,
    note: note.length > 0 ? note : summary.note,
    subagents,
    language: resolved.reportLanguage,
    thresholds: resolved.thresholds,
    calls: task.calls ?? [],
    steps: stepsOf(task),
    todos: task.todos ?? null,
    history,
  });

  // 云端深度分析：先在本地把事实组装成摘要（有 40,000 字硬上限），再让当前模型
  // 只做归因与改法。分析自身的耗时与 Token 记在 assist 里、由报告单列，不进被分析
  // 任务的统计，也不会再次触发复盘。
  let assist = null;
  if (resolved.includeModelAssist) {
    const scope = adviceScope(task, resolved, identity);
    const digest = buildDigest({
      report: baseReport,
      calls: scope.calls,
      steps: scope.steps,
      todos: task.todos ?? null,
      turns: scope.turns,
      runKind: scope.runKind,
      skillNames: identity.skills,
    });
    assist = await runAnalysis({
      ctx,
      session,
      digest,
      runKind: scope.runKind,
      skillNames: identity.skills,
      signal: invocation.signal,
    });
    // 落盘后立即作废面板的报告缓存：投影会在 `command/done` 之后重建，那时它要
    // 读到这份刚写入的结果，而不是缓存里那份只有规则的报告。
    writeAnalysis(analysisKey(state.sessionId, task.startTime), assist);
    memoEpoch += 1;
  }

  const report = buildReport(summary, {
    endTime,
    note: note.length > 0 ? note : summary.note,
    subagents,
    assist,
    calls: task.calls ?? [],
    steps: stepsOf(task),
    todos: task.todos ?? null,
    history,
    language: resolved.reportLanguage,
    thresholds: resolved.thresholds,
  });

  if (resolved.history !== false) recordRun(identity.skill, identity.runKey, identity.fps, endTime);

  // 复盘内容全部在面板里看，对话里只留一句回执，不再贴长文本。
  return { kind: 'success', text: doneReceipt(report) };
}

/**
 * `/runstat digest`：把「将要发送给云端的摘要」摊开给人看。
 *
 * 不发模型、不改任务边界：只用折叠结果与规则报告在本地组装一次，报出分段字数
 * 与裁剪清单，并把全文写到磁盘，让人可以逐字核对到底发出去了什么。
 *
 * @param {object} state - projection state.
 * @param {object} resolved - resolved plugin config.
 * @returns {string} the preview text.
 */
function renderDigestPreview(state, resolved) {
  const task = state.task;
  if (task === null) return '本会话还没有任务记录：任务从第一条用户消息开始，当前还没有可组装的内容。';
  const identity = runIdentity(task, 'digest');
  const report = buildReport(summariseTask(task), {
    calls: task.calls ?? [],
    steps: stepsOf(task),
    todos: task.todos ?? null,
    subagents: null,
    history: resolved.history === false ? null : readHistory(identity.skill, identity.runKey),
    language: resolved.reportLanguage,
    thresholds: resolved.thresholds,
  });
  const scope = adviceScope(task, resolved, identity);
  const digest = buildDigest({
    report,
    calls: scope.calls,
    steps: scope.steps,
    todos: task.todos ?? null,
    turns: scope.turns,
    runKind: scope.runKind,
    skillNames: identity.skills,
  });
  const path = writeDigestPreview(digest.text);
  const lines = [
    `优化分析发给模型的是本地组装的摘要：共 ${formatCount(digest.chars)} 字（上限 ${formatCount(DIGEST_CHAR_LIMIT)} 字）。`,
    '',
    '分段字数：',
    ...digestSections(digest).map((section) => `- ${section.key}：${formatCount(section.chars)} 字`),
    '',
    digest.trimmed.length === 0 ? '没有因为超限而裁剪。' : `已按上限去掉：${digest.trimmed.join('、')}。`,
    '摘要包含每轮用户要求的开头（80 字以内）、逐步的命令与调用说明和结果摘要；不含模型思考与回复正文、文件内容与完整工具输出。',
    path === null ? '（摘要全文写盘失败，未能留下副本。）' : `摘要全文已写入：${path}`,
  ];
  return lines.join('\n');
}

/**
 * Render the short `/runstat status` readout.
 *
 * @param {object} state - projection state.
 * @param {object} session - the session.
 * @returns {string} the status text.
 */
function renderStatus(state, session) {
  const live = describeLive(state);
  const task = state.task;
  const lines = [];
  const phaseLabel = {
    idle: '空闲',
    model: '等待模型返回',
    tool: '正在执行工具',
    approval: '等待用户审批',
    question: '等待用户回答',
  }[live.phase] ?? live.phase;

  lines.push(`当前状态：${phaseLabel}${live.detail === null ? '' : `（${live.detail}）`}`);
  if (task === null) {
    lines.push('本会话暂无任务：任务从第一条用户消息开始。');
    return lines.join('\n');
  }

  const now = Date.now();
  lines.push(`任务已进行：${formatDuration(now - task.startTime)}`);
  if (!task.confirmed) {
    lines.push(`模型尝试 ${formatCount(task.model.attempts)} 次；工具调用 ${formatCount(task.tools.calls)} 次`);
    lines.push(`确认完成：/runstat done [备注]`);
  } else {
    lines.push(`任务已确认完成（${formatDuration((task.endTime ?? now) - task.startTime)}）`);
    lines.push('再次执行 /runstat done 可重新输出同一份复盘。');
  }
  lines.push(`会话：${session.header?.id ?? '未知'}`);
  return lines.join('\n');
}

/**
 * Roll up this session's sub-agent sessions.
 *
 * Sub-agent sessions run the very same projection, and the sub-agent tool
 * submits the child's task prompt with `source: { kind: 'user' }`
 * (`dsh-subagent/lib/index.js:1461`), so each child already has its own
 * `runstat` task. Reading the child's projection value is therefore exact,
 * with no second fold and no risk of the two drifting apart.
 *
 * @param {object} ctx - plugin context.
 * @param {object} session - the parent session.
 * @param {AbortSignal | undefined} signal - the invocation signal.
 * @returns {Promise<object | null>} the rollup, or null when unavailable.
 */
async function collectSubagents(ctx, session, signal) {
  const query = optionalService(ctx, 'sessionQuery');
  const parentId = session.header?.id;
  if (query === undefined || typeof query.listSessions !== 'function' || parentId === undefined) {
    return null;
  }

  let records;
  try {
    records = await query.listSessions(signal);
  } catch {
    return null;
  }
  if (!Array.isArray(records)) return null;

  const children = records.filter(
    (record) =>
      record?.header?.parentSession === parentId &&
      (record.header.origin === 'subagent' || record.header.origin === undefined),
  );

  const sessions = [];
  const totals = {
    modelAttempts: 0,
    modelMs: 0,
    toolCalls: 0,
    toolBusyMs: 0,
    toolFailed: 0,
    tokensTotal: 0,
    tokensMissing: 0,
  };
  let unresolved = 0;
  let pending = 0;

  for (const record of children) {
    if (signal?.aborted === true) break;
    let observation;
    try {
      observation = await query.observeSession(record.header.id, { signal });
    } catch {
      unresolved += 1;
      continue;
    }
    const childTask = observation?.projections?.values?.[PROJECTION_KEY]?.task;
    if (childTask === null || childTask === undefined) {
      pending += 1;
      continue;
    }

    const childEnd = childTask.endTime ?? childTask.confirmedAt ?? Date.now();
    sessions.push({
      sessionId: record.header.id,
      label: shortId(record.header.id),
      title: typeof record.header.title === 'string' ? record.header.title : null,
      steps: childTask.steps,
      turns: childTask.turns,
      modelAttempts: childTask.model.attempts,
      modelMs: childTask.model.ms,
      toolCalls: childTask.tools.calls,
      toolBusyMs: childTask.tools.busyMs,
      tokensTotal: childTask.model.tokens.total,
      tokensMissing: childTask.model.tokens.missing,
      elapsedMs: Math.max(0, childEnd - childTask.startTime),
      confirmed: childTask.confirmed === true,
      failedCalls: childTask.tools.failed + childTask.tools.cancelled,
    });

    totals.modelAttempts += childTask.model.attempts;
    totals.modelMs += childTask.model.ms;
    totals.toolCalls += childTask.tools.calls;
    totals.toolBusyMs += childTask.tools.busyMs;
    totals.toolFailed += childTask.tools.failed + childTask.tools.cancelled;
    totals.tokensTotal += childTask.model.tokens.total;
    totals.tokensMissing += childTask.model.tokens.missing;
  }

  sessions.sort((a, b) => b.modelMs + b.toolBusyMs - (a.modelMs + a.toolBusyMs));

  const state = ctx.sessionProjections.stateOf(session, PROJECTION_KEY);
  return {
    sessions,
    totals,
    unresolved,
    pending,
    /** Time the parent spent inside its own sub-agent tool calls. */
    parentObservedMs: state?.task?.subagents.ms ?? 0,
    /** Summing children would double count, so keep them separate and say so. */
    note: '子会话的模型与工具时间与父会话的等待时间重叠，两组数字不可相加。',
  };
}

/**
 * @param {string} id - a session id.
 * @returns {string} the first segment, for display.
 */
function shortId(id) {
  if (typeof id !== 'string') return '未知';
  return id.length <= 12 ? id : id.slice(0, 8);
}

export { name, inject, Config, apply };
