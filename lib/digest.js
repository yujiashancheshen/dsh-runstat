/**
 * 本地组装「发给大模型做优化分析」的摘要。
 *
 * 分工：**本地负责把执行过程整理成可读的日志并做简单预判，判断交给大模型。**
 * 大模型要回答的是「哪些步骤能用脚本代替、能合并、是重复的、是多余的检查」，
 * 这类判断离不开「每一步具体做了什么」，所以摘要的主体是逐步日志：
 * 每步的模型耗时、输出量，以及这一步发出的每个调用（规则生成的一句话说明、
 * 结果摘要、耗时、结果体积）。
 *
 * - 不发：模型的思考与回复正文、完整文件内容与完整工具输出（结果只取
 *   describe.js 已经截过的 `outcome`，再截一次）。
 * - 发：每轮用户要求的开头（`turn.prompt`，已截到 80 字）——不知道任务要什么，
 *   就判断不了哪步多余；命令与调用说明原样保留，叙述文本里的绝对路径压成
 *   `…/文件名`。
 * - 硬上限 {@link DIGEST_CHAR_LIMIT} 字符；超了先缩短每条调用说明，再省略中段
 *   步骤（并写明省略了多少、合计多少时间），绝不悄悄少发。
 *
 * 摘要的键名用中文：这份 JSON 是要给人看、给模型读的，不是内部数据结构。
 *
 * @module @local/dsh-runstat/digest
 */

import { exactRepeats, failureGroups, readableWhere, shortPath } from './advice.js';

/** 单次发送的字符硬上限（约 12k Token 输入）。 */
export const DIGEST_CHAR_LIMIT = 40_000;

/** 工具结果摘要保留的字符数。 */
const OUTCOME_CHARS = 60;
/** 单条调用说明保留的字符数。 */
const DESC_CHARS = 80;
/** 超限时第一轮压缩后的调用说明长度。 */
const DESC_CHARS_TIGHT = 40;
/** 结果体积达到这个字符数才在日志里标出来。 */
const BIG_RESULT_CHARS = 5_000;

/** 本地线索的阈值：只做「值得让模型看一眼」的粗筛，不下结论。 */
export const SIGNAL_LIMITS = {
  /** 无调用、输出却这么多的步骤，多半撞上了输出上限。 */
  truncatedOutput: 8_000,
  /** 同一文件被整文件写入的次数。 */
  rewrites: 2,
  /** 同一文件被小改的步骤数。 */
  editSteps: 3,
  /** 同一类对象（同目录同扩展名）被逐个处理的文件数与步骤数。 */
  sameKindFiles: 4,
  sameKindSteps: 3,
  /** 轮询次数。 */
  polls: 3,
  /** 单步模型时间超过它，多半包含离开或挂起。 */
  suspiciousStepMs: 10 * 60_000,
};

const SKILL_DIR = /(?:^|[\\/])(?:AgentSkills|skills|\.claude[\\/]skills|\.dsh[\\/]skills)(?:[\\/]|$)/iu;
const CODE_FILE = /\.(?:py|js|mjs|cjs|ts|sh)$/u;
const READ_TOOLS = new Set(['read', 'read_file']);
const WRITE_TOOLS = new Set(['write', 'write_file']);
const EDIT_TOOLS = new Set(['edit', 'apply_patch', 'notebook_edit']);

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
 * @param {number} chars - 字符数。
 * @returns {string} "860" / "12.3k"。
 */
function kchars(chars) {
  return chars < 1000 ? String(chars) : `${(chars / 1000).toFixed(1)}k`;
}

/**
 * @param {object} step - 带轮号的步骤。
 * @returns {string} "第 2 轮第 7 步"。
 */
function stepName(step) {
  return `第 ${step.turn} 轮第 ${step.step} 步`;
}

/**
 * @param {string | null | undefined} path - 路径。
 * @returns {string} 所在目录 + 扩展名，用来判断「同一类对象」。
 */
