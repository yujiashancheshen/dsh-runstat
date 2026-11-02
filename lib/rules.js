/**
 * The optimisation rule set: twelve practices distilled from published agent
 * engineering guidance (Anthropic's agent / skill / tool / context-engineering
 * posts, Manus' context-engineering notes, LangChain's write/select/compress/
 * isolate framing, plan-caching research), each turned into a check against
 * what this task actually did.
 *
 * The premise all of them share: an agent's time and tokens are roughly
 * "model round trips × context per round trip". Every rule either removes round
 * trips or shrinks what each one carries, and every rule only fires when the
 * log shows the pattern — with the concrete steps it saw, where to change it,
 * and a rough saving computed from this task's own numbers.
 *
 * Priorities:
 *   P0 — change the shape of the procedure (largest wins);
 *   P1 — change individual steps;
 *   P2 — configuration and habits.
 *
 * Pure module: input is what the fold recorded, so it runs offline.
 *
 * @module @local/dsh-runstat/rules
 */

import { CMD_CLASS, formatChars } from './describe.js';

/** Direction tags kept for compatibility with the older two-axis grouping. */
const TIME = 'time';
const TOKENS = 'tokens';

/** Thresholds. Internal on purpose: they decide when a pattern is loud enough. */
export const RULE_LIMITS = {
  /** Ad-hoc scripts in one task before "save it as a file" is fair. */
  scripts: 2,
  /** One model response writing this many output tokens into a file is "generated". */
  generatedOutputTokens: 2000,
  /** Lines of a written file before "generate it from a template" applies. */
  generatedLines: 80,
  /** Consecutive single read-only steps that could have been one batch. */
  serialRun: 3,
  /** A single tool result this large should not enter the context. */
  bigResultChars: 20_000,
  /** One file read this many times. */
  rereads: 3,
  /** Total characters read from one file. */
  heavyFileChars: 12_000,
  /** Command output (tests/builds) worth truncating at the source. */
  noisyOutputChars: 8_000,
  /** Characters of skill instructions/references loaded before it counts as heavy. */
  skillDocChars: 15_000,
  /** A step whose cached share falls under this after being above `cacheWarm`. */
  cacheCold: 0.5,
  cacheWarm: 0.8,
  /** Ignore cache drops on prompts smaller than this. */
  cacheMinPrompt: 10_000,
  /** Prompt-cache lifetime commonly used by providers. */
  cacheTtlMs: 5 * 60_000,
  /** Reasoning length that looks heavy for a mechanical step. */
  heavyReasoningChars: 1500,
  mechanicalSteps: 3,
  /** Exploration volume (read/search output) that would be better isolated. */
  explorationChars: 150_000,
  /** A prompt this large per step is long-context territory. */
  longPromptTokens: 100_000,
  /** Rough characters per token, only for presenting a size as tokens. */
  charsPerToken: 3.5,
};

const READ_ONLY_TOOLS = new Set(['read', 'read_file', 'grep', 'glob', 'search', 'web_fetch', 'web_search', 'list_agents', 'get_goal', 'job_output']);
const READ_ONLY_CLASSES = new Set([CMD_CLASS.VIEW, CMD_CLASS.SEARCH]);
const MECHANICAL_CLASSES = new Set([CMD_CLASS.VIEW, CMD_CLASS.SEARCH, CMD_CLASS.FILE, CMD_CLASS.WAIT, CMD_CLASS.GIT]);
const NOISY_CLASSES = new Set([CMD_CLASS.TEST, CMD_CLASS.BUILD, CMD_CLASS.INSTALL, CMD_CLASS.RUN]);
const SKILL_DIR = /(?:^|[\\/])(?:AgentSkills|skills|\.claude[\\/]skills|\.dsh[\\/]skills)(?:[\\/]|$)/i;

/**「这条建议让读者做什么」的去向，全部由模型判断产出（本地规则只做线索，不带去向）。 */
export const DESTINATION = {
  /** 落到已有技能的 SKILL.md / scripts/ 上（仅技能任务）。 */
  PERSIST: 'persist-to-skill',
  /** 把某个反复出现的子流程做成一个新技能。 */
  NEW_SKILL: 'new-skill',
  /** 写进配置（AGENTS.md / 插件配置 / 代理 / 目录约定等）。 */
  CONFIG: 'config',
  /** 给一段以后可直接复用的提示词。 */
  PROMPT: 'reusable-prompt',
};

/** 面板按去向分组时用的中文标签。 */
export const DESTINATION_LABEL = {
  [DESTINATION.PERSIST]: '固化到技能',
  [DESTINATION.NEW_SKILL]: '固化成新技能',
  [DESTINATION.CONFIG]: '配置建议',
  [DESTINATION.PROMPT]: '可复用提示词',
};

/**
 * 本地规则不再自带「去向」：它们只是体检线索（“这里有个可疑模式”），
 * 「要不要固化 / 写成配置 / 做成提示词 / 做成新技能」一律交给模型判断。
 * 因此监控条目本身不带 `destination`，去向标签只出现在模型产出的建议上。
 */

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/**
 * @param {number[]} values - numbers.
 * @returns {number} the median (0 for empty).
 */
function median(values) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * @param {number[]} values - numbers.
 * @returns {number} the mean (0 for empty).
 */
function mean(values) {
  const list = values.filter((value) => Number.isFinite(value));
  return list.length === 0 ? 0 : list.reduce((total, value) => total + value, 0) / list.length;
}

/**
 * @param {string | null | undefined} path - a path.
 * @returns {string} its last segment.
 */
function base(path) {
  if (typeof path !== 'string' || path.length === 0) return '';
  const parts = path.split(/[\\/]/u);
  return parts[parts.length - 1] ?? path;
}

/**
 * Prompt size of one step: uncached input plus cache reads. Providers report the
 * cached part separately, so the two together are what the model actually read.
 *
 * @param {object} step - a log step.
 * @returns {number | null} tokens, or null when the step reported no usage.
 */
