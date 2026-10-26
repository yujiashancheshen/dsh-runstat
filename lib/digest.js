/**
 * 本地组装「发给云端做深度分析」的结构化摘要。
 *
 * 设计前提（用户诉求）：**把事实在本地算好再发，不把日志丢上去。**
 * 因此这个模块只读折叠后已经算出来的结构，不碰原始事件流：
 *
 * - 不发：原始日志行、用户消息原文（`turn.prompt`）、任务备注、模型自己的
 *   思考与回复正文（`step.reasoning` / `step.text`）、完整文件内容与完整工具
 *   输出（结果只取 describe.js 已经截过一遍的 `outcome`，再截到 90 字）。
 * - 路径一律压成短名（保留文件名）；错误与结果这类叙述文本里的绝对路径压成
 *   `…/文件名`；只有命令与流程原样保留（`readableWhere` 口径）—— 砍掉命令里的路径
 *   就看不出它在干什么了。
 * - 硬上限 {@link DIGEST_CHAR_LIMIT} 字符；超了按「对分析最没用」的顺序丢掉
 *   整段，并在结果里说明丢了什么，绝不悄悄少发。
 *
 * 摘要的键名用中文：这份 JSON 是要给人看、给模型读的，不是内部数据结构。
 *
 * @module @local/dsh-runstat/digest
 */

import { exactRepeats, failureGroups, hotFiles, readableWhere, repeatedFlows, shortPath } from './advice.js';

/** 单次发送的字符硬上限（约 8k Token 输入）。 */
export const DIGEST_CHAR_LIMIT = 24_000;

/** 工具结果摘要保留的字符数。 */
const OUTCOME_CHARS = 90;
/** 单条调用说明保留的字符数。 */
const DESC_CHARS = 70;
/** 逐条列出的调用数上限。 */
const SLOWEST_CALLS = 8;
/** 工具明细行数上限。 */
const TOOL_ROWS = 12;
/** 逐步时间线保留的步数上限。 */
const TIMELINE_STEPS = 60;

/**
 * 超限时丢段的顺序：越靠前越先丢。
 *
 * 逐步时间线最大且信息可由计数与热点还原，先丢；工具明细与最慢调用彼此重叠，
 * 其次；失败、热点文件、重复流程是建议的直接依据，最后才丢。
 *
 * @type {readonly string[]}
 */
const DROP_ORDER = Object.freeze(['逐步时间线', '工具明细', '最慢调用', '技能运行', '热点文件', '失败', '完全相同调用', '重复流程']);

/**
 * 截断到指定长度，超出时用省略号标记。
 *
 * @param {unknown} value - 任意值。
 * @param {number} max - 最大字符数。
 * @returns {string | null} 截断后的字符串；空值返回 null。
 */
function clip(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/gu, ' ').trim();
  if (text === '') return null;
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * 把**叙述文本里**的绝对路径压成 `…/文件名`，再截断。
 *
 * 只用于平台的错误文本与工具结果摘要（它们自带完整路径，例如
 * `Error: cannot write "/Users/…/report.json": file changed`）。
 * 命令与流程不走这里：那些字符串本身就是「在做什么」，砍掉路径就看不懂了，
 * 而且它们出现在本地报告里时也是原样。
 *
 * @param {unknown} value - 文本。
 * @param {number} max - 最大字符数。
 * @returns {string | null} 压缩后的文本。
 */
function clipText(value, max) {
  if (typeof value !== 'string') return null;
  const squashed = value.replace(/\/(?:Users|home|private|var|tmp|opt)\/[^\s"',;:）)]+/gu, (match) => {
    const segments = match.split('/').filter((segment) => segment !== '');
    return segments.length === 0 ? match : `…/${segments[segments.length - 1]}`;
  });
  return clip(squashed, max);
}

/**
 * 毫秒转秒，保留一位小数。
 *
 * @param {unknown} ms - 毫秒。
 * @returns {number} 秒。
 */
function seconds(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? Math.round(ms / 100) / 10 : 0;
}

/**
 * 位置：像路径就压成短名，命令与流程原样保留。
 *
 * @param {unknown} value - 候选位置。
 * @param {string} fallback - 取不到时的兜底文本。
 * @returns {string | null} 位置文本。
 */
