import { formatAddr, formatRect, addrKey, keyToAddr } from './address';
import type { CellAddr, Rect } from './address';
import { buildContent, type CellContent } from './content';
import { DependencyGraph } from './graph';
import { EvalFailure, ERROR_CODE_TEXT, type EvalErrorCode } from './errors';
import { evaluateValue, type EvalStep, type ValueReader } from './evaluator';
import type { Rational } from './rational';
import {
  BLANK,
  isArrayValue,
  numScalar,
  scalarDisplay,
  scalarExact,
  scalarOf,
  textScalar,
  type ArrayValue,
  type CellValue,
} from './value';
import {
  planSpills,
  SpillIndex,
  type Ownership,
  type SpillBlocker,
  type SpillOverviewAnchor,
} from './spill';

export type CellStatus = 'ok' | 'error' | 'waiting';

export interface CellFailure {
  code: EvalErrorCode;
  label: string;
  detail: string;
  sources: string[];
}

export interface CellRuntime {
  status: CellStatus;
  /** 标量数值结果（仅顶层为数值时保留，兼容既有读取与报告）。 */
  value?: Rational;
  /** 完整值：标量（含布尔/文本）或动态数组。 */
  result?: CellValue;
  failure?: CellFailure;
  steps?: EvalStep[];
}

export interface Edit {
  addr: CellAddr;
  raw: string;
}

export interface Revisions {
  content: number;
  graph: number;
  task: number;
  display: number;
  /** 溢出所有权索引整代提交修订。 */
  spill: number;
}

export interface Diagnostics {
  logicalEdges: number;
  actualRanges: number;
  edgeAdds: number;
  edgeRemoves: number;
  pointQueryVisits: number;
  rangeRebuilds: number;
  taskGenerations: number;
  staleDropped: number;
  waitingCells: number;
  lastEvalCount: number;
  lastDurationMs: number;
  errorsByCode: Record<EvalErrorCode, number>;
  spillAnchors: number;
  spillConflicts: number;
  spillDerivedCells: number;
  spillLookups: number;
  spillPlanGenerations: number;
}

export interface RangeView {
  owner: string;
  rect: Rect;
  label: string;
}

/** 网格渲染所需的一格展示信息（显式输入 / 公式锚 / 溢出派生格统一入口）。 */
export interface CellDisplayInfo {
  text: string;
  cls: string;
  title: string;
  derived: boolean;
  owner?: Ownership;
}

const EMPTY_RUNTIME: CellRuntime = { status: 'ok' };

interface UndoEntry {
  before: Map<string, string>;
  after: Map<string, string>;
}

/** 一代内一次求值通过的会话：结果/失败/步骤按公式 key 备忘，活动集防重入循环。 */
interface EvalSession {
  results: Map<string, CellValue>;
  failures: Map<string, EvalFailure>;
  stepsByKey: Map<string, EvalStep[]>;
  active: Set<string>;
  reader: ValueReader;
  /** 本代静态结构性错误键（循环/依赖/解析），按需求值时拒绝进入。 */
  structuralKeys: Set<string>;
  /** 权威通过所用的本轮成功锚所有权映射（地址 key -> 所有权）。 */
  hintOwners: Map<string, Ownership>;
  /** 本轮冲突候选矩形内的地址 key -> 冲突锚 key。 */
  blockedCells: Map<string, string>;
  blockedKeys: Set<string>;
  /** 本会话是否使用本轮规划提示（第二遍）；否则读上一代已确认索引（第一遍）。 */
  useHint: boolean;
}

/**
 * 工作簿引擎：内容、依赖资格、重算任务、确认显示、溢出所有权各自独立持版。
 *
 * 一代重算：
 * 1. 静态依赖分类（拓扑 + SCC）落定语法/循环/依赖错误；
 * 2. 第一遍求值发现所有锚的候选数组（溢出解析只走上一代已确认索引 + 按需求值）；
 * 3. planSpills 先得到全部候选形状，统一核表界/原输入/别的锚/候选相交；
 * 4. 第二遍权威求值：派生读取只走本轮规划的新所有权，冲突块按障碍处理，
 *    保证普通公式读到的是当前锚数组的对应值，收缩后尾部立即消失；
 * 5. 代次闸通过后 SpillIndex 原子替换、运行态统一合并——成功才换旧溢出，
 *    冲突锚显示 #SPILL! 且整块旧派生区撤下，绝不半旧半新。
 */