function promptOf(step) {
  if (step.usage == null) return null;
  return (step.usage.input ?? 0) + (step.usage.cacheRead ?? 0);
}

/**
 * @param {object} step - a log step with `turn`.
 * @returns {string} "第 3 轮第 7 步".
 */
function stepLabel(step) {
  return `第 ${step.turn} 轮第 ${step.step} 步`;
}

/**
 * Describe a set of steps compactly: "第 2 轮第 3、5、9 步" or "第 2 轮第 3–8 步".
 *
 * @param {object[]} steps - log steps with `turn`.
 * @param {number} [max] - most steps to name.
 * @returns {string} the label.
 */
function stepsLabel(steps, max = 4) {
  const byTurn = new Map();
  for (const step of steps) {
    const list = byTurn.get(step.turn) ?? [];
    list.push(step.step);
    byTurn.set(step.turn, list);
  }
  const parts = [];
  for (const [turn, numbers] of byTurn) {
    const sorted = [...new Set(numbers)].sort((a, b) => a - b);
    const contiguous = sorted.length > 2 && sorted[sorted.length - 1] - sorted[0] === sorted.length - 1;
    const shown = contiguous
      ? `${sorted[0]}–${sorted[sorted.length - 1]}`
      : sorted.slice(0, max).join('、');
    parts.push(`第 ${turn} 轮第 ${shown} 步${!contiguous && sorted.length > max ? `等 ${sorted.length} 步` : ''}`);
  }
  return parts.slice(0, 2).join('；') + (parts.length > 2 ? ` 等 ${parts.length} 轮` : '');
}

/**
 * The baseline numbers every saving is computed from.
 *
 * @param {object[]} steps - flattened log steps.
 * @returns {object} `{ stepMs, stepPrompt, stepUncached }`.
 */
function baselineOf(steps) {
  const timed = steps.filter((step) => step.attempts > 0);
  const prompts = steps.map(promptOf).filter((value) => value !== null);
  const reported = steps.filter((step) => step.usage != null);
  const cached = reported.reduce((total, step) => total + (step.usage.cacheRead ?? 0), 0);
  const read = reported.reduce((total, step) => total + promptOf(step), 0);
  return {
    cacheShare: read > 0 ? cached / read : null,
    stepMs: median(timed.map((step) => step.modelMs)),
    stepPrompt: Math.round(mean(prompts)),
    stepUncached: Math.round(mean(steps.filter((step) => step.usage != null).map((step) => step.usage.input ?? 0))),
  };
}

/**
 * A note on how much of a prompt-token saving would have been cache hits.
 *
 * @param {object} baseline - from `baselineOf`.
 * @returns {string} the note, or ''.
 */
function cacheNote(baseline) {
  return baseline.cacheShare === null ? '' : `；本任务输入中约 ${Math.round(baseline.cacheShare * 100)}% 为缓存命中，按缓存价计费`;
}

/**
 * @param {number} chars - characters.
 * @returns {number} a rough token figure.
 */
function charsToTokens(chars) {
  return Math.round(chars / RULE_LIMITS.charsPerToken);
}

/* ------------------------------------------------------------------ */
/* the rules                                                           */
/* ------------------------------------------------------------------ */

/**
 * Evaluate every rule.
 *
 * @param {object} input - `{ calls, steps, summary, fmt, history }`.
 *   `steps` are the log's steps flattened, each carrying its `turn`.
 *   `history` is an optional list of earlier runs' script fingerprints.
 * @returns {object[]} suggestions, most valuable first within each priority.
 */
export function evaluateRules({ calls = [], steps = [], summary = null, fmt, history = null }) {
  const list = Array.isArray(calls) ? calls : [];
  const allSteps = Array.isArray(steps) ? steps : [];
  const baseline = baselineOf(allSteps);
  const stepOfCall = new Map();
  for (const step of allSteps) for (const call of step.calls ?? []) stepOfCall.set(call.callId, step);
  const ctx = { list, steps: allSteps, baseline, stepOfCall, summary, fmt, history };

  const out = [
    ...ruleScripts(ctx),
    ...ruleGenerated(ctx),
    ...ruleRepeatedFlow(ctx),
    ...ruleSerialSteps(ctx),
    ...rulePolling(ctx),
    ...ruleBigData(ctx),
    ...ruleNoisyOutput(ctx),
    ...ruleSkillDocs(ctx),
    ...rulePreconditions(ctx),
    ...ruleCache(ctx),
    ...ruleUserRoundTrips(ctx),
    ...ruleModelChoice(ctx),
    ...ruleIsolation(ctx),
    ...ruleLongContext(ctx),
    ...rulePlanReuse(ctx),
  ];
  const rank = { P0: 0, P1: 1, P2: 2 };
  return out.sort(
    (a, b) =>
      rank[a.priority] - rank[b.priority] ||
      (b.saving?.ms ?? 0) - (a.saving?.ms ?? 0) ||
      (b.saving?.tokens ?? 0) - (a.saving?.tokens ?? 0),
  );
}

/**
 * Build a suggestion object with the common fields.
 *
 * @param {object} fields - suggestion fields.
 * @returns {object} the suggestion.
 */
function suggestion(fields) {
  return {
    needsVerification: null,
    saving: null,
    ...fields,
    where: fields.where ?? null,
  };
}