function kindOf(path) {
  if (typeof path !== 'string') return '';
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const dir = slash < 0 ? '' : path.slice(0, slash);
  const ext = /\.[A-Za-z0-9]+$/u.exec(path)?.[0] ?? '';
  return ext === '' ? '' : `${dir}|${ext}`;
}

/* ------------------------------------------------------------------ */
/* 逐步日志                                                             */
/* ------------------------------------------------------------------ */

/**
 * 一个调用的一行说明：「运行脚本 node x.js → 退出码 0「…」 1.2s 结果 12.3k 字符」。
 *
 * @param {object} call - 日志里的调用（与 task.calls 按 callId 合并过）。
 * @param {number} descMax - 说明的长度上限。
 * @returns {string} 一行。
 */
function callLine(call, descMax) {
  const desc = clipText(call.desc ?? call.tool, descMax) ?? call.tool;
  const parts = [desc];
  // 复合命令的说明只写了第一条（「运行脚本 node x.js 等 8 条」），补上命令原文的开头。
  const hint = clipText(call.hint, descMax + 40);
  if (/等 \d+ 条/u.test(call.desc ?? '') && hint !== null) parts.push(`（${hint}）`);
  const outcome = clipText(call.outcome, OUTCOME_CHARS);
  if (outcome !== null) parts.push(`→ ${outcome}`);
  if (call.status === 'error') parts.push('【失败】');
  if (call.status === 'cancelled') parts.push('【取消】');
  if (typeof call.ms === 'number') parts.push(`${seconds(call.ms)}s`);
  if ((call.resultChars ?? 0) >= BIG_RESULT_CHARS) parts.push(`结果 ${kchars(call.resultChars)} 字符`);
  return parts.join(' ');
}

/**
 * 一步的一行：「第 1 轮第 5 步｜模型 3s 输出 332（思考 631 字）有回复｜调用：a；b」。
 *
 * @param {object} step - 带轮号的步骤。
 * @param {Map<string, object>} byId - task.calls 按 callId 索引。
 * @param {number} descMax - 调用说明长度上限。
 * @returns {string} 一行。
 */
function stepLine(step, byId, descMax) {
  const head = [`模型 ${seconds(step.modelMs)}s`];
  if (step.usage != null) {
    const prompt = (step.usage.input ?? 0) + (step.usage.cacheRead ?? 0);
    head.push(`输入 ${kchars(prompt)} 输出 ${step.usage.output ?? 0}`);
  }
  if ((step.reasoning?.chars ?? 0) > 0) head.push(`思考 ${kchars(step.reasoning.chars)} 字`);
  if (step.text != null) head.push('有回复');
  if ((step.waitMs ?? 0) > 0) head.push(`等你 ${seconds(step.waitMs)}s`);
  const calls = (Array.isArray(step.calls) ? step.calls : []).map((call) => callLine({ ...byId.get(call.callId), ...call }, descMax));
  return `${stepName(step)}｜${head.join(' ')}｜${calls.length === 0 ? '无调用' : calls.join('；')}`;
}

/**
 * 被省略的一段步骤的概要，保证省略也说得清省了什么。
 *
 * @param {object[]} steps - 被省略的步骤。
 * @returns {string} 一行。
 */
function omittedLine(steps) {
  const verbs = new Map();
  for (const step of steps) {
    for (const call of step.calls ?? []) {
      const verb = String(call.desc ?? call.tool ?? '').split(/\s+/u)[0] || call.tool;
      verbs.set(verb, (verbs.get(verb) ?? 0) + 1);
    }
  }
  const top = [...verbs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([verb, n]) => `${verb}×${n}`).join('、');
  const ms = steps.reduce((total, step) => total + (step.modelMs ?? 0), 0);
  return `……（中间 ${steps.length} 步因篇幅省略：模型合计 ${seconds(ms)}s，调用 ${top || '无'}）`;
}