export class WorkbookEngine {
  private contents = new Map<string, CellContent>();
  private runtime = new Map<string, CellRuntime>();
  private graph = new DependencyGraph();
  private spillIndex = new SpillIndex();
  private revisions: Revisions = { content: 0, graph: 0, task: 0, display: 0, spill: 0 };
  private taskGen = 0;
  private staleDropped = 0;
  private lastEvalCount = 0;
  private lastDurationMs = 0;
  private pending: Promise<void> | null = null;
  private undoStack: UndoEntry[] = [];
  private redoStack: UndoEntry[] = [];
  private listeners = new Set<() => void>();
  private cycleMembers = new Map<string, string[]>();

  // —— 订阅（供 React useSyncExternalStore） ——
  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };

  /** 稳定引用快照：只有真正发生修订时才换引用。 */
  getSnapshot = (): Revisions => this.revisions;

  private bump(kind: keyof Revisions): void {
    this.revisions = { ...this.revisions, [kind]: this.revisions[kind] + 1 };
  }

  private emit(): void {
    for (const cb of this.listeners) cb();
  }

  // —— 只读访问 ——
  getContent(addr: CellAddr): CellContent | undefined {
    return this.contents.get(addrKey(addr));
  }

  getRuntime(addr: CellAddr): CellRuntime {
    return this.runtime.get(addrKey(addr)) ?? EMPTY_RUNTIME;
  }

  getRaw(addr: CellAddr): string {
    return this.contents.get(addrKey(addr))?.raw ?? '';
  }

  *allContents(): IterableIterator<CellContent> {
    yield* this.contents.values();
  }

  get size(): number {
    return this.contents.size;
  }

  precedentsOf(addr: CellAddr): CellAddr[] {
    return [...this.graph.depsOf(addrKey(addr))].map(keyToAddr);
  }

  dependentsOf(addr: CellAddr): CellAddr[] {
    return [...this.graph.subscribersOf(addr)].map(keyToAddr);
  }

  rangesOf(addr: CellAddr): RangeView[] {
    const ok = addrKey(addr);
    return this.graph.rangesOf(ok).map((rect) => ({
      owner: ok,
      rect,
      label: `${formatAddr({ row: rect.top, col: rect.left })}:${formatAddr({
        row: rect.bottom,
        col: rect.right,
      })}`,
    }));
  }

  allRanges(): RangeView[] {
    return this.graph.allRanges.map(({ owner, rect }) => ({
      owner,
      rect,
      label: `${formatAddr({ row: rect.top, col: rect.left })}:${formatAddr({
        row: rect.bottom,
        col: rect.right,
      })}`,
    }));
  }

  cycleOf(addr: CellAddr): string[] | undefined {
    return this.cycleMembers.get(addrKey(addr));
  }

  // —— 动态数组 / 溢出只读 API ——

  /** 某格若是溢出派生格，返回来源锚与偏移（UI 只读身份与提示用）。 */
  getOwnership(addr: CellAddr): Ownership | undefined {
    return this.spillIndex.ownershipAt(addr);
  }

  getSpillOverview(): SpillOverviewAnchor[] {
    return this.spillIndex.overview();
  }

  getSpillStats(): {
    anchors: number;
    conflicts: number;
    derivedCells: number;
    lookups: number;
    generations: number;
  } {
    return {
      anchors: this.spillIndex.anchorCount,
      conflicts: this.spillIndex.conflictCount,
      derivedCells: this.spillIndex.derivedCellCount,
      lookups: this.spillIndex.lookupVisits,
      generations: this.spillIndex.planGenerations,
    };
  }

  /** 网格统一显示入口：显式内容、公式锚运行态、溢出派生值。 */
  getCellDisplay(addr: CellAddr): CellDisplayInfo {
    const key = addrKey(addr);
    const content = this.contents.get(key);

    if (content) {
      if (content.kind === 'number') {
        return {
          text: scalarDisplay(numScalar(content.value!)),
          cls: 'num',
          title: `数值（精确 ${content.value!.num}/${content.value!.den}）`,
          derived: false,
        };
      }
      if (content.kind === 'text') {
        return { text: content.raw, cls: 'text', title: '文本', derived: false };
      }
      if (content.kind === 'blank') {
        return { text: '', cls: 'blank', title: '', derived: false };
      }

      const rt = this.runtime.get(key);
      const raw = content.raw;
      if (!rt || rt.status === 'waiting') {
        return { text: '计算中…', cls: 'waiting', title: raw, derived: false };
      }
      if (rt.status === 'error') {
        return {
          text: rt.failure?.label ?? '#错误!',
          cls: 'error',
          title: `${raw}\n${rt.failure?.detail ?? ''}\n来源：${rt.failure?.sources.join(', ') || '无'}`,
          derived: false,
        };
      }

      const value: CellValue = rt.result ?? (rt.value ? numScalar(rt.value) : BLANK);
      const s = scalarOf(value);
      const cls =
        s.kind === 'num'
          ? 'formula-ok'
          : s.kind === 'bool'
            ? 'bool'
            : s.kind === 'text'
              ? 'text-formula'
              : 'formula-ok';
      const anchorSpill = this.spillIndex.anchorByKey(key);
      const spillLine =
        value.kind === 'array'
          ? `\n动态数组 ${value.rows}×${value.cols}，输出区 ${
              anchorSpill ? formatRect(anchorSpill.rect) : '（未占用）'
            }`
          : '';
      return {
        text: scalarDisplay(s),
        cls,
        title: `${raw}\n精确值：${scalarExact(s)}${spillLine}`,
        derived: false,
      };
    }

    const owner = this.spillIndex.ownershipAt(addr);
    if (owner) {
      const s = this.spillIndex.derivedScalar(addr) ?? BLANK;
      const cls = [
        'derived-cell',
        s.kind === 'num' ? 'num' : s.kind === 'bool' ? 'bool' : s.kind === 'text' ? 'text' : '',
      ]
        .filter(Boolean)
        .join(' ');
      return {
        text: scalarDisplay(s),
        cls,
        title:
          `动态数组派生格（只读，不能直接编辑）\n来源锚 ${formatAddr(owner.anchor)}：${this.getRaw(owner.anchor)}\n` +
          `偏移：相对锚向下 ${owner.offsetRow + 1} 行、向右 ${owner.offsetCol + 1} 列\n当前值：${scalarDisplay(s) || '（空）'}`,
        derived: true,
        owner,
      };
    }
    return { text: '', cls: 'blank', title: '', derived: false };
  }

  getDiagnostics(): Diagnostics {
    const errorsByCode: Record<EvalErrorCode, number> = {
      PARSE: 0,
      CYCLE: 0,
      DEPENDENCY: 0,
      TYPE: 0,
      DIV0: 0,
      EMPTY: 0,
      SPILL: 0,
    };
    let waitingCells = 0;
    for (const rt of this.runtime.values()) {
      if (rt.status === 'waiting') waitingCells++;
      else if (rt.failure) errorsByCode[rt.failure.code]++;
    }
    const spill = this.getSpillStats();
    return {
      logicalEdges: this.graph.logicalEdgeCount,
      actualRanges: this.graph.allRanges.length,
      edgeAdds: this.graph.edgeAdds,
      edgeRemoves: this.graph.edgeRemoves,
      pointQueryVisits: this.graph.pointQueryVisits,
      rangeRebuilds: this.graph.rangeRebuilds,
      taskGenerations: this.taskGen,
      staleDropped: this.staleDropped,
      waitingCells,
      lastEvalCount: this.lastEvalCount,
      lastDurationMs: this.lastDurationMs,
      errorsByCode,
      spillAnchors: spill.anchors,
      spillConflicts: spill.conflicts,
      spillDerivedCells: spill.derivedCells,
      spillLookups: spill.lookups,
      spillPlanGenerations: spill.generations,
    };
  }

  // —— 编辑 ——

  /**
   * 原子批量编辑：先形成完整新内容，再逐属主增量重建依赖，
   * 然后启动新一代重算；受影响公式格立即进入 waiting。
   * 不逐格公布中间结果。
   */
  applyEdits(edits: Edit[], recordHistory = true): void {
    if (edits.length === 0) return;
    const before = new Map<string, string>();
    const after = new Map<string, string>();
    const editedKeys: string[] = [];

    // 1) 完整新内容（全部编辑先落地到一份草稿，再一次性提交）
    const next = new Map(this.contents);
    for (const edit of edits) {
      const key = addrKey(edit.addr);
      if (!editedKeys.includes(key)) editedKeys.push(key);
      if (!before.has(key)) before.set(key, this.contents.get(key)?.raw ?? '');
      after.set(key, edit.raw);
      const content = buildContent(edit.addr, edit.raw);
      if (content.kind === 'blank') next.delete(key);
      else next.set(key, content);
    }
    this.contents = next;
    this.bump('content');

    // 2) 增量重建受影响属主的依赖边与矩形索引
    for (const key of editedKeys) {
      const addr = keyToAddr(key);
      this.graph.rebuild(addr, this.contents.get(key));
    }
    this.bump('graph');

    if (recordHistory) {
      this.undoStack.push({ before, after });
      if (this.undoStack.length > 100) this.undoStack.shift();
      this.redoStack = [];
    }

    // 3) 受影响公式格先标 waiting，再启动新一代重算
    const affected = this.graph.reverseClosure(editedKeys);
    for (const key of affected) {
      const c = this.contents.get(key);
      if (c?.kind === 'formula' && !c.parseError) {
        this.runtime.set(key, { status: 'waiting' });
      }
    }
    this.bump('display');
    this.emit();

    this.scheduleRecalc();
  }

  undo(): boolean {
    const entry = this.undoStack.pop();
    if (!entry) return false;
    this.redoStack.push(entry);
    this.reapply(entry.before);
    return true;
  }

  redo(): boolean {
    const entry = this.redoStack.pop();
    if (!entry) return false;
    this.undoStack.push(entry);
    this.reapply(entry.after);
    return true;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  private reapply(rawMap: Map<string, string>): void {
    const edits: Edit[] = [...rawMap.entries()].map(([key, raw]) => ({
      addr: keyToAddr(key),
      raw,
    }));
    this.applyEdits(edits, false);
  }

  // —— 重算调度 —–

  private scheduleRecalc(): void {
    this.taskGen++;
    this.bump('task');
    const gen = this.taskGen;
    this.pending = new Promise<void>((resolve) => {
      queueMicrotask(() => {
        if (gen !== this.taskGen) {
          this.staleDropped++;
          resolve();
          return;
        }
        this.runRecalc(gen);
        resolve();
      });
    });
  }

  /** 取消当前已调度但尚未执行的重算代次（旧任务不得再占格）。 */
  cancelRecalc(): void {
    this.taskGen++;
    this.bump('task');
    this.emit();
  }

  /** 同步执行当前代重算（测试与导入需要确定性）。 */
  recalcNow(): void {
    this.taskGen++;
    this.bump('task');
    this.runRecalc(this.taskGen);
  }

  async whenIdle(): Promise<void> {
    while (this.pending) {
      const p = this.pending;
      await p;
      if (this.pending === p) {
        this.pending = null;
        return;
      }
    }
  }

  /**
   * 执行一代重算（流程见类注释）。代次不符则整代结果丢弃，绝不回填或占格。
   */
  private runRecalc(gen: number): void {
    const started =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    const formulaKeys = [...this.contents.values()]
      .filter((c) => c.kind === 'formula')
      .map((c) => c.key);

    const { order, cycleNodes, dependencyNodes, cycleMembers } =
      this.graph.classify(formulaKeys);
    this.cycleMembers = cycleMembers;
    const structuralErrorKeys = new Set<string>([...cycleNodes, ...dependencyNodes]);
    for (const c of this.contents.values()) {
      if (c.parseError) structuralErrorKeys.add(c.key);
    }

    const nextRuntime = new Map<string, CellRuntime>();
    let evalCount = 0;

    // 结构性错误（解析失败、循环 SCC、依赖错误）先落定
    for (const key of formulaKeys) {
      const content = this.contents.get(key)!;
      if (content.parseError) {
        nextRuntime.set(key, {
          status: 'error',
          failure: {
            code: 'PARSE',
            label: ERROR_CODE_TEXT.PARSE,
            detail: content.parseError,
            sources: [],
          },
        });
        continue;
      }
      if (cycleNodes.has(key)) {
        nextRuntime.set(key, {
          status: 'error',
          failure: {
            code: 'CYCLE',
            label: ERROR_CODE_TEXT.CYCLE,
            detail: `位于循环 ${(cycleMembers.get(key) ?? [key]).map((k) => formatAddr(keyToAddr(k))).join(' → ')} 中；依赖环上的格不沿旧值计算`,
            sources: (cycleMembers.get(key) ?? [key]).map((k) => formatAddr(keyToAddr(k))),
          },
        });
        continue;
      }
      if (dependencyNodes.has(key)) {
        const sources = [...this.graph.depsOf(key)]
          .filter((d) => structuralErrorKeys.has(d))
          .map((k) => formatAddr(keyToAddr(k)));
        nextRuntime.set(key, {
          status: 'error',
          failure: {
            code: 'DEPENDENCY',
            label: ERROR_CODE_TEXT.DEPENDENCY,
            detail: `依赖的格存在循环或错误，本格不能求值`,
            sources,
          },
        });
      }
    }

    // —— 第一遍：发现候选数组（溢出解析走上一代已确认索引） ——
    const pass1 = this.runPass(order, structuralErrorKeys, {
      useHint: false,
      hintOwners: new Map(),
      blockedCells: new Map(),
      blockedKeys: new Set(),
    });

    const candidates: { key: string; anchor: CellAddr; array: ArrayValue }[] = [];
    for (const key of order) {
      const v = pass1.results.get(key);
      if (v && isArrayValue(v)) candidates.push({ key, anchor: keyToAddr(key), array: v });
    }
    const plans = planSpills(candidates, (k) => this.contents.has(k));

    // —— 由全部候选规划构造第二遍的新所有权提示（只含本轮成功锚） ——
    const hintOwners = new Map<string, Ownership>();
    const blockedCells = new Map<string, string>();
    const blockedKeys = new Set<string>();
    for (const p of plans.values()) {
      if (p.conflict) {
        blockedKeys.add(p.key);
        for (let r = p.rect.top; r <= p.rect.bottom; r++) {
          for (let c = p.rect.left; c <= p.rect.right; c++) {
            blockedCells.set(`${r}:${c}`, p.key);
          }
        }
      } else {
        for (let r = 0; r < p.array.rows; r++) {
          for (let c = 0; c < p.array.cols; c++) {
            hintOwners.set(addrKey({ row: p.anchor.row + r, col: p.anchor.col + c }), {
              anchorKey: p.key,
              anchor: p.anchor,
              offsetRow: r,
              offsetCol: c,
            });
          }
        }
      }
    }

    // —— 第二遍：权威求值，派生读取只追本轮新锚数组 ——
    const pass2 = this.runPass(order, structuralErrorKeys, {
      useHint: true,
      hintOwners,
      blockedCells,
      blockedKeys,
    });

    const finished =
      typeof performance !== 'undefined' ? performance.now() : Date.now();

    // 代次闸：旧任务晚到，整代结果丢弃，不允许回填或占格
    if (gen !== this.taskGen) {
      this.staleDropped++;
      return;
    }

    // —— 统一提交溢出所有权：运行期出错的锚不建所有权；数组以第二遍为准 ——
    const skipCommitKeys = new Set<string>();
    const authoritativeArrays = new Map<string, ArrayValue>();
    for (const key of order) {
      const plan = plans.get(key);
      if (!plan || plan.conflict) continue;
      const v2 = pass2.results.get(key);
      const f2 = pass2.failures.get(key);
      if (f2 || !v2 || !isArrayValue(v2)) skipCommitKeys.add(key);
      else authoritativeArrays.set(key, v2);
    }
    this.spillIndex.commit(plans, gen, { skipKeys: skipCommitKeys, arrays: authoritativeArrays });

    // —— 汇总本代运行态（第二遍结果为准；冲突锚覆盖为 SPILL） ——
    for (const key of order) {
      const content = this.contents.get(key);
      if (!content || content.kind !== 'formula' || content.parseError) continue;
      if (cycleNodes.has(key) || dependencyNodes.has(key)) continue;

      const steps = pass2.stepsByKey.get(key) ?? [];
      const plan = plans.get(key);

      if (plan?.conflict) {
        const blockers = plan.blockers;
        nextRuntime.set(key, {
          status: 'error',
          steps,
          failure: {
            code: 'SPILL',
            label: ERROR_CODE_TEXT.SPILL,
            detail: `候选输出 ${formatRect(plan.rect)}（${plan.array.rows}×${plan.array.cols}）无法整体放置：${blockers
              .map((b) => b.label)
              .join('；')}。整块旧派生区已撤下，原输入未被触碰；清除障碍后下一次重算自动恢复`,
            sources: [...new Set(blockers.map((b: SpillBlocker) => formatAddr(b.addr)))],
          },
        });
        evalCount++;
        continue;
      }

      const f = pass2.failures.get(key);
      if (f) {
        nextRuntime.set(key, {
          status: 'error',
          steps,
          failure: {
            code: f.code,
            label: ERROR_CODE_TEXT[f.code],
            detail: f.detail,
            sources: f.sourceLabels(),
          },
        });
        continue;
      }

      const value = pass2.results.get(key);
      if (!value) {
        nextRuntime.set(key, {
          status: 'error',
          failure: {
            code: 'DEPENDENCY',
            label: ERROR_CODE_TEXT.DEPENDENCY,
            detail: '本格未完成求值',
            sources: [],
          },
        });
        continue;
      }

      const scalar = scalarOf(value);
      nextRuntime.set(key, {
        status: 'ok',
        result: value,
        value: scalar.kind === 'num' ? scalar.value : undefined,
        steps,
      });
      evalCount++;
    }

    // 清除已消失公式格的旧运行态，合并新结果
    const merged = new Map<string, CellRuntime>();
    for (const [key, rt] of this.runtime) {
      if (this.contents.has(key)) merged.set(key, rt);
    }
    for (const [key, rt] of nextRuntime) merged.set(key, rt);
    this.runtime = merged;
    this.lastEvalCount = evalCount;
    this.lastDurationMs = finished - started;
    this.bump('spill');
    this.bump('display');
    this.emit();
  }

  /**
   * 执行一遍拓扑序求值；会话内按 key 备忘，按需求值与活动集循环闸
   * 都在 demandEval / resolveRead 中处理。
   */
  private runPass(
    order: string[],
    structuralErrorKeys: Set<string>,
    hint: Pick<EvalSession, 'useHint' | 'hintOwners' | 'blockedCells' | 'blockedKeys'>,
  ): {
    results: Map<string, CellValue>;
    failures: Map<string, EvalFailure>;
    stepsByKey: Map<string, EvalStep[]>;
  } {
    const session: EvalSession = {
      results: new Map(),
      failures: new Map(),
      stepsByKey: new Map(),
      active: new Set(),
      reader: { self: { row: 0, col: 0 }, readValue: (addr) => this.resolveRead(addr, session) },
      structuralKeys: structuralErrorKeys,
      ...hint,
    };

    // 拓扑序驱动；已被按需求值的格直接采用其备忘结果/原始失败。
    for (const key of order) {
      if (session.results.has(key) || session.failures.has(key)) continue;
      try {
        this.demandEval(key, session, structuralErrorKeys);
      } catch {
        // 失败已记入 session.failures，运行态汇总阶段统一落定
      }
    }

    return {
      results: session.results,
      failures: session.failures,
      stepsByKey: session.stepsByKey,
    };
  }

  /** 求值期格读取：显式内容优先；否则按本轮提示或上一代所有权追到锚数组。 */
  private resolveRead(addr: CellAddr, session: EvalSession): CellValue {
    const key = addrKey(addr);
    const content = this.contents.get(key);

    if (content) {
      if (content.kind === 'number') return numScalar(content.value!);
      if (content.kind === 'text') return textScalar(content.raw);
      if (content.kind === 'blank') return BLANK;
      // 公式格：语法错误 / 静态循环或依赖结构中的格对下游一律表现为依赖错误，
      // 与既有“错误格不可读”语义一致（原始错误仍由该格自身运行态展示）。
      if (content.parseError || session.structuralKeys.has(key)) {
        throw new EvalFailure(
          'DEPENDENCY',
          `格 ${formatAddr(addr)} 存在语法、循环或依赖错误，其结果不可用`,
          [addr],
        );
      }
      // 第二遍中，被裁决冲突的锚其输出整块撤下：任何对锚本身的读取按依赖错误处理
      if (session.useHint && session.blockedKeys.has(key)) {
        throw new EvalFailure(
          'DEPENDENCY',
          `格 ${formatAddr(addr)} 的动态数组溢出冲突（#SPILL!），该锚整块旧派生区已撤下`,
          [addr],
        );
      }
      return this.demandEval(key, session, session.structuralKeys);
    }

    let owner: Ownership | undefined;
    if (session.useHint) {
      owner = session.hintOwners.get(key);
      if (!owner && session.blockedCells.has(key)) {
        const blockedKey = session.blockedCells.get(key)!;
        throw new EvalFailure(
          'DEPENDENCY',
          `格 ${formatAddr(addr)} 属于冲突锚 ${formatAddr(keyToAddr(blockedKey))} 的候选溢出区，该块已撤下`,
          [addr],
        );
      }
    } else {
      // 第一遍：沿上一代已确认所有权解析（计数真实访问），锚按当前公式重新求值
      owner = this.spillIndex.resolveOwnership(addr);
    }

    if (owner) {
      const anchorValue = this.demandEval(owner.anchorKey, session, session.structuralKeys);
      if (isArrayValue(anchorValue)) {
        const rr = addr.row - owner.anchor.row;
        const cc = addr.col - owner.anchor.col;
        if (rr >= 0 && rr < anchorValue.rows && cc >= 0 && cc < anchorValue.cols) {
          return anchorValue.data[rr][cc];
        }
      }
      // 新数组已不覆盖该位置（范围收缩）：尾巴立即按空白处理，绝不留旧值
      return BLANK;
    }
    return BLANK;
  }

  /** 按需求值一个公式 key（会话备忘 + 活动集循环闸）。 */
  private demandEval(
    key: string,
    session: EvalSession,
    structuralErrorKeys: Set<string>,
  ): CellValue {
    const cached = session.results.get(key);
    if (cached) return cached;
    const failed = session.failures.get(key);
    if (failed) {
      throw new EvalFailure(
        'DEPENDENCY',
        `格 ${formatAddr(keyToAddr(key))} 处于错误状态（${ERROR_CODE_TEXT[failed.code]}），其结果不可用`,
        [keyToAddr(key)],
      );
    }
    if (session.active.has(key)) {
      throw new EvalFailure(
        'CYCLE',
        `锚 ${formatAddr(keyToAddr(key))} 经溢出派生位置间接引用自身，依赖环不能递归重入`,
        [keyToAddr(key)],
      );
    }
    const content = this.contents.get(key);
    if (!content?.ast) {
      throw new EvalFailure('PARSE', content?.parseError ?? '公式无法解析', [keyToAddr(key)]);
    }
    if (structuralErrorKeys.has(key)) {
      throw new EvalFailure('DEPENDENCY', `格 ${formatAddr(keyToAddr(key))} 位于循环或依赖错误结构中`, [
        keyToAddr(key),
      ]);
    }

    session.active.add(key);
    const steps: EvalStep[] = [];
    session.stepsByKey.set(key, steps);
    const prevSelf = session.reader.self;
    session.reader.self = keyToAddr(key);
    try {
      const value = evaluateValue(content.ast, content.raw.slice(1), session.reader, steps);
      session.results.set(key, value);
      return value;
    } catch (e) {
      const f = e instanceof EvalFailure ? e : new EvalFailure('TYPE', String(e), [keyToAddr(key)]);
      session.failures.set(key, f);
      throw f;
    } finally {
      session.active.delete(key);
      session.reader.self = prevSelf;
    }
  }

  // —— 整体替换（导入/样表） ——

  /** 从原始输入全量重建：重新解析、重建依赖与溢出并求值，不读取任何缓存结果。 */
  replaceAll(rawEntries: { addr: CellAddr; raw: string }[]): void {
    this.contents = new Map();
    this.runtime = new Map();
    this.graph.reset();
    this.spillIndex.reset();
    this.undoStack = [];
    this.redoStack = [];
    for (const { addr, raw } of rawEntries) {
      if (raw.trim() === '') continue;
      this.contents.set(addrKey(addr), buildContent(addr, raw));
    }
    this.bump('content');
    for (const c of this.contents.values()) {
      this.graph.rebuild(c.addr, c);
    }
    this.bump('graph');
    this.recalcNow();
  }

  clearAll(): void {
    this.replaceAll([]);
  }

  get bounds(): { maxRows: number; maxCols: number } {
    return { maxRows: 2000, maxCols: 128 };
  }
}