/** Rule 1a — scripts written on the spot. */
function ruleScripts({ list, stepOfCall, baseline, fmt }) {
  const scripts = list.filter((call) => call.cls === CMD_CLASS.SCRIPT);
  if (scripts.length < RULE_LIMITS.scripts) return [];
  const byFp = new Map();
  for (const call of scripts) {
    const key = call.fp ?? call.callId;
    byFp.set(key, [...(byFp.get(key) ?? []), call]);
  }
  const repeatedShapes = [...byFp.values()].filter((group) => group.length >= 2).sort((a, b) => b.length - a.length);
  const scriptSteps = [...new Set(scripts.map((call) => stepOfCall.get(call.callId)).filter(Boolean))];
  const extraMs = scriptSteps.reduce((total, step) => total + Math.max(0, step.modelMs - baseline.stepMs), 0);
  const writtenTokens = scriptSteps.reduce((total, step) => total + (step.usage?.output ?? 0), 0);
  const lines = scripts.reduce((total, call) => total + (call.scriptLines ?? 0), 0);
  const top = repeatedShapes[0];
  return [
    suggestion({
      id: 'fix-script',
      rule: 1,
      priority: 'P0',
      axes: [TIME, TOKENS],
      title: `模型现写了 ${fmt.count(scripts.length)} 段临时脚本${top === undefined ? '' : `，其中同一结构的写了 ${fmt.count(top.length)} 次`}，固化成文件`,
      where: top === undefined ? stepsLabel(scriptSteps) : `${top[0].desc ?? '临时脚本'}：${stepsLabel(top.map((call) => stepOfCall.get(call.callId)).filter(Boolean))}`,
      evidence: [
        `临时脚本 ${fmt.count(scripts.length)} 段、共 ${fmt.count(lines)} 行，分布在 ${stepsLabel(scriptSteps)}`,
        repeatedShapes.length > 0
          ? `结构相同（只差路径、日期、数字）的脚本有 ${repeatedShapes.length} 组：${repeatedShapes.slice(0, 3).map((group) => `${group[0].desc ?? '脚本'} ×${group.length}`).join('、')}`
          : '每段脚本结构都不同：先看是不是同一类处理，可以合成一个带参数的脚本',
        `这些步骤的模型输出合计 ${fmt.count(writtenTokens)} Token（脚本正文就是输出）`,
      ],
      action:
        '把这些脚本存进技能目录的 scripts/ 下（会变的部分改成命令行参数），在 SKILL.md 里写明“这一步直接运行 scripts/xxx <参数>，不要重新编写”。模型只需要决定参数，不必每次重写和调试脚本。',
      saving: {
        ms: Math.round(extraMs),
        tokens: writtenTokens,
        basis: `这些步骤比本任务的中位步骤（${fmt.duration(baseline.stepMs)}）多出的模型时间，加上写脚本所用的输出 Token`,
      },
      needsVerification: '一次性的探索脚本不必固化；只固化每次执行都会出现的那几段。',
    }),
  ];
}

/** Rule 1b — the model typing out a large deterministic artefact. */
function ruleGenerated({ list, stepOfCall, fmt }) {
  const generated = list.filter((call) => {
    if (!['write', 'write_file'].includes(call.tool)) return false;
    const step = stepOfCall.get(call.callId);
    const lines = Number(/（(\d+) 行）/u.exec(call.desc ?? '')?.[1] ?? 0);
    return (step?.usage?.output ?? 0) >= RULE_LIMITS.generatedOutputTokens && lines >= RULE_LIMITS.generatedLines;
  });
  if (generated.length === 0) return [];
  const steps = generated.map((call) => stepOfCall.get(call.callId));
  const ms = steps.reduce((total, step) => total + step.modelMs, 0);
  const tokens = steps.reduce((total, step) => total + (step.usage?.output ?? 0), 0);
  const worst = generated.slice().sort((a, b) => (stepOfCall.get(b.callId).usage?.output ?? 0) - (stepOfCall.get(a.callId).usage?.output ?? 0))[0];
  return [
    suggestion({
      id: 'fix-generate',
      rule: 1,
      priority: 'P0',
      axes: [TIME, TOKENS],
      title: `模型逐字写出了 ${fmt.count(generated.length)} 个大文件，改由脚本或模板生成`,
      where: `${worst.desc}（${stepLabel(stepOfCall.get(worst.callId))}）`,
      evidence: generated.slice(0, 3).map((call) => {
        const step = stepOfCall.get(call.callId);
        return `${call.desc}：该步模型 ${fmt.duration(step.modelMs)}、输出 ${fmt.count(step.usage?.output ?? 0)} Token`;
      }),
      action:
        '结构固定、内容来自已有数据的文件（计划、清单、报表、配置），应由脚本按数据生成，或用模板加少量参数填充；模型只负责给出参数或检查结果。',
      saving: { ms, tokens, basis: '这些步骤的模型时间与输出 Token（按全部可省计，实际还需一次调用脚本的往返）' },
      needsVerification: '如果文件内容确实需要模型逐段判断（例如正文写作），不适用。',
    }),
  ];
}

