/**
 * `@local/dsh-runstat` — browser half.
 *
 * Hand-written bundle: no build step, no npm dependency. The DSH client module
 * loader reads this file as raw bytes and evaluates it in the page, so it must
 * self-register through `window.__ModuleLoader__.load` using the package name as
 * its id. `react` and `react-dom` are required from the shell's platform seed
 * table. Anchoring and outside-dismiss are implemented locally so the bundle
 * never depends on DSH's internal client-ui packages: those change without
 * notice, and a throwing component blanks its slot entry.
 *
 * The entry registers on `conversation.composer.dock` — a `list` / `session`
 * slot with no owner props and no replace risk, sitting directly beneath the
 * input card next to the shipped `activity` and `usage` pills. That row is a
 * single non-wrapping centered flex line, so this entry follows the same shape
 * as its neighbours: a compact trigger pill plus a *portaled* detail panel
 * (anchored, Escape/outside-click dismissed). Nothing is ever expanded inside
 * the row, which is what keeps the dock line one line tall.
 *
 * All content comes from the `runstat` projection; the browser never folds
 * session events itself and never recomputes statistics.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-runstat',
  factory(require) {
    const React = require('react');
    const { createPortal } = require('react-dom');
    const h = React.createElement;

    /** Namespace for the locale dictionaries registered below. */
    const NS = 'runstat';

    /** Slash command owned by the Host half. */
    const COMMAND = '/runstat';

    const zh = {
      title: '运行状态',
      idle: '空闲',
      short_idle: '空闲',
      short_model: '等待模型',
      short_tool: '执行',
      short_thinking: '思考',
      short_replying: '输出回复',
      short_calling: '准备调用',
      short_first_byte: '等首包',
      short_stall: '流停顿',
      short_tools: '并行',
      short_approval: '等待审批',
      short_question: '等待回答',
      short_retry: '重试中',
      summary: '摘要',
      no_change: '（无需改动）',
      short_confirmed: '已复盘',
      short_waiting_user: '等你继续',
      short_analysing: '正在分析优化点…',
      waiting_model: '等待模型返回',
      running_tool: '正在执行工具',
      running_tools: '并行执行工具',
      waiting_approval: '等待用户审批',
      waiting_question: '等待用户回答',
      confirmed: '任务已确认完成',
      not_started: '本会话还没有任务（任务从第一条用户消息开始）',
      detail: '详情',
      collapse: '收起',
      confirm_done: '生成优化建议',
      confirming: '生成中…',
      model: '模型',
      tools: '工具',
      steps: '步骤',
      turns: '轮',
      elapsed: '耗时',
      failed: '失败',
      cancelled: '取消',
      retries: '重试',
      approvals: '审批',
      subagents: '子 Agent',
      tokens: 'Token',
      time_breakdown: '时间分解',
      process: '过程记录',
      retrospective: '复盘',
      suggestions: '优化建议',
      evidence: '依据',
      action: '建议',
      verify: '仍需验证',
      where: '位置',
      progress_batch: '本批',
      progress_eta: '预计',
      progress_todo: '待办',
      progress_done: '已完成',
      progress_left: '还剩',
      progress_tools_done: '工具已跑完，正在等模型返回',
      progress_tools_est: '本批还需约',
      progress_no_history: '剩余工具的时长估不出来（本会话还没有可参照的耗时历史）',
      progress_model_basis: '依据：本会话首 Token 平均等待',
      progress_basis: '依据',
      progress_in_progress: '进行中',
      progress_left_items: '还差',
      progress_all_done: '全部完成',
      progress_items: '项',
      progress_note: '估算只用已观测到的耗时，不含模型下一步的决定与网络排队；单个工具长时间阻塞时误差可以很大（实测有 2.4 小时的长尾），所以这里不给完成度百分比。',
      copied: '已复制',
      copy_failed: '复制失败，请手动选择',
      busy_tool: '工具忙碌（并行去重）',
      sum_tool: '工具累计经过（含重叠）',
      model_time: '模型调用',
      user_wait: '用户等待',
      unattributed: '未归属',
      parallel_note: '并行调用会重叠，占比一律使用去重后的忙碌时长',
      subagent_note: '面板不含子 Agent；/runstat done 可取得含子 Agent 的完整复盘',
      no_updates: '未收到更新',
      seconds: '秒',
      command_failed: '命令执行失败',
      attach_failed: '面板未能注册（插槽不可用）',
    };

    const en = {
      title: 'Run status',
      idle: 'Idle',
      short_idle: 'Idle',
      short_model: 'Waiting model',
      short_tool: 'Running',
      short_thinking: 'Thinking',
      short_replying: 'Replying',
      short_calling: 'Preparing calls',
      short_first_byte: 'Awaiting first byte',
      short_stall: 'Stalled',
      short_tools: 'Parallel',
      short_approval: 'Awaiting approval',
      short_question: 'Awaiting answer',
      short_retry: 'Retrying',
      summary: 'Summary',
      no_change: ' (no change needed)',
      short_confirmed: 'Reviewed',
      short_waiting_user: 'Your turn',
      short_analysing: 'Analysing…',
      waiting_model: 'Waiting for the model',
      running_tool: 'Running a tool',
      running_tools: 'Running tools in parallel',
      waiting_approval: 'Waiting for approval',
      waiting_question: 'Waiting for the user',
      confirmed: 'Task confirmed',
      not_started: 'No task yet (a task starts at the first user message)',
      detail: 'Details',
      collapse: 'Collapse',
      confirm_done: 'Generate advice',
      confirming: 'Generating…',
      model: 'Model',
      tools: 'Tools',
      steps: 'Steps',
      turns: 'turns',
      elapsed: 'Elapsed',
      failed: 'failed',
      cancelled: 'cancelled',
      retries: 'Retries',
      approvals: 'Approvals',
      subagents: 'Sub-agents',
      tokens: 'Tokens',
      unknown: 'unknown',
      time_breakdown: 'Time breakdown',
      process: 'Process record',
      retrospective: 'Retrospective',
      suggestions: 'Suggestions',
      evidence: 'Evidence',
      action: 'Action',
      verify: 'Unverified',
      where: 'Where',
      progress_batch: 'Batch',
      progress_eta: 'ETA',
      progress_todo: 'Plan',
      progress_done: 'done',
      progress_left: 'left:',
      progress_tools_done: 'tools finished, waiting for the model',
      progress_tools_est: 'about',
      progress_no_history: 'no duration history to estimate the remaining tools from',
      progress_model_basis: 'based on this session average first-token wait',
      progress_basis: 'based on',
      progress_in_progress: 'in progress',
      progress_left_items: 'left',
      progress_all_done: 'all done',
      progress_items: 'items',
      progress_note: 'Estimates use observed durations only: the model\'s next decision and network queueing are not predictable, and one blocked tool can throw them off by orders of magnitude. DSH has no incremental progress, so no completion percentage is shown.',
      busy_tool: 'Tools busy (parallel-deduplicated)',
      sum_tool: 'Tools summed (with overlap)',
      model_time: 'Model',
      user_wait: 'User wait',
      unattributed: 'Unattributed',
      parallel_note: 'Parallel calls overlap; all shares use the deduplicated busy time',
      subagent_note: 'The panel excludes sub-agents; /runstat done includes them',
      no_updates: 'no updates for',
      seconds: 's',
      command_failed: 'Command failed',
      attach_failed: 'Panel not registered (slot unavailable)',
    };

    /* ------------------------------------------------------------------ */
    /* formatting helpers                                                  */
    /* ------------------------------------------------------------------ */

    /**
     * Resolve a label, falling back to a literal when the dictionary is not
     * registered yet. Keeps the panel readable even if locale wiring changes.
     *
     * @param {Function} t - the injected translate function.
     * @param {string} key - dictionary key.
     * @param {string} fallback - literal to use when unavailable.
     * @returns {string} the label.
     */
    function label(t, key, fallback) {
      if (typeof t !== 'function') return fallback;
      try {
        const value = t(key);
        return typeof value === 'string' && value.length > 0 && value !== key ? value : fallback;
      } catch {
        return fallback;
      }
    }

    /**
     * @param {number} value - milliseconds.
     * @returns {string} a compact duration.
     */
    function duration(value) {
      const ms = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
      if (ms < 1000) return `${Math.round(ms)}ms`;
      const seconds = ms / 1000;
      if (seconds < 10) return `${seconds.toFixed(1)}s`;
      if (seconds < 60) return `${Math.round(seconds)}s`;
      const minutes = Math.floor(seconds / 60);
      const rest = Math.round(seconds - minutes * 60);
      if (minutes < 60) return rest === 0 ? `${minutes}m` : `${minutes}m${rest}s`;
      const hours = Math.floor(minutes / 60);
      return `${hours}h${minutes - hours * 60}m`;
    }

    /**
     * @param {number} value - a count.
     * @returns {string} a grouped integer.
     */
    /**
     * Label a suggestion's direction *other* than the group it is listed under.
     *
     * A suggestion that saves both time and tokens is listed once and tagged
     * here, so it never looks like two separate findings.
     *
     * @param {object} suggestion - the suggestion.
     * @param {string | null} groupAxis - the group's axis.
     * @returns {string | null} the tag, or null.
     */
    function secondaryAxis(suggestion, groupAxis) {
      const axes = Array.isArray(suggestion.axes) ? suggestion.axes : [];
      const extra = axes.find((axis) => axis !== groupAxis);
      if (extra === undefined) return null;
      const tags = { time: '同时省时', tokens: '同时省 token' };
      return tags[extra] === undefined ? null : `（${tags[extra]}）`;
    }

    /**
     * The element that *declares* the conversation width variables for `from`.
     *
     * It has to be the OUTERMOST ancestor still carrying the value, not the first
     * one that has it: custom properties inherit, so every descendant reports a
     * value. Taking the first hit stops at our own pill's wrapper — an element
     * that declares nothing and contains no message rows — and every measurement
     * derived from it is off by however far that wrapper sits from the real box.
     *
     * @param {Element | null} from - element to start from.
     * @param {Function} computed - `getComputedStyle`.
     * @returns {Element | null} the declaring element, or null.
     */
    function declaringScope(from, computed) {
      let scope = null;
      for (let node = from; node !== null && node !== undefined; node = node.parentElement ?? null) {
        const value = String(computed(node).getPropertyValue('--dsh-chat-content-width')).trim();
        if (value !== '') scope = node;
      }
      return scope;
    }

    /**
     * Resolve a width variable to pixels inside `scope`.
     *
     * A throw-away zero-height probe, so whatever the variable holds
     * (`clamp(...)`, `calc(... + 32px)`, a dragged px value, a nested var) the
     * browser resolves it for real rather than us parsing CSS.
     *
     * @param {Element | null} scope - the declaring element.
     * @param {Function} computed - `getComputedStyle`.
     * @param {Document} doc - document used to create the probe.
     * @param {string} name - the custom property to resolve.
     * @returns {number | null} the resolved width in px, or null.
     */
    function resolvedWidth(scope, computed, doc, name) {
      if (scope === null || scope === undefined || typeof scope.appendChild !== 'function') return null;
      const value = String(computed(scope).getPropertyValue(name)).trim();
      if (value === '') return null;
      const probe = doc.createElement('div');
      probe.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;height:0;width:${value}`;
      scope.appendChild(probe);
      let width = 0;
      try {
        width = probe.getBoundingClientRect().width;
      } finally {
        scope.removeChild(probe);
      }
      return width > 0 ? width : null;
    }

    /**
     * The nearest ancestor of `start` whose `max-width` cap resolves to exactly
     * `cap` px.
     *
     * Neither the conversation column nor the composer's card carries a stable
     * data hook, so the platform's own cap is what identifies each of them. An
     * ancestor that is merely narrow — a user's own bubble, capped at about 70%
     * of the column — is skipped naturally: its cap is not the target width.
     *
     * @param {Element | null} start - element to walk up from.
     * @param {Function} computed - `getComputedStyle`.
     * @param {number} cap - the resolved width to match, in px.
     * @returns {Element | null} the capped element, or null.
     */
    function cappedAncestorOf(start, computed, cap) {
      for (let node = start; node !== null && node !== undefined; node = node.parentElement ?? null) {
        const value = Number.parseFloat(computed(node).maxWidth);
        if (Number.isFinite(value) && Math.abs(value - cap) < 0.5) return node;
      }
      return null;
    }

    /** The platform's own markers for a text field, in preference order. */
    const TEXT_FIELD_SELECTOR = '[role="textbox"], [contenteditable="true"], textarea';

    /**
     * The composer's visible input box — the box the user types in, whose left
     * and right edges the panel must coincide with.
     *
     * Found through the text field rather than by guessing at hashed class names:
     * our own pill lives inside the composer, so walk up from the pill to the
     * nearest ancestor that holds a text field, then walk up from that field to
     * the first ancestor capped at the platform's own
     * `--dsh-composer-card-max-width`.
     *
     * @param {Element | null} from - our pill element.
     * @param {Function} computed - `getComputedStyle`.
     * @param {number} cardWidth - the resolved input box width in px.
     * @returns {Element | null} the input box, or null.
     */
    function inputBoxOf(from, computed, cardWidth) {
      let root = null;
      for (let node = from; node !== null && node !== undefined; node = node.parentElement ?? null) {
        if (typeof node.querySelector !== 'function') continue;
        if (node.querySelector(TEXT_FIELD_SELECTOR) !== null) {
          root = node;
          break;
        }
      }
      if (root === null) return null;
      const field = root.querySelector(TEXT_FIELD_SELECTOR);
      if (field === null || field === undefined) return null;
      return cappedAncestorOf(field, computed, cardWidth);
    }

    /**
     * Resolve the horizontal box the panel must take: the composer's input box,
     * so the panel's left lands on the input box's left and its right on the
     * input box's right — the whole panel then reads as one piece with the box
     * the user types in.
     *
     * The platform owns every width involved: the input box is
     * `--dsh-composer-card-max-width`, which the platform itself defines as
     * `calc(var(--dsh-chat-content-width) + 32px)`, and the user can drag the
     * conversation width. So nothing here is hard-coded — the variable is
     * resolved to pixels by the browser, and the real element carrying that cap
     * is measured.
     *
     * Deriving a position from a container's centre instead is what an earlier
     * version did and it does not hold: a container spans the whole conversation
     * area while the box it holds is centred inside it, so the centre lines
     * differ. Measuring the element's own edges is what makes the panel land on
     * it, whichever box that is.
     *
     * Degrades in two steps rather than throwing: the conversation column (the
     * panel as wide as the message content) when the input box cannot be
     * identified, then a derived centring when there is no column either.
     *
     * The globals are injected so this is testable without a browser.
     *
     * @param {Element | null | undefined} from - our pill element.
     * @param {object} [env] - `{ getComputedStyle, document }` overrides.
     * @returns {{ left: number, width: number } | null} the box, or null.
     */
    function measurePanelBox(from, env = {}) {
      const computed = env.getComputedStyle ?? (typeof getComputedStyle === 'function' ? getComputedStyle : null);
      const doc = env.document ?? (typeof document === 'undefined' ? null : document);
      if (computed === null || doc === null || from === null || from === undefined) return null;

      // Alignment is cosmetic: any failure here must degrade to the pill anchor,
      // never propagate — a throw inside a layout effect would take the whole
      // panel (and the pill with it) down.
      try {
        const scope = declaringScope(from, computed);
        if (scope === null) return null;

        // 1) The composer's input box.
        const cardWidth = resolvedWidth(scope, computed, doc, '--dsh-composer-card-max-width');
        if (cardWidth !== null) {
          const inputBox = inputBoxOf(from, computed, cardWidth);
          if (inputBox !== null && typeof inputBox.getBoundingClientRect === 'function') {
            const box = inputBox.getBoundingClientRect();
            if (box.width > 0) return { left: box.left, width: box.width };
          }
        }

        // 2) The conversation column. Searched inside the pill's own declaring
        //    scope, so a second conversation rendered elsewhere cannot be measured.
        const width = resolvedWidth(scope, computed, doc, '--dsh-chat-content-width');
        if (width === null) return null;
        if (typeof scope.querySelector === 'function') {
          const row = scope.querySelector('[data-chat-flow-key]');
          if (row !== null && row !== undefined) {
            const column = cappedAncestorOf(row, computed, width);
            if (column !== null) {
              const box = column.getBoundingClientRect();
              if (box.width > 0) return { left: box.left, width: box.width };
            }
          }
        }

        // 3) An empty conversation: no column on screen to align with, so derive
        //    the centring inside the declaring element.
        const rect = scope.getBoundingClientRect();
        if (!(rect.width > 0)) return null;
        return { left: rect.left + rect.width / 2 - width / 2, width };
      } catch {
        return null;
      }
    }

    /**
     * Fuse the measured box's horizontal geometry with the pill's vertical
     * position, producing the single anchor rect `useAnchoredPosition` consumes.
     *
     * Falls back to the pill's own rect when nothing could be measured, which is
     * exactly the previous anchored-to-the-pill behaviour.
     *
     * @param {Element | null} pill - our pill element.
     * @param {{ left: number, width: number } | null} box - measured panel box.
     * @returns {object | undefined} an anchor rect.
     */
    function panelAnchorRect(pill, box) {
      const pillRect = pill?.getBoundingClientRect();
      if (pillRect === undefined || pillRect === null) return undefined;
      if (box === null) return pillRect;
      return {
        x: box.left,
        y: pillRect.top,
        left: box.left,
        right: box.left + box.width,
        top: pillRect.top,
        bottom: pillRect.top,
        width: box.width,
        height: 0,
      };
    }

    /**
     * The panel's own style: the platform's placement plus the measured width.
     *
     * Split out so the rule is testable — in particular that an unmeasured box
     * keeps the stylesheet's fallback rather than writing a bogus width, and that
     * an unplaced panel stays in the hidden measuring state.
     *
     * @param {object | null} pos - placement from `useAnchoredPosition`.
     * @param {{ left: number, width: number } | null} box - measured panel box.
     * @returns {object} the style to apply.
     */
    function panelStyle(pos, box) {
      if (pos === null) return MEASURE_STYLE;
      return box === null ? pos : { ...pos, width: `${box.width}px` };
    }

    /**
     * Local stand-in for the platform's anchored-position hook.
     *
     * DSH's `@deepseek-ai/dsh-client-ui-primitives` is internal and changes
     * without notice (it was removed in 0.2.2-rc.2); depending on it crashes the
     * slot entry on upgrade. This keeps only what the panel needs: place the
     * fixed panel above the anchor, clamped into the viewport by `margin`.
     *
     * @param {object} options - `{ open, anchorRef, panelRef, side, gap, margin, getAnchorRect }`.
     * @returns {{ left: number, top: number } | null} the fixed position, or null while unplaced.
     */
    function useAnchoredPosition({ open, anchorRef, panelRef, side = 'top', gap = 0, margin = 0, getAnchorRect }) {
      const [pos, setPos] = React.useState(null);

      React.useLayoutEffect(() => {
        if (!open) {
          setPos(null);
          return undefined;
        }

        const measure = () => {
          const anchor =
            typeof getAnchorRect === 'function'
              ? getAnchorRect()
              : anchorRef.current?.getBoundingClientRect?.();
          const panel = panelRef.current;
          if (anchor === undefined || anchor === null || panel === null || panel === undefined) return;
          const doc = anchorRef.current?.ownerDocument ?? document;
          const view = doc.defaultView ?? window;
          const vw = view.innerWidth ?? doc.documentElement.clientWidth;
          const vh = view.innerHeight ?? doc.documentElement.clientHeight;
          const panelRect = panel.getBoundingClientRect();
          const panelWidth = panelRect.width || panel.offsetWidth;
          const panelHeight = panelRect.height || panel.offsetHeight;
          const rawTop = side === 'top' ? anchor.top - gap - panelHeight : anchor.bottom + gap;
          const left = Math.min(Math.max(margin, anchor.left), Math.max(margin, vw - margin - panelWidth));
          const top = Math.min(Math.max(margin, rawTop), Math.max(margin, vh - margin - panelHeight));
          setPos((prev) => (prev !== null && prev.left === left && prev.top === top ? prev : { left, top }));
        };

        measure();

        const view = anchorRef.current?.ownerDocument?.defaultView ?? window;
        const observers = [];
        const observe = (element) => {
          if (element === null || element === undefined || typeof ResizeObserver === 'undefined') return;
          const observer = new ResizeObserver(measure);
          observer.observe(element);
          observers.push(observer);
        };
        observe(anchorRef.current);
        observe(panelRef.current);
        view.addEventListener('scroll', measure, true);
        view.addEventListener('resize', measure);

        return () => {
          view.removeEventListener('scroll', measure, true);
          view.removeEventListener('resize', measure);
          for (const observer of observers) observer.disconnect();
        };
      }, [open, anchorRef, panelRef, side, gap, margin, getAnchorRect]);

      return pos;
    }

    /**
     * Local stand-in for the platform's outside-pointer-dismiss hook.
     * Closes when a pointerdown lands outside both the trigger and the panel.
     *
     * @param {object} anchorRef - trigger element ref.
     * @param {boolean} open - whether the panel is open.
     * @param {Function} setOpen - state setter.
     * @param {object} panelRef - panel element ref.
     */
    function useDismissOnOutsidePointer(anchorRef, open, setOpen, panelRef) {
      React.useEffect(() => {
        if (!open) return undefined;
        const onPointerDown = (event) => {
          if (!(event.target instanceof Node)) return;
          if (anchorRef.current?.contains(event.target) === true) return;
          if (panelRef.current?.contains(event.target) === true) return;
          setOpen(false);
        };
        document.addEventListener('pointerdown', onPointerDown);
        return () => document.removeEventListener('pointerdown', onPointerDown);
      }, [anchorRef, open, setOpen, panelRef]);
    }

    /**
     * Has the end of the currently revealed process record come into view?
     *
     * Pure geometry so the trigger is testable without a layout engine.
     *
     * @param {number} bodyBottom - the scrolling body's viewport bottom.
     * @param {number} sentinelTop - the sentinel's viewport top.
     * @param {number} margin - how close counts as "close enough".
     * @returns {boolean} whether to reveal another page.
     */
    function shouldRevealMore(bodyBottom, sentinelTop, margin) {
      if (!Number.isFinite(bodyBottom) || !Number.isFinite(sentinelTop)) return false;
      return sentinelTop <= bodyBottom + margin;
    }

    /**
     * Grow the revealed row count by one page, never past the total.
     *
     * @param {number} current - rows currently revealed.
     * @param {number} total - rows available.
     * @param {number} page - rows per page.
     * @returns {number} the next revealed count.
     */
    function nextVisibleCount(current, total, page) {
      const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
      const grown = (Number.isFinite(current) ? current : 0) + page;
      return Math.max(0, Math.min(safeTotal, grown));
    }

    /**
     * Clamp a tool hint to the dock row's budget.
     *
     * The host already collapses whitespace and caps at 90 characters; the row
     * needs something much shorter, and the full hint is still shown in the panel.
     *
     * @param {string} value - the hint.
     * @param {number} max - maximum characters.
     * @returns {string} the clamped hint.
     */
    function clampHint(value, max) {
      const collapsed = String(value).replace(/\s+/gu, ' ').trim();
      return collapsed.length > max ? `${collapsed.slice(0, max)}…` : collapsed;
    }

    function count(value) {
      return typeof value === 'number' && Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '0';
    }

    /**
     * @param {number | null} value - a share in `[0,1]`.
     * @returns {string} a percentage, or an explicit unknown.
     */
    function percent(value) {
      return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value * 100)}%` : '—';
    }

        /** @type {Record<string, string>} phase -> theme token. */
    const PHASE_TOKEN = {
      idle: 'var(--dsw-alias-state-idle-primary)',
      model: 'var(--dsw-alias-brand-primary)',
      retry: 'var(--dsw-alias-state-warn-primary)',
      tool: 'var(--dsw-alias-state-success-primary)',
      approval: 'var(--dsw-alias-state-warn-primary)',
      question: 'var(--dsw-alias-state-warn-primary)',
    };

    /** Phases in which a tool batch is meaningful to show. */
    const BATCH_PHASES = new Set(['tool', 'approval', 'question']);

    /** @type {Record<string, string>} timeline status -> theme token. */
    const STATUS_TOKEN = {
      ok: 'var(--dsw-alias-state-success-primary)',
      running: 'var(--dsw-alias-brand-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      waiting: 'var(--dsw-alias-state-warn-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      cancelled: 'var(--dsw-alias-label-tertiary)',
    };

    /* ------------------------------------------------------------------ */
    /* styles                                                              */
    /* ------------------------------------------------------------------ */

    /** Distance between the trigger's top edge and the panel's bottom. */
    const PANEL_GAP = 8;
    /** Viewport clamp keeps, matching the shipped dock panels. */
    const PANEL_MARGIN = 12;
    /**
     * Unplaced portal panel: hidden but laid out so the clamp measures real
     * dimensions (the `useAnchoredPosition` measure pass).
     */
    const MEASURE_STYLE = { visibility: 'hidden', left: 0, top: 0 };

    /** Style tag identity, using the platform's `data-plugin-css` convention. */
    const CSS_TAG = '@local/dsh-runstat/dock.css';

    /**
     * Dock CSS. Every value is mirrored from the shipped `StatsPills.module.css`
     * and `StatDialog.module.css`: those class names are private to their module,
     * so the rules are restated here against the same design tokens. This keeps
     * the trigger and panel visually indistinguishable from `activity` / `usage`,
     * including the `:hover` / `[aria-expanded]` states that inline styles
     * cannot express.
     */
    const CSS = `
.rs-anchor{min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));display:inline-flex}
.rs-pill{box-sizing:border-box;border-radius:var(--dsw-radius-sm);max-width:100%;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;background:0 0;border:none;align-items:center;gap:6px;padding:1px 8px;display:inline-flex}
button.rs-pill{cursor:pointer}
button.rs-pill:hover,button.rs-pill[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.rs-label{min-width:0;overflow:hidden;display:inline-flex;align-items:baseline;gap:5px}
.rs-seg-icon{flex:none;width:1em;text-align:center}
.rs-seg-action{flex:none}
.rs-seg-object{min-width:0;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.rs-seg-progress{flex:none}
.rs-seg-timer{flex:none;min-width:3.2em;text-align:right;font-variant-numeric:tabular-nums}
.rs-seg-note{flex:none;color:var(--dsw-alias-label-tertiary)}
.rs-panel{z-index:1100;box-sizing:border-box;border-radius:var(--dsw-radius-lg);background:color-mix(in srgb,var(--dsw-specific-menu) 80%,transparent);width:min(640px,100vw - 24px);max-height:min(86vh,1200px);display:flex;flex-direction:column;overflow:hidden;backdrop-filter:blur(18px) saturate(1.3);-webkit-backdrop-filter:blur(18px) saturate(1.3);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);cursor:default;border:.5px solid var(--dsw-alias-border-l2);font-size:12px;line-height:18px;position:fixed}
.rs-panel-head{flex:none;padding:12px 16px 10px;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.rs-panel-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:12px 16px 16px;display:flex;flex-direction:column;gap:12px}
.rs-title{color:var(--dsw-alias-label-primary);justify-content:space-between;align-items:baseline;gap:16px;font-weight:500;display:flex}
.rs-nav{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.rs-nav-chip{appearance:none;font:inherit;font-size:11px;line-height:18px;padding:0 8px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);background:rgba(127,127,127,.08);color:var(--dsw-alias-label-secondary);cursor:pointer}
.rs-nav-chip:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.rs-section{flex:none;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:rgba(127,127,127,.05);scroll-margin-top:4px}
.rs-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 12px;border-bottom:.5px solid var(--dsw-alias-border-l2);border-radius:10px 10px 0 0;background:rgba(127,127,127,.07)}
.rs-section-title{color:var(--dsw-alias-label-primary);font-weight:600;font-size:12px;display:flex;align-items:baseline;gap:8px;min-width:0}
.rs-section-sub{color:var(--dsw-alias-label-tertiary);font-weight:400;font-size:11px}
.rs-section-body{padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.rs-btn{appearance:none;font:inherit;font-size:12px;line-height:18px;padding:1px 10px;border-radius:6px;border:1px solid var(--rs-blue);background:transparent;color:var(--rs-blue);cursor:pointer;white-space:nowrap}
.rs-btn:hover{background:rgba(76,141,255,.12)}
.rs-btn[disabled]{opacity:.6;cursor:default}
.rs-btn-quiet{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.rs-advice-row{display:flex;align-items:baseline;gap:6px;padding:4px 6px;margin:0 -6px;border-radius:6px;cursor:pointer}
.rs-advice-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.rs-advice-title{flex:1 1 auto;min-width:0;color:var(--dsw-alias-label-primary)}
.rs-chip{flex:none;font-size:11px;line-height:16px;padding:0 6px;border-radius:4px;white-space:nowrap}
.rs-draft{margin:0;padding:6px 8px;border-radius:6px;background:rgba(127,127,127,.1);font-family:var(--dsw-font-mono,ui-monospace,Menlo,monospace);font-size:11px;line-height:16px;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary)}
.rs-panel{--rs-blue:#4c8dff;--rs-green:#2fbf71;--rs-orange:#f0a020;--rs-red:#f05050}
`;

    /** Inject the dock stylesheet once per page. */
    function ensureStyles() {
      if (typeof document === 'undefined') return;
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(CSS_TAG)}]`) !== null) return;
      const tag = document.createElement('style');
      tag.dataset.plugin = '@local/dsh-runstat';
      tag.dataset.pluginCss = CSS_TAG;
      tag.textContent = CSS;
      document.head.appendChild(tag);
    }

    const S = {
      strong: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 },
      dim: { color: 'var(--dsw-alias-label-tertiary)' },
      liveLine: {
        color: 'var(--dsw-alias-label-tertiary)',
        marginBottom: '10px',
      },
      section: { display: 'flex', flexDirection: 'column', gap: '4px' },
      sectionTitle: {
        color: 'var(--dsw-alias-label-primary)',
        fontWeight: 600,
        fontSize: '12px',
      },
      grid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
        gap: '2px 16px',
      },
      bar: {
        height: '6px',
        borderRadius: '3px',
        background: 'var(--dsw-alias-bg-layer-3)',
        overflow: 'hidden',
        display: 'flex',
      },
      barPart: { height: '100%' },
      legend: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px', color: 'var(--dsw-alias-label-tertiary)', fontSize: '11px', fontVariantNumeric: 'tabular-nums' },
      legendItem: { display: 'inline-flex', alignItems: 'center', gap: '5px' },
      legendSwatch: { width: '8px', height: '8px', borderRadius: '2px', flex: 'none' },
      // No cap and no scroller of its own: the panel body is the single scroll
      // layer, so a nested 150px viewport would be exactly the double scrolling
      // this layout removes.
      timeline: {
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
        fontVariantNumeric: 'tabular-nums',
      },
      mono: { fontVariantNumeric: 'tabular-nums' },
      // 可收起分区的标题按钮：外观与 sectionTitle 一致，但整体可点。
      sectionToggle: {
        appearance: 'none',
        background: 'none',
        border: '0',
        padding: '0',
        margin: '0',
        font: 'inherit',
        textAlign: 'left',
        cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary)',
        fontWeight: 600,
        fontSize: '12px',
      },
      groupTitle: {
        color: 'var(--dsw-alias-label-primary)',
        fontWeight: 600,
        fontSize: '12px',
        marginTop: '4px',
      },
      // 过程记录的加载哨兵：一旦进入正文可视区就展开下一页更早的记录。
      sentinel: {
        color: 'var(--dsw-alias-label-tertiary)',
        fontSize: '12px',
        paddingTop: '6px',
      },
      progress: {
        display: 'flex',
        flexDirection: 'column',
        gap: '3px',
        paddingBottom: '8px',
        marginBottom: '2px',
        borderBottom: '1px solid var(--dsw-alias-border-secondary, #e4e7ec)',
      },
      progressRow: { display: 'flex', gap: '8px', alignItems: 'baseline' },
      progressLabel: { flex: '0 0 auto', minWidth: '2.6em', color: 'var(--dsw-alias-label-tertiary)' },
      error: { color: 'var(--dsw-alias-state-error-primary)' },
      titleValue: {
        color: 'var(--dsw-alias-label-secondary)',
        fontVariantNumeric: 'tabular-nums',
        fontWeight: 400,
      },
      now: { display: 'flex', flexDirection: 'column', gap: '3px', marginBottom: '10px' },
      nowRow: { display: 'flex', gap: '8px', alignItems: 'baseline', minWidth: 0 },
      nowLabel: { flex: '0 0 auto', minWidth: '2.6em', color: 'var(--dsw-alias-label-tertiary)' },
      nowValue: { minWidth: 0, overflowWrap: 'anywhere', color: 'var(--dsw-alias-label-primary)' },
      equationMain: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600, fontSize: '13px', fontVariantNumeric: 'tabular-nums' },
      equationSub: { color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' },
      cards: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: '6px' },
      card: { padding: '6px 8px', borderRadius: '6px', border: '0.5px solid var(--dsw-alias-border-l2)' },
      cardLabel: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '11px' },
      cardValue: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600, fontSize: '14px', fontVariantNumeric: 'tabular-nums' },
      cardNote: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '11px' },
      adviceGroup: { display: 'flex', flexDirection: 'column', gap: '2px' },
      log: { display: 'flex', flexDirection: 'column', gap: '10px' },
      logTurn: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '8px', borderTop: '0.5px solid var(--dsw-alias-border-l2)' },
      logTurnFirst: { display: 'flex', flexDirection: 'column', gap: '6px' },
      sourceNote: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '11px', lineHeight: 1.5 },
      adviceItem: { display: 'flex', flexDirection: 'column' },
      caret: { flex: 'none', width: '1em', color: 'var(--dsw-alias-label-tertiary)' },
      priorityChip: {
        P0: { color: '#fff', background: '#f05050' },
        P1: { color: '#fff', background: '#f0a020' },
        P2: { color: 'var(--dsw-alias-label-secondary)', background: 'rgba(127,127,127,.18)' },
      },
      categoryChip: { color: '#4c8dff', border: '0.5px solid rgba(76,141,255,.6)' },
      savingChip: { color: '#2fbf71', background: 'rgba(47,191,113,.12)' },
      adviceDetail: { display: 'flex', flexDirection: 'column', gap: '4px', margin: '2px 0 6px 18px', paddingLeft: '10px', borderLeft: '2px solid var(--dsw-alias-border-l2)' },
      detailRow: { display: 'flex', gap: '8px', alignItems: 'baseline', minWidth: 0 },
      detailLabel: { flex: '0 0 3em', color: 'var(--dsw-alias-label-tertiary)' },
      detailValue: { flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere', color: 'var(--dsw-alias-label-secondary)' },
      evidenceList: { display: 'flex', flexDirection: 'column', gap: '1px' },
      headActions: { display: 'flex', gap: '6px', flex: 'none' },
      logTurnHead: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
      logEquation: { color: 'var(--dsw-alias-label-primary)', fontVariantNumeric: 'tabular-nums' },
      logStep: { display: 'flex', flexDirection: 'column', gap: '1px', paddingLeft: '8px', borderLeft: '2px solid var(--dsw-alias-border-l2)' },
      logStepHead: { color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' },
      logLine: { color: 'var(--dsw-alias-label-tertiary)', overflowWrap: 'anywhere' },
      logCall: { overflowWrap: 'anywhere' },
    };

    /* ------------------------------------------------------------------ */
    /* small presentational pieces                                         */
    /* ------------------------------------------------------------------ */

    /**
     * @param {{ label: string, value: string, tone?: string }} props - row props.
     * @returns {object} a labelled value.
     */
    function Stat({ label: text, value, tone }) {
      return h(
        'div',
        { style: { display: 'flex', gap: '6px', minWidth: 0 } },
        h('span', { style: S.dim }, text),
        h('span', { style: tone === undefined ? S.strong : { ...S.strong, color: tone } }, value),
      );
    }


    /**
     * A stacked bar of the non-overlapping time shares.
     *
     * @param {{ parts: { value: number, color: string, title: string }[], total: number }} props - bar props.
     * @returns {object} the bar.
     */
    function TimeBar({ parts, total }) {
      const safeTotal = total > 0 ? total : 1;
      return h(
        'div',
        { style: S.bar },
        parts.map((part, index) =>
          h('div', {
            key: index,
            title: `${part.title} ${duration(part.value)}`,
            style: {
              ...S.barPart,
              width: `${Math.min(100, (part.value / safeTotal) * 100)}%`,
              background: part.color,
            },
          }),
        ),
      );
    }

    /* ------------------------------------------------------------------ */
    /* live stream: transient model chunks                                 */
    /* ------------------------------------------------------------------ */

    /**
     * Nothing observed yet. `attached` says whether a live event source is
     * connected at all; without it the pill falls back to the projection's phase.
     */
    const STREAM_IDLE = Object.freeze({
      attached: false,
      attemptId: null,
      turn: null,
      step: null,
      phase: 'none',
      startedAt: null,
      firstAt: null,
      lastAt: null,
      reasoningChars: 0,
      textChars: 0,
      tail: '',
      tools: [],
    });

    /** Characters of the latest model output kept for the "现在" line. */
    const TAIL_MAX = 70;

    /**
     * @param {string} text - accumulated text.
     * @returns {string} its last line-ish tail, whitespace collapsed.
     */
    function tailOf(text) {
      const collapsed = String(text).replace(/\s+/gu, ' ');
      return collapsed.length > TAIL_MAX ? collapsed.slice(collapsed.length - TAIL_MAX) : collapsed;
    }

    /**
     * Fold one session event (durable or transient) into the live stream state.
     *
     * Transient `assistant/live-chunk` frames exist only on the client's live
     * connection — they are never written to the session log, which is why the
     * Host projection cannot tell "waiting for the first byte" from "receiving".
     *
     * @param {object} state - stream state.
     * @param {object} event - `{ type, data }`.
     * @param {number} now - receipt time, epoch ms.
     * @returns {object} the next state (same reference when unchanged).
     */
    function reduceStream(state, event, now) {
      const data = event?.data ?? {};
      switch (event?.type) {
        case 'step/start':
          return { ...STREAM_IDLE, attached: state.attached, turn: data.turn ?? null, step: data.step ?? null, phase: 'waiting', startedAt: now };
        case 'llm/retry-started':
          return { ...STREAM_IDLE, attached: state.attached, turn: state.turn, step: state.step, phase: 'waiting', startedAt: now };
        case 'assistant/message':
        case 'assistant/attempt':
          return state.phase === 'none' ? state : { ...state, phase: 'settled', lastAt: now };
        case 'step/end':
        case 'turn/end':
          return state.phase === 'none' ? state : { ...STREAM_IDLE, attached: state.attached };
        case 'assistant/live-chunk': {
          const chunk = data.chunk ?? {};
          let next =
            state.attemptId === data.attemptId
              ? state
              : {
                  ...STREAM_IDLE,
                  attached: state.attached,
                  attemptId: data.attemptId ?? null,
                  startedAt: state.turn === data.turn && state.step === data.step ? state.startedAt : null,
                };
          next = { ...next, turn: data.turn ?? next.turn, step: data.step ?? next.step, lastAt: now, firstAt: next.firstAt ?? now };
          const text = typeof chunk.text === 'string' ? chunk.text : '';
          switch (chunk.type) {
            case 'reasoning-delta':
              return {
                ...next,
                phase: 'thinking',
                reasoningChars: next.reasoningChars + text.length,
                tail: tailOf(next.phase === 'thinking' ? next.tail + text : text),
              };
            case 'text-delta':
              return {
                ...next,
                phase: 'replying',
                textChars: next.textChars + text.length,
                tail: tailOf(next.phase === 'replying' ? next.tail + text : text),
              };
            case 'tool-call-delta': {
              const tools = next.tools.slice();
              const index = typeof chunk.index === 'number' ? chunk.index : tools.length;
              const at = tools.findIndex((tool) => tool.index === index);
              const previous = at >= 0 ? tools[at] : { index, name: null, argsChars: 0 };
              const updated = {
                ...previous,
                name: typeof chunk.name === 'string' && chunk.name.length > 0 ? chunk.name : previous.name,
                argsChars: previous.argsChars + (typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta.length : 0),
              };
              if (at >= 0) tools[at] = updated;
              else tools.push(updated);
              return { ...next, phase: 'calling', tools };
            }
            case 'block-start': {
              const kind = chunk.blockType;
              if (kind === 'reasoning') return { ...next, phase: 'thinking', tail: next.phase === 'thinking' ? next.tail : '' };
              if (kind === 'text') return { ...next, phase: 'replying', tail: next.phase === 'replying' ? next.tail : '' };
              if (kind === 'tool-call') return { ...next, phase: 'calling' };
              return next;
            }
            default:
              return next;
          }
        }
        default:
          return state;
      }
    }

    /**
     * Fold one `eventSource` change.
     *
     * @param {object} state - stream state.
     * @param {object | undefined} change - `{ kind, entries? }`.
     * @param {number} now - receipt time.
     * @returns {object} the next state.
     */
    function applyStreamChange(state, change, now) {
      if (change === undefined || change === null) return state;
      if (change.kind === 'settle-assistant') {
        return state.phase === 'none' ? state : { ...state, phase: 'settled', lastAt: now };
      }
      if (change.kind !== 'append' && change.kind !== 'replace') return state;
      let next = change.kind === 'replace' ? { ...STREAM_IDLE, attached: state.attached } : state;
      for (const entry of Array.isArray(change.entries) ? change.entries : []) {
        next = reduceStream(next, entry?.event, now);
      }
      return next;
    }

    /**
     * A per-session store over the session's live event source.
     *
     * It attaches lazily on first subscription and degrades silently: when the
     * `sessions` service or the binding is missing, the snapshot simply stays
     * detached and the pill keeps using the Host projection.
     *
     * @param {object} ctx - client plugin context.
     * @param {string} sessionId - session key.
     * @returns {{ getSnapshot: Function, subscribe: Function }} the store.
     */
    function createStreamStore(ctx, sessionId) {
      let state = STREAM_IDLE;
      const listeners = new Set();
      let stop = null;
      const emit = (next) => {
        if (next === state) return;
        state = next;
        for (const listener of [...listeners]) listener();
      };
      const attach = () => {
        if (stop !== null) return;
        let binding;
        try {
          binding = ctx.sessions?.binding?.(sessionId);
        } catch {
          binding = undefined;
        }
        const source = binding?.eventSource;
        if (source === undefined || source === null || typeof source.subscribe !== 'function') return;
        const onChange = () => {
          try {
            emit(applyStreamChange(state, source.getSnapshot()?.change, Date.now()));
          } catch {
            /* a malformed frame must never take the dock down */
          }
        };
        try {
          const unsubscribe = source.subscribe(onChange);
          stop = () => {
            unsubscribe();
            stop = null;
          };
          emit({ ...state, attached: true });
          // Adopt whatever the source holds right now only when it is a full
          // window; replaying a stale `append` would double-count characters.
          const initial = source.getSnapshot()?.change;
          if (initial?.kind === 'replace') emit(applyStreamChange(state, initial, Date.now()));
          binding.ctx?.effect?.(() => () => {
            stop?.();
            emit(STREAM_IDLE);
          }, 'runstat: live stream');
        } catch {
          stop = null;
        }
      };
      return {
        getSnapshot: () => state,
        subscribe: (listener) => {
          listeners.add(listener);
          attach();
          return () => listeners.delete(listener);
        },
      };
    }

    /* ------------------------------------------------------------------ */
    /* pill                                                                */
    /* ------------------------------------------------------------------ */

    /** No new chunk for this long while streaming reads as a stall. */
    const STALL_MS = 5000;

    /**
     * @param {number} chars - a character count.
     * @returns {string} "860" / "1.2k".
     */
    function kchars(chars) {
      if (!Number.isFinite(chars) || chars <= 0) return '0';
      return chars < 1000 ? String(Math.round(chars)) : `${(chars / 1000).toFixed(1)}k`;
    }

    /**
     * @param {number} tokens - a token count.
     * @returns {string} "860" / "42k" / "1.2M".
     */
    function ktok(tokens) {
      if (!Number.isFinite(tokens) || tokens <= 0) return '0';
      if (tokens < 1000) return String(Math.round(tokens));
      if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`;
      return `${(tokens / 1_000_000).toFixed(1)}M`;
    }

    /**
     * "read×3 bash": the tools a response is in the middle of requesting.
     *
     * @param {object[]} tools - `{ name }` entries.
     * @returns {string} the summary.
     */
    function toolsSummary(tools) {
      const counts = new Map();
      for (const tool of tools) {
        const name = tool.name ?? '?';
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      return [...counts.entries()].map(([name, n]) => (n > 1 ? `${name}×${n}` : name)).join(' ');
    }

    /**
     * Compose the pill's five fixed segments.
     *
     * The model phase is refined by the live stream when one is attached and
     * belongs to the open step: first-byte wait, thinking, replying, writing tool
     * calls, or stalled. Without it the pill says only what the projection knows.
     *
     * @param {object} input - `{ live, task, stream, now, text }`.
     * @returns {{ icon: string, action: string, object: string, progress: string, timer: string, tone: string }} segments.
     */
    function pillSegments({ live, task, stream, now, text, report = null, busy = false }) {
      const t = text ?? ((key, fallback) => fallback);
      const empty = { icon: '○', action: '', object: '', progress: '', timer: '', note: '', tone: 'idle' };
      if (busy) return { ...empty, icon: '◌', action: t('short_analysing', '正在分析优化点…'), tone: 'model' };
      if (task === null || task === undefined || live === undefined || live === null) {
        return { ...empty, action: t('short_idle', '空闲') };
      }
      const phase = live.phase;
      const elapsed = live.startedAt == null ? '' : duration(Math.max(0, now - live.startedAt));
      const batch = live.batch != null && BATCH_PHASES.has(phase) && typeof live.batch.total === 'number' ? `${count(live.batch.done)}/${count(live.batch.total)}` : '';

      if (phase === 'idle') {
        if (!task.confirmed) return { ...empty, action: t('short_waiting_user', '等你继续') };
        // 已复盘：顺带报出各优先级条数，不点开也知道有没有要改的。
        const counts = adviceCounts(report);
        return { ...empty, icon: '✓', action: t('short_confirmed', '已复盘'), object: counts, tone: 'done' };
      }
      if (phase === 'approval') {
        return { ...empty, icon: '⏸', action: t('short_approval', '等待审批'), object: live.toolDesc ?? live.toolName ?? '', progress: batch, timer: elapsed, tone: 'approval' };
      }
      if (phase === 'question') {
        return { ...empty, icon: '?', action: t('short_question', '等待回答'), progress: batch, timer: elapsed, tone: 'question' };
      }
      if (phase === 'tool') {
        const running = Array.isArray(live.running) ? live.running : [];
        if (running.length > 1) {
          return {
            ...empty,
            icon: '▶',
            action: `${t('short_tools', '并行')} ${running.length} 个`,
            object: running.slice(0, 2).map((item) => item.desc ?? item.name).join('、'),
            progress: batch,
            timer: elapsed,
            tone: 'tool',
          };
        }
        // 调用说明本身就以动词开头（「运行测试 npm test」），不再前缀「执行」。
        const desc = live.toolDesc ?? [live.toolName, live.toolShort ?? (live.toolHint == null ? null : clampHint(live.toolHint, 24))].filter((part) => part != null).join(' ');
        return { ...empty, icon: '▶', action: desc === '' ? t('short_tool', '执行') : '', object: desc, progress: batch, timer: elapsed, tone: 'tool' };
      }
      if (phase === 'retry' && live.retry != null) {
        return {
          ...empty,
          icon: '↻',
          action: t('short_retry', '重试中'),
          object: live.retry.codeLabel ?? live.retry.code ?? '',
          progress: `${count(live.retry.count)}/${count(live.retry.maxRetries)}`,
          timer: elapsed,
          tone: 'retry',
        };
      }

      // phase === 'model'
      const sameStep =
        stream != null && stream.attached === true && live.step != null && stream.turn === live.step.turn && stream.step === live.step.step;
      const streaming = sameStep && stream.firstAt !== null && ['thinking', 'replying', 'calling'].includes(stream.phase);
      if (streaming && stream.lastAt !== null && now - stream.lastAt > STALL_MS) {
        // 计时段只放一个时间：停了多久。本步总时长在面板里看。
        return { ...empty, icon: '⏸', action: t('short_stall', '流停顿'), object: '无新数据', timer: duration(now - stream.lastAt), tone: 'retry' };
      }
      if (streaming && stream.phase === 'thinking') {
        return { ...empty, icon: '◐', action: t('short_thinking', '思考'), object: `${kchars(stream.reasoningChars)} 字`, timer: elapsed, tone: 'model' };
      }
      if (streaming && stream.phase === 'replying') {
        return { ...empty, icon: '✎', action: t('short_replying', '输出回复'), object: `${kchars(stream.textChars)} 字`, timer: elapsed, tone: 'model' };
      }
      if (streaming && stream.phase === 'calling') {
        return { ...empty, icon: '⚙', action: t('short_calling', '准备调用'), object: toolsSummary(stream.tools), timer: elapsed, tone: 'model' };
      }
      return {
        ...empty,
        icon: '⇡',
        action: sameStep ? t('short_first_byte', '等首包') : t('short_model', '等待模型'),
        timer: elapsed,
        // 平均值放在计时后面的括号里，避免两个时间并排分不清。
        note: live.ttftAvgMs == null ? '' : `（平均 ${duration(live.ttftAvgMs)}）`,
        tone: 'model',
      };
    }

    /**
     * "固化×2 · 配置×1": the advice counts by destination, for the pill and nav.
     *
     * @param {object | null | undefined} report - the view's report.
     * @returns {string} the counts, or '' when there is no advice.
     */
    function adviceCounts(report) {
      const groups = Array.isArray(report?.suggestionsByDestination) ? report.suggestionsByDestination : [];
      const short = { 'persist-to-skill': '固化', 'new-skill': '新技能', config: '配置', 'reusable-prompt': '提示词' };
      return groups
        .filter((group) => group.destination != null && group.items.length > 0)
        .map((group) => `${short[group.destination] ?? '其它'}×${group.items.length}`)
        .join(' · ');
    }

    /**
     * Fixed palette for the three time buckets and the pill's state icon.
     *
     * Not theme tokens on purpose: in the dark theme `--dsw-alias-brand-primary`
     * resolves to near-white, which made the time bar one solid white strip with
     * no visible parts.
     */
    const COLOR = { model: '#4c8dff', tool: '#2fbf71', wait: '#f0a020', error: '#f05050' };

    /** Pill tone -> icon colour. */
    const TONE_TOKEN = {
      idle: 'var(--dsw-alias-label-tertiary)',
      done: COLOR.tool,
      model: COLOR.model,
      tool: COLOR.tool,
      retry: COLOR.wait,
      approval: COLOR.wait,
      question: COLOR.wait,
    };

    /* ------------------------------------------------------------------ */
    /* time equation                                                       */
    /* ------------------------------------------------------------------ */

    /**
     * Add the still-open interval to the right bucket, so the equation keeps
     * moving while a step is in flight.
     *
     * @param {{ modelMs: number, toolMs: number, waitMs: number }} base - settled sums.
     * @param {object | undefined} live - live view.
     * @param {number} now - epoch ms.
     * @returns {{ modelMs: number, toolMs: number, waitMs: number, totalMs: number }} the parts.
     */
    function withOpenInterval(base, live, now) {
      const parts = { modelMs: base.modelMs ?? 0, toolMs: base.toolMs ?? 0, waitMs: base.waitMs ?? 0 };
      const open = live?.startedAt == null ? 0 : Math.max(0, now - live.startedAt);
      if (live?.phase === 'model' || live?.phase === 'retry') parts.modelMs += open;
      else if (live?.phase === 'tool') parts.toolMs += open;
      else if (live?.phase === 'approval' || live?.phase === 'question') parts.waitMs += open;
      return { ...parts, totalMs: parts.modelMs + parts.toolMs + parts.waitMs };
    }

    /**
     * "2m10s = 模型 1m02s + 工具 48s + 审批等待 20s". The total is defined as the
     * sum, so the line always adds up; wall-clock time lives in the header.
     *
     * @param {{ modelMs: number, toolMs: number, waitMs: number, totalMs: number }} parts - the parts.
     * @returns {string} the equation.
     */
    function equation(parts) {
      return `${duration(parts.totalMs)} = 模型 ${duration(parts.modelMs)} + 工具 ${duration(parts.toolMs)} + 审批等待 ${duration(parts.waitMs)}`;
    }

    /**
     * @param {{ modelMs: number, toolMs: number, waitMs: number, totalMs: number }} parts - the parts.
     * @returns {object} a three-part bar.
     */
    function EquationBar({ parts }) {
      const items = [
        { value: parts.modelMs, color: COLOR.model, title: '模型' },
        { value: parts.toolMs, color: COLOR.tool, title: '工具' },
        { value: parts.waitMs, color: COLOR.wait, title: '审批等待' },
      ];
      return h(
        React.Fragment,
        null,
        h(TimeBar, { total: parts.totalMs, parts: items }),
        h(
          'div',
          { style: S.legend },
          items.map((item) =>
            h(
              'span',
              { key: item.title, style: S.legendItem },
              h('span', { style: { ...S.legendSwatch, background: item.color } }),
              `${item.title} ${duration(item.value)}`,
            ),
          ),
        ),
      );
    }

    /**
     * Summarise what a step is doing from its calls' descriptions: the leading
     * verb of each, counted ("读取 ×3、运行测试").
     *
     * @param {object[]} calls - log calls.
     * @returns {string} the summary.
     */
    function stepSummary(calls) {
      const counts = new Map();
      for (const call of calls) {
        const verb = String(call.desc ?? call.tool ?? '').split(/\s+/u)[0] || call.tool;
        counts.set(verb, (counts.get(verb) ?? 0) + 1);
      }
      return [...counts.entries()].map(([verb, n]) => (n > 1 ? `${verb} ×${n}` : verb)).join('、');
    }

    /**
     * @param {number} done - completed items.
     * @param {number} total - all items.
     * @returns {string} "●●○○○".
     */
    function dots(done, total) {
      if (!(total > 0) || total > 12) return '';
      return '●'.repeat(Math.min(done, total)) + '○'.repeat(Math.max(0, total - done));
    }

    /**
     * "02:31": wall-clock time of day.
     *
     * @param {number} ms - epoch ms.
     * @returns {string} HH:MM.
     */
    function clock(ms) {
      const date = new Date(ms);
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    }

    /**
     * 建议区标题下的一行：建议是谁给的、花了多少、什么时候生成的。
     *
     * 措辞留在客户端，宿主只给结构化事实（`report.assist`）。
     *
     * @param {object} report - the view's report.
     * @returns {string} the line.
     */
    function sourceNoteText(report) {
      const assist = report?.assist ?? null;
      const at = assist?.at ?? report?.scope?.confirmedAt ?? null;
      const when = typeof at === 'number' ? `生成于 ${clock(at)}` : null;
      if (assist == null) return ['本地规则线索（未开启模型分析）', when].filter(Boolean).join(' · ');
      if (assist.ok === false) return `模型分析未完成，本地规则线索见下方折叠区。原因：${assist.error ?? '未知'}`;
      const parts = [`由 ${assist.model ?? '当前模型'} 分析`];
      if (typeof assist.ms === 'number' && assist.ms > 0) parts.push(`耗时 ${duration(assist.ms)}`);
      parts.push(assist.usageMissing === true ? '用量未知' : `Token ${count(assist.tokensTotal ?? 0)}（不计入本任务）`);
      if (typeof assist.digestChars === 'number' && assist.digestChars > 0) parts.push(`发送日志摘要 ${count(assist.digestChars)} 字`);
      if (typeof assist.dropped === 'number' && assist.dropped > 0) parts.push(`丢弃不合格条目 ${count(assist.dropped)} 条`);
      if (when !== null) parts.push(when);
      return parts.join(' · ');
    }

    /**
     * "省 2m31s · 25k Token": the saving as a compact chip; the basis goes to the tooltip.
     *
     * @param {object | null | undefined} saving - `{ ms, tokens, basis }`.
     * @returns {string | null} the chip text.
     */
    function savingChip(saving) {
      if (saving == null) return null;
      const parts = [];
      if (typeof saving.ms === 'number' && saving.ms > 0) parts.push(duration(saving.ms));
      if (typeof saving.tokens === 'number' && saving.tokens > 0) parts.push(`${ktok(saving.tokens)} Token`);
      return parts.length === 0 ? null : `省 ${parts.join(' · ')}`;
    }

    /**
     * 「复制全部」的正文：一份 Markdown，可以直接发给 Agent 去改技能，
     * 也可以贴进文档里看。
     *
     * 只收建议区正在展示的条目（模型分析成功时就是模型条目），按去向分组。
     *
     * @param {object} report - the view's report.
     * @returns {string} the Markdown.
     */
    function allInstructionsText(report) {
      const groups = Array.isArray(report?.suggestionsByDestination) ? report.suggestionsByDestination : [];
      const items = groups.flatMap((group) => group.items).filter((item) => item.priority !== undefined);
      const skill = Array.isArray(report?.skillRuns) ? report.skillRuns[0]?.name : null;
      const lines = [
        `# ${skill ? `技能「${skill}」的` : ''}优化建议（${items.length} 条）`,
        '',
        '请按下面的建议逐条处理。每条先确认位置和「需要先确认」的事项，再动手；不适用的条目说明原因后跳过。',
      ];
      let index = 0;
      for (const group of groups) {
        if (!Array.isArray(group.items) || group.items.length === 0) continue;
        if (group.label !== '') lines.push('', `## ${group.label}`);
        for (const item of group.items) {
          if (item.priority === undefined) continue;
          index += 1;
          lines.push('', `### ${index}. [${[item.priority, item.category].filter(Boolean).join(' · ')}] ${item.title}`, '');
          if (item.where) lines.push(`- **位置**：${item.where}`);
          const evidence = Array.isArray(item.evidence) ? item.evidence : [];
          if (evidence.length === 1) lines.push(`- **依据**：${evidence[0]}`);
          if (evidence.length > 1) lines.push('- **依据**：', ...evidence.map((line) => `  - ${line}`));
          lines.push(`- **改法**：${item.action}`);
          if (item.needsVerification) lines.push(`- **需要先确认**：${item.needsVerification}`);
          const saving = savingChip(item.saving);
          if (saving !== null) lines.push(`- **预计可${saving}**${item.saving?.basis ? `（${item.saving.basis}）` : ''}`);
          if (item.draft) lines.push('', '改动草稿：', '', '```', item.draft, '```');
        }
      }
      return `${lines.join('\n')}\n`;
    }

    /* ------------------------------------------------------------------ */
    /* the panel                                                           */
    /* ------------------------------------------------------------------ */

    /**
     * The docked run-status pill and its panel.
     *
     * @param {object} props - slot props plus this plugin's injected face.
     * @returns {object} the rendered pill.
     */
    function RunstatDock({ useProjection, useLiveStream, t, onCommand }) {
      const view = typeof useProjection === 'function' ? useProjection('runstat') : undefined;
      const [now, setNow] = React.useState(() => Date.now());
      const [open, setOpen] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState(null);
      const anchorRef = React.useRef(null);
      const panelRef = React.useRef(null);
      const bodyRef = React.useRef(null);
      // Keep these after the four primitives above: hook order must stay stable.
      const [expanded, setExpanded] = React.useState(() => new Set());
      const [logOpen, setLogOpen] = React.useState(true);
      const [panelBox, setPanelBox] = React.useState(null);
      const [hintsOpen, setHintsOpen] = React.useState(false);
      // 「复制全部」按钮的反馈：null / 'ok' / 'failed'，两秒后复原。
      const [copyState, setCopyState] = React.useState(null);
      const sectionRefs = React.useRef({});
      const stream = typeof useLiveStream === 'function' ? (useLiveStream((value) => value) ?? STREAM_IDLE) : STREAM_IDLE;

      React.useLayoutEffect(() => {
        if (!open) return undefined;
        const measure = () => {
          const next = measurePanelBox(anchorRef.current);
          setPanelBox((prev) =>
            prev !== null && next !== null && prev.left === next.left && prev.width === next.width ? prev : next,
          );
        };
        measure();
        window.addEventListener('resize', measure);
        return () => window.removeEventListener('resize', measure);
      }, [open]);

      // The custom anchor rect keeps the panel aligned to the composer's input
      // box; `useAnchoredPosition` still needs the real DOM ref for `ownerDocument`.
      const anchorRect = React.useCallback(
        () => panelAnchorRect(anchorRef.current, panelBox),
        [panelBox],
      );

      const live = view === undefined || view === null ? undefined : view.live;
      const task = view === undefined || view === null ? undefined : view.task;
      const phase = live === undefined ? 'idle' : live.phase;
      const active = phase !== 'idle';

      // Tick only while something is running; streaming state also needs the
      // clock to notice a stall.
      React.useEffect(() => {
        if (!active) return undefined;
        const id = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(id);
      }, [active]);

      const pos = useAnchoredPosition({
        open,
        anchorRef,
        panelRef,
        side: 'top',
        gap: PANEL_GAP,
        margin: PANEL_MARGIN,
        getAnchorRect: anchorRect,
      });
      useDismissOnOutsidePointer(anchorRef, open, setOpen, panelRef);
      React.useEffect(() => {
        if (!open) return undefined;
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
      }, [open]);

      if (view === undefined || view === null) return null;

      const text = (key, fallback) => label(t, key, fallback);
      const report = view.report ?? null;
      const taskElapsed = task === null ? 0 : (task.confirmed ? task.endTime : now) - task.startTime;
      const sinceActivity = Math.max(0, now - (live.sinceActivityAt ?? now));
      const segments = pillSegments({ live, task, stream, now, text, report, busy });

      const onGenerate = async () => {
        setBusy(true);
        setError(null);
        try {
          const result = await onCommand(`${COMMAND} done`);
          if (result !== null) setError(result);
          setExpanded(new Set());
        } catch (cause) {
          setError(`${text('command_failed', '命令执行失败')}：${cause instanceof Error ? cause.message : String(cause)}`);
        } finally {
          setBusy(false);
        }
      };
      const onToggleItem = (id) =>
        setExpanded((previous) => {
          const next = new Set(previous);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      const onCopyAll = async () => {
        try {
          await navigator.clipboard.writeText(allInstructionsText(report));
          setCopyState('ok');
        } catch {
          setCopyState('failed');
        }
        setTimeout(() => setCopyState(null), 2000);
      };
      const jumpTo = (id) => sectionRefs.current[id]?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });

      const pillLabel = [segments.action, segments.object, segments.progress, segments.timer, segments.note].filter((part) => part !== '').join(' ');
      const ariaLabel =
        task === null
          ? text('idle', '空闲')
          : `${pillLabel} · ${text('steps', '步骤')} ${count(task.steps)} · ${text('tools', '工具')} ${count(task.tools.calls)}`;

      const turns = Array.isArray(view.log?.turns) ? view.log.turns : [];
      const stepTotal = turns.reduce((total, turn) => total + (turn.stepCount ?? turn.steps.length), 0);
      const counts = adviceCounts(report);
      const nav = [
        { id: 'status', label: '当前状态' },
        { id: 'time', label: '耗时与用量' },
        { id: 'advice', label: counts === '' ? '优化建议' : `优化建议 ${counts}` },
        { id: 'log', label: `过程日志 ${stepTotal} 步` },
      ];

      return h(
        'span',
        { ref: anchorRef, className: 'rs-anchor', 'data-composer-stat': 'runstat' },
        h(
          'button',
          {
            type: 'button',
            className: 'rs-pill',
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-label': ariaLabel,
            onClick: () => setOpen((value) => !value),
          },
          h(
            'span',
            { className: 'rs-label' },
            // 状态只用一个带颜色的图标表达，不再另加圆点。
            h('span', { className: 'rs-seg-icon', 'aria-hidden': true, style: { color: TONE_TOKEN[segments.tone] ?? TONE_TOKEN.idle } }, segments.icon),
            segments.action === '' ? null : h('span', { className: 'rs-seg-action' }, segments.action),
            segments.object === '' ? null : h('span', { className: 'rs-seg-object' }, segments.object),
            segments.progress === '' ? null : h('span', { className: 'rs-seg-progress' }, segments.progress),
            segments.timer === '' ? null : h('span', { className: 'rs-seg-timer' }, segments.timer),
            segments.note === '' ? null : h('span', { className: 'rs-seg-note' }, segments.note),
          ),
        ),
        open
          ? createPortal(
              h(
                'div',
                {
                  ref: panelRef,
                  className: 'rs-panel',
                  role: 'dialog',
                  'aria-label': text('title', '运行状态'),
                  'data-runstat-panel': true,
                  style: panelStyle(pos, panelBox),
                },
                h(
                  'div',
                  { className: 'rs-panel-head' },
                  h(
                    'div',
                    { className: 'rs-title' },
                    h('span', null, text('title', '运行状态')),
                    task === null
                      ? null
                      : h(
                          'span',
                          { style: S.titleValue, title: '从任务开始到现在实际过去的时间，包含你没有操作的空闲时间' },
                          `实际经过 ${duration(taskElapsed)}（含空闲）`,
                        ),
                  ),
                  task === null
                    ? null
                    : h(
                        'div',
                        { className: 'rs-nav', role: 'navigation' },
                        nav.map((item) => h('button', { key: item.id, type: 'button', className: 'rs-nav-chip', onClick: () => jumpTo(item.id) }, item.label)),
                      ),
                ),
                h(
                  'div',
                  { ref: bodyRef, className: 'rs-panel-body' },
                  h(Detail, {
                    view,
                    task,
                    live,
                    stream,
                    now,
                    text,
                    segments,
                    sinceActivity,
                    active,
                    report,
                    busy,
                    error,
                    onGenerate,
                    expanded,
                    onToggleItem,
                    hintsOpen,
                    onToggleHints: () => setHintsOpen((value) => !value),
                    onCopyAll,
                    copyState,
                    logOpen,
                    onToggleLog: () => setLogOpen((value) => !value),
                    refs: sectionRefs,
                  }),
                ),
              ),
              document.body,
            )
          : null,
      );
    }

    /**
     * One bordered panel section with a title bar.
     *
     * @param {object} props - `{ id, title, sub, extra, refs }` plus children.
     * @returns {object} the section.
     */
    function Section({ id, title, sub, extra, refs, children }) {
      return h(
        'section',
        {
          className: 'rs-section',
          'data-section': id,
          ref: (element) => {
            if (refs !== undefined) refs.current[id] = element;
          },
        },
        h(
          'div',
          { className: 'rs-section-head' },
          h('div', { className: 'rs-section-title' }, h('span', null, title), sub ? h('span', { className: 'rs-section-sub' }, sub) : null),
          extra ?? null,
        ),
        h('div', { className: 'rs-section-body' }, children),
      );
    }

    /**
     * "现在": what is being worked on, at three levels — the plan item, this
     * step, and the call or model output in progress.
     */
    function NowBlock({ view, task, live, stream, now, segments, sinceActivity, active }) {
      const rows = [];
      const todos = live.todos ?? null;
      if (todos !== null && typeof todos.total === 'number') {
        const current = Array.isArray(todos.inProgress) && todos.inProgress.length > 0 ? `进行中：${todos.inProgress[0]}` : null;
        rows.push({ key: 'todo', label: '待办', value: [`${todos.completed}/${todos.total}`, current].filter(Boolean).join(' · ') });
      }

      const turns = Array.isArray(view.log?.turns) ? view.log.turns : [];
      const lastTurn = turns[turns.length - 1];
      const lastStep = lastTurn?.steps?.[lastTurn.steps.length - 1];
      const where = live.step ?? (lastStep === undefined ? null : { turn: lastTurn.turn, step: lastStep.step });
      // 任务已经确认完成时，「本步」没有意义。
      if (where !== null && (active || !task.confirmed)) {
        const batch = live.batch != null && typeof live.batch.total === 'number' ? live.batch : null;
        const planned = Array.isArray(batch?.remaining) ? batch.remaining : [];
        const stepCalls = lastStep !== undefined && lastTurn.turn === where.turn && lastStep.step === where.step ? lastStep.calls : [];
        const summary = stepSummary([...stepCalls, ...planned.filter((item) => !stepCalls.some((call) => call.callId === item.id)).map((item) => ({ desc: item.desc, tool: item.name }))]);
        rows.push({
          key: 'step',
          label: active ? '本步' : '最后一步',
          value: [`第 ${where.turn} 轮第 ${where.step} 步`, summary || null, batch === null ? null : `${dots(batch.done, batch.total)} ${batch.done}/${batch.total}`]
            .filter(Boolean)
            .join(' · '),
        });
      }

      if (active) {
        let doing = [segments.icon, segments.action, segments.object].filter((part) => part !== '').join(' ');
        if (segments.timer !== '') doing += ` · ${segments.timer}`;
        if (segments.note !== '') doing += ` ${segments.note}`;
        const sameStep = stream?.attached === true && live.step != null && stream.turn === live.step.turn && stream.step === live.step.step;
        if (live.phase === 'model' && sameStep && stream.tail !== '' && (stream.phase === 'thinking' || stream.phase === 'replying')) {
          doing += ` 「…${stream.tail}」`;
        }
        if (live.phase === 'model' && sameStep && stream.phase === 'calling' && stream.tools.length > 0) {
          doing += `（参数已生成 ${kchars(stream.tools.reduce((total, tool) => total + tool.argsChars, 0))} 字）`;
        }
        if (live.phase === 'tool' && Array.isArray(live.running) && live.running.length > 1) {
          doing = `▶ ${live.running.map((item) => `${item.desc ?? item.name} ${duration(now - item.startedAt)}`).join('；')}`;
        }
        rows.push({ key: 'doing', label: '正在', value: doing });

        const eta = live.eta ?? null;
        if (eta !== null && eta.ms !== null && eta.ms !== undefined) {
          rows.push({
            key: 'eta',
            label: '预计',
            value:
              eta.kind === 'model'
                ? `工具已跑完，等模型返回；本会话首包平均 ${duration(eta.ms)}（${eta.samples} 次）`
                : `本批还需约 ${duration(eta.ms)}（按本任务同名工具平均耗时估算）`,
          });
        }
        if (sinceActivity > 60_000) rows.push({ key: 'quiet', label: '提示', value: `已 ${duration(sinceActivity)} 未收到新事件` });
      } else {
        rows.push({
          key: 'doing',
          label: '状态',
          value: task.confirmed ? '任务已完成，优化建议见下方' : '本轮已结束：可以继续追问；任务做完了就点「生成优化建议」',
        });
      }

      return h(
        'div',
        { style: S.now },
        rows.map((row) =>
          h('div', { key: row.key, style: S.nowRow }, h('span', { style: S.nowLabel }, row.label), h('span', { style: S.nowValue }, row.value)),
        ),
      );
    }

    /**
     * One suggestion: a one-line head (priority, category, title, saving) that
     * expands into where / evidence / the change / a draft / what to check.
     */
    function Suggestion({ suggestion, open, onToggle }) {
      const chip = savingChip(suggestion.saving);
      const evidence = Array.isArray(suggestion.evidence) ? suggestion.evidence : [];
      const row = (caption, value) => h('div', { style: S.detailRow }, h('span', { style: S.detailLabel }, caption), h('span', { style: S.detailValue }, value));
      return h(
        'div',
        { style: S.adviceItem },
        h(
          'div',
          {
            className: 'rs-advice-row',
            role: 'button',
            tabIndex: 0,
            'aria-expanded': open,
            onClick: onToggle,
            onKeyDown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onToggle();
              }
            },
          },
          h('span', { style: S.caret }, open ? '▾' : '▸'),
          suggestion.priority === undefined ? null : h('span', { className: 'rs-chip', style: S.priorityChip[suggestion.priority] ?? S.priorityChip.P2 }, suggestion.priority),
          suggestion.category ? h('span', { className: 'rs-chip', style: S.categoryChip }, suggestion.category) : null,
          h('span', { className: 'rs-advice-title' }, suggestion.title),
          chip === null ? null : h('span', { className: 'rs-chip', style: S.savingChip, title: suggestion.saving?.basis ?? '' }, chip),
        ),
        open
          ? h(
              'div',
              { style: S.adviceDetail },
              suggestion.where ? row('位置', suggestion.where) : null,
              evidence.length === 0
                ? null
                : row(
                    '依据',
                    h('span', { style: S.evidenceList }, evidence.map((item, index) => h('span', { key: index }, `· ${item}`))),
                  ),
              row('改法', suggestion.action),
              suggestion.draft ? row('草稿', h('pre', { className: 'rs-draft' }, suggestion.draft)) : null,
              suggestion.needsVerification ? row('待确认', suggestion.needsVerification) : null,
              suggestion.saving?.basis ? row('估算', h('span', { style: S.dim }, suggestion.saving.basis)) : null,
            )
          : null,
      );
    }

    /** The advice section: generate button, source line, P0 → P2 groups, local hints. */
    function AdviceSection({ report, busy, error, onGenerate, expanded, onToggleItem, hintsOpen, onToggleHints, onCopyAll, copyState, refs }) {
      const hasReport = report !== null && report !== undefined;
      const groups = hasReport && Array.isArray(report.suggestionsByDestination) ? report.suggestionsByDestination : [];
      const hints = hasReport && Array.isArray(report.localHints) ? report.localHints.filter((item) => item.priority !== undefined) : [];
      const itemCount = groups.reduce((total, group) => total + group.items.length, 0);
      const copyCount = groups.reduce((total, group) => total + group.items.filter((entry) => entry.priority !== undefined).length, 0);
      const counts = adviceCounts(report);
      const item = (prefix, suggestion, index) => {
        const id = `${prefix}${suggestion.id ?? index}`;
        return h(Suggestion, {
          key: id,
          suggestion,
          open: expanded.has(id),
          onToggle: () => onToggleItem(id),
        });
      };
      return h(
        Section,
        {
          id: 'advice',
          title: '优化建议',
          sub: counts === '' ? null : counts,
          refs,
          extra: h(
            'div',
            { style: S.headActions },
            copyCount === 0 || busy
              ? null
              : h(
                  'button',
                  { type: 'button', className: 'rs-btn rs-btn-quiet', onClick: onCopyAll, title: '把全部建议复制成一份 Markdown，可直接发给 Agent 去改技能' },
                  copyState === 'ok' ? '已复制' : copyState === 'failed' ? '复制失败' : `复制全部（${copyCount} 条）`,
                ),
            h(
              'button',
              { type: 'button', className: 'rs-btn', disabled: busy, onClick: onGenerate },
              busy ? '分析中…' : hasReport ? '重新生成' : '生成优化建议',
            ),
          ),
        },
        busy ? h('div', { style: S.dim }, '正在把这次执行的逐步日志交给模型分析，通常需要 1–2 分钟…') : null,
        error !== null ? h('div', { style: S.error }, error) : null,
        !hasReport && !busy
          ? h('div', { style: S.dim }, '任务做完后点「生成优化建议」：把这次执行的逐步日志交给当前模型，找出能固化到技能、能写进配置、能做成提示词的点。')
          : null,
        hasReport ? h('div', { style: S.sourceNote }, sourceNoteText(report)) : null,
        hasReport && itemCount === 0 && report.assist == null
          ? h('div', { style: S.dim }, `本地规则已跑完，共 ${hints.length} 条线索（见下方折叠区）。点「生成优化建议」把摘要交给模型，给出成型建议。`)
          : null,
        hasReport && itemCount === 0 && report.assist != null && report.assist.ok !== true
          ? h('div', { style: S.dim }, `模型分析未完成：${report.assist.error ?? '原因未知'}。本地规则线索见下方折叠区，可点「重新生成」再试。`)
          : null,
        hasReport && itemCount === 0 && report.assist?.ok === true
          ? h('div', { style: S.dim }, '模型认为这次执行没有值得改的地方。')
          : null,
        groups
          .filter((group) => group.items.length > 0)
          .map((group, groupIndex) =>
            h(
              'div',
              { key: group.destination ?? `group-${groupIndex}`, style: S.adviceGroup },
              group.label === '' ? null : h('div', { style: S.groupTitle }, group.label),
              group.items.map((suggestion, index) => item('', suggestion, index)),
            ),
          ),
        hints.length === 0
          ? null
          : h(
              'div',
              { style: S.adviceGroup },
              h(
                'button',
                { type: 'button', style: S.sectionToggle, 'aria-expanded': hintsOpen, onClick: onToggleHints },
                `${hintsOpen ? '▾' : '▸'} 本地规则线索（${hints.length} 条，${report?.assist?.ok === true ? '已作为线索提交给模型判断' : '本地规则发现的线索'}）`,
              ),
              hintsOpen ? hints.map((suggestion, index) => item('hint-', suggestion, index)) : null,
            ),
      );
    }

    /** One model step in the process log. */
    function LogStep({ step }) {
      const usage = step.usage;
      const head = [
        `第 ${step.step} 步`,
        `模型 ${duration(step.modelMs)}${step.ttftMs == null ? '' : `（首包 ${duration(step.ttftMs)}）`}`,
        step.toolMs > 0 ? `工具 ${duration(step.toolMs)}` : null,
        step.waitMs > 0 ? `审批等待 ${duration(step.waitMs)}` : null,
        usage == null
          ? 'Token 未知'
          : `输入 ${ktok((usage.input ?? 0) + (usage.cacheRead ?? 0))}${usage.cacheRead > 0 ? `（缓存 ${ktok(usage.cacheRead)}）` : ''} 输出 ${ktok(usage.output)}`,
      ]
        .filter(Boolean)
        .join(' · ');
      return h(
        'div',
        { style: S.logStep },
        h('div', { style: S.logStepHead }, head),
        step.reasoning == null ? null : h('div', { style: S.logLine }, `思考 ${kchars(step.reasoning.chars)} 字：「${step.reasoning.head}」`),
        step.text == null ? null : h('div', { style: S.logLine }, `回复：「${step.text.head}」`),
        (Array.isArray(step.calls) ? step.calls : []).map((call) =>
          h(
            'div',
            { key: call.callId, style: S.logCall },
            h('span', { style: { color: STATUS_TOKEN[call.status] ?? undefined } }, `· ${call.desc ?? call.tool}`),
            call.outcome == null ? null : h('span', { style: S.dim }, ` → ${call.outcome}`),
            call.ms == null ? h('span', { style: S.dim }, ' 运行中') : h('span', { style: { ...S.dim, ...S.mono } }, ` ${duration(call.ms)}`),
          ),
        ),
        (Array.isArray(step.notes) ? step.notes : []).map((note, index) => h('div', { key: `n${index}`, style: { ...S.logLine, color: STATUS_TOKEN.warn } }, note)),
      );
    }

    /** The process log: turns newest first, each with its time equation. Open by default. */
    function ProcessLog({ log, open, onToggle, refs }) {
      const turns = Array.isArray(log?.turns) ? log.turns : [];
      const stepTotal = turns.reduce((total, turn) => total + (turn.stepCount ?? turn.steps.length), 0);
      return h(
        Section,
        {
          id: 'log',
          title: '过程日志',
          sub: `${turns.length} 轮 · ${stepTotal} 步 · 新的在上`,
          refs,
          extra: h('button', { type: 'button', className: 'rs-btn rs-btn-quiet', 'aria-expanded': open, onClick: onToggle }, open ? '收起' : '展开'),
        },
        !open
          ? null
          : h(
              'div',
              { style: S.log },
              turns.length === 0 ? h('div', { style: S.dim }, '还没有记录') : null,
              turns
                .slice()
                .reverse()
                .map((turn, index) =>
                  h(
                    'div',
                    { key: turn.turn, style: index === 0 ? S.logTurnFirst : S.logTurn },
                    h('div', { style: S.logTurnHead }, `第 ${turn.turn} 轮${turn.prompt ? `「${turn.prompt}」` : ''}`),
                    h(
                      'div',
                      { style: S.logEquation },
                      `本轮 ${equation({ modelMs: turn.modelMs ?? 0, toolMs: turn.toolMs ?? 0, waitMs: turn.waitMs ?? 0, totalMs: (turn.modelMs ?? 0) + (turn.toolMs ?? 0) + (turn.waitMs ?? 0) })}`,
                    ),
                    (turn.hiddenSteps ?? 0) > 0 ? h('div', { style: S.dim }, `前面还有 ${turn.hiddenSteps} 步的明细未显示（合计已计入上面的等式）`) : null,
                    turn.steps
                      .slice()
                      .reverse()
                      .map((step) => h(LogStep, { key: step.step, step })),
                  ),
                ),
              (log?.dropped ?? 0) > 0 ? h('div', { style: S.dim }, `更早的 ${log.dropped} 步已超出保留上限，未保存`) : null,
            ),
      );
    }

    /**
     * The panel body: four bordered sections — current status, time and usage,
     * advice, and the process log.
     */
    function Detail(props) {
      const { view, task, live, now, text, refs } = props;
      if (task === null) {
        return h(
          Section,
          { id: 'status', title: '当前状态', refs },
          h('div', { style: S.dim }, text('not_started', '本会话还没有任务（任务从第一条用户消息开始）')),
        );
      }

      const turns = Array.isArray(view.log?.turns) ? view.log.turns : [];
      const lastTurn = turns[turns.length - 1];
      const turnParts =
        lastTurn === undefined
          ? null
          : withOpenInterval({ modelMs: lastTurn.modelMs, toolMs: lastTurn.toolMs, waitMs: lastTurn.waitMs }, task.confirmed ? undefined : live, now);
      const taskParts = withOpenInterval(
        { modelMs: task.model.ms, toolMs: task.tools.busyMs, waitMs: task.approvals.waitMs + task.questions.waitMs },
        task.confirmed ? undefined : live,
        now,
      );
      const tokens = task.model.tokens;
      const promptTotal = tokens.input + tokens.cacheRead;

      return h(
        React.Fragment,
        null,
        h(
          Section,
          { id: 'status', title: '当前状态', refs },
          h(NowBlock, {
            view,
            task,
            live,
            stream: props.stream,
            now,
            segments: props.segments,
            sinceActivity: props.sinceActivity,
            active: props.active,
          }),
        ),
        h(
          Section,
          { id: 'time', title: '耗时与用量', sub: `${count(task.turns)} 轮 · ${count(task.steps)} 步`, refs },
          turnParts === null
            ? null
            : h(
                React.Fragment,
                null,
                h('div', { style: S.equationMain }, `本轮（第 ${lastTurn.turn} 轮）${equation(turnParts)}`),
                h(EquationBar, { parts: turnParts }),
              ),
          h('div', { style: S.equationSub }, `本任务 ${equation(taskParts)}`),
          h(
            'div',
            { style: S.cards },
            h(Card, { label: '模型请求', value: count(task.model.attempts), note: task.model.failedAttempts > 0 ? `失败 ${task.model.failedAttempts}` : null }),
            h(Card, {
              label: '工具调用',
              value: count(task.tools.calls),
              note: [task.tools.failed > 0 ? `失败 ${task.tools.failed}` : null, task.tools.cancelled > 0 ? `取消 ${task.tools.cancelled}` : null].filter(Boolean).join(' ') || null,
            }),
            h(Card, { label: '重试', value: count(task.retries.count), note: task.retries.count > 0 ? `退避 ${duration(task.retries.delayMs)}` : null }),
            h(Card, {
              label: 'Token 输入/输出',
              value: tokens.reported === 0 ? '未知' : `${ktok(promptTotal)} / ${ktok(tokens.output)}`,
              note: tokens.missing > 0 ? `${tokens.missing} 次未知` : null,
            }),
            h(Card, { label: '缓存命中', value: tokens.cacheSeen && promptTotal > 0 ? `${Math.round((tokens.cacheRead / promptTotal) * 100)}%` : '—', note: null }),
          ),
        ),
        h(AdviceSection, {
          report: props.report,
          busy: props.busy,
          error: props.error,
          onGenerate: props.onGenerate,
          expanded: props.expanded,
          onToggleItem: props.onToggleItem,
          hintsOpen: props.hintsOpen,
          onToggleHints: props.onToggleHints,
          onCopyAll: props.onCopyAll,
          copyState: props.copyState,
          refs,
        }),
        h(ProcessLog, { log: view.log, open: props.logOpen, onToggle: props.onToggleLog, refs }),
      );
    }

    /** A small metric card. */
    function Card({ label: caption, value, note }) {
      return h(
        'div',
        { style: S.card },
        h('div', { style: S.cardLabel }, caption),
        h('div', { style: S.cardValue }, value),
        note ? h('div', { style: S.cardNote }, note) : null,
      );
    }

    /* ------------------------------------------------------------------ */
    /* plugin                                                              */
    /* ------------------------------------------------------------------ */

    /**
     * Services this plugin needs before it can attach. These are cordis service
     * names, which is a different thing from `package.json`'s `dsh.client.inject`
     * (that one only orders bundle arrival).
     */
    const inject = ['slots', 'remote', 'remote.commands', 'locale', 'sessions'];

    /**
     * Attach the panel to the composer dock and register the dictionaries.
     *
     * @param {object} ctx - client plugin context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'runstat: dictionaries');
      ctx.effect(() => ensureStyles(), 'runstat: dock styles');

      // One live-stream store per session key; the renderer caches the inject
      // face per session binding, so this map only backs that cache.
      const streams = new Map();
      const streamFor = (sessionId) => {
        let store = streams.get(sessionId);
        if (store === undefined) {
          store = createStreamStore(ctx, sessionId);
          streams.set(sessionId, store);
        }
        return store;
      };
      ctx.effect(() => () => streams.clear(), 'runstat: live stream stores');

      ctx.slots.inject('conversation.composer.dock', () => {
        try {
          return ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'runstat',
              // The shipped `activity` and `usage` pills use 0 and 1; sit after
              // them so the reading order stays status -> usage -> runstat.
              order: 10,
              locale: NS,
              inject: (sessionId) => ({
                // Becomes the `useLiveStream(selector)` prop.
                hooks: { liveStream: streamFor(sessionId) },
                // Run a Host slash command and normalise the RemoteResult into
                // either null (fine) or a message to show.
                onCommand: async (line) => {
                  const result = await ctx.remote.commands.execute(sessionId, line, []);
                  if (result === undefined || result === null) return '命令未返回结果';
                  if (result.ok === false) {
                    const code = result.error?.code;
                    return `${result.error?.message ?? '未知错误'}${code === undefined ? '' : `（${code}）`}`;
                  }
                  if (result.value === undefined) return `无法识别命令：${line}`;
                  if (typeof result.value === 'object' && result.value !== null && result.value.kind === 'error') {
                    return result.value.text ?? '命令执行失败';
                  }
                  return null;
                },
              }),
            },
            RunstatDock,
          );
        } catch (cause) {
          ctx.logger?.error?.('runstat: 面板注册失败 %s', cause instanceof Error ? cause.message : String(cause));
          return undefined;
        }
      });
    }

    return { inject, apply };
  },
});