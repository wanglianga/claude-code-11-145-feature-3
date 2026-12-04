/**
 * 动态数组溢出（spill）规划与所有权索引。
 *
 * 存储方案（开发者选定：保锚数组 + 矩形所有权索引，而非逐格存值）：
 * - SpillIndex.anchors：每个成功锚保存当前数组数据与输出矩形（少展开元数据）；
 * - SpillIndex.ownerOf：派生格 key -> {锚 key, 行/列偏移}，命中、引用解析、
 *   冲突查询都经此映射到锚数组对应位置；
 * - conflictInfo：本轮冲突锚的候选矩形与障碍来源，供网格 #SPILL! 与检查器展示。
 *
 * 一轮重算先得到所有锚的候选形状，再统一核整区（表界 / 原输入与别的锚 /
 * 候选矩形两两相交），最后由引擎原子替换整个索引；旧派生区不会半旧半新。
 */
import type { CellAddr, Rect } from './address';
import { addrKey, formatAddr, formatRect, rectInBounds } from './address';
import type { ArrayValue, Scalar } from './value';

export type BlockerKind = 'bounds' | 'input' | 'anchor' | 'candidate';

export interface SpillBlocker {
  readonly addr: CellAddr;
  readonly kind: BlockerKind;
  /** 人类可读的障碍说明。 */
  readonly label: string;
  /** 障碍所属锚 key（候选相交 / 别的锚时）。 */
  readonly ownerKey?: string;
}

export interface SpillCandidate {
  readonly key: string;
  readonly anchor: CellAddr;
  readonly array: ArrayValue;
}

export interface PlannedAnchor extends SpillCandidate {
  readonly rect: Rect;
  readonly inBounds: boolean;
  blockers: SpillBlocker[];
  conflict: boolean;
}

export interface Ownership {
  readonly anchorKey: string;
  readonly anchor: CellAddr;
  readonly offsetRow: number;
  readonly offsetCol: number;
}

export interface CommittedSpillAnchor {
  readonly key: string;
  readonly anchor: CellAddr;
  readonly rect: Rect;
  readonly rows: number;
  readonly cols: number;
  readonly data: Scalar[][];
  readonly generation: number;
}

export interface ConflictInfo {
  readonly rect: Rect;
  readonly rows: number;
  readonly cols: number;
  readonly blockers: SpillBlocker[];
}

export interface SpillOverviewAnchor {
  key: string;
  addr: string;
  status: 'ok' | 'spill';
  rectLabel: string;
  rows: number;
  cols: number;
  derivedCells: number;
  blockers: SpillBlocker[];
}

function intersectRect(a: Rect, b: Rect): Rect | null {
  const top = Math.max(a.top, b.top);
  const left = Math.max(a.left, b.left);
  const bottom = Math.min(a.bottom, b.bottom);
  const right = Math.min(a.right, b.right);
  return top <= bottom && left <= right ? { top, left, bottom, right } : null;
}

/**
 * 规划一轮全部锚的候选溢出。纯函数：只依赖候选数组与“原输入是否占用某格”，
 * 不读本轮旧派生区——旧溢出不参与冲突裁决。
 */
