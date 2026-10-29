/**
 * Turn a folded task into a retrospective report plus evidence-backed
 * optimisation suggestions.
 *
 * Everything here is a pure function of the folded summary, so the same code
 * serves both callers:
 * - the Client panel, via the projection's `wire.view` (parent-session facts
 *   only, because a projection fold cannot cross sessions);
 * - the `/runstat done` command, which additionally passes an async sub-agent
 *   rollup and an optional model-assisted analysis.
 *
 * Statistical discipline enforced here (each rule maps to a requirement):
 * - logical operations are separated from actual request attempts, and retries
 *   are counted as real spend;
 * - summed per-call time is never divided by task elapsed time, because
 *   parallel calls overlap — shares use `tools.busyMs`, the union of
 *   tool-busy intervals;
 * - an interval is only ever "call -> result" elapsed time; it is never
 *   presented as a tool's internal execution time;
 * - missing token usage stays unknown and is counted, never zero-filled;
 * - cache buckets are reported but excluded from the total, since they may be a
 *   subset of the input count.
 *
 * @module @local/dsh-runstat/report
 */

// Single source of truth for "this call is a wait, not execution". Duplicating
// the literal here would let the fold's notion and the report's notion drift.
import { ASK_USER_QUESTION_TOOL } from './fold.js';
import { AXIS, deriveAdvice, sopToMarkdown } from './advice.js';
import { evaluateRules, groupByPriority } from './rules.js';

export { groupByPriority };

/** Default thresholds that decide when a suggestion is worth raising. */
export const DEFAULT_THRESHOLDS = {
  slowToolMs: 30_000,
  slowModelMs: 60_000,
  repeatToolCalls: 3,
  dominantToolShare: 0.4,
  highInputTokens: 50_000,
  retryOverheadMs: 5_000,
  idleGapMs: 60_000,
};

/**
 * @param {number} value - milliseconds.
 * @returns {string} a compact human duration.
 */
export function formatDuration(value) {
  const ms = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const restSeconds = Math.round(seconds - minutes * 60);
  if (minutes < 60) return restSeconds === 0 ? `${minutes}m` : `${minutes}m${restSeconds}s`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes - hours * 60;
  return restMinutes === 0 ? `${hours}h` : `${hours}h${restMinutes}m`;
}

/**
 * @param {number} value - a count.
 * @returns {string} a grouped integer.
 */
function formatCount(value) {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 0;
  return n.toLocaleString('en-US');
}

/**
 * @param {number} part - numerator.
 * @param {number} whole - denominator.
 * @returns {number | null} the share in `[0,1]`, or null when undefined.
 */
function share(part, whole) {
  if (!(whole > 0) || !(part >= 0)) return null;
  return Math.min(1, part / whole);
}

/**
 * @param {number | null} value - a share.
 * @returns {string} a percentage label, or an explicit unknown marker.
 */
function formatShare(value) {
  return value === null ? '未知' : `${Math.round(value * 100)}%`;
}

/**
 * Build the complete report model.
 *
 * @param {object} summary - output of `summariseTask`.
 * @param {object} [options] - report options.
 * @param {number} [options.endTime] - override for the task end (handler path).
 * @param {number} [options.now] - fallback end time for a still-open task.
 * @param {string} [options.note] - user-supplied note from the command.
 * @param {object | null} [options.subagents] - async sub-agent rollup.
 * @param {object | null} [options.assist] - model-assisted analysis result.
 * @param {object} [options.thresholds] - threshold overrides.
 * @param {'zh' | 'en'} [options.language] - report language.
 * @returns {object} a JSON-pure report model.
 */
