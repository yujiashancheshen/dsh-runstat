/**
 * 云端深度分析：提示词、严格校验、结果落盘。
 *
 * 分工是刻意的：**本地算事实，云端只做归因与改法。** 所以这里
 *
 * 1. 把 {@link module:@local/dsh-runstat/digest} 组装好的摘要原样贴进提示词，
 *    并要求模型不得重新统计、不得编造数字；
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
export const MAX_ANALYSIS_ITEMS = 6;

/** 提示词里附带的原始返回保留长度（只作调试留痕，不展示）。 */
const RAW_KEEP_CHARS = 2000;

/** 存储保留的条目数。 */
const KEEP_ENTRIES = 40;

/** 合法的优先级。 */
const PRIORITIES = Object.freeze(['P0', 'P1', 'P2']);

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
 * @param {string | null} [input.skillName] - 识别到的技能名。
 * @param {string[]} [input.caveats] - 本地报告已经声明的口径。
 * @returns {string} 提示词。
 */
export function buildAnalysisPrompt({ digestText, skillName = null, caveats = [] }) {
  const lines = [
    '你是 Agent 执行效率的分析助手。下面是一次任务在本地已经统计好的结构化事实（JSON）。数字由本地规则引擎从事件流折叠得出，已核对过。',
    '',
    '你的任务：**只做归因与改法**，不要重新统计，输出结构化建议。',
    '',
    '硬性要求：',
    '1. 不得编造任何数字。数据里没有的，写「未知」，绝不推测。',
    '2. 每条建议必须给 evidence，且只能引用下面 JSON 里真实出现的轮号、步骤号、工具名、文件名、失败原因或数字。引用不到的内容不许出现在建议里。',
    '3. 用 P0/P1/P2 分级：P0 改流程结构（把反复手工做的整段流程改成脚本或 SOP）；P1 改单个步骤（某个工具、某次读取、某个参数）；P2 微调（措辞、顺序、缓存前缀这类小改）。',
    '4. saving 只在你说得清依据时才给：`{"ms": 数字, "tokens": 数字, "basis": "依据"}`，basis 要写清是怎么算的（例如「省 3 次模型往返，按本任务首包中位 1.2 秒估算」）。说不清就把 saving 设为 null —— 宁可不给数字。',
    '5. 不确定的地方写进 needsVerification，不要把猜测写成结论。',
    '6. 「规则已给出的建议」里已经列出的条目不要重复；只有当你能补充新依据或修正它的结论时才写。',
    '7. 最多 6 条，按重要性排序。',
    '8. 只输出严格 JSON，不要 Markdown 代码围栏，不要任何解释文字。字段名必须用下面这套英文名，不要翻译成中文：',
    '',
    '{"suggestions":[{"priority":"P0","title":"一句结论","where":"位置（轮号/步骤号/文件名，可省略）","evidence":["支撑它的具体数字或事实"],"action":"下一步具体做什么","saving":{"ms":0,"tokens":0,"basis":"依据"},"needsVerification":"仍需确认什么（可省略）"}]}',
    '',
    `被分析的任务${skillName === null ? '' : `（技能：${skillName}）`}已经声明的口径（本地报告的限制，必须遵守）：`,
    ...(caveats.length === 0 ? ['（无）'] : caveats.map((line) => `- ${line}`)),
    '',
    '事实 JSON：',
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
    const title = clipText(item?.title, 80);
    const action = clipText(item?.action, 300);
    const evidence = (Array.isArray(item?.evidence) ? item.evidence : []).map((line) => clipText(line, 200)).filter((line) => line !== null).slice(0, 6);
    if (!PRIORITIES.includes(priority) || title === null || action === null || evidence.length === 0 || suggestions.length >= MAX_ANALYSIS_ITEMS) {
      dropped += 1;
      continue;
    }
    suggestions.push({
      id: `model-${suggestions.length + 1}`,
      source: 'model',
      priority,
      title,
      where: clipText(item?.where, 80),
      evidence,
      action,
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
 * @param {string | null} [input.skillName] - 技能名。
 * @param {string[]} [input.caveats] - 本地口径。
 * @param {AbortSignal} [input.signal] - 取消信号。
 * @returns {Promise<object>} 分析记录（含失败情形，绝不抛出）。
 */
export async function runAnalysis({ ctx, session, digest, skillName = null, caveats = [], signal }) {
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
    const prompt = buildAnalysisPrompt({ digestText: base.digestText, skillName, caveats });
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