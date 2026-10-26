/**
 * Actionable advice.
 *
 * The earlier version of this file's rules said things like "check whether large
 * chunks are being re-sent" — technically true, practically useless: the reader
 * still has to go and find out where. Every suggestion here is built as
 * **evidence → location → action**, so the answer to "where do I change
 * something?" is in the suggestion itself: a file path, a command, or a step of
 * the process that was actually observed.
 *
 * Two artifacts come out of this module:
 *
 *  - `suggestions` — the two-direction suggestions (time / tokens) the plugin's
 *    requirement pins down, now carrying a `where`.
 *  - `skillRuns` and `sop` — a per-skill execution summary and a paste-ready
 *    process draft derived from what was really observed. The draft is kept out
 *    of `suggestions` on purpose: it is a proposed procedure to review, not a
 *    two-direction claim about cost.
 *
 * Nothing here reads the platform: the input is what the fold recorded, so the
 * whole module is a pure function and can be tested and replayed offline.
 */

/** The only two directions advice may point in. */
export const AXIS = { TIME: 'time', TOKENS: 'tokens' };

/**
 * Internal limits. Deliberately not user-facing configuration yet: they decide
 * when a pattern is loud enough to be worth a suggestion, and promoting them to
 * config would mean schema, validation, docs and tests for numbers nobody has
 * asked to tune.
 */
export const ADVICE_LIMITS = {
  /** Edits to one file before "you keep coming back to this" is a fair reading. */
  hotFileEdits: 5,
  /** Re-reads of one file before "index it instead of reading it whole" is fair. */
  hotFileReads: 3,
  /** Characters read from one file in total before it counts as heavy. */
  heavyFileChars: 12_000,
  /** A single result this large is worth capping at the source. */
  bigResultChars: 20_000,
  /** Length and count for "this sequence keeps repeating". */
  flowLength: 3,
  flowRepeats: 3,
  /** Same exact call this many times is worth scripting. */
  exactRepeats: 2,
  /** Below this many calls, a session is a conversation, not a pipeline. */
  pipelineCalls: 6,
};

const EDIT_TOOLS = new Set(['edit', 'write', 'notebook_edit', 'apply_patch']);
const READ_TOOLS = new Set(['read']);

/**
 * Commands that only look at things. Without this, `ls` and `git status` would
 * be filed as "run and verify", and a draft's first step would claim the run
 * started with verification when it started with looking around.
 */
const INSPECT_COMMAND = /^\s*(?:ls|pwd|date|cat|head|tail|wc|find|which|whoami|tree|file|stat|sed -n|git (?:status|log|diff|show)|node --version|npm ls)\b/;

/** Paths that identify skill work even when the `skill` tool was never called. */
const SKILL_PATH = /(?:^|[\\/])(?:AgentSkills|skills|\.claude[\\/]skills|\.dsh[\\/]skills)(?:[\\/]|$)/i;

/**
 * Group a list into a map, keeping insertion order of first appearance.
 *
 * @param {object[]} list - items.
 * @param {Function} keyOf - item -> key (null to skip).
 * @returns {Map<string, object[]>} the groups.
 */
function groupBy(list, keyOf) {
  const groups = new Map();
  for (const item of list) {
    const key = keyOf(item);
    if (key === null || key === undefined) continue;
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [item]);
    else bucket.push(item);
  }
  return groups;
}

/**
 * The last path segment of a path, for display.
 *
 * @param {string | null} path - a path.
 * @returns {string | null} the basename.
 */