export function buildReport(summary, options = {}) {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(options.thresholds ?? {}) };
  const language = options.language === 'en' ? 'en' : 'zh';
  const endTime = options.endTime ?? summary.endTime ?? options.now ?? summary.startTime;
  const elapsedMs = Math.max(0, endTime - summary.startTime);

  const modelMs = summary.model.ms;
  const toolSumMs = summary.tools.sumMs;
  const toolBusyMs = summary.tools.busyMs;
  const approvalWaitMs = summary.approvals.waitMs;
  const questionWaitMs = summary.questions.waitMs;
  const userWaitMs = approvalWaitMs + questionWaitMs;

  // The four parts below are mutually exclusive by construction: user wait is
  // excluded from the tool-busy union, and an approval cannot overlap a model
  // wait. They therefore sum to the task elapsed time, and their shares sum to
  // 100% — a decomposition a reader can actually check.
  const attributedMs = modelMs + toolBusyMs + userWaitMs;
  const unattributedMs = Math.max(0, elapsedMs - attributedMs);
  // Normally the basis is the task's own elapsed time. It only needs widening
  // when the measures somehow exceed it (e.g. an approval that overlapped a
  // concurrent tool), so shares never exceed 100%.
  const shareBasisMs = Math.max(elapsedMs, attributedMs);

  const tokens = summary.model.tokens;
  const totalSettlements = tokens.reported + tokens.missing;

  const report = {
    v: 1,
    language,
    scope: {
      startTime: summary.startTime,
      endTime,
      startSeq: summary.startSeq,
      endSeq: summary.endSeq,
      confirmed: summary.confirmed === true,
      confirmedAt: summary.confirmedAt,
      note: options.note === undefined ? summary.note : options.note,
      prompts: summary.prompts,
      turns: summary.turns,
      steps: summary.steps,
      includesSubagents: options.subagents !== null && options.subagents !== undefined,
    },
    volume: {
      modelAttempts: summary.model.attempts,
      modelFailedAttempts: summary.model.failedAttempts,
      modelInterrupted: summary.model.interrupted,
      toolCalls: summary.tools.calls,
      toolFailed: summary.tools.failed,
      toolCancelled: summary.tools.cancelled,
      retries: summary.retries.count,
      retryDelayMs: summary.retries.delayMs,
      retryCodes: summary.retries.byCode,
      approvals: summary.approvals.count,
      approvalsRejected: summary.approvals.rejected,
      questions: summary.questions.count,
      subagentCalls: summary.subagents.calls,
      subagentFailed: summary.subagents.failed,
      byTool: buildToolRows(summary),
    },
    duration: {
      elapsedMs,
      modelMs,
      toolSumMs,
      toolBusyMs,
      approvalWaitMs,
      questionWaitMs,
      userWaitMs,
      attributedMs,
      unattributedMs,
      /** Share denominator, exposed so a reader can audit the basis. */
      shareBasisMs,
      basis: '任务总时长；四部分互斥，占比之和为 100%',
      modelShare: share(modelMs, shareBasisMs),
      toolShare: share(toolBusyMs, shareBasisMs),
      userWaitShare: share(userWaitMs, shareBasisMs),
      unattributedShare: share(unattributedMs, shareBasisMs),
      ttftMs: summary.model.ttftMs,
      ttftSamples: summary.model.ttftSamples,
      decodeMs: summary.model.decodeMs,
      decodeTokens: summary.model.decodeTokens,
      overlapSavedMs: Math.max(0, toolSumMs - toolBusyMs),
    },
    tokens: {
      input: tokens.input,
      output: tokens.output,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      total: tokens.total,
      reportedSettlements: tokens.reported,
      missingSettlements: tokens.missing,
      complete: tokens.missing === 0 && tokens.reported > 0,
      cacheReported: tokens.cacheSeen,
      routes: summary.model.routes,
    },
    hotspots: buildHotspots(summary, thresholds),
    subagents: options.subagents ?? null,
    assist: options.assist ?? null,
    suggestions: [],
    caveats: [],
  };

  // The advice engine needs what the fold recorded per call (files, failures,
  // result sizes) — that is what turns "check for caching" into "this file, this
  // many times". The formatters are injected so advice.js never imports this
  // module back.
  const fmt = { duration: formatDuration, count: formatCount };
  const calls = Array.isArray(options.calls) ? options.calls : [];
  const steps = Array.isArray(options.steps) ? options.steps : [];
  const todos = options.todos ?? null;
  const advice = deriveAdvice({ report, summary, calls, todos, fmt });
  report.suggestions = evaluateRules({ calls, steps, summary, fmt, history: options.history ?? null });
  // 云端深度分析的条目：形状与规则条目完全一致，只多一个 `source` 标记，
  // 于是分组、排序、面板与文本报告都不需要第二套逻辑。校验已在 analysis.js
  // 完成（不合格的条目不会走到这里）。
  const modelItems = Array.isArray(options.assist?.suggestions) ? options.assist.suggestions : [];
  // 「没有可固化的流程」这条提示只在真的一条建议都没有时出现：模型给了建议还
  // 说「没什么可改的」会自相矛盾。
  // 判断以模型为准：模型分析成功时，建议区只放模型条目，本地规则条目退为
  // 「本地线索」（它们已经作为线索发给了模型）；模型没开或失败时，规则条目
  // 照常作为建议展示。
  report.localHints = [];
  if (options.assist?.ok === true) {
    report.localHints = report.suggestions;
    report.suggestions = modelItems;
  } else if (report.suggestions.length === 0) {
    report.suggestions.push(noEvidence(summary, elapsedMs, calls));
  }
  // Each skill run gets the same rules, scoped to its own calls and steps.
  report.skillRuns = advice.skillRuns.map((run) => {
    const ids = new Set(run.callIds);
    const scopedSteps = steps.filter((step) => (step.calls ?? []).some((call) => ids.has(call.callId)));
    const points = evaluateRules({ calls: calls.filter((call) => ids.has(call.callId)), steps: scopedSteps, summary: null, fmt })
      .slice(0, 4)
      .map((item) => ({ title: item.title, action: item.action, priority: item.priority }));
    const { callIds, ...rest } = run;
    return { ...rest, points };
  });
  report.sop = advice.sop;
  // The markdown the panel's copy button hands over. Derived once here so the
  // browser never has to reimplement the draft's rendering.
  report.sopText = advice.sop === null || advice.sop === undefined ? null : sopToMarkdown(advice.sop);
  // Grouping is computed here, once, so the text report and the browser panel
  // cannot drift. `suggestionsByAxis` keeps the old field name for views read
  // by an older panel.
  report.suggestionsByPriority = groupByPriority(report.suggestions);
  report.suggestionsByAxis = report.suggestionsByPriority;
  report.caveats = buildCaveats(report, summary, thresholds);
  return report;
}