/** Rule 1c — the same sequence of actions performed by hand again and again. */
function ruleRepeatedFlow({ list, stepOfCall, baseline, fmt }) {
  const out = [];
  // Exact repeats: the same call, same arguments.
  const byArgs = new Map();
  for (const call of list) {
    if (call.argsKey == null || READ_ONLY_TOOLS.has(call.tool) || READ_ONLY_CLASSES.has(call.cls) || call.cls === CMD_CLASS.WAIT) continue;
    byArgs.set(call.argsKey, [...(byArgs.get(call.argsKey) ?? []), call]);
  }
  const exact = [...byArgs.values()].filter((group) => group.length >= 3).sort((a, b) => b.length - a.length);

  // Sequences of three actions (by class, so "查看 → 临时脚本 → 运行测试" groups).
  const tokens = list.map((call) => (call.cls ?? call.tool));
  const seen = new Map();
  for (let index = 0; index + 3 <= tokens.length; index += 1) {
    const slice = tokens.slice(index, index + 3);
    if (new Set(slice).size === 1) continue;
    // Pure looking-around is exploration (rule 2's territory), not a procedure.
    if (slice.every((token) => READ_ONLY_CLASSES.has(token) || READ_ONLY_TOOLS.has(token) || token === CMD_CLASS.WAIT)) continue;
    // `edit → read → edit` is reading back after a change: normal, not a procedure.
    const readOnly = (token) => READ_ONLY_TOOLS.has(token) || READ_ONLY_CLASSES.has(token);
    if (slice[0] === slice[2] && (readOnly(slice[0]) || readOnly(slice[1]))) continue;
    const key = slice.join(' → ');
    const row = seen.get(key) ?? { key, count: 0, at: [] };
    row.count += 1;
    row.at.push(index);
    seen.set(key, row);
  }
  const flows = [...seen.values()].filter((row) => row.count >= 3).sort((a, b) => b.count - a.count);

  if (exact.length === 0 && flows.length === 0) return out;
  const label = (key) =>
    key
      .split(' → ')
      .map((part) => ({ script: '临时脚本', test: '运行测试', view: '查看', search: '搜索', run: '运行脚本', build: '构建', file: '文件操作', wait: '等待', git: 'Git', other: '命令', network: '网络请求', install: '安装' })[part] ?? part)
      .join(' → ');
  const flow = flows[0];
  const exactTop = exact[0];
  const repeatedSteps = new Set();
  if (exactTop !== undefined) for (const call of exactTop.slice(1)) repeatedSteps.add(stepOfCall.get(call.callId));
  if (flow !== undefined) for (const index of flow.at.slice(1)) for (const call of list.slice(index, index + 3)) repeatedSteps.add(stepOfCall.get(call.callId));
  repeatedSteps.delete(undefined);
  out.push(
    suggestion({
      id: 'fix-flow',
      rule: 1,
      priority: 'P0',
      axes: [TIME, TOKENS],
      title:
        exactTop !== undefined
          ? `同一条调用重复了 ${fmt.count(exactTop.length)} 次：${exactTop[0].desc ?? exactTop[0].tool}`
          : `「${label(flow.key)}」这段流程手动做了 ${fmt.count(flow.count)} 次`,
      where: exactTop !== undefined ? exactTop[0].desc ?? exactTop[0].tool : `流程：${label(flow.key)}`,
      evidence: [
        ...exact.slice(0, 2).map((group) => `${group[0].desc ?? group[0].tool} ×${group.length}`),
        ...flows.slice(0, 2).map((row) => `${label(row.key)}：${row.count} 次`),
      ],
      action:
        '把这段固定动作写成一个脚本（或 SKILL.md 里的一个明确步骤），一次调用完成；需要每次都看结果的只保留最后一步交给模型判断。',
      saving: {
        ms: Math.round(repeatedSteps.size * baseline.stepMs),
        tokens: repeatedSteps.size * baseline.stepPrompt,
        basis: `重复部分涉及 ${repeatedSteps.size} 个模型步骤 × 中位步骤 ${fmt.duration(baseline.stepMs)} / 平均输入 ${fmt.count(baseline.stepPrompt)} Token${cacheNote(baseline)}`,
      },
      needsVerification: '等待外部状态变化的轮询（例如反复查看任务进度）重复是合理的。',
    }),
  );
  return out;
}

/** Rule 2 — independent reads done one per round trip. */
function ruleSerialSteps({ steps, baseline, fmt }) {
  const isSerialRead = (step) =>
    step.calls?.length === 1 &&
    step.text == null &&
    step.calls[0].status === 'ok' &&
    (READ_ONLY_TOOLS.has(step.calls[0].tool) || READ_ONLY_CLASSES.has(step.calls[0].cls));
  const runs = [];
  let current = [];
  for (const step of steps) {
    const prev = current[current.length - 1];
    if (isSerialRead(step) && (prev === undefined || prev.turn === step.turn)) current.push(step);
    else {
      if (current.length >= RULE_LIMITS.serialRun) runs.push(current);
      current = isSerialRead(step) ? [step] : [];
    }
  }
  if (current.length >= RULE_LIMITS.serialRun) runs.push(current);
  if (runs.length === 0) return [];
  const mergeable = runs.reduce((total, run) => total + run.length - 1, 0);
  const sampleMs = median(runs.flat().map((step) => step.modelMs));
  const samplePrompt = Math.round(mean(runs.flat().map(promptOf).filter((value) => value !== null)));
  const longest = runs.slice().sort((a, b) => b.length - a.length)[0];
  return [
    suggestion({
      id: 'batch-reads',
      rule: 2,
      priority: 'P0',
      axes: [TIME, TOKENS],
      title: `${fmt.count(runs.flat().length)} 个只读步骤是一步一个地串行做的，可合并成 ${fmt.count(runs.length)} 批`,
      where: `${stepsLabel(longest)}：${longest.slice(0, 4).map((step) => step.calls[0].desc).join('、')}${longest.length > 4 ? '…' : ''}`,
      evidence: [
        `连续的单调用只读步骤 ${runs.length} 段，最长一段 ${longest.length} 步`,
        `这些步骤每步模型中位 ${fmt.duration(sampleMs)}、平均输入 ${fmt.count(samplePrompt)} Token`,
      ],
      action:
        '在 SKILL.md 里把要读的输入一次列全（“一次性读取以下文件 / 执行以下查询”），或写成一个汇总脚本一次取回；互不依赖的读取放在同一轮里并行发出。',
      saving: {
        ms: Math.round(mergeable * sampleMs),
        tokens: mergeable * samplePrompt,
        basis: `可省掉 ${mergeable} 次模型往返 × 每步中位 ${fmt.duration(sampleMs)} / 平均输入 ${fmt.count(samplePrompt)} Token${cacheNote(baseline)}`,
      },
      needsVerification: '如果后一次读取依赖前一次的结果（例如先搜索再按结果读），不能合并。',
    }),
  ];
}