export function planSpills(
  candidates: SpillCandidate[],
  contentHas: (key: string) => boolean,
): Map<string, PlannedAnchor> {
  const plans = new Map<string, PlannedAnchor>();

  // 1) 候选形状与表界
  for (const cand of candidates) {
    const rect: Rect = {
      top: cand.anchor.row,
      left: cand.anchor.col,
      bottom: cand.anchor.row + cand.array.rows - 1,
      right: cand.anchor.col + cand.array.cols - 1,
    };
    const plan: PlannedAnchor = {
      ...cand,
      rect,
      inBounds: rectInBounds(rect),
      blockers: [],
      conflict: false,
    };
    if (!plan.inBounds) {
      plan.conflict = true;
      plan.blockers.push({
        addr: cand.anchor,
        kind: 'bounds',
        label: `候选输出 ${formatRect(rect)}（${cand.array.rows}×${cand.array.cols}）越出表界 2000 行 × 128 列`,
      });
    }
    plans.set(cand.key, plan);
  }

  const addBlocker = (p: PlannedAnchor, b: SpillBlocker): void => {
    const dedupKey = `${b.kind}:${addrKey(b.addr)}:${b.ownerKey ?? ''}`;
    if (p.blockers.some((x) => `${x.kind}:${addrKey(x.addr)}:${x.ownerKey ?? ''}` === dedupKey)) return;
    p.blockers.push(b);
  };

  // 2) 不得覆盖任何非空原输入 / 别的锚点（contents 中所有非空键；排除自己的锚格）
  for (const p of plans.values()) {
    if (!p.inBounds) continue;
    for (let r = p.rect.top; r <= p.rect.bottom; r++) {
      for (let c = p.rect.left; c <= p.rect.right; c++) {
        const k = `${r}:${c}`;
        if (k === p.key) continue; // 锚格自身是输出原点，也是不可覆盖输入，但它属于本锚
        if (contentHas(k)) {
          const addr: CellAddr = { row: r, col: c };
          addBlocker(p, {
            addr,
            kind: 'input',
            label: `输出矩形覆盖已有非空内容格 ${formatAddr(addr)}（原输入或别的锚点）；即使值相同也冲突`,
          });
          p.conflict = true;
        }
      }
    }
  }

  // 3) 两个候选输出矩形相交 → 二者都 SPILL，不按求值先后抢格
  const valid = [...plans.values()].filter((p) => p.inBounds);
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      const a = valid[i];
      const b = valid[j];
      const inter = intersectRect(a.rect, b.rect);
      if (!inter) continue;
      a.conflict = true;
      b.conflict = true;
      addBlocker(a, {
        addr: { row: inter.top, col: inter.left },
        kind: 'candidate',
        ownerKey: b.key,
        label: `与锚 ${formatAddr(b.anchor)} 的候选矩形 ${formatRect(b.rect)} 在 ${formatRect(inter)} 相交；同代相交双方都 SPILL`,
      });
      addBlocker(b, {
        addr: { row: inter.top, col: inter.left },
        kind: 'candidate',
        ownerKey: a.key,
        label: `与锚 ${formatAddr(a.anchor)} 的候选矩形 ${formatRect(a.rect)} 在 ${formatRect(inter)} 相交；同代相交双方都 SPILL`,
      });
    }
  }

  return plans;
}

/** 已确认溢出状态：锚数组 + 派生格所有权索引 + 冲突信息。整代原子替换。 */
export class SpillIndex {
  private anchors = new Map<string, CommittedSpillAnchor>();
  private ownerOf = new Map<string, Ownership>();
  private conflicts = new Map<string, ConflictInfo>();

  // —— 真实工作量诊断 ——
  lookupVisits = 0;
  planGenerations = 0;
  lastDerivedCells = 0;
  lastConflictAnchors = 0;