/**
 * @param {object} summary - task summary.
 * @returns {object[]} per-tool rows sorted by accumulated time.
 */
function buildToolRows(summary) {
  const rows = Object.entries(summary.tools.byName).map(([name, value]) => ({
    name,
    calls: value.calls,
    failed: value.failed ?? 0,
    cancelled: value.cancelled ?? 0,
    ms: value.ms,
  }));
  rows.sort((a, b) => b.ms - a.ms || b.calls - a.calls || a.name.localeCompare(b.name));
  return rows;
}

/**
 * Rank the individual calls and tools that consumed the most time.
 *
 * @param {object} summary - task summary.
 * @param {object} thresholds - resolved thresholds.
 * @returns {object} hotspot rows.
 */
function buildHotspots(summary, thresholds) {
  const tools = buildToolRows(summary);
  // `ask_user_question` is a wait, not execution: its entire call->result
  // interval is the user thinking, which the report already accounts for as user
  // wait. Ranking it as a slow tool would produce advice to optimise the user
  // (measured on a real session it dominated at 72% of elapsed time and pushed
  // every genuine hotspot out of the list). It stays in `scope.byTool`, the
  // factual per-tool table, and the caveats explain the exclusion.
  const rankable = tools.filter((row) => row.name !== ASK_USER_QUESTION_TOOL);
  return {
    slowestTools: rankable.filter((row) => row.ms >= thresholds.slowToolMs).slice(0, 5),
    mostCalledTools: [...rankable].sort((a, b) => b.calls - a.calls).slice(0, 5).filter((row) => row.calls > 1),
    repeatedTools: rankable.filter((row) => row.calls >= thresholds.repeatToolCalls),
    slowModel: summary.model.attempts > 0 && summary.model.ms >= thresholds.slowModelMs,
    subagentMs: summary.subagents.ms,
  };
}

/**
 * The two directions the advice is deliberately confined to.
 *
 * Anything that is neither a way to spend less time nor a way to spend fewer
 * tokens is not advice: it belongs in the caveats, where it cannot be mistaken
 * for an action item.
 */
// 方向常量只有一处定义（advice.js），这里转出去，避免两个文件各写一份值。
export { AXIS };

/** Group headings, in the fixed order they are always shown. */
const AXIS_LABEL = { time: '减少耗时', tokens: '减少 token 消耗' };
const AXIS_LABEL_EN = { time: 'Reduce time', tokens: 'Reduce tokens' };

/** Short tags for a suggestion's secondary direction. */
const AXIS_TAG = { time: '同时省时', tokens: '同时省 token' };
const AXIS_TAG_EN = { time: 'also saves time', tokens: 'also saves tokens' };

/**
 * Group suggestions under the two directions.
 *
 * A suggestion belongs to the group of its *first* axis, so one that saves both
 * time and tokens is listed once and only tagged with the other direction - it
 * must never appear under two headings as if it were two separate findings.
 *
 * @param {object[]} suggestions - the report's suggestions.
 * @param {'zh' | 'en'} [language] - label language.
 * @returns {Array<{ axis: string | null, label: string, items: object[] }>} groups.
 */
export function groupSuggestions(suggestions, language = 'zh') {
  const labels = language === 'en' ? AXIS_LABEL_EN : AXIS_LABEL;
  const groups = [];
  for (const axis of [AXIS.TIME, AXIS.TOKENS]) {
    const items = suggestions.filter((suggestion) => (suggestion.axes ?? [])[0] === axis);
    if (items.length > 0) groups.push({ axis, label: labels[axis], items });
  }
  // Direction-less entries (the "not enough evidence" notice) belong to no
  // heading; renderers print them without one.
  const rest = suggestions.filter((suggestion) => (suggestion.axes ?? []).length === 0);
  if (rest.length > 0) groups.push({ axis: null, label: '', items: rest });
  return groups;
}

/**
 * The complementary direction of a suggestion inside its own group, when it has
 * one. Returns null for the group's own axis.
 *
 * @param {object} suggestion - a suggestion.
 * @param {string | null} groupAxis - the group it is listed under.
 * @param {'zh' | 'en'} [language] - tag language.
 * @returns {string | null} the tag, or null.
 */