function where(value, fallback = '') {
  if (typeof value !== 'string' || value.trim() === '') return fallback === '' ? null : fallback;
  const readable = readableWhere(value);
  return clip(readable ?? value, DESC_CHARS);
}

/**
 * 组装摘要的事实主体（未裁剪）。
 *
 * @param {object} input - 输入。
 * @param {object} input.report - 规则报告（已算好的统计与口径）。
 * @param {object[]} input.calls - 折叠后的逐次调用。
 * @param {object[]} input.steps - 折叠后的逐步记录（带轮号）。
 * @param {object | null} input.todos - 最近一次待办写入。
 * @param {string | null} input.skillName - 识别到的技能名。
 * @returns {Record<string, unknown>} 分段事实。
 */
export function buildFacts({ report, calls = [], steps = [], todos = null, skillName = null }) {
  const duration = report?.duration ?? {};
  const volume = report?.volume ?? {};
  const tokens = report?.tokens ?? {};
  const scope = report?.scope ?? {};

  const facts = {};

  // ── 永不丢弃的骨架：数字与口径 ──────────────────────────────────────
  facts['任务'] = {
    识别到的技能: skillName,
    总时长秒: seconds(duration.elapsedMs),
    轮数: scope.turns ?? 0,
    步数: scope.steps ?? 0,
    模型尝试: volume.modelAttempts ?? 0,
    模型失败尝试: volume.modelFailedAttempts ?? 0,
    工具调用: volume.toolCalls ?? 0,
    工具失败: volume.toolFailed ?? 0,
    工具取消: volume.toolCancelled ?? 0,
    重试: volume.retries ?? 0,
    退避合计秒: seconds(volume.retryDelayMs),
    审批等待秒: seconds(duration.approvalWaitMs),
    用户等待秒: seconds(duration.userWaitMs),
  };

  facts['耗时构成'] = {
    模型秒: seconds(duration.modelMs),
    工具忙碌秒_并行去重: seconds(duration.toolBusyMs),
    工具累计秒_含重叠: seconds(duration.toolSumMs),
    并行节省秒: seconds(duration.overlapSavedMs),
    首包毫秒中位: duration.ttftMs ?? null,
    首包样本数: duration.ttftSamples ?? 0,
    解码秒: seconds(duration.decodeMs),
    解码Token: duration.decodeTokens ?? 0,
    未归属秒: seconds(duration.unattributedMs),
  };

  facts['Token'] = {
    输入: tokens.input ?? 0,
    输出: tokens.output ?? 0,
    缓存读: tokens.cacheRead ?? 0,
    缓存写: tokens.cacheWrite ?? 0,
    上报总量: tokens.total ?? 0,
    用量未知的尝试: tokens.missingSettlements ?? 0,
    缓存用量有上报: tokens.cacheReported === true,
    模型路由: Object.keys(tokens.routes ?? {}),
  };

  facts['分析口径'] = (Array.isArray(report?.caveats) ? report.caveats : []).map((line) => clip(line, 200)).filter((line) => line !== null);

  // 只放**规则**条目：云端条目是上一轮分析的产物，混进来既错标了来源，也会让
  // 模型把自己上一轮的结论当成既定事实。规则条目则必须一条不落地带上去 ——
  // 它们既是本地算出的硬事实，也是「哪些不必重复」的依据。
  facts['规则已给出的建议'] = (Array.isArray(report?.suggestions) ? report.suggestions : [])
    .filter((item) => item?.source !== 'model')
    .map((item) => ({
    优先级: item.priority ?? null,
    标题: clip(item.title, 80),
    位置: item.where ?? null,
    改法: clip(item.action, 160),
  }));

  // ── 可丢弃的细节段落 ───────────────────────────────────────────────
  facts['工具明细'] = (Array.isArray(report?.volume?.byTool) ? report.volume.byTool : [])
    .slice(0, TOOL_ROWS)
    .map((row) => ({ 工具: row.name, 调用: row.calls, 失败: row.failed ?? 0, 秒: seconds(row.ms) }));

  const slowest = [...calls]
    .filter((call) => typeof call?.ms === 'number' && call.ms > 0)
    .sort((left, right) => right.ms - left.ms)
    .slice(0, SLOWEST_CALLS);
  facts['最慢调用'] = slowest.map((call) => ({
    工具: call.tool,
    说明: where(call.hint ?? call.desc),
    秒: seconds(call.ms),
    结果: clipText(call.outcome, OUTCOME_CHARS),
  }));

  facts['失败'] = failureGroups(calls)
    .slice(0, 8)
    .map((group) => ({ 工具: group.tool, 原因: clipText(group.reason, 120), 次数: group.count ?? 0, 位置: where(group.where) }));

  facts['热点文件'] = hotFiles(calls)
    .slice(0, 8)
    .map((file) => ({ 文件: shortPath(file.path), 修改: file.edits ?? 0, 读取: file.reads ?? 0, 字符: file.chars ?? 0 }));

  facts['重复流程'] = repeatedFlows(calls)
    .slice(0, 6)
    .map((flow) => ({ 流程: clip(Array.isArray(flow.tools) ? flow.tools.join(' → ') : null, 120), 次数: flow.count, 秒: seconds(flow.ms) }));

  facts['完全相同调用'] = exactRepeats(calls)
    .slice(0, 6)
    .map((group) => ({ 工具: group.tool, 参数: where(group.hint), 次数: group.count }));

  facts['技能运行'] = (Array.isArray(report?.skillRuns) ? report.skillRuns : []).slice(0, 4).map((run) => ({
    技能: run.name,
    调用: run.calls,
    文件: run.files,
    秒: seconds(run.ms),
    失败: run.failures ?? 0,
    要点: (Array.isArray(run.points) ? run.points : []).slice(0, 4).map((point) => `${point.priority ?? ''} ${clip(point.title, 60)}`.trim()),
  }));

  facts['逐步时间线'] = steps.slice(0, TIMELINE_STEPS).map((step) => ({
    轮: step.turn,
    步: step.step,
    首包毫秒: step.ttftMs ?? null,
    模型秒: seconds(step.modelMs),
    工具秒: seconds(step.toolMs),
    等待秒: seconds(step.waitMs),
    尝试: step.attempts ?? 1,
    失败: step.failed ?? 0,
    工具: (Array.isArray(step.calls) ? step.calls : []).map((call) => call.tool).slice(0, 8),
  }));

  facts['待办'] = (Array.isArray(todos?.todos) ? todos.todos : []).slice(0, 20).map((item) => ({
    内容: clip(item.content, 120),
    状态: item.status ?? null,
  }));

  // 空段落不必发上去占字符。
  for (const [key, value] of Object.entries(facts)) {
    if (Array.isArray(value) && value.length === 0) delete facts[key];
  }
  return facts;
}