/** Rule 2b — waiting by polling: every `sleep` is a round trip spent doing nothing. */
function rulePolling({ list, stepOfCall, baseline, fmt }) {
  const polls = list.filter((call) => call.cls === CMD_CLASS.WAIT || call.tool === 'job_output');
  const steps = [...new Set(polls.map((call) => stepOfCall.get(call.callId)).filter(Boolean))];
  if (steps.length < 3) return [];
  const slept = polls.filter((call) => call.cls === CMD_CLASS.WAIT).reduce((total, call) => total + (call.ms ?? 0), 0);
  return [
    suggestion({
      id: 'polling',
      rule: 2,
      priority: 'P1',
      axes: [TIME, TOKENS],
      title: `轮询等待用掉了 ${fmt.count(steps.length)} 次模型往返（sleep / 查看后台输出）`,
      where: stepsLabel(steps),
      evidence: [
        [slept > 0 ? `sleep 合计 ${fmt.duration(slept)}` : null, `查看后台输出 ${fmt.count(polls.filter((call) => call.tool === 'job_output').length)} 次`].filter(Boolean).join('，'),
        `每次轮询都要模型再读一遍上下文（平均 ${fmt.count(baseline.stepPrompt)} Token）`,
      ],
      action: '等待长任务时用阻塞式等待（例如 job_output 带 wait、命令自带 --wait），或在一个脚本里循环检查、完成后一次返回结果，不要让模型反复 sleep 再看。',
      saving: {
        ms: Math.round(Math.max(0, steps.length - 1) * baseline.stepMs),
        tokens: Math.max(0, steps.length - 1) * baseline.stepPrompt,
        basis: `合并成一次等待可省 ${steps.length - 1} 次模型往返${cacheNote(baseline)}`,
      },
      needsVerification: '需要在等待期间根据中间输出做判断时，轮询是必要的。',
    }),
  ];
}

/** Rule 3 — raw data pulled into the context instead of being processed outside it. */
function ruleBigData({ list, steps, stepOfCall, fmt }) {
  const dataCalls = list.filter((call) => !NOISY_CLASSES.has(call.cls));
  const big = dataCalls.filter((call) => (call.resultChars ?? 0) >= RULE_LIMITS.bigResultChars);
  const byFile = new Map();
  for (const call of dataCalls) {
    if (!['read', 'read_file'].includes(call.tool) || typeof call.path !== 'string') continue;
    byFile.set(call.path, [...(byFile.get(call.path) ?? []), call]);
  }
  const reread = [...byFile.entries()]
    .map(([path, group]) => ({ path, count: group.length, chars: group.reduce((total, call) => total + (call.resultChars ?? 0), 0) }))
    .filter((row) => row.count >= RULE_LIMITS.rereads && row.chars >= RULE_LIMITS.heavyFileChars)
    .sort((a, b) => b.chars - a.chars);
  if (big.length === 0 && reread.length === 0) return [];

  // A result stays in the context for every later step of its turn.
  const carried = (call) => {
    const step = stepOfCall.get(call.callId);
    if (step === undefined) return 1;
    return Math.max(1, steps.filter((other) => other.turn === step.turn && other.step > step.step).length);
  };
  const worst = big.slice().sort((a, b) => (b.resultChars ?? 0) - (a.resultChars ?? 0))[0];
  const carriedTokens = big.reduce((total, call) => total + charsToTokens(call.resultChars ?? 0) * carried(call), 0);
  const rereadTokens = reread.reduce((total, row) => total + charsToTokens(row.chars - row.chars / row.count), 0);
  return [
    suggestion({
      id: 'data-outside',
      rule: 3,
      priority: 'P0',
      axes: [TOKENS, TIME],
      title:
        worst !== undefined
          ? `${fmt.count(big.length)} 次工具结果超过 ${formatChars(RULE_LIMITS.bigResultChars)}，最大 ${formatChars(worst.resultChars)}，改在脚本里处理`
          : `${base(reread[0].path)} 被整读 ${fmt.count(reread[0].count)} 次，改在脚本里处理`,
      where:
        worst !== undefined
          ? `${worst.desc ?? worst.tool}${stepOfCall.has(worst.callId) ? `（${stepLabel(stepOfCall.get(worst.callId))}）` : ''}`
          : base(reread[0].path),
      evidence: [
        ...big.slice(0, 3).map((call) => `${call.desc ?? call.tool}：${formatChars(call.resultChars ?? 0)}，此后在上下文里随 ${carried(call)} 步重复发送`),
        ...reread.slice(0, 2).map((row) => `${base(row.path)} 读了 ${row.count} 次，共 ${formatChars(row.chars)}${row.path.includes('/') ? `（${row.path}）` : ''}`),
      ],
      action:
        '大数据不要原样进上下文：用脚本完成筛选、统计、对比，只把结论或少量行返回给模型；需要反复查的文件，先做一份索引或摘要，按段读取。',
      saving: {
        ms: null,
        tokens: carriedTokens + rereadTokens,
        basis: `按 ${RULE_LIMITS.charsPerToken} 字符/Token 粗估，含后续每步重复携带的部分（其中大多是缓存命中）`,
      },
      needsVerification: '如果模型确实需要逐行理解这份内容（例如代码审查），整读是合理的。',
    }),
  ];
}

/** Rule 4 — noisy command output (tests, builds) printed in full. */
function ruleNoisyOutput({ list, fmt }) {
  const noisy = list.filter((call) => NOISY_CLASSES.has(call.cls) && (call.resultChars ?? 0) >= RULE_LIMITS.noisyOutputChars);
  if (noisy.length === 0) return [];
  const chars = noisy.reduce((total, call) => total + (call.resultChars ?? 0), 0);
  const worst = noisy.slice().sort((a, b) => (b.resultChars ?? 0) - (a.resultChars ?? 0))[0];
  return [
    suggestion({
      id: 'truncate-output',
      rule: 4,
      priority: 'P1',
      axes: [TOKENS],
      title: `${fmt.count(noisy.length)} 次命令输出过长（合计 ${formatChars(chars)}），在源头截断`,
      where: worst.desc ?? worst.tool,
      evidence: noisy.slice(0, 3).map((call) => `${call.desc ?? call.tool}：${formatChars(call.resultChars ?? 0)}，${call.outcome ?? ''}`),
      action:
        '让命令只输出需要的部分：加 --silent/--quiet、`| tail -n 40`、`| grep -E "FAIL|ERROR"`，或把完整日志重定向到文件、只回显摘要行；可以把这种写法固定进 SKILL.md 的命令里。',
      saving: { ms: null, tokens: charsToTokens(chars * 0.8), basis: `按保留约 20% 输出、${RULE_LIMITS.charsPerToken} 字符/Token 粗估` },
      needsVerification: '排查失败时完整日志有用：可以只在失败时再看全文。',
    }),
  ];
}