export function secondaryAxisTag(suggestion, groupAxis, language = 'zh') {
  const tags = language === 'en' ? AXIS_TAG_EN : AXIS_TAG;
  const extra = (suggestion.axes ?? []).find((axis) => axis !== groupAxis);
  return extra === undefined ? null : tags[extra];
}

/**
 * The notice shown when no rule fired: said plainly, never padded with generic
 * advice.
 *
 * @param {object} summary - task summary.
 * @param {number} elapsed - task elapsed ms.
 * @param {object[]} calls - recorded calls.
 * @returns {object} a direction-less notice.
 */
function noEvidence(summary, elapsed, calls) {
  return {
    id: 'insufficient-evidence',
    notice: true,
    title: calls.length < 6 ? '本次是讨论或探索型任务，没有可固化的流程' : '本次没有命中任何优化规则',
    where: null,
    evidence: [
      `任务总时长 ${formatDuration(elapsed)}，模型尝试 ${formatCount(summary.model.attempts)} 次，工具调用 ${formatCount(summary.tools.calls)} 次`,
      '没有发现临时脚本、串行读取、超大结果、失败重试、缓存失效等可改的模式',
    ],
    // 这里只补「为什么」：标题已经说了没有可固化的流程，动作不再重复那句话，
    // 也不介绍功能本身（P0/P1/P2 的含义属于文档）。
    action:
      calls.length < 6
        ? '模型只是在回答问题，没有形成「输入 → 步骤 → 产物」的可复现链路，写成步骤下次也用不上。'
        : '没有出现可改的模式：没有反复修改的文件、没有超出预期的等待，也没有重复的手工流程。',
    saving: null,
    needsVerification: null,
  };
}

/**
 * State what the report cannot know, so a reader never mistakes absence for
 * zero.
 *
 * @param {object} report - the report model.
 * @param {object} summary - task summary.
 * @param {object} thresholds - resolved thresholds.
 * @returns {string[]} caveat lines.
 */