export function shortPath(path) {
  if (typeof path !== 'string' || path.length === 0) return null;
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

/**
 * 「位置」这一行的可读化：像路径就压成短名，命令、流程、描述原样保留。
 *
 * 工具调用的 hint 有时就是一条绝对路径（读文件、写文件），直接当位置会把
 * 整行挤爆；但命令（`npm test`）和流程（`bash → read`）本来就该原样显示。
 *
 * @param {string|null} value - hint 或 path。
 * @returns {string|null} 可直接显示的位置，空值返回 null。
 */
export function readableWhere(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(value) ? shortPath(value) : value;
}

/**
 * Files the task kept coming back to.
 *
 * @param {object[]} calls - recorded calls.
 * @returns {object[]} `{ path, reads, edits, writes, chars, tools }`, heaviest first.
 */
export function hotFiles(calls) {
  const files = groupBy(calls.filter((call) => typeof call.path === 'string' && call.path.length > 0), (call) => call.path);
  const rows = [];
  for (const [path, group] of files) {
    const reads = group.filter((call) => READ_TOOLS.has(call.tool));
    const edits = group.filter((call) => call.tool === 'edit');
    const writes = group.filter((call) => call.tool === 'write');
    rows.push({
      path,
      reads: reads.length,
      edits: edits.length,
      writes: writes.length,
      chars: reads.reduce((total, call) => total + (call.resultChars ?? 0), 0),
      biggestRead: reads.reduce((max, call) => Math.max(max, call.resultChars ?? 0), 0),
    });
  }
  return rows.sort((a, b) => b.edits + b.reads - (a.edits + a.reads));
}

/**
 * Tool sequences that keep repeating: "this procedure was performed by hand N
 * times", which is what makes a candidate for a script or a written step.
 *
 * @param {object[]} calls - recorded calls.
 * @param {number} length - sequence length.
 * @param {number} min - minimum occurrences to report.
 * @returns {object[]} `{ tools, count, ms }`, most frequent first.
 */
export function repeatedFlows(calls, length = ADVICE_LIMITS.flowLength, min = ADVICE_LIMITS.flowRepeats) {
  const names = calls.map((call) => call.tool);
  const seen = new Map();
  for (let index = 0; index + length <= names.length; index += 1) {
    const slice = names.slice(index, index + length);
    // A run of the same tool repeated is one activity, not a procedure.
    if (new Set(slice).size === 1) continue;
    const key = slice.join(' → ');
    const row = seen.get(key) ?? { tools: slice, count: 0, ms: 0 };
    row.count += 1;
    row.ms += calls.slice(index, index + length).reduce((total, call) => total + (call.ms ?? 0), 0) / length;
    seen.set(key, row);
  }
  return [...seen.values()]
    .filter((row) => row.count >= min)
    // `edit → read → edit` is the read-back after a change — a normal, often
    // required动作, not a procedure worth fixating. File-level churn is already
    // covered by `hotFiles`.
    .filter((row) => !(row.tools.length === 3 && new Set(row.tools).size === 2 && row.tools[0] === row.tools[2] && READ_TOOLS.has(row.tools[1])))
    .sort((a, b) => b.count - a.count);
}

/**
 * Calls whose arguments were byte-identical, ignoring plain reads (re-reading a
 * file is covered by `hotFiles` and is not the same signal).
 *
 * @param {object[]} calls - recorded calls.
 * @param {number} min - minimum occurrences.
 * @returns {object[]} `{ tool, hint, count, ms }`, most frequent first.
 */
export function exactRepeats(calls, min = ADVICE_LIMITS.exactRepeats) {
  const groups = groupBy(calls.filter((call) => call.argsKey !== null && !READ_TOOLS.has(call.tool)), (call) => call.argsKey);
  const rows = [];
  for (const group of groups.values()) {
    if (group.length < min) continue;
    rows.push({
      tool: group[0].tool,
      hint: group[0].hint ?? null,
      count: group.length,
      ms: group.reduce((total, call) => total + (call.ms ?? 0), 0),
    });
  }
  return rows.sort((a, b) => b.count - a.count);
}

/**
 * Failures and refusals, with the platform's own reason text.
 *
 * @param {object[]} calls - recorded calls.
 * @returns {object[]} `{ tool, reason, count, where }`, most frequent first.
 */
export function failureGroups(calls) {
  const failed = calls.filter((call) => call.status === 'error');
  const groups = groupBy(failed, (call) => `${call.tool}|${(call.error ?? '未给出原因').slice(0, 60)}`);
  const rows = [];
  for (const group of groups.values()) {
    rows.push({
      tool: group[0].tool,
      reason: group[0].error ?? '未给出原因',
      count: group.length,
      where: group[0].path ?? group[0].hint ?? null,
    });
  }
  return rows.sort((a, b) => b.count - a.count);
}

/**
 * Skill executions.
 *
 * A skill has no dedicated event in DSH 0.2.1-rc.2, so it is recognised two
 * ways: an explicit `skill` tool call (the skill name is in its arguments), or —
 * as in a real skill run that motivated this — work whose paths sit
 * under a skill directory. The name in the second case is the skill's folder.
 *
 * @param {object[]} calls - recorded calls.
 * @returns {object[]} `{ name, source, calls }`, in order of first appearance.
 */
export function detectSkillRuns(calls) {
  const runs = [];
  const explicit = [];
  calls.forEach((call, index) => {
    if (call.tool !== 'skill') return;
    // The fold keeps the argument hint (the skill's `name`) and a description
    // "加载技能 <name>"; older test fixtures carry an explicit `label`.
    const fromDesc = typeof call.desc === 'string' ? call.desc.replace(/^加载技能\s*/u, '') : '';
    const name = [call.label, fromDesc, call.hint].find((value) => typeof value === 'string' && value.length > 0 && !value.startsWith('参数：'));
    if (name !== undefined) explicit.push({ name, index, call });
  });
  if (explicit.length > 0) {
    explicit.forEach((entry, position) => {
      const end = position + 1 < explicit.length ? explicit[position + 1].index : calls.length;
      runs.push({ name: entry.name, source: 'tool', calls: calls.slice(entry.index, end) });
    });
    return runs;
  }

  const touched = [];
  calls.forEach((call, index) => {
    const path = typeof call.path === 'string' ? call.path : '';
    if (!SKILL_PATH.test(path)) return;
    touched.push({ index, path });
  });
  if (touched.length === 0) return runs;

  // Name the run after the skill folder most of the touched paths share.
  const folders = groupBy(touched, (entry) => {
    const parts = entry.path.split(/[\\/]/);
    const anchor = parts.findIndex((part) => /^(AgentSkills|skills)$/i.test(part));
    if (anchor === -1) return null;
    // Skip grouping folders (`AgentSkills/private/<skill>`); never take the file name.
    let index = anchor + 1;
    while (index < parts.length - 1 && /^(private|public|vendor|shared|local|community)$/i.test(parts[index])) index += 1;
    return index < parts.length - 1 ? parts[index] : null;
  });
  let best = null;
  for (const [folder, entries] of folders) {
    if (folder === null) continue;
    if (best === null || entries.length > best.entries.length) best = { folder, entries };
  }
  if (best === null) return runs;
  const from = Math.min(...best.entries.map((entry) => entry.index));
  const to = Math.max(...best.entries.map((entry) => entry.index));
  runs.push({ name: best.folder, source: 'paths', calls: calls.slice(from, to + 1) });
  return runs;
}

/**
 * A readable operand for a stage: absolute paths become their file name, and
 * the summarised-argument placeholders ("参数：questions") are dropped rather
 * than printed in a procedure.
 *
 * @param {string | null} value - a path or a command hint.
 * @returns {string | null} the operand, or null to omit it.
 */
function tidyOperand(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value.startsWith('参数：')) return null;
  const tidied = value.replace(new RegExp('[^\\s]*[\\/]([^\\s\\/]+)', 'g'), '$1');
  const trimmed = tidied.trim();
  return trimmed.length === 0 ? null : trimmed.slice(0, 60);
}

