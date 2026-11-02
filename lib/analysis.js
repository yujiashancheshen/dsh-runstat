/**
 * 云端深度分析：提示词、严格校验、结果落盘。
 *
 * 分工是刻意的：**本地整理逐步日志并做简单预判，哪些步骤该改由模型判断。** 所以这里
 *
 * 1. 把 {@link module:@local/dsh-runstat/digest} 组装好的摘要原样贴进提示词，
 *    写明重点检查的环节（脚本替代模型、合并、批量、重复、多余检查、固化流程），
 *    并要求模型只引用日志里真实出现的事实；
 * 2. 要求严格 JSON 输出，字段名与面板现有字段一致（`priority`/`title`/`where`/
 *    `evidence`/`action`/`saving`/`needsVerification`），回来逐条校验，不合格的
 *    条目丢掉并计数，绝不"差不多就显示"；
 * 3. 结果写进 `$DSH_HOME/runstat/analysis.json`（同步读写、失败即忽略），
 *    这样面板在投影重建时也能拿到它 —— 平台的持久事件类型是封闭集合，
 *    插件无法自己追加一种事件，落盘是唯一可持久的路子。
 *
 * 本次分析自身的耗时与 Token 只记在记录里、由报告单列，绝不混进被分析任务的
 * 统计，也不会再次触发复盘（需求文档第 74 行）。
 *
 * @module @local/dsh-runstat/analysis
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** 最多接受的建议条数（面板读起来不至于失控）。 */
export const MAX_ANALYSIS_ITEMS = 8;

/** 单条改动草稿的字符上限。 */
const DRAFT_MAX_CHARS = 1200;

/** 提示词里附带的原始返回保留长度（只作调试留痕，不展示）。 */
const RAW_KEEP_CHARS = 2000;

/** 存储保留的条目数。 */
const KEEP_ENTRIES = 40;

/** 合法的优先级。 */
const PRIORITIES = Object.freeze(['P0', 'P1', 'P2']);

/** 合法的建议去向（与 rules.js 的 DESTINATION 取值一致）。 */
const DESTINATIONS = Object.freeze(['persist-to-skill', 'new-skill', 'config', 'reusable-prompt']);

/**
 * 存储路径。`RUNSTAT_ANALYSIS` 可覆盖（测试用），否则 `$DSH_HOME/runstat/analysis.json`。
 *
 * @param {object} [env] - 环境变量。
 * @returns {string} 路径。
 */
export function analysisPath(env = process.env) {
  if (typeof env.RUNSTAT_ANALYSIS === 'string' && env.RUNSTAT_ANALYSIS.length > 0) return env.RUNSTAT_ANALYSIS;
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.length > 0 ? env.DSH_HOME : join(homedir(), '.dsh');
  return join(home, 'runstat', 'analysis.json');
}

/**
 * `/runstat digest` 预览文件的路径：与存储同目录，便于一起清理。
 *
 * @param {object} [env] - 环境变量。
 * @returns {string} 路径。
 */
export function digestPreviewPath(env = process.env) {
  return join(dirname(analysisPath(env)), 'last-digest.json');
}

/**
 * 把将要发送的摘要写到磁盘，供人核对（返回值是路径；写不动就返回 null）。
 *
 * @param {string} text - 摘要正文。
 * @param {object} [env] - 环境变量。
 * @returns {string | null} 路径或 null。
 */