function buildCaveats(report, summary, thresholds) {
  const caveats = [];

  if (report.tokens.missingSettlements > 0) {
    caveats.push(
      `Token 统计不完整：${formatCount(report.tokens.missingSettlements)} 次模型尝试没有上报用量，这些位置按「未知」处理，未按 0 计入。`,
    );
  }
  if (report.tokens.reportedSettlements === 0) {
    caveats.push('本次任务没有任何模型尝试上报 Token 用量，因此总量全部未知。');
  }
  if (!report.tokens.cacheReported && report.tokens.reportedSettlements > 0) {
    caveats.push('适配器未上报缓存读/写计数，无法判断缓存命中情况。');
  }
  if (
    report.tokens.reportedSettlements > 0 &&
    report.tokens.total > report.tokens.input + report.tokens.output
  ) {
    caveats.push(
      `上报的总量 ${formatCount(report.tokens.total)} 大于输入+输出（${formatCount(report.tokens.input + report.tokens.output)}）：差额是提供方计入总量但单列在外的部分（实测为缓存读）。总量按上报值给出，本插件不自行重算。`,
    );
  }
  if (report.duration.overlapSavedMs > 0) {
    caveats.push(
      `工具累计经过时间 ${formatDuration(report.duration.toolSumMs)} 含并行重叠，不能除以任务总时长当作互斥占比；报告中的占比使用去重后的忙碌时长 ${formatDuration(report.duration.toolBusyMs)}。`,
    );
  }
  if (report.duration.userWaitMs > 0) {
    const parts = [];
    if (report.duration.questionWaitMs > 0) {
      parts.push('等待用户回答的整段区间已从「工具忙碌（去重）」中扣除，但仍计入「工具累计经过」');
    }
    if (report.duration.approvalWaitMs > 0) {
      parts.push('审批等待在被阻塞的工具是当时唯一在跑的工具时已扣除，否则可能仍落在工具忙碌区间内');
    }
    caveats.push(`用户等待已从执行时间中单列：${parts.join('；')}。模型、工具忙碌、用户等待、未归属四部分互斥，占比之和为 100%。`);
  }
  if (report.duration.unattributedMs > 0) {
    caveats.push(
      `还有 ${formatDuration(report.duration.unattributedMs)} 未被归入模型或工具忙碌区间，可能是排队、框架开销或事件之间的空隙；本插件没有进一步数据，不硬拆。`,
    );
  }
  if (summary.model.failedAttempts > 0) {
    caveats.push(
      `${formatCount(summary.model.failedAttempts)} 次模型尝试没有产生回复（失败或被取消），其时间已计入模型尝试区间。`,
    );
  }
  if (summary.lastTurnEnd !== null && summary.lastTurnEnd.broken === true) {
    caveats.push(
      `第 ${summary.lastTurnEnd.turn ?? '?'} 轮结束时仍有未闭合的步骤或工具调用（${summary.lastTurnEnd.kind ?? '未知原因'}），这部分时长未计入。`,
    );
  }
  if (summary.replayed > 0) {
    caveats.push(
      `有 ${formatCount(summary.replayed)} 条事件是压缩后的重放（surfaceOp=replace），已确认不在本次统计中重复计入。`,
    );
  }
  if (summary.unanchored > 0) {
    caveats.push(
      `有 ${formatCount(summary.unanchored)} 次模型返回没有对应的在途步骤，无法确定其耗时起点，因此未计入模型次数与时间。`,
    );
  }
  if (summary.retries.count > 0) {
    caveats.push(
      `模型请求重试 ${formatCount(summary.retries.count)} 次、退避合计 ${formatDuration(summary.retries.delayMs)}${summary.retries.lastCode === null ? '' : `，最近一次为 ${summary.retries.lastCode}${summary.retries.lastMessage === null ? '' : `（${String(summary.retries.lastMessage).slice(0, 80)}）`}`}；这是服务端或网络侧的开销，不是流程问题。`,
    );
  }
  const topTool = report.hotspots.slowestTools[0];
  const topToolShare = topTool === undefined ? null : share(topTool.ms, report.duration.elapsedMs);
  if (topTool !== undefined && topToolShare !== null && topToolShare >= thresholds.dominantToolShare) {
    caveats.push(
      `工具「${topTool.name}」累计 call→result ${formatDuration(topTool.ms)}，占任务总时长约 ${formatShare(topToolShare)}，是耗时大头；它本身慢（外部依赖、网络）还是调用次数多，可在过程日志里按步骤查看。`,
    );
  }
  if (topTool !== undefined && topToolShare !== null && topToolShare < thresholds.dominantToolShare) {
    caveats.push(
      `工具「${topTool.name}」累计 call→result ${formatDuration(topTool.ms)}，已超过慢工具阈值，但只占任务总时长约 ${formatShare(topToolShare)}（低于 ${formatShare(thresholds.dominantToolShare)}），说明耗时大头不在工具执行上，因此未把它列为首要优化点。`,
    );
  }
  if (summary.tools.byName[ASK_USER_QUESTION_TOOL] !== undefined) {
    caveats.push(
      `「${ASK_USER_QUESTION_TOOL}」的 call→result 全部是你思考与回答的时间，已作为用户等待单列，因此不参与「慢工具」与「重复调用」排名；它的调用次数与耗时仍保留在上面的逐工具明细里。若要缩短这部分时间，方向是减少提问次数或合并确认步骤，而不是优化这个调用本身。`,
    );
  }
  if (report.subagents === null) {
    caveats.push('本报告的统计范围仅限当前会话；子 Agent 的调用、时间与用量未包含在内（用 /runstat done 可取得含子 Agent 的完整复盘）。');
  } else {
    const sub = report.subagents;
    if (sub.sessions.length > 0) {
      caveats.push(
        `子 Agent 已计入：子会话 ${formatCount(sub.sessions.length)} 个，模型尝试 ${formatCount(sub.totals.modelAttempts)} 次，工具调用 ${formatCount(sub.totals.toolCalls)} 次，Token 合计 ${sub.totals.tokensMissing > 0 ? `${formatCount(sub.totals.tokensTotal)}（${formatCount(sub.totals.tokensMissing)} 次尝试用量未知）` : formatCount(sub.totals.tokensTotal)}；主会话与子会话的开销分开列示，不可直接相加。`,
      );
    }
    if (sub.unresolved > 0) {
      caveats.push(`${formatCount(sub.unresolved)} 个子会话无法读取其日志，其用量未计入。`);
    }
  }
  if (report.assist !== null && report.assist.ok === false) {
    caveats.push(`云端深度分析未执行，以下建议只来自本地规则：${report.assist.error}`);
  }
  if (report.assist !== null && report.assist.ok === true) {
    const count = Array.isArray(report.assist.suggestions) ? report.assist.suggestions.length : 0;
    const dropped = typeof report.assist.dropped === 'number' && report.assist.dropped > 0 ? `，另有 ${formatCount(report.assist.dropped)} 条因缺少证据或格式不符被丢弃` : '';
    caveats.push(
      `云端深度分析（${report.assist.model ?? '当前模型'}）产出 ${formatCount(count)} 条建议${dropped}；它自身的开销已单列：耗时 ${formatDuration(report.assist.ms)}${
        report.assist.usageMissing ? '，用量未知' : `，Token ${formatCount(report.assist.tokensTotal)}`
      }；这部分不计入被分析任务。`,
    );
    if (typeof report.assist.digestChars === 'number' && report.assist.digestChars > 0) {
      const trimmed = Array.isArray(report.assist.trimmed) && report.assist.trimmed.length > 0 ? `，并按上限去掉了：${report.assist.trimmed.join('、')}` : '';
      caveats.push(`发给模型的是本地组装的摘要，共 ${formatCount(report.assist.digestChars)} 字${trimmed}；含每轮用户要求的开头与逐步的调用说明，不含模型思考与回复正文、文件内容与完整工具输出。`);
    }
  }

  return caveats;
}