/**
 * 逐步日志：按轮分组，每轮先写用户要求的开头，再逐步列出。
 *
 * 超出预算时先把调用说明缩短，仍超出就保留首尾、省略中段。
 *
 * @param {object[]} steps - 带轮号的步骤。
 * @param {object[]} turns - `{ turn, prompt }`。
 * @param {object[]} calls - task.calls。
 * @param {number} budget - 字符预算。
 * @returns {{ lines: string[], tight: boolean, omitted: number }} 日志行，以及是否缩短了说明、省略了几步。
 */
export function buildStepLog(steps, turns, calls, budget) {
  const byId = new Map(calls.map((call) => [call.callId, call]));
  const promptOf = new Map(turns.map((turn) => [turn.turn, turn.prompt]));
  const render = (list, descMax) => {
    const lines = [];
    let turn = null;
    for (const item of list) {
      if (item.omitted !== undefined) {
        lines.push(omittedLine(item.omitted));
        continue;
      }
      if (item.turn !== turn) {
        turn = item.turn;
        const prompt = clipText(promptOf.get(turn), 100);
        lines.push(`== 第 ${turn} 轮${prompt === null ? '' : ` 用户要求：「${prompt}」`}`);
      }
      lines.push(stepLine(item, byId, descMax));
    }
    return lines;
  };
  const size = (lines) => lines.reduce((total, line) => total + line.length + 1, 0);

  let lines = render(steps, DESC_CHARS);
  if (size(lines) <= budget) return { lines, tight: false, omitted: 0 };
  lines = render(steps, DESC_CHARS_TIGHT);
  if (size(lines) <= budget) return { lines, tight: true, omitted: 0 };

  // 保留首尾：开头是固定的准备动作，结尾是收尾与交付，两头最能看出流程形状。
  let keep = steps.length;
  let omitted = 0;
  while (keep > 4) {
    keep = Math.floor(keep * 0.8);
    const head = Math.ceil(keep / 2);
    const tail = keep - head;
    omitted = steps.length - keep;
    const list = [...steps.slice(0, head), { omitted: steps.slice(head, steps.length - tail) }, ...steps.slice(steps.length - tail)];
    lines = render(list, DESC_CHARS_TIGHT);
    if (size(lines) <= budget) break;
  }
  return { lines, tight: true, omitted };
}

/* ------------------------------------------------------------------ */
/* 本地线索：简单规则的粗筛                                             */
/* ------------------------------------------------------------------ */

/**
 * 本地能直接看出的可疑模式。只给事实和位置，不下结论 —— 是否该改由模型判断。
 *
 * @param {object[]} steps - 带轮号的步骤。
 * @param {object[]} calls - task.calls。
 * @returns {string[]} 线索。
 */