/**
 * 组装摘要并在超限时丢段，返回最终事实、正文与丢弃清单。
 *
 * @param {object} input - 同 {@link buildFacts}，另加 `limit`。
 * @param {number} [input.limit] - 字符上限。
 * @returns {{ facts: object, text: string, chars: number, trimmed: string[] }} 摘要。
 */
export function buildDigest({ limit = DIGEST_CHAR_LIMIT, ...input }) {
  const facts = buildFacts(input);
  const trimmed = [];
  let text = JSON.stringify(facts, null, 2);

  for (const key of DROP_ORDER) {
    if (text.length <= limit) break;
    if (!(key in facts)) continue;
    delete facts[key];
    trimmed.push(key);
    text = JSON.stringify(facts, null, 2);
  }

  if (text.length > limit) {
    // 骨架本身超限：只可能发生在极端长的事件上，硬截断并如实记录。
    text = `${text.slice(0, limit - 20)}\n…（已按上限截断）`;
    trimmed.push('骨架硬截断');
  }

  return { facts, text, chars: text.length, trimmed };
}

/**
 * 摘要的分段字数，用于 `/runstat digest` 的预览回执。
 *
 * @param {object} digest - {@link buildDigest} 的结果。
 * @returns {{ key: string, chars: number }[]} 每段单独序列化后的字数。
 */
export function digestSections(digest) {
  return Object.entries(digest.facts).map(([key, value]) => ({
    key,
    chars: JSON.stringify({ [key]: value }).length,
  }));
}