/** Rule 5 — skill instructions and references loaded up front, or scripts read instead of run. */
function ruleSkillDocs({ list, fmt }) {
  const skillReads = list.filter((call) => ['read', 'read_file'].includes(call.tool) && SKILL_DIR.test(call.path ?? ''));
  const docChars = skillReads.filter((call) => !/\.(py|js|mjs|ts|sh)$/u.test(call.path ?? '')).reduce((total, call) => total + (call.resultChars ?? 0), 0);
  const ran = new Set(list.filter((call) => call.cls === CMD_CLASS.RUN || call.cls === CMD_CLASS.TEST).map((call) => (call.desc ?? '').split(' ').pop()));
  const readThenRun = skillReads.filter((call) => /\.(py|js|mjs|ts|sh)$/u.test(call.path ?? '') && ran.has(base(call.path)));
  if (docChars < RULE_LIMITS.skillDocChars && readThenRun.length === 0) return [];
  const sourceChars = readThenRun.reduce((total, call) => total + (call.resultChars ?? 0), 0);
  return [
    suggestion({
      id: 'skill-on-demand',
      rule: 5,
      priority: 'P1',
      axes: [TOKENS],
      title:
        readThenRun.length > 0
          ? `先读了脚本源码再运行（${[...new Set(readThenRun.map((call) => base(call.path)))].slice(0, 2).join('、')}），脚本应直接运行`
          : `技能说明与参考资料一次加载了 ${formatChars(docChars)}，改为按需加载`,
      where: readThenRun.length > 0 ? base(readThenRun[0].path) : base(skillReads.sort((a, b) => (b.resultChars ?? 0) - (a.resultChars ?? 0))[0].path),
      evidence: [
        docChars > 0 ? `读取技能目录下的说明/参考文件共 ${formatChars(docChars)}` : '技能说明体积不大',
        ...readThenRun.slice(0, 2).map((call) => `${base(call.path)}：读源码 ${formatChars(call.resultChars ?? 0)} 后又被运行`),
      ],
      action:
        'SKILL.md 正文控制在 500 行以内，细节拆到参考文件并写明“需要 X 时再读 references/x.md”；脚本在 SKILL.md 里写明用法和参数，让模型直接运行而不是先读源码。',
      saving: { ms: null, tokens: charsToTokens(sourceChars + Math.max(0, docChars - RULE_LIMITS.skillDocChars)), basis: `按 ${RULE_LIMITS.charsPerToken} 字符/Token 粗估可不加载的部分` },
      needsVerification: '修改脚本本身时需要读源码，不适用。',
    }),
  ];
}

/** Rule 6 — failures that a written precondition would have avoided. */
function rulePreconditions({ list, stepOfCall, baseline, fmt }) {
  // A non-zero exit from looking around (grep with no match, ls of a missing
  // path) is an answer, not a failure; only work that was meant to succeed counts.
  const failed = list.filter(
    (call) =>
      (call.status === 'error' && !READ_ONLY_CLASSES.has(call.cls)) ||
      (call.status !== 'cancelled' && call.exitCode != null && call.exitCode !== 0 && !READ_ONLY_CLASSES.has(call.cls) && call.cls !== CMD_CLASS.WAIT),
  );
  if (failed.length === 0) return [];
  const groups = new Map();
  for (const call of failed) {
    const reason = String(call.error ?? call.outcome ?? '失败').replace(/^失败：/u, '').slice(0, 60);
    const key = `${call.tool}|${reason}`;
    groups.set(key, [...(groups.get(key) ?? []), call]);
  }
  const rows = [...groups.values()].sort((a, b) => b.length - a.length);
  const lostMs = failed.reduce((total, call) => total + (call.ms ?? 0), 0) + failed.length * baseline.stepMs;
  const top = rows[0][0];
  const reasonOf = (call) => String(call.error ?? call.outcome ?? '失败').replace(/^失败：/u, '');
  const sandbox = /sandbox|denied|permission|EACCES/iu.test(reasonOf(top));
  const readFirst = /not been read|read the file|先读|NOT_OBSERVED|changed since/iu.test(reasonOf(top));
  return [
    suggestion({
      id: 'preconditions',
      rule: 6,
      priority: 'P1',
      axes: [TIME],
      title: `${fmt.count(failed.length)} 次调用失败后再修正，把前置条件写进 SOP`,
      where: `${top.desc ?? top.tool}${stepOfCall.has(top.callId) ? `（${stepLabel(stepOfCall.get(top.callId))}）` : ''}`,
      evidence: rows.slice(0, 3).map((group) => `${group[0].desc ?? group[0].tool}：${reasonOf(group[0]).slice(0, 60)}${group.length > 1 ? `（${group.length} 次）` : ''}`),
      action: sandbox
        ? '这类路径在当前沙箱下不可写：在 SKILL.md 的“执行前检查”里写明产出目录或所需权限。'
        : readFirst
          ? '修改已有文件前必须先读：把“先读再改”写进流程，或改用整文件写入的脚本。'
          : '把正确的参数、依赖和环境要求写进 SKILL.md 的“执行前检查”，必要时加一个校验脚本在步骤之间把关，避免每次撞一次再修。',
      saving: {
        ms: Math.round(lostMs),
        tokens: failed.length * baseline.stepPrompt,
        basis: `失败调用本身的耗时，加上每次失败后约一次模型往返（中位 ${fmt.duration(baseline.stepMs)}）${cacheNote(baseline)}`,
      },
      needsVerification: '失败也可能来自输入数据本身的问题，不一定是流程缺失。',
    }),
  ];
}