export function localSignals(steps, calls) {
  const out = [];

  // 无调用、输出却很大：多半撞上了单次输出上限，这一步的产出可能被截断作废。
  for (const step of steps) {
    const output = step.usage?.output ?? 0;
    if ((step.calls ?? []).length === 0 && output >= SIGNAL_LIMITS.truncatedOutput) {
      out.push(`${stepName(step)}：输出 ${output} Token、模型 ${seconds(step.modelMs)}s，却没有产生任何工具调用，可能撞上单次输出上限被截断`);
    }
  }

  // 同一文件整文件写入多次：每次都让模型重新逐字输出整份文件。
  const writes = new Map();
  for (const call of calls) {
    if (!WRITE_TOOLS.has(call.tool) || typeof call.path !== 'string') continue;
    writes.set(call.path, [...(writes.get(call.path) ?? []), call]);
  }
  for (const [path, group] of writes) {
    if (group.length < SIGNAL_LIMITS.rewrites) continue;
    out.push(`${shortPath(path)} 被整文件写入 ${group.length} 次（${group.map((call) => `第 ${call.turn} 轮第 ${call.step} 步`).join('、')}）`);
  }

  // 同一文件在多个步骤里各改一点：本可一次改完。
  const edits = new Map();
  for (const call of calls) {
    if (!EDIT_TOOLS.has(call.tool) || typeof call.path !== 'string') continue;
    const row = edits.get(call.path) ?? new Set();
    row.add(`${call.turn}:${call.step}`);
    edits.set(call.path, row);
  }
  for (const [path, stepsSeen] of edits) {
    if (stepsSeen.size < SIGNAL_LIMITS.editSteps) continue;
    out.push(`${shortPath(path)} 分 ${stepsSeen.size} 个步骤逐处修改，每处都是一次模型往返`);
  }

  // 同一类对象（同目录同扩展名）被逐个读取，分散在多个步骤里：典型的单条可改批量。
  const kinds = new Map();
  for (const call of calls) {
    if (!READ_TOOLS.has(call.tool)) continue;
    const kind = kindOf(call.path);
    if (kind === '') continue;
    const row = kinds.get(kind) ?? { files: new Set(), steps: new Set(), chars: 0 };
    row.files.add(call.path);
    row.steps.add(`${call.turn}:${call.step}`);
    row.chars += call.resultChars ?? 0;
    kinds.set(kind, row);
  }
  for (const [kind, row] of kinds) {
    if (row.files.size < SIGNAL_LIMITS.sameKindFiles || row.steps.size < SIGNAL_LIMITS.sameKindSteps) continue;
    const [dir, ext] = kind.split('|');
    out.push(`${shortPath(dir) || '同一目录'} 下的 ${row.files.size} 个 ${ext} 文件被逐个读取，分散在 ${row.steps.size} 步，共 ${kchars(row.chars)} 字符进入上下文`);
  }

  // 运行中去读技能自己的源码：通常说明 SKILL.md 缺少用法或契约说明。
  const skillCode = calls.filter((call) => READ_TOOLS.has(call.tool) && SKILL_DIR.test(call.path ?? '') && CODE_FILE.test(call.path ?? ''));
  if (skillCode.length > 0) {
    const files = [...new Set(skillCode.map((call) => shortPath(call.path)))];
    out.push(`执行中读取了技能目录下的源码 ${skillCode.length} 次（${files.slice(0, 4).join('、')}${files.length > 4 ? '…' : ''}）`);
  }

  // 轮询：sleep 或反复查看后台输出。
  const polls = calls.filter((call) => call.cls === 'wait' || call.tool === 'job_output');
  if (polls.length >= SIGNAL_LIMITS.polls) out.push(`轮询等待 ${polls.length} 次（sleep / 查看后台输出）`);

  // 完全相同的调用重复执行。
  for (const group of exactRepeats(calls).slice(0, 3)) {
    out.push(`完全相同的调用执行了 ${group.count} 次：${clipText(readableWhere(group.hint) ?? group.hint ?? group.tool, DESC_CHARS)}`);
  }

  // 失败。
  for (const group of failureGroups(calls).slice(0, 4)) {
    out.push(`失败 ${group.count} 次：${group.tool}，${clipText(group.reason, 100)}`);
  }

  // 时间异常的步骤：提醒模型别把它算进可省时间。
  for (const step of steps) {
    if ((step.modelMs ?? 0) >= SIGNAL_LIMITS.suspiciousStepMs) {
      out.push(`${stepName(step)} 模型耗时 ${seconds(step.modelMs)}s，明显异常，多半包含离开或挂起时间，估算时请忽略`);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 组装                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 组装摘要的事实主体（逐步日志单独按预算生成）。
 *
 * @param {object} input - 输入。
 * @param {object} input.report - 规则报告（已算好的统计）。
 * @param {object[]} input.calls - 折叠后的逐次调用。
 * @param {object[]} input.steps - 折叠后的逐步记录（带轮号）。
 * @param {object[]} [input.turns] - `{ turn, prompt }`。
 * @param {object | null} input.todos - 最近一次待办写入。
 * @param {'skill' | 'chat'} [input.runKind] - 任务分类。
 * @param {string[]} [input.skillNames] - 识别到的技能名列表。
 * @returns {Record<string, unknown>} 分段事实（不含逐步日志）。
 */
export function buildFacts({ report, calls = [], steps = [], todos = null, runKind = 'chat', skillNames = [] }) {
  const duration = report?.duration ?? {};
  const volume = report?.volume ?? {};
  const tokens = report?.tokens ?? {};
  const scope = report?.scope ?? {};

  const facts = {};
  facts['任务'] = {
    任务类型: runKind === 'skill' ? '技能执行' : '普通会话/一次性任务',
    识别到的技能: skillNames.length > 0 ? skillNames.join('、') : null,
    总时长秒: seconds(duration.elapsedMs),
    模型秒: seconds(duration.modelMs),
    工具秒: seconds(duration.toolBusyMs),
    等你操作秒: seconds(duration.userWaitMs),
    轮数: scope.turns ?? 0,
    步数: scope.steps ?? 0,
    工具调用: volume.toolCalls ?? 0,
    工具失败: volume.toolFailed ?? 0,
    审批: volume.approvals ?? 0,
    输入Token: (tokens.input ?? 0) + (tokens.cacheRead ?? 0),
    其中缓存命中: tokens.cacheRead ?? 0,
    输出Token: tokens.output ?? 0,
  };

  facts['本地线索'] = localSignals(steps, calls);

  // 只放**规则**条目，作为线索：模型可以采纳、修正或否定。
  facts['本地规则的初步判断'] = (Array.isArray(report?.localCandidates) ? report.localCandidates : [])
    .filter((item) => item?.source !== 'model' && item?.priority !== undefined)
    .map((item) => `${item.priority} ${clip(item.title, 80)}${item.where ? `（${clip(readableWhere(item.where) ?? item.where, 60)}）` : ''}`);

  facts['待办'] = (Array.isArray(todos?.todos) ? todos.todos : []).slice(0, 20).map((item) => `${item.status ?? ''} ${clip(item.content, 100) ?? ''}`.trim());

  for (const [key, value] of Object.entries(facts)) {
    if (Array.isArray(value) && value.length === 0) delete facts[key];
  }
  return facts;
}

/**
 * 组装摘要：事实主体 + 按剩余预算生成的逐步日志。
 *
 * @param {object} input - 同 {@link buildFacts}，另加 `limit`、`turns`。
 * @param {number} [input.limit] - 字符上限。
 * @returns {{ facts: object, text: string, chars: number, trimmed: string[] }} 摘要。
 */
export function buildDigest({ limit = DIGEST_CHAR_LIMIT, turns = [], ...input }) {
  const facts = buildFacts(input);
  const trimmed = [];
  const head = JSON.stringify(facts, null, 1);
  const steps = Array.isArray(input.steps) ? input.steps : [];
  const calls = Array.isArray(input.calls) ? input.calls : [];
  const budget = Math.max(2_000, limit - head.length - 200);
  const { lines: log, tight, omitted } = buildStepLog(steps, Array.isArray(turns) ? turns : [], calls, budget);
  if (tight) trimmed.push('调用说明缩短');
  if (omitted > 0) trimmed.push(`逐步日志中段 ${omitted} 步`);
  facts['逐步日志'] = log;

  let text = `${head}\n\n逐步日志（每行一步：模型耗时与用量｜本步发出的调用）：\n${log.join('\n')}`;
  if (text.length > limit) {
    text = `${text.slice(0, limit - 20)}\n…（已按上限截断）`;
    trimmed.push('硬截断');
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
    chars: Array.isArray(value) ? value.join('\n').length : JSON.stringify(value).length,
  }));
}