/**
 * Which macro stage of a procedure a call belongs to.
 *
 * The draft needs a procedure a human can read, not a replay: a run that
 * alternated `bash`/`read` thirty times is one "gather and check" stage, not
 * thirty steps.
 *
 * @param {object} call - a recorded call.
 * @returns {{ key: string, label: string }} the stage.
 */
function stageOf(call) {
  if (call.tool === 'skill') return { key: 'skill', label: '加载技能说明' };
  if (call.tool === 'read') {
    return shortPath(call.path) === 'SKILL.md'
      ? { key: 'skill', label: '加载技能说明' }
      : { key: 'gather', label: '读取输入与脚本' };
  }
  if (call.tool === 'grep' || call.tool === 'glob') return { key: 'gather', label: '检索定位' };
  if (EDIT_TOOLS.has(call.tool)) return { key: 'edit', label: '修改脚本或文档' };
  if (call.tool === 'bash') {
    return typeof call.hint === 'string' && INSPECT_COMMAND.test(call.hint)
      ? { key: 'gather', label: '查看环境与输入' }
      : { key: 'verify', label: '运行与验证' };
  }
  if (call.tool === 'job_output') return { key: 'verify', label: '运行与验证' };
  if (call.tool === 'todo_write') return { key: 'plan', label: '更新待办' };
  if (call.tool === 'present') return { key: 'deliver', label: '交付产物' };
  if (call.tool === 'subagent' || call.tool === 'subagent_fork') return { key: 'delegate', label: '委派子代理' };
  return { key: call.tool, label: `调用 ${call.tool}` };
}