/** Rule 7 — prompt cache going cold mid-task. */
function ruleCache({ steps, fmt }) {
  const drops = [];
  let previous = null;
  for (const step of steps) {
    const prompt = promptOf(step);
    if (prompt === null) continue;
    const hit = prompt > 0 ? (step.usage.cacheRead ?? 0) / prompt : 0;
    if (previous !== null && prompt >= RULE_LIMITS.cacheMinPrompt && hit < RULE_LIMITS.cacheCold && previous.hit >= RULE_LIMITS.cacheWarm) {
      const gap = step.startTime - (previous.step.startTime + previous.step.modelMs + previous.step.toolMs + previous.step.waitMs);
      const reason =
        previous.step.route !== null && step.route !== null && previous.step.route !== step.route
          ? `换了模型（${previous.step.route} → ${step.route}）`
          : gap > RULE_LIMITS.cacheTtlMs
            ? `距上一步间隔 ${fmt.duration(gap)}，超过常见的 5 分钟缓存有效期`
            : '上下文前缀被改写（常见原因：压缩、系统提示或工具列表变化）';
      drops.push({ step, lost: step.usage.input ?? 0, reason });
    }
    previous = { step, hit };
  }
  const lost = drops.reduce((total, drop) => total + drop.lost, 0);
  if (drops.length === 0 || lost < 20_000) return [];
  return [
    suggestion({
      id: 'cache',
      rule: 7,
      priority: 'P1',
      axes: [TOKENS, TIME],
      title: `缓存在任务中途失效了 ${fmt.count(drops.length)} 次，重新计费约 ${fmt.count(lost)} 输入 Token`,
      where: stepsLabel(drops.map((drop) => drop.step)),
      evidence: drops.slice(0, 3).map((drop) => `${stepLabel(drop.step)}：未命中 ${fmt.count(drop.lost)} Token，${drop.reason}`),
      action:
        '保持上下文前缀稳定：技能和系统提示里不要放时间戳等会变的内容；任务中途不要切换模型或增删工具；长时间离开后再继续，先压缩或开新会话。',
      saving: { ms: null, tokens: lost, basis: '失效那几步未命中缓存的输入 Token（命中时按缓存价计费）' },
      needsVerification: '自动压缩引起的失效通常是必要的，换个压缩时机即可。',
    }),
  ];
}

/** Rule 8 — round trips that wait on the user. */
function ruleUserRoundTrips({ summary, steps, fmt }) {
  if (summary === null) return [];
  const questions = summary.questions?.count ?? 0;
  const approvals = summary.approvals?.count ?? 0;
  if (questions < 2 && approvals < 2) return [];
  const byTool = Object.entries(summary.approvals?.byTool ?? {}).sort((a, b) => b[1].count - a[1].count);
  const waits = steps.map((step) => step.waitMs).filter((ms) => ms > 0);
  const total = waits.reduce((sum, ms) => sum + ms, 0);
  const longest = waits.length === 0 ? 0 : Math.max(...waits);
  return [
    suggestion({
      id: 'user-round-trips',
      rule: 8,
      priority: 'P1',
      axes: [TIME],
      title: `等你操作 ${fmt.count(questions + approvals)} 次（提问 ${questions}、审批 ${approvals}），合并或放行`,
      where: byTool.length > 0 && approvals >= 2 ? `审批最多的工具：${byTool[0][0]}（${byTool[0][1].count} 次）` : `提问 ${questions} 次`,
      evidence: [
        `等待合计 ${fmt.duration(total)}，单次最长 ${fmt.duration(longest)}`,
        ...byTool.slice(0, 2).map(([tool, row]) => `${tool} 审批 ${row.count} 次，等待 ${fmt.duration(row.waitMs)}`),
      ],
      action:
        approvals >= 2
          ? '对技能里固定会执行的命令加放行规则（或在 SKILL.md 开头一次说明需要的权限）；要问的问题在开始时一次问完。'
          : '在 SKILL.md 开头列出需要你确认的事项，一次问完再开始执行。',
      saving: { ms: Math.max(0, total - longest), tokens: null, basis: '除最长一次外的等待时间（合并成一次确认后可省）' },
      needsVerification: '涉及删除、发布等不可逆操作的审批应保留。',
    }),
  ];
}

/** Rule 9 — heavy reasoning on mechanical steps. */
function ruleModelChoice({ steps, fmt }) {
  const mechanical = steps.filter(
    (step) =>
      (step.reasoning?.chars ?? 0) >= RULE_LIMITS.heavyReasoningChars &&
      step.calls?.length > 0 &&
      step.calls.every((call) => MECHANICAL_CLASSES.has(call.cls) || READ_ONLY_TOOLS.has(call.tool) || call.tool === 'todo_write'),
  );
  if (mechanical.length < RULE_LIMITS.mechanicalSteps) return [];
  const ms = mechanical.reduce((total, step) => total + step.modelMs, 0);
  const chars = mechanical.reduce((total, step) => total + (step.reasoning?.chars ?? 0), 0);
  return [
    suggestion({
      id: 'model-choice',
      rule: 9,
      priority: 'P2',
      axes: [TIME, TOKENS],
      title: `${fmt.count(mechanical.length)} 个机械步骤思考了很久（合计 ${fmt.count(chars)} 字），换快模型或降低思考`,
      where: stepsLabel(mechanical),
      evidence: mechanical.slice(0, 3).map((step) => `${stepLabel(step)}：思考 ${fmt.count(step.reasoning.chars)} 字后只做了 ${step.calls.map((call) => call.desc).join('、').slice(0, 40)}`),
      action: '把查看、搜索、整理文件这类机械阶段交给快模型或指定了小模型的子 Agent；或在 SKILL.md 里写清这一步的固定做法，减少模型斟酌。',
      saving: { ms: Math.round(ms * 0.5), tokens: charsToTokens(chars), basis: '按这些步骤模型时间的一半、思考字数粗估' },
      needsVerification: '思考长也可能是在为后续步骤做规划，单看这一步不一定多余。',
    }),
  ];
}