/**
 * Render the report as plain text for a command result.
 *
 * @param {object} report - the report model.
 * @returns {string} the rendered report.
 */
export function renderReportText(report) {
  if (report.language === 'en') return renderReportTextEn(report);
  const lines = [];
  const note = report.scope.note === null || report.scope.note === undefined ? '' : `（备注：${report.scope.note}）`;

  lines.push(`执行复盘${note}`);
  lines.push('');
  lines.push('## 统计范围');
  lines.push(
    `- 任务开始：${formatClock(report.scope.startTime)}；结束：${formatClock(report.scope.endTime)}（总经过 ${formatDuration(report.duration.elapsedMs)}）`,
  );
  lines.push(`- 覆盖 ${formatCount(report.scope.turns)} 轮、${formatCount(report.scope.steps)} 步、${formatCount(report.scope.prompts)} 次用户输入`);
  lines.push(
    `- 子 Agent：${report.scope.includesSubagents ? '已包含，分开列示' : '未包含（仅当前会话）'}`,
  );

  lines.push('');
  lines.push('## 一共做了多少事');
  lines.push(`- 模型请求尝试：${formatCount(report.volume.modelAttempts)} 次（失败/取消 ${formatCount(report.volume.modelFailedAttempts)} 次，被中断 ${formatCount(report.volume.modelInterrupted)} 次）`);
  lines.push(`- 工具调用：${formatCount(report.volume.toolCalls)} 次（失败 ${formatCount(report.volume.toolFailed)} 次，取消 ${formatCount(report.volume.toolCancelled)} 次）`);
  lines.push(`- 失败重试：${formatCount(report.volume.retries)} 次，退避合计 ${formatDuration(report.volume.retryDelayMs)}`);
  if (report.volume.approvals > 0) lines.push(`- 用户审批：${formatCount(report.volume.approvals)} 次（拒绝 ${formatCount(report.volume.approvalsRejected)} 次）`);
  if (report.volume.questions > 0) lines.push(`- 用户回答：${formatCount(report.volume.questions)} 次`);
  if (report.volume.subagentCalls > 0) lines.push(`- 子 Agent 工具调用：${formatCount(report.volume.subagentCalls)} 次（失败 ${formatCount(report.volume.subagentFailed)} 次）`);
  if (report.volume.byTool.length > 0) {
    lines.push('- 工具按名称汇总：');
    for (const row of report.volume.byTool.slice(0, 12)) {
      const extras = [];
      if (row.failed > 0) extras.push(`失败 ${row.failed}`);
      if (row.cancelled > 0) extras.push(`取消 ${row.cancelled}`);
      lines.push(`  - ${row.name}：${formatCount(row.calls)} 次，累计 ${formatDuration(row.ms)}${extras.length > 0 ? `（${extras.join('，')}）` : ''}`);
    }
    if (report.volume.byTool.length > 12) lines.push(`  - …另有 ${report.volume.byTool.length - 12} 个工具`);
  }

  lines.push('');
  lines.push('## 时间花在哪里');
  lines.push(`- 任务总经过：${formatDuration(report.duration.elapsedMs)}`);
  lines.push(`- 模型调用：${formatDuration(report.duration.modelMs)}（占任务总时长 ${formatShare(report.duration.modelShare)}）`);
  lines.push(`- 工具忙碌（并行去重）：${formatDuration(report.duration.toolBusyMs)}（占任务总时长 ${formatShare(report.duration.toolShare)}）`);
  lines.push(`- 工具累计经过（含并行重叠，不参与占比）：${formatDuration(report.duration.toolSumMs)}`);
  if (report.duration.userWaitMs > 0) {
    lines.push(`- 用户等待（审批 ${formatDuration(report.duration.approvalWaitMs)} + 回答 ${formatDuration(report.duration.questionWaitMs)}）：${formatDuration(report.duration.userWaitMs)}（占 ${formatShare(report.duration.userWaitShare)}）`);
  }
  lines.push(`- 未归属（排队、开销或空隙）：${formatDuration(report.duration.unattributedMs)}（占 ${formatShare(report.duration.unattributedShare)}）`);
  lines.push('  四部分互斥：模型 + 工具忙碌 + 用户等待 + 未归属 = 任务总经过时间。');
  if (report.duration.ttftSamples > 0) {
    lines.push(`- 首 Token 延迟合计：${formatDuration(report.duration.ttftMs)}（${report.duration.ttftSamples} 个样本）；可测生成时间合计 ${formatDuration(report.duration.decodeMs)}`);
  }

  lines.push('');
  lines.push('## Token 用量');
  if (report.tokens.reportedSettlements === 0) {
    lines.push('- 未知：没有任何模型尝试上报用量。');
  } else {
    lines.push(`- 输入：${formatCount(report.tokens.input)}；输出：${formatCount(report.tokens.output)}；总量：${formatCount(report.tokens.total)}`);
    if (report.tokens.total > report.tokens.input + report.tokens.output) {
      lines.push(
        `  （总量按提供方上报值给出，比输入+输出多 ${formatCount(report.tokens.total - report.tokens.input - report.tokens.output)}，差额为缓存等单列部分）`,
      );
    }
    if (report.tokens.cacheReported) {
      lines.push(`- 缓存读：${formatCount(report.tokens.cacheRead)}；缓存写：${formatCount(report.tokens.cacheWrite)}（可能是输入的子项，未计入总量）`);
    } else {
      lines.push('- 缓存计数：未上报');
    }
    lines.push(
      `- 口径：${formatCount(report.tokens.reportedSettlements)} 次尝试上报，${formatCount(report.tokens.missingSettlements)} 次未知${report.tokens.complete ? '' : '（统计不完整）'}`,
    );
    const routes = Object.entries(report.tokens.routes);
    if (routes.length > 0) {
      lines.push(`- 模型：${routes.map(([route, count]) => `${route}×${count}`).join('、')}`);
    }
  }

  if (report.subagents !== null && report.subagents.sessions.length > 0) {
    lines.push('');
    lines.push('## 子 Agent（分开列示）');
    lines.push(`- 子会话 ${formatCount(report.subagents.sessions.length)} 个；模型尝试 ${formatCount(report.subagents.totals.modelAttempts)} 次；工具调用 ${formatCount(report.subagents.totals.toolCalls)} 次`);
    lines.push(`- 子会话模型累计 ${formatDuration(report.subagents.totals.modelMs)}；工具忙碌 ${formatDuration(report.subagents.totals.toolBusyMs)}`);
    lines.push(
      `- 子会话 Token：${formatCount(report.subagents.totals.tokensTotal)}${
        report.subagents.totals.tokensMissing > 0 ? `（${formatCount(report.subagents.totals.tokensMissing)} 次尝试用量未知）` : ''
      }`,
    );
    for (const child of report.subagents.sessions.slice(0, 8)) {
      lines.push(`  - ${child.label}：步骤 ${formatCount(child.steps)}，工具 ${formatCount(child.toolCalls)} 次，模型 ${formatDuration(child.modelMs)}，Token ${child.tokensMissing > 0 ? `${formatCount(child.tokensTotal)}（部分未知）` : formatCount(child.tokensTotal)}`);
    }
    lines.push(`- 父会话观察到的子 Agent 工具调用经过时间：${formatDuration(report.subagents.parentObservedMs)}`);
  }

  lines.push('');
  lines.push('## 后续怎样优化');
  lines.push('按优先级排列：P0 改流程结构，P1 改单个步骤，P2 配置与习惯；组内按预计收益排序。');
  for (const group of groupByPriority(report.suggestions)) {
    lines.push('');
    if (group.priority !== null) lines.push(`### ${group.label}`);
    for (const suggestion of group.items) {
      const tag = suggestion.source === 'model' ? '[云端分析] ' : suggestion.rule === undefined ? '' : `[规则 ${suggestion.rule}] `;
      lines.push(`#### ${tag}${suggestion.title}`);
      if (typeof suggestion.where === 'string' && suggestion.where.length > 0) lines.push(`位置：${suggestion.where}`);
      lines.push('依据：');
      for (const item of suggestion.evidence) lines.push(`- ${item}`);
      lines.push(`改法：${suggestion.action}`);
      const saving = formatSaving(suggestion.saving);
      if (saving !== null) lines.push(`预计可省：${saving}`);
      if (suggestion.needsVerification) lines.push(`仍需验证：${suggestion.needsVerification}`);
      lines.push('');
    }
  }

  if (Array.isArray(report.skillRuns) && report.skillRuns.length > 0) {
    lines.push('## 技能执行小结');
    for (const run of report.skillRuns) {
      lines.push('');
      lines.push(`### ${run.name}（识别依据：${run.source === 'tool' ? 'skill 工具调用' : '文件路径落在技能目录'}）`);
      lines.push(
        `工具调用 ${formatCount(run.calls)} 次，涉及 ${formatCount(run.files)} 个文件，累计 ${formatDuration(run.ms)}${run.failures > 0 ? `，失败/被拒 ${formatCount(run.failures)} 次` : ''}`,
      );
      for (const point of run.points) lines.push(`- ${point.priority === undefined ? '' : `[${point.priority}] `}${point.title} → ${point.action}`);
    }
    lines.push('');
  }

  if (report.sop !== null && report.sop !== undefined) {
    lines.push(typeof report.sopText === 'string' ? report.sopText : sopToMarkdown(report.sop));
    lines.push('');
  }

  if (report.caveats.length > 0) {
    lines.push('## 口径与不确定项');
    for (const caveat of report.caveats) lines.push(`- ${caveat}`);
  }

  return lines.join('\n').trimEnd();
}