export function writeDigestPreview(text, env = process.env) {
  const path = digestPreviewPath(env);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${text}\n`, 'utf8');
    return path;
  } catch {
    return null;
  }
}

/**
 * 一条分析记录的键：会话 + 任务开始时间（同一会话里的下一次任务是新键）。
 *
 * @param {string} sessionId - 会话 id。
 * @param {number} taskStartTime - 任务开始时间。
 * @returns {string} 键。
 */
export function analysisKey(sessionId, taskStartTime) {
  return `${sessionId ?? 'unknown'}@${typeof taskStartTime === 'number' ? taskStartTime : 0}`;
}

/**
 * 读取存储。
 *
 * @param {string} [path] - 路径，默认取 {@link analysisPath}。
 * @returns {{ v: number, entries: Record<string, object> }} 存储内容。
 */
export function readAnalyses(path = analysisPath()) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && parsed.entries !== null && typeof parsed.entries === 'object') return parsed;
  } catch {
    /* 文件不存在或读不动：当作空 */
  }
  return { v: 1, entries: {} };
}

/**
 * 写入一条记录并裁剪总量。任何失败都被吞掉：没有存储只是少了模型建议。
 *
 * @param {string} key - {@link analysisKey} 的结果。
 * @param {object} record - 分析记录。
 * @param {string} [path] - 路径。
 * @returns {boolean} 是否写入成功。
 */
export function writeAnalysis(key, record, path = analysisPath()) {
  try {
    const store = readAnalyses(path);
    store.v = 1;
    store.entries[key] = record;
    const kept = Object.entries(store.entries)
      .sort((left, right) => (right[1]?.at ?? 0) - (left[1]?.at ?? 0))
      .slice(0, KEEP_ENTRIES);
    store.entries = Object.fromEntries(kept);
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(store)}\n`, 'utf8');
    renameSync(temporary, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取一条记录。
 *
 * @param {string} key - 键。
 * @param {string} [path] - 路径。
 * @returns {object | null} 记录。
 */
export function readAnalysis(key, path = analysisPath()) {
  const entry = readAnalyses(path).entries[key];
  return entry === undefined ? null : entry;
}

/**
 * 渲染提示词。
 *
 * 输出 schema 用面板的字段名（不是中文），这样校验与回填不需要名字映射。
 *
 * @param {object} input - 输入。
 * @param {string} input.digestText - 摘要正文（JSON 文本）。
 * @param {'skill' | 'chat'} [input.runKind] - 任务分类。
 * @param {string[]} [input.skillNames] - 识别到的技能名列表。
 * @param {string[]} [input.caveats] - 本地报告已经声明的口径。
 * @returns {string} 提示词。
 */
export function buildAnalysisPrompt({ digestText, runKind = 'chat', skillNames = [], caveats = [] }) {
  const isSkill = runKind === 'skill';
  const target = isSkill
    ? `本次是一次技能执行，识别到的技能：${skillNames.join('、')}。建议要落到这些技能上：改它们的 SKILL.md 哪一段、在 scripts/ 里加或改哪个脚本；一个任务跑了多个技能就一起看。`
    : '本次是普通会话或一次性任务（未识别到技能）。不要把它当成会反复执行的流程去“固化成脚本/模板/技能”；重点是把反复出现的约定和值得复用的部分沉淀成配置、提示词或新技能。';
  const focus = isSkill
    ? [
        '1. 能不用大模型的：确定性的处理（数据采集、格式转换、筛选统计、拼装固定结构的文件、按模板渲染）是不是让模型在做，或者让模型现写临时脚本？应改成技能里的固定脚本，模型只给参数。',
        '2. 可以合并的步骤：互不依赖的读取、查询、修改被拆成多次往返的；同一文件分多步各改一处的；能在一个脚本里一次做完的。',
        '3. 单条可以改批量的：同一类对象（多个文件、多个人、多条记录）被逐个处理的。',
        '4. 重复与重新摸索：同一命令、同一读取、同一段流程做了多遍；每次执行开头都要重新准备的探索动作。',
        '5. 不必要的检查与返工：做完后又反复核对、输出被截断、校验不过来回改的。',
        '6. 需要模型判断的部分能否缩小上下文：改由脚本按条目调用模型，或交给子 Agent，只把结论带回主会话。',
      ]
    : [
        '1. 反复出现的用户要求/偏好：从「每轮用户要求」里找出被反复强调、反复纠正的语言、格式、目录、网络、权限、命名等约定，把它们提炼成可写进配置（AGENTS.md、CLAUDE.md、插件配置、系统代理等）的建议，draft 给一段可直接粘贴的配置文本。',
        '2. 值得以后复用的部分：某个子流程以后还会用到，可以建议做成一个新技能，或给一段以后做同类任务时可直接复用的提示词。',
      ];
  const lines = [
    '你是 Agent 工作流的优化顾问。下面是一次 Agent 任务的执行记录：本地统计的数字、本地规则发现的线索，以及逐步日志（每步模型花了多久、输出多少、发出了哪些命令或工具调用、结果如何）。',
    '',
    `目标：${isSkill ? '让这个技能下次执行得更快、更省 Token' : '把这次执行里反复出现的、以后还能复用的东西沉淀成配置、提示词或技能'}。${target}`,
    '',
    '请逐步阅读日志，重点检查下面这些环节（不限于此）：',
    ...focus,
    '',
    '要求：',
    '- 「本地线索」和「本地规则的初步判断」只是提示，可能有误判。你要结合日志自己判断，可以采纳、修正或否定。',
    '- 每条建议必须引用日志里真实出现的轮号、步骤号、命令、文件名或数字作为 evidence，不得编造。',
    '- destination 从下面选一个，指明这条建议让读者做什么：',
    '  · persist-to-skill：固化到技能（改 SKILL.md 哪一段、scripts/ 加或改哪个脚本）——只有本次识别到技能时才可用。',
    '  · new-skill：把某个以后还会用到的子流程做成一个新技能。',
    '  · config：写进配置（AGENTS.md / CLAUDE.md / 插件配置 / 系统代理 / 目录约定等）。',
    '  · reusable-prompt：给一段以后做同类任务时可直接复用的提示词。',
    '- 本次是普通会话/一次性任务时，禁止 destination=persist-to-skill；优先给 config（从最近几轮用户要求里提炼反复强调的偏好）和 reusable-prompt。',
    '- action 写清楚具体怎么改：改哪个文件或哪一步、改成什么样，不要写「建议优化」这类空话。',
    '- draft 给可直接粘贴的改动草稿：config 给一段可直接粘进配置文件的文本；reusable-prompt 给一段可直接复制的提示词；persist-to-skill / new-skill 给 SKILL.md 片段或脚本用法；控制在 15 行以内；给不出就设为 null。',
    '- category 从下面选一个：脚本替代模型、合并步骤、单条改批量、去掉重复、减少返工、缩小上下文、配置建议、可复用提示词、固化技能。',
    '- priority：P0 改动最大、收益最大；P1 改单个步骤；P2 小的配置或习惯调整。',
    '- saving 只在说得清依据时才给，例如「省掉第 1 轮第 3–6 步共 4 次往返，这几步模型合计 12 秒」；说不清就设为 null。标为异常的步骤耗时不要算进去。',
    '- 拿不准的写进 needsVerification。',
    '- 最多 8 条，按收益从大到小排序。宁缺毋滥，没有值得改的就返回空数组。',
    '- 只输出严格 JSON，不要 Markdown 代码围栏，不要任何解释文字。字段名用下面这套英文名：',
    '',
    '{"suggestions":[{"priority":"P0","destination":"config","category":"配置建议","title":"一句结论","where":"位置（轮号/步骤号/文件名）","evidence":["日志里的具体事实"],"action":"具体怎么改","draft":"改动草稿或 null","saving":{"ms":0,"tokens":0,"basis":"依据"},"needsVerification":"仍需确认什么（可省略）"}]}',
    '',
    ...(caveats.length === 0 ? [] : ['统计口径（必须遵守）：', ...caveats.map((line) => `- ${line}`), '']),
    '执行记录：',
    digestText,
  ];
  return lines.join('\n');
}

/**
 * 截断字符串。
 *
 * @param {unknown} value - 任意值。
 * @param {number} max - 上限。
 * @returns {string | null} 结果。
 */
function clipText(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/gu, ' ').trim();
  if (text === '') return null;
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * 改动草稿：保留换行（它通常是一段 SKILL.md 或脚本用法），只限总长。
 *
 * @param {unknown} value - 模型给的草稿。
 * @returns {string | null} 草稿。
 */
function clipDraft(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
  if (text === '' || text === 'null') return null;
  return text.length <= DRAFT_MAX_CHARS ? text : `${text.slice(0, DRAFT_MAX_CHARS - 1)}…`;
}

/**
 * 归一化 saving：没有依据就不给数字。
 *
 * @param {unknown} value - 模型给的 saving。
 * @returns {object | null} 归一化结果。
 */
function normaliseSaving(value) {
  if (value === null || value === undefined || typeof value !== 'object') return null;
  const basis = clipText(value.basis, 200);
  const ms = typeof value.ms === 'number' && Number.isFinite(value.ms) && value.ms > 0 ? Math.round(value.ms) : null;
  const tokens = typeof value.tokens === 'number' && Number.isFinite(value.tokens) && value.tokens > 0 ? Math.round(value.tokens) : null;
  if (basis === null || (ms === null && tokens === null)) return null;
  return { ms, tokens, basis };
}

/**
 * 严格校验模型返回的 JSON。
 *
 * 不合格的条目**丢掉并计数**，不做「差不多就显示」的修补：面板上的每条建议都
 * 必须能追溯到证据。
 *
 * @param {string} text - 模型返回的文本。
 * @returns {{ suggestions: object[], dropped: number, error: string | null }} 校验结果。
 */
export function parseAnalysis(text) {
  const raw = typeof text === 'string' ? text : '';
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(raw);
  const body = (fenced === null ? raw : fenced[1]).trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return { suggestions: [], dropped: 0, error: '模型返回里没有 JSON 对象' };

  let parsed;
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch (error) {
    return { suggestions: [], dropped: 0, error: `模型返回的 JSON 无法解析：${error instanceof Error ? error.message : String(error)}` };
  }

  const list = Array.isArray(parsed?.suggestions) ? parsed.suggestions : [];
  const suggestions = [];
  let dropped = 0;
  for (const item of list) {
    const priority = typeof item?.priority === 'string' ? item.priority.trim().toUpperCase() : '';
    const destination = typeof item?.destination === 'string' ? item.destination.trim() : '';
    const title = clipText(item?.title, 80);
    const action = clipText(item?.action, 400);
    const evidence = (Array.isArray(item?.evidence) ? item.evidence : []).map((line) => clipText(line, 200)).filter((line) => line !== null).slice(0, 6);
    if (!PRIORITIES.includes(priority) || !DESTINATIONS.includes(destination) || title === null || action === null || evidence.length === 0 || suggestions.length >= MAX_ANALYSIS_ITEMS) {
      dropped += 1;
      continue;
    }
    suggestions.push({
      id: `model-${suggestions.length + 1}`,
      source: 'model',
      priority,
      destination,
      category: clipText(item?.category, 12),
      title,
      where: clipText(item?.where, 80),
      evidence,
      action,
      draft: clipDraft(item?.draft),
      saving: normaliseSaving(item?.saving),
      needsVerification: clipText(item?.needsVerification, 200),
    });
  }
  return { suggestions, dropped, error: null };
}

/**
 * 取一个可选服务（没有该服务不是错误）。
 *
 * @param {object} ctx - 插件上下文。
 * @param {string} name - 服务名。
 * @returns {any} 服务或 undefined。
 */
function optionalService(ctx, name) {
  const get = ctx?.get;
  if (typeof get !== 'function') return undefined;
  try {
    return get.call(ctx, name) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * 让当前模型对摘要做一次深度分析。
 *
 * 单次请求、无工具：模型不接触日志，只面对本地组装好的摘要。
 *
 * @param {object} input - 输入。
 * @param {object} input.ctx - 插件上下文。
 * @param {object} input.session - 会话（用于取当前模型路由）。
 * @param {{ text: string, chars: number, trimmed: string[] }} input.digest - 摘要。
 * @param {'skill' | 'chat'} [input.runKind] - 任务分类。
 * @param {string[]} [input.skillNames] - 识别到的技能名列表。
 * @param {string[]} [input.caveats] - 本地口径。
 * @param {AbortSignal} [input.signal] - 取消信号。
 * @returns {Promise<object>} 分析记录（含失败情形，绝不抛出）。
 */
export async function runAnalysis({ ctx, session, digest, runKind = 'chat', skillNames = [], caveats = [], signal }) {
  const started = Date.now();
  const base = {
    ok: false,
    at: Date.now(),
    digestChars: digest?.chars ?? 0,
    trimmed: Array.isArray(digest?.trimmed) ? digest.trimmed : [],
    digestText: typeof digest?.text === 'string' ? digest.text : '',
  };
  try {
    const llm = optionalService(ctx, 'llm');
    if (llm === undefined || typeof llm.prepareCall !== 'function') throw new Error('llm 服务不可用');

    // 优先用会话当前的路由（被分析任务真正用的模型），再退回默认选择。
    const route = typeof session?.requestHeader === 'function' ? session.requestHeader()?.config : undefined;
    const selection = route ?? optionalService(ctx, 'agentDefaultModel')?.currentSelection?.();
    const provider = selection?.provider;
    const model = selection?.model;
    if (typeof provider !== 'string' || typeof model !== 'string') throw new Error('无法确定当前模型');

    const prepared = await llm.prepareCall({ provider, model }, signal);
    const prompt = buildAnalysisPrompt({ digestText: base.digestText, runKind, skillNames, caveats });
    const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];

    let text = '';
    let usage;
    let finish;
    for await (const chunk of prepared.stream({ ...prepared.config, messages, signal })) {
      if (chunk?.type === 'text-delta') text += typeof chunk.text === 'string' ? chunk.text : '';
      else if (chunk?.type === 'usage') usage = chunk.usage;
      else if (chunk?.type === 'finish') finish = chunk.reason;
    }
    if (finish !== undefined && finish?.kind !== 'stop') throw new Error(`模型未正常结束（${finish?.kind ?? '未知'}）`);
    if (text.trim() === '') throw new Error('模型返回了空内容');

    const parsed = parseAnalysis(text);
    if (parsed.error !== null) throw new Error(parsed.error);

    return {
      ...base,
      ok: true,
      provider,
      model,
      ms: Date.now() - started,
      tokensTotal: typeof usage?.totalTokens === 'number' ? usage.totalTokens : (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0),
      usageMissing: usage === undefined,
      suggestions: parsed.suggestions,
      dropped: parsed.dropped,
      raw: text.trim().slice(0, RAW_KEEP_CHARS),
    };
  } catch (error) {
    return {
      ...base,
      ok: false,
      ms: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}