/** Rule 10 — broad exploration done in the main context. */
function ruleIsolation({ list, summary, fmt }) {
  if ((summary?.subagents?.calls ?? 0) > 0) return [];
  const exploring = list.filter((call) => ['read', 'read_file', 'grep', 'glob', 'web_fetch'].includes(call.tool) || READ_ONLY_CLASSES.has(call.cls));
  const chars = exploring.reduce((total, call) => total + (call.resultChars ?? 0), 0);
  if (chars < RULE_LIMITS.explorationChars) return [];
  return [
    suggestion({
      id: 'isolate-exploration',
      rule: 10,
      priority: 'P2',
      axes: [TOKENS],
      title: `主会话里做了大量探索（${fmt.count(exploring.length)} 次读取/搜索，共 ${formatChars(chars)}），交给子 Agent`,
      where: `读取/搜索 ${fmt.count(exploring.length)} 次`,
      evidence: [`探索类调用累计返回 ${formatChars(chars)}，全部留在主会话上下文里`, '本任务没有使用子 Agent'],
      action: '把“摸清代码/资料”这类探索交给子 Agent，只把结论摘要带回主会话；小任务（一两条命令）不要用子 Agent，启动开销反而更大。',
      saving: { ms: null, tokens: charsToTokens(chars * 0.7), basis: `按约七成探索内容不进主会话、${RULE_LIMITS.charsPerToken} 字符/Token 粗估` },
      needsVerification: '如果后续步骤需要反复引用这些原始内容，留在主会话更合适。',
    }),
  ];
}

/** Rule 11 — context grown long. */
function ruleLongContext({ steps, fmt }) {
  const sized = steps.map((step) => ({ step, prompt: promptOf(step) })).filter((row) => row.prompt !== null);
  if (sized.length === 0) return [];
  const peak = sized.reduce((max, row) => (row.prompt > max.prompt ? row : max), sized[0]);
  if (peak.prompt < RULE_LIMITS.longPromptTokens) return [];
  const turns = new Set(steps.map((step) => step.turn)).size;
  return [
    suggestion({
      id: 'long-context',
      rule: 11,
      priority: 'P2',
      axes: [TOKENS, TIME],
      title: `上下文最大到 ${fmt.count(peak.prompt)} Token，拆分任务或及时清理`,
      where: stepLabel(peak.step),
      evidence: [
        `首步输入 ${fmt.count(sized[0].prompt)}，最大 ${fmt.count(peak.prompt)}（${stepLabel(peak.step)}）`,
        `本任务 ${turns} 轮、${steps.length} 步都在同一个上下文里`,
      ],
      action: '长流程拆成几段，每段结束把结论写进文件再开新会话；无关的事另开会话；手动压缩时说明要保留什么。上下文越长，模型越慢也越容易遗漏。',
      saving: null,
      needsVerification: '拆分后需要靠文件传递中间结论，前提是结论能写清楚。',
    }),
  ];
}

/** Rule 12 — the same scripted stages seen in earlier runs of this skill. */
function rulePlanReuse({ list, history, fmt }) {
  if (!Array.isArray(history) || history.length === 0) return [];
  const current = new Set(list.filter((call) => call.fp != null).map((call) => call.fp));
  if (current.size === 0) return [];
  const previous = new Map();
  for (const run of history) for (const fp of run.fps ?? []) previous.set(fp, (previous.get(fp) ?? 0) + 1);
  const matched = list.filter((call) => call.fp != null && previous.has(call.fp));
  const uniqueMatched = [...new Set(matched.map((call) => call.fp))];
  if (uniqueMatched.length === 0) return [];
  return [
    suggestion({
      id: 'reuse-plan',
      rule: 12,
      priority: 'P2',
      axes: [TIME, TOKENS],
      title: `有 ${fmt.count(uniqueMatched.length)} 段脚本在之前 ${fmt.count(history.length)} 次执行中也出现过，固化为固定步骤`,
      where: matched.slice(0, 2).map((call) => call.desc).join('、'),
      evidence: uniqueMatched.slice(0, 3).map((fp) => {
        const call = matched.find((item) => item.fp === fp);
        return `${call.desc}：历史上出现于 ${previous.get(fp)} 次执行`;
      }),
      action: '这些阶段每次都一样，把它们写成脚本并在 SKILL.md 里固定调用方式；只在真正需要判断的地方保留模型。',
      saving: null,
      needsVerification: '指纹只比较脚本结构，参数含义是否相同需要人工确认。',
    }),
  ];
}

/* ------------------------------------------------------------------ */
/* grouping                                                            */
/* ------------------------------------------------------------------ */

/** Priority headings. */
export const PRIORITY_LABEL = {
  P0: 'P0 · 改流程结构',
  P1: 'P1 · 改单个步骤',
  P2: 'P2 · 配置与习惯',
};

/**
 * Group suggestions by priority, in P0 → P2 order.
 *
 * @param {object[]} suggestions - suggestions.
 * @returns {Array<{ priority: string, label: string, items: object[] }>} groups.
 */
export function groupByPriority(suggestions) {
  const groups = [];
  for (const priority of ['P0', 'P1', 'P2']) {
    const items = suggestions.filter((item) => item.priority === priority);
    if (items.length > 0) groups.push({ priority, label: PRIORITY_LABEL[priority], items });
  }
  const rest = suggestions.filter((item) => item.priority === undefined);
  if (rest.length > 0) groups.push({ priority: null, label: '', items: rest });
  return groups;
}

/**
 * Group suggestions by destination (what the reader should do with each), in a
 * fixed order. Suggestions without a destination (e.g. the "no evidence" notice)
 * go last.
 *
 * @param {object[]} suggestions - suggestions.
 * @returns {Array<{ destination: string | null, label: string, items: object[] }>} groups.
 */
export function groupByDestination(suggestions) {
  const order = [DESTINATION.PERSIST, DESTINATION.NEW_SKILL, DESTINATION.CONFIG, DESTINATION.PROMPT];
  const list = Array.isArray(suggestions) ? suggestions : [];
  const groups = [];
  for (const destination of order) {
    const items = list.filter((item) => item.destination === destination);
    if (items.length > 0) groups.push({ destination, label: DESTINATION_LABEL[destination], items });
  }
  const rest = list.filter((item) => item.destination === undefined || !order.includes(item.destination));
  if (rest.length > 0) groups.push({ destination: null, label: '', items: rest });
  return groups;
}
