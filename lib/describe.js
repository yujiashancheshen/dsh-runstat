/**
 * Rule-based, model-free descriptions of what a tool call does and what it
 * returned.
 *
 * Everything here echoes the call's own arguments and the tool's own output —
 * nothing is inferred about intent. The point is that a log row reads
 * "运行测试 npm test → 退出码 0" instead of "bash 成功".
 *
 * Raw arguments are never returned or stored by callers: only the derived
 * one-line description, a command class, and (for ad-hoc scripts) a
 * fingerprint of the script's *shape* with literals stripped out.
 *
 * @module @local/dsh-runstat/describe
 */

/** Longest description kept, in characters. */
const DESC_MAX = 72;
/** Longest outcome kept, in characters. */
const OUTCOME_MAX = 72;

/**
 * Command classes. `script` is the one the advice engine cares most about: a
 * script the model wrote on the spot instead of calling a saved one.
 */
export const CMD_CLASS = {
  SCRIPT: 'script',
  TEST: 'test',
  BUILD: 'build',
  INSTALL: 'install',
  GIT: 'git',
  SEARCH: 'search',
  VIEW: 'view',
  NETWORK: 'network',
  RUN: 'run',
  FILE: 'file',
  WAIT: 'wait',
  OTHER: 'other',
};

/** Chinese label per class. */
export const CMD_CLASS_LABEL = {
  script: '临时脚本',
  test: '运行测试',
  build: '构建',
  install: '安装依赖',
  git: 'Git',
  search: '搜索',
  view: '查看',
  network: '网络请求',
  run: '运行脚本',
  file: '文件操作',
  wait: '等待',
  other: '命令',
};

/**
 * @param {string} value - text.
 * @param {number} max - maximum characters.
 * @returns {string} the collapsed, clamped text.
 */
function clamp(value, max) {
  const collapsed = String(value).replace(/\s+/gu, ' ').trim();
  return collapsed.length > max ? `${collapsed.slice(0, max)}…` : collapsed;
}

/**
 * @param {string} value - a path.
 * @returns {string} its last segment.
 */