/**
 * The macro stages of a run, in order of first appearance, each with how often
 * it was entered and the operand that showed up most.
 *
 * @param {object[]} calls - recorded calls.
 * @returns {object[]} `{ key, label, count, firstIndex, operand, loops }`.
 */
export function macroStages(calls) {
  const stages = new Map();
  let loops = 0;
  calls.forEach((call, index) => {
    const stage = stageOf(call);
    const row = stages.get(stage.key);
    if (row === undefined) {
      stages.set(stage.key, {
        key: stage.key,
        label: stage.label,
        count: 1,
        firstIndex: index,
        lastIndex: index,
        operands: [],
      });
      return;
    }
    // Coming back to a stage after having moved on means the procedure loops
    // rather than running straight through, which the draft says out loud.
    if (index > row.lastIndex + 1) loops += 1;
    row.count += 1;
    row.lastIndex = index;
    const operand = tidyOperand(typeof call.path === 'string' ? shortPath(call.path) : call.hint);
    if (operand !== null) row.operands.push(operand);
    if (typeof call.path === 'string') row.paths = [...(row.paths ?? []), call.path];
  });
  return [...stages.values()]
    .sort((a, b) => a.firstIndex - b.firstIndex)
    .map((row) => {
      const counts = groupBy(row.operands, (operand) => operand);
      let operand = null;
      for (const [name, entries] of counts) {
        if (operand === null || entries.length > counts.get(operand).length) operand = name;
      }
      const row2 = { ...row, operand };
      delete row2.operands;
      delete row2.lastIndex;
      return { ...row2, loops };
    });
}

/**
 * A paste-ready process draft for a skill run (or the whole session).
 *
 * Deliberately conservative: every line is something that was observed, with the
 * observation attached, and the whole draft is labelled as needing human review.
 * The value is that the reader does not have to reconstruct the procedure from
 * the timeline themselves.
 *
 * @param {object} spec - `{ calls, name, todos, fmt }`.
 * @returns {object} `{ name, sections, note }`.
 */