  /**
   * 用一轮规划结果原子重建索引。
   * 成功锚占用矩形并建立逐格所有权；冲突锚只记录障碍，不建立任何派生格所有权
   * （其整块旧派生区随之撤下）。
   * - arrays：第二遍权威求值得到的数组覆盖第一遍候选（形状一致、值更新）；
   * - skipKeys：第二遍求值失败（运行期错误）的锚，不建立溢出，其运行态保留真实错误。
   */
  commit(
    plans: Map<string, PlannedAnchor>,
    generation: number,
    opts: { skipKeys?: Set<string>; arrays?: Map<string, ArrayValue> } = {},
  ): void {
    this.anchors.clear();
    this.ownerOf.clear();
    this.conflicts.clear();

    let derived = 0;
    let conflictCount = 0;
    for (const p of plans.values()) {
      if (opts.skipKeys?.has(p.key)) continue;
      const array = opts.arrays?.get(p.key) ?? p.array;
      if (p.conflict) {
        conflictCount++;
        this.conflicts.set(p.key, {
          rect: p.rect,
          rows: p.array.rows,
          cols: p.array.cols,
          blockers: p.blockers.map((b) => ({ ...b })),
        });
        continue;
      }
      this.anchors.set(p.key, {
        key: p.key,
        anchor: p.anchor,
        rect: p.rect,
        rows: array.rows,
        cols: array.cols,
        data: array.data,
        generation,
      });
      for (let r = 0; r < array.rows; r++) {
        for (let c = 0; c < array.cols; c++) {
          // 锚格原点（0,0）本身是公式锚输入，不走派生所有权；只索引真正的派生格。
          if (r === 0 && c === 0) continue;
          this.ownerOf.set(addrKey({ row: p.anchor.row + r, col: p.anchor.col + c }), {
            anchorKey: p.key,
            anchor: p.anchor,
            offsetRow: r,
            offsetCol: c,
          });
          derived++;
        }
      }
    }
    this.lastDerivedCells = derived;
    this.lastConflictAnchors = conflictCount;
    this.planGenerations++;
  }

  reset(): void {
    this.anchors.clear();
    this.ownerOf.clear();
    this.conflicts.clear();
    this.lookupVisits = 0;
    this.planGenerations = 0;
    this.lastDerivedCells = 0;
    this.lastConflictAnchors = 0;
  }

  /** UI/查询用：不计数的所有权查询。 */
  ownershipAt(addr: CellAddr): Ownership | undefined {
    return this.ownerOf.get(addrKey(addr));
  }

  /** 求值期解析用：命中所有权并累计实际访问。 */
  resolveOwnership(addr: CellAddr): Ownership | undefined {
    this.lookupVisits++;
    return this.ownerOf.get(addrKey(addr));
  }

  anchorByKey(key: string): CommittedSpillAnchor | undefined {
    return this.anchors.get(key);
  }

  conflictOf(key: string): ConflictInfo | undefined {
    return this.conflicts.get(key);
  }

  get anchorCount(): number {
    return this.anchors.size;
  }

  get conflictCount(): number {
    return this.conflicts.size;
  }

  get derivedCellCount(): number {
    return this.lastDerivedCells;
  }

  /** 派生格当前值（经所有权映射到锚数组）；无所有权返回 undefined。 */
  derivedScalar(addr: CellAddr): Scalar | undefined {
    const o = this.ownerOf.get(addrKey(addr));
    if (!o) return undefined;
    const a = this.anchors.get(o.anchorKey);
    if (!a) return undefined;
    return a.data[o.offsetRow]?.[o.offsetCol];
  }

  /** 供检查器/诊断展示的全量所有权状态。 */
  overview(): SpillOverviewAnchor[] {
    const out: SpillOverviewAnchor[] = [];
    for (const a of this.anchors.values()) {
      out.push({
        key: a.key,
        addr: formatAddr(a.anchor),
        status: 'ok',
        rectLabel: formatRect(a.rect),
        rows: a.rows,
        cols: a.cols,
        derivedCells: a.rows * a.cols - 1,
        blockers: [],
      });
    }
    for (const [key, c] of this.conflicts) {
      const anchor = keyToAddrSafe(key);
      out.push({
        key,
        addr: formatAddr(anchor),
        status: 'spill',
        rectLabel: formatRect(c.rect),
        rows: c.rows,
        cols: c.cols,
        derivedCells: 0,
        blockers: c.blockers,
      });
    }
    out.sort((x, y) => x.addr.localeCompare(y.addr, undefined, { numeric: true }));
    return out;
  }
}

function keyToAddrSafe(key: string): CellAddr {
  const [row, col] = key.split(':').map(Number);
  return { row, col };
}