function base(value) {
  const trimmed = String(value).replace(/["']/gu, '').replace(/\/+$/u, '');
  const cut = trimmed.lastIndexOf('/');
  return cut < 0 ? trimmed : trimmed.slice(cut + 1);
}

/**
 * @param {string} text - text.
 * @returns {number} number of lines (0 for empty).
 */
function lineCount(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  return text.split('\n').length;
}

/**
 * @param {number} chars - a character count.
 * @returns {string} a compact size, e.g. `8.2K 字符`.
 */
export function formatChars(chars) {
  if (!Number.isFinite(chars) || chars <= 0) return '0 字符';
  if (chars < 1000) return `${chars} 字符`;
  if (chars < 100_000) return `${(chars / 1000).toFixed(1)}K 字符`;
  return `${Math.round(chars / 1000)}K 字符`;
}

/**
 * Parse the raw JSON argument string of a tool call.
 *
 * @param {unknown} raw - the raw arguments.
 * @returns {object} the parsed object, or `{}`.
 */
export function parseArguments(raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ */
/* shell commands                                                      */
/* ------------------------------------------------------------------ */

/** Matches an inline script: heredoc into an interpreter, or `-c` / `-e`. */
const INLINE_SCRIPT = [
  /\b(python3?|node|ruby|perl|bash|sh|zsh|deno|bun|php)\b[^\n|;&]*<<-?\s*['"]?(\w+)['"]?/u,
  /\b(python3?)\s+-c\s/u,
  /\b(node|deno|bun)\b[^\n|;&]*\s(-e|--eval|-p|--print)\s/u,
  /\b(perl|ruby)\s+-[a-zA-Z]*e\s/u,
];

/** `cat > file.py <<EOF` — the model writing a script file on the spot. */
const CAT_HEREDOC = /\bcat\s*>\s*(\S+)\s*<<-?\s*['"]?(\w+)['"]?/u;

/**
 * Pull an inline script out of a shell command: the interpreter and the body.
 *
 * @param {string} command - the full command.
 * @returns {{ interpreter: string, body: string } | null} the script, or null.
 */
export function inlineScriptOf(command) {
  if (typeof command !== 'string') return null;
  const written = CAT_HEREDOC.exec(command);
  const heredoc = written !== null ? [written[0], base(written[1]), written[2]] : INLINE_SCRIPT[0].exec(command);
  if (heredoc !== null) {
    heredoc.index = (written ?? heredoc).index;
    const marker = heredoc[2];
    const start = command.indexOf('\n', heredoc.index);
    if (start >= 0) {
      const rest = command.slice(start + 1);
      const end = new RegExp(`^\\s*${marker}\\s*$`, 'mu').exec(rest);
      const body = end === null ? rest : rest.slice(0, end.index);
      return { interpreter: heredoc[1], body };
    }
  }
  for (const pattern of INLINE_SCRIPT.slice(1)) {
    const match = pattern.exec(command);
    if (match === null) continue;
    // Take the quoted argument after the flag.
    const after = command.slice(match.index + match[0].length);
    const quoted = /^\s*(['"])([\s\S]*?)\1/u.exec(after);
    return { interpreter: match[1], body: quoted === null ? after : quoted[2] };
  }
  return null;
}

/**
 * A fingerprint of a script's *shape*: identical across runs that differ only in
 * paths, dates, numbers or string literals. Only the hash and the line count
 * leave this function — the script text itself is never kept.
 *
 * @param {string} body - the script body.
 * @returns {{ fp: string, lines: number }} the fingerprint.
 */
export function scriptFingerprint(body) {
  const normalized = String(body)
    .replace(/#[^\n]*|\/\/[^\n]*/gu, '') // line comments
    .replace(/(['"`])(?:\\.|(?!\1)[^\\\n])*\1/gu, 'S') // string literals
    .replace(/\b\d{4}-\d{2}-\d{2}\b/gu, 'D')
    .replace(/(?:~|\.{0,2})?\/[\w.\-/]+/gu, 'P') // paths
    .replace(/\b\d+(?:\.\d+)?\b/gu, 'N')
    .replace(/\s+/gu, ' ')
    .trim();
  return { fp: djb2(normalized), lines: lineCount(String(body).trim()) };
}

/**
 * @param {string} text - text.
 * @returns {string} a base-36 djb2 hash.
 */
function djb2(text) {
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0;
  return hash.toString(36);
}

/**
 * Strip directory bookkeeping (`cd x &&`) and leading env assignments.
 *
 * @param {string} command - the command.
 * @returns {string} the command that actually does the work.
 */
function coreCommand(command) {
  let text = String(command).trim();
  for (let guard = 0; guard < 4; guard += 1) {
    const stripped = text
      .replace(/^cd\s+(?:"[^"]*"|'[^']*'|(?:\\.|\S)+)\s*(?:&&|;)\s*/u, '')
      .replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|(?:\\.|\S)*)\s*(?:&&|;)?\s+)+/u, '')
      .replace(/^(?:sudo|nohup|time|nice|env|command)\s+/u, '')
      .replace(/^timeout\s+(?:-\S+\s+)*\d+[smh]?\s+/u, '');
    if (stripped === text) break;
    text = stripped;
  }
  return text;
}

/**
 * @param {string} segment - one command (no pipes).
 * @returns {string[]} whitespace tokens with surrounding quotes removed.
 */
function tokens(segment) {
  const out = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/gu;
  let match;
  while ((match = pattern.exec(segment)) !== null) out.push(match[1] ?? match[2] ?? match[3]);
  return out;
}

/**
 * The first non-flag argument after the program name.
 *
 * @param {string[]} parts - tokens.
 * @param {number} from - index to start at.
 * @returns {string | null} the argument, or null.
 */
function firstArg(parts, from = 1) {
  for (let index = from; index < parts.length; index += 1) {
    if (!parts[index].startsWith('-')) return parts[index];
  }
  return null;
}

const TEST_PATTERN = /\b(test|tests|spec|jest|vitest|pytest|mocha|ava|tap|go test|cargo test|run-tests|verify)\b/u;
const BUILD_PATTERN = /^(make|tsc|cargo build|go build|gradle|mvn|webpack|vite build|esbuild|rollup)\b|\b(run )?build\b/u;
const INSTALL_PATTERN = /^(npm (i|install|ci|add)|pnpm (i|install|add)|yarn( add| install)?$|pip3? install|brew install|apt(-get)? install|cargo add|go get|uv (pip )?(add|install))\b/u;
const SEARCH_PROGRAMS = new Set(['grep', 'rg', 'ag', 'ack', 'find', 'fd', 'locate', 'ugrep']);
const VIEW_PROGRAMS = new Set(['ls', 'cat', 'head', 'tail', 'sed', 'wc', 'pwd', 'tree', 'stat', 'file', 'du', 'df', 'less', 'bat', 'echo', 'which', 'type', 'env', 'date', 'jq', 'diff', 'awk', 'sort', 'uniq']);
const FILE_PROGRAMS = new Set(['mkdir', 'cp', 'mv', 'rm', 'touch', 'chmod', 'ln', 'tar', 'unzip', 'zip', 'zstd', 'gzip']);
const NETWORK_PROGRAMS = new Set(['curl', 'wget', 'http', 'ssh', 'scp', 'rsync']);
const RUNNERS = new Set(['node', 'python', 'python3', 'bash', 'sh', 'zsh', 'ruby', 'perl', 'deno', 'bun', 'tsx', 'ts-node']);

/**
 * Classify a shell command and describe it in one line.
 *
 * @param {string} command - the full shell command.
 * @returns {{ cls: string, desc: string, fp: string | null, scriptLines: number | null }} the description.
 */
export function describeCommand(command) {
  const raw = typeof command === 'string' ? command : '';
  const script = inlineScriptOf(raw);
  if (script !== null) {
    const { fp, lines } = scriptFingerprint(script.body);
    return {
      cls: CMD_CLASS.SCRIPT,
      desc: `${CMD_CLASS_LABEL.script} ${script.interpreter}（${lines} 行）`,
      fp,
      scriptLines: lines,
    };
  }

  const core = coreCommand(raw);
  // A multi-line shell program or a loop is a script too, just in shell.
  const shellLines = core.split('\n').filter((line) => line.trim().length > 0).length;
  if (shellLines >= 3 || /\b(for|while|until)\b[^\n]*;?\s*do\b|\bif\b[^\n]*;?\s*then\b/u.test(core)) {
    const { fp, lines } = scriptFingerprint(core);
    return { cls: CMD_CLASS.SCRIPT, desc: `${CMD_CLASS_LABEL.script} shell（${lines} 行）`, fp, scriptLines: lines };
  }
  const firstSegment = core.split(/\s*(?:\|\||&&|\||;)\s*/u)[0] ?? core;
  const parts = tokens(firstSegment);
  const program = base(parts[0] ?? '');
  const segments = core.split(/\s*(?:&&|;)\s*/u).filter((part) => part.length > 0);
  const more = segments.length > 1 ? ` 等 ${segments.length} 条` : '';
  const pick = (cls, detail) => ({
    cls,
    desc: clamp(`${CMD_CLASS_LABEL[cls]} ${detail}${more}`, DESC_MAX),
    fp: null,
    scriptLines: null,
  });

  if (program === '') return pick(CMD_CLASS.OTHER, '');
  if (program === 'sleep') return pick(CMD_CLASS.WAIT, `${parts[1] ?? ''}s`.replace(/([smh])s$/u, '$1'));
  if (program === 'git') return pick(CMD_CLASS.GIT, parts.slice(1, 3).join(' '));
  if (SEARCH_PROGRAMS.has(program)) {
    if (program === 'find' || program === 'fd') {
      const name = parts.indexOf('-name');
      const target = name >= 0 ? parts[name + 1] : firstArg(parts);
      return pick(CMD_CLASS.SEARCH, `文件 ${target ?? ''}`.trim());
    }
    const pattern = firstArg(parts);
    // The search root is the last argument that looks like a path.
    const rest = pattern === null ? [] : parts.slice(parts.indexOf(pattern) + 1).filter((part) => !part.startsWith('-'));
    const where = rest.reverse().find((part) => /^(?:[.~]|[\w.-]*\/)[\w./~-]*$|^[\w-]+\.[\w]+$/u.test(part)) ?? null;
    return pick(CMD_CLASS.SEARCH, `「${clamp(pattern ?? '', 30)}」${where === null || where === '.' ? '' : ` 于 ${base(where) || where}`}`);
  }
  if (program === 'sed' && /-n/u.test(firstSegment)) {
    const range = /'?(\d+),(\d+)p'?/u.exec(firstSegment);
    const file = parts[parts.length - 1];
    if (range !== null) return pick(CMD_CLASS.VIEW, `${base(file)} 第 ${range[1]}–${range[2]} 行`);
  }
  if (VIEW_PROGRAMS.has(program)) {
    const target = firstArg(parts);
    return pick(CMD_CLASS.VIEW, `${program}${target === null ? '' : ` ${base(target)}`}`);
  }
  if (FILE_PROGRAMS.has(program)) return pick(CMD_CLASS.FILE, clamp(firstSegment, 40));
  if (INSTALL_PATTERN.test(firstSegment)) return pick(CMD_CLASS.INSTALL, clamp(firstSegment, 40));
  if (TEST_PATTERN.test(firstSegment)) return pick(CMD_CLASS.TEST, clamp(firstSegment, 50));
  if (BUILD_PATTERN.test(firstSegment)) return pick(CMD_CLASS.BUILD, clamp(firstSegment, 40));
  if (NETWORK_PROGRAMS.has(program)) {
    const url = parts.find((part) => /^https?:/u.test(part));
    return pick(CMD_CLASS.NETWORK, url === undefined ? program : clamp(url.replace(/^https?:\/\//u, ''), 40));
  }
  if (RUNNERS.has(program)) {
    const target = firstArg(parts);
    return pick(CMD_CLASS.RUN, target === null ? program : `${program} ${base(target)}`);
  }
  if (/^\.{0,2}\//u.test(parts[0] ?? '')) return pick(CMD_CLASS.RUN, base(parts[0]));
  if (/^(npm|pnpm|yarn|npx|bunx)$/u.test(program)) return pick(CMD_CLASS.RUN, clamp(firstSegment, 40));
  return pick(CMD_CLASS.OTHER, clamp(firstSegment, 50));
}

/* ------------------------------------------------------------------ */
/* tool calls                                                          */
/* ------------------------------------------------------------------ */

/**
 * Describe one tool call from its name and arguments.
 *
 * @param {string} name - tool name.
 * @param {unknown} rawArguments - the raw JSON arguments.
 * @returns {{ desc: string, cls: string | null, fp: string | null, scriptLines: number | null }} the description.
 */
export function describeCall(name, rawArguments) {
  const args = parseArguments(rawArguments);
  const plain = (desc) => ({ desc: clamp(desc, DESC_MAX), cls: null, fp: null, scriptLines: null });
  const path = typeof args.file_path === 'string' ? args.file_path : typeof args.path === 'string' ? args.path : null;

  switch (name) {
    case 'bash':
    case 'shell':
    case 'run_command':
      return describeCommand(args.command ?? args.cmd ?? '');
    case 'read':
    case 'read_file': {
      if (path === null) return plain('读取文件');
      const offset = Number.isFinite(args.offset) ? args.offset : null;
      const limit = Number.isFinite(args.limit) ? args.limit : null;
      const range = offset !== null && limit !== null ? ` 第 ${offset}–${offset + limit - 1} 行` : offset !== null ? ` 自第 ${offset} 行` : '';
      return plain(`读取 ${base(path)}${range}`);
    }
    case 'write':
    case 'write_file':
      return plain(`写入 ${path === null ? '文件' : base(path)}（${lineCount(args.content)} 行）`);
    case 'edit':
    case 'edit_file':
    case 'str_replace': {
      const removed = lineCount(args.old_string ?? args.oldText);
      const added = lineCount(args.new_string ?? args.newText);
      return plain(`修改 ${path === null ? '文件' : base(path)} +${added}/−${removed} 行`);
    }
    case 'grep':
    case 'search':
      return plain(`搜索「${clamp(args.pattern ?? args.query ?? '', 30)}」${path === null ? '' : ` 于 ${base(path)}`}`);
    case 'glob':
      return plain(`查找文件 ${clamp(args.pattern ?? '', 40)}`);
    case 'web_fetch':
    case 'fetch':
      return plain(`抓取网页 ${clamp(String(args.url ?? '').replace(/^https?:\/\//u, ''), 50)}`);
    case 'web_search':
      return plain(`网页搜索「${clamp(args.query ?? '', 40)}」`);
    case 'todo_write': {
      const todos = Array.isArray(args.todos) ? args.todos : [];
      const done = todos.filter((todo) => todo?.status === 'completed').length;
      return plain(`更新待办 ${done}/${todos.length}`);
    }
    case 'ask_user_question': {
      const questions = Array.isArray(args.questions) ? args.questions : [];
      return plain(`向你提问 ${questions.length} 个问题`);
    }
    case 'subagent':
    case 'subagent_fork':
      return plain(`委派子 Agent：${clamp(args.description ?? args.prompt ?? '', 40)}`);
    case 'skill':
      return plain(`加载技能 ${clamp(args.name ?? args.skill ?? '', 40)}`);
    case 'job_output':
      return plain('查看后台任务输出');
    case 'job_kill':
      return plain('停止后台任务');
    case 'present':
      return plain(`交付 ${Array.isArray(args.files) ? args.files.length : 0} 个文件`);
    default: {
      const hint = args.description ?? args.objective ?? args.query ?? args.name ?? path;
      return plain(typeof hint === 'string' && hint.length > 0 ? `${name} ${hint}` : name);
    }
  }
}

/* ------------------------------------------------------------------ */
/* tool results                                                        */
/* ------------------------------------------------------------------ */

/**
 * @param {object | undefined} message - a tool result message.
 * @returns {string} its concatenated text.
 */
export function resultText(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
}

/**
 * @param {string} text - text.
 * @returns {number | null} the exit code reported in the text, if any.
 */
export function exitCodeOf(text) {
  const match = /exit code:?\s*(-?\d+)/iu.exec(String(text));
  return match === null ? null : Number(match[1]);
}

/**
 * The last meaningful line of a command's output: status trailers and blank
 * lines are skipped.
 *
 * @param {string} text - the output.
 * @returns {string | null} the line, or null.
 */
function lastLine(text) {
  const lines = String(text).split('\n').map((line) => line.trim());
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line.length === 0) continue;
    if (/^\[(status|stderr|stdout)\b/iu.test(line)) continue;
    // Closing brackets and separators say nothing about the result.
    if (!/[\p{L}\p{N}]{2,}/u.test(line)) continue;
    return line;
  }
  return null;
}

/**
 * Summarise what a tool call returned.
 *
 * @param {string} name - tool name.
 * @param {object} result - `{ message, meta, error, isError, cancelled }`.
 * @returns {{ outcome: string, exitCode: number | null }} the summary.
 */
export function describeOutcome(name, { message, meta, error, isError, cancelled }) {
  const text = resultText(message);
  const size = formatChars(text.length);
  if (cancelled) return { outcome: '已取消', exitCode: null };
  if (isError) {
    const reason = typeof error?.reason === 'string' && error.reason.length > 0 ? error.reason : (lastLine(text) ?? error?.code ?? '失败');
    return { outcome: `失败：${clamp(String(reason).replace(/^Error:\s*/u, ''), OUTCOME_MAX - 3)}`, exitCode: null };
  }

  switch (name) {
    case 'bash':
    case 'shell':
    case 'run_command': {
      if (/moved to background job/iu.test(text)) return { outcome: '超时转入后台运行', exitCode: null };
      const exitCode = exitCodeOf(text);
      const line = lastLine(text);
      const outputLines = text.length === 0 ? 0 : text.split('\n').filter((row) => row.trim().length > 0).length;
      const head = exitCode === null ? `${outputLines} 行输出` : `退出码 ${exitCode}`;
      return { outcome: clamp(line === null ? head : `${head}「${clamp(line, 40)}」`, OUTCOME_MAX), exitCode };
    }
    case 'read':
    case 'read_file': {
      const lines = Array.isArray(meta?.lines) ? meta.lines.length : typeof meta?.lines === 'number' ? meta.lines : null;
      const total = typeof meta?.totalLines === 'number' ? meta.totalLines : null;
      const span = lines === null ? '' : total !== null && total > lines ? `${lines}/${total} 行，` : `${lines} 行，`;
      return { outcome: `${span}${size}`, exitCode: null };
    }
    case 'write':
    case 'write_file':
      return { outcome: meta?.operation === 'create' ? '已新建' : '已覆盖', exitCode: null };
    case 'edit':
    case 'edit_file':
    case 'str_replace':
      return { outcome: `已修改 ${Array.isArray(meta?.diffs) ? meta.diffs.length : 1} 处`, exitCode: null };
    case 'todo_write':
    case 'present':
    case 'job_kill':
      return { outcome: clamp(lastLine(text) ?? '完成', OUTCOME_MAX), exitCode: null };
    default:
      return { outcome: size, exitCode: exitCodeOf(text) };
  }
}

/* ------------------------------------------------------------------ */
/* model output                                                        */
/* ------------------------------------------------------------------ */

/** Head length kept from reasoning and reply text. */
const HEAD_MAX = 90;

/**
 * The opening of the model's reasoning and reply for one response, plus their
 * full sizes. Only the opening is kept; the rest stays in the session log.
 *
 * @param {object | undefined} message - the assistant message.
 * @returns {{ reasoning: { head: string, chars: number } | null, text: { head: string, chars: number } | null, toolCalls: number }} the summary.
 */
export function describeResponse(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  let reasoning = '';
  let text = '';
  let toolCalls = 0;
  for (const part of content) {
    if (part?.type === 'reasoning' && typeof part.text === 'string') reasoning += part.text;
    else if (part?.type === 'text' && typeof part.text === 'string') text += part.text;
    else if (part?.type === 'tool-call') toolCalls += 1;
  }
  const pack = (value) => (value.trim().length === 0 ? null : { head: clamp(value, HEAD_MAX), chars: value.length });
  return { reasoning: pack(reasoning), text: pack(text), toolCalls };
}

/**
 * Opening of a user prompt.
 *
 * @param {object | undefined} data - `user/message` data.
 * @returns {string | null} the opening, or null.
 */
export function describePrompt(data) {
  const content = Array.isArray(data?.content) ? data.content : [];
  const text = content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join(' ');
  return text.trim().length === 0 ? null : clamp(text, 80);
}