export function buildSopDraft({ calls, name = null, todos = null, fmt }) {
  const sections = [];
  const failures = failureGroups(calls);
  const hot = hotFiles(calls);
  const big = calls.filter((call) => (call.resultChars ?? 0) >= ADVICE_LIMITS.bigResultChars);
  const stages = macroStages(calls);

  // 执行前检查：来自真实的失败与反复读取，而不是模板。
  const checks = [];
  for (const failure of failures.slice(0, 3)) {
    checks.push({
      text: `先排除这次踩到的坑：${failure.tool} 报「${failure.reason}」${failure.count > 1 ? `（发生 ${failure.count} 次）` : ''}，先确认它的前置条件再动手。`,
      evidence: failure.where === null ? null : failure.where,
    });
  }
  const inputs = hot.filter((file) => file.reads >= 2).slice(0, 2);
  for (const file of inputs) {
    checks.push({
      text: `准备好 ${shortPath(file.path)}：本任务读了 ${file.reads} 次${file.chars > 0 ? `、共 ${fmt.count(Math.round(file.chars / 1024))}KB` : ''}，先确认输入是否齐全、版本是否对。`,
      evidence: file.path,
    });
  }
  if (checks.length === 0) {
    checks.push({ text: '未观察到失败或反复重读，照常规准备输入即可。', evidence: null });
  }
  sections.push({ heading: '执行前检查', items: checks });

  // 标准步骤：宏观阶段，按真实顺序各出现一次，附上最常出现的对象与次数。
  const steps = stages.map((stage) => ({
    text: `${stage.label}${stage.operand === null ? '' : `（${stage.operand}）`}`,
    evidence: stage.count > 1 ? `本次进入 ${stage.count} 次` : null,
  }));
  if (steps.length === 0) steps.push({ text: '本次没有可归纳的步骤。', evidence: null });
  sections.push({ heading: '标准步骤', items: steps });

  // 收尾检查：验证动作、大输出、未完成待办。
  const closing = [];
  // `ls`/`git status` are looking around, not verifying a result — a closing
  // check that says "run ls again" would be useless advice.
  const verified = calls.filter(
    (call) => (call.tool === 'bash' && !(typeof call.hint === 'string' && INSPECT_COMMAND.test(call.hint))) || call.tool === 'job_output',
  );
  if (verified.length > 0) {
    const hints = groupBy(verified, (call) => tidyOperand(call.hint) ?? '');
    const top = [...hints.entries()].sort((a, b) => b[1].length - a[1].length)[0];
    if (top !== undefined && top[0].length > 0) {
      closing.push({ text: `用同一条命令收尾验证：${top[0]}（本次出现 ${top[1].length} 次）`, evidence: null });
    }
  }
  for (const call of big.slice(0, 2)) {
    closing.push({
      text: `收尾时别整段打印 ${call.tool} 的输出：本次单次就有 ${fmt.count(Math.round((call.resultChars ?? 0) / 1024))}KB，先看尾部或用 limit。`,
      evidence: tidyOperand(call.hint),
    });
  }
  const leftover = todos === null ? [] : todos.items.filter((item) => item.status !== 'completed');
  if (leftover.length > 0) {
    closing.push({ text: `还有 ${leftover.length} 项待办没完成：${leftover.slice(0, 3).map((item) => item.content).join('、')}`, evidence: null });
  }
  if (closing.length === 0) {
    closing.push({ text: '未观察到验证动作，建议补一步「跑一遍产出是否可用」的检查。', evidence: null });
  }
  sections.push({ heading: '收尾检查', items: closing });

  const looping = stages.length > 0 ? stages[0].loops : 0;
  const note = [
    '这是按本次实际发生的过程归纳的草稿，不是规范：请人工过一遍再决定是否写进 SKILL.md 或 AGENTS.md。',
    `依据：本${name === null ? '会话' : `技能（${name}）`}共 ${calls.length} 次工具调用，归纳为 ${stages.length} 个阶段${looping > 0 ? `；过程中有 ${looping} 次回到前面的阶段，说明实际是循环而非直线流程` : ''}。未观察到的步骤不会出现在这里。`,
  ];
  return { name, sections, note };
}

/**
 * Render a draft as markdown, for the text report and for copying.
 *
 * @param {object} draft - from `buildSopDraft`.
 * @returns {string} markdown.
 */
export function sopToMarkdown(draft) {
  const lines = [`### 流程草稿${draft.name === null ? '' : `：${draft.name}`}`];
  for (const line of draft.note) lines.push(`> ${line}`);
  for (const section of draft.sections) {
    lines.push('', `**${section.heading}**`);
    for (const item of section.items) {
      lines.push(`- ${item.text}${item.evidence === null ? '' : `\n  - 依据：${item.evidence}`}`);
    }
  }
  return lines.join('\n');
}

/**
 * Derive the skill summaries and the process draft.
 *
 * Suggestions themselves come from `rules.js`; this module only recognises
 * skill runs (so the report can scope the rules to one skill) and drafts the
 * procedure that was actually observed.
 *
 * @param {object} input - `{ report, summary, calls, todos, fmt }`.
 * @returns {{ suggestions: object[], skillRuns: object[], sop: object | null }} the advice.
 */
export function deriveAdvice({ calls = [], todos = null, fmt }) {
  const list = Array.isArray(calls) ? calls : [];
  const skillRuns = detectSkillRuns(list).map((run) => ({
    name: run.name,
    source: run.source,
    callIds: run.calls.map((call) => call.callId),
    ...deriveInner(run.calls),
  }));
  return {
    suggestions: [],
    skillRuns,
    sop: list.length > 0 ? buildSopDraft({ calls: list, name: skillRuns[0]?.name ?? null, todos, fmt }) : null,
  };
}

/**
 * Size of one skill run: calls, files touched, failures and summed call time.
 * The concrete "change this" points are filled in by the report from the rule
 * set, scoped to this run's calls.
 *
 * @param {object[]} calls - calls inside the skill window.
 * @returns {object} `{ calls, files, failures, ms, points }`.
 */
function deriveInner(calls) {
  const hot = hotFiles(calls);
  return {
    calls: calls.length,
    files: hot.length,
    failures: calls.filter((call) => call.status === 'error').length,
    ms: calls.reduce((total, call) => total + (call.ms ?? 0), 0),
    points: [],
  };
}