/**
 * English rendering of {@link renderReportText}.
 *
 * @param {object} report - the report model.
 * @returns {string} the rendered report.
 */
function renderReportTextEn(report) {
  const lines = [];
  lines.push('Execution retrospective');
  lines.push('');
  lines.push('## Scope');
  lines.push(`- ${formatClock(report.scope.startTime)} -> ${formatClock(report.scope.endTime)} (${formatDuration(report.duration.elapsedMs)} elapsed)`);
  lines.push(`- ${formatCount(report.scope.turns)} turns, ${formatCount(report.scope.steps)} steps, ${formatCount(report.scope.prompts)} user prompts`);
  lines.push(`- Sub-agents: ${report.scope.includesSubagents ? 'included, listed separately' : 'not included (this session only)'}`);
  lines.push('');
  lines.push('## What ran');
  lines.push(`- Model attempts: ${formatCount(report.volume.modelAttempts)} (failed/cancelled ${formatCount(report.volume.modelFailedAttempts)})`);
  lines.push(`- Tool calls: ${formatCount(report.volume.toolCalls)} (failed ${formatCount(report.volume.toolFailed)}, cancelled ${formatCount(report.volume.toolCancelled)})`);
  lines.push(`- Retries: ${formatCount(report.volume.retries)}, backoff ${formatDuration(report.volume.retryDelayMs)}`);
  for (const row of report.volume.byTool.slice(0, 12)) {
    lines.push(`  - ${row.name}: ${formatCount(row.calls)} calls, ${formatDuration(row.ms)}`);
  }
  lines.push('');
  lines.push('## Where the time went');
  lines.push(`- Model: ${formatDuration(report.duration.modelMs)} (${formatShare(report.duration.modelShare)} of elapsed)`);
  lines.push(`- Tools (parallel-deduplicated): ${formatDuration(report.duration.toolBusyMs)} (${formatShare(report.duration.toolShare)})`);
  lines.push(`- Tools summed (overlaps, excluded from shares): ${formatDuration(report.duration.toolSumMs)}`);
  lines.push(`- User wait: ${formatDuration(report.duration.userWaitMs)}`);
  lines.push(`- Unattributed: ${formatDuration(report.duration.unattributedMs)}`);
  lines.push('');
  lines.push('## Tokens');
  if (report.tokens.reportedSettlements === 0) lines.push('- Unknown: no attempt reported usage.');
  else {
    lines.push(`- input ${formatCount(report.tokens.input)}, output ${formatCount(report.tokens.output)}, total ${formatCount(report.tokens.total)}`);
    lines.push(`- reported ${formatCount(report.tokens.reportedSettlements)}, unknown ${formatCount(report.tokens.missingSettlements)}`);
  }
  lines.push('');
  lines.push('## Suggestions');
  lines.push('Ordered by priority (P0 procedure shape, P1 single steps, P2 configuration), then by estimated saving. Suggestion text is Chinese only.');
  for (const group of groupByPriority(report.suggestions)) {
    if (group.priority !== null) lines.push(`### ${group.priority}`);
    for (const suggestion of group.items) {
      lines.push(`#### ${suggestion.source === 'model' ? '[cloud analysis] ' : ''}${suggestion.id}`);
      for (const item of suggestion.evidence) lines.push(`- ${item}`);
      lines.push(`Action: ${suggestion.action}`);
      if (suggestion.needsVerification) lines.push(`Unverified: ${suggestion.needsVerification}`);
    }
  }
  if (report.caveats.length > 0) {
    lines.push('');
    lines.push('## Caveats');
    for (const caveat of report.caveats) lines.push(`- ${caveat}`);
  }
  return lines.join('\n').trimEnd();
}

/**
 * @param {object | null | undefined} saving - `{ ms, tokens, basis }`.
 * @returns {string | null} "约 2m10s、约 48,000 Token（依据：…）", or null.
 */
export function formatSaving(saving) {
  if (saving == null) return null;
  const parts = [];
  if (typeof saving.ms === 'number' && saving.ms > 0) parts.push(`约 ${formatDuration(saving.ms)}`);
  if (typeof saving.tokens === 'number' && saving.tokens > 0) parts.push(`约 ${formatCount(saving.tokens)} Token`);
  if (parts.length === 0) return null;
  return `${parts.join('、')}${typeof saving.basis === 'string' ? `（依据：${saving.basis}）` : ''}`;
}

/**
 * @param {number} value - epoch ms.
 * @returns {string} a local clock label.
 */
export function formatClock(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '未知';
  const date = new Date(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export { formatCount };