/**
 * 统一单元格值模型：
 * - 标量：精确有理数（数值）/ 布尔 / 文本 / 空白；
 * - 数组：动态数组公式（SEQUENCE / FILTER）产出的二维标量网格，
 *   仅存在于锚公式的求值结果与已确认的溢出所有权索引中，绝不写入 contents。
 * 数值仍以 bigint 有理数精确表示；布尔是独立类型，0 与文本 "TRUE" 都不是真。
 */
import { toDisplayString, type Rational } from './rational';

export type ScalarKind = 'num' | 'bool' | 'text' | 'blank';

export interface NumScalar {
  readonly kind: 'num';
  readonly value: Rational;
}
export interface BoolScalar {
  readonly kind: 'bool';
  readonly value: boolean;
}
export interface TextScalar {
  readonly kind: 'text';
  readonly value: string;
}
export interface BlankScalar {
  readonly kind: 'blank';
}

export type Scalar = NumScalar | BoolScalar | TextScalar | BlankScalar;

export interface ArrayValue {
  readonly kind: 'array';
  /** 行数（≥1）。 */
  readonly rows: number;
  /** 列数（≥1）；SEQUENCE 恒为 1。 */
  readonly cols: number;
  /** data[row][col]，按原行序排列。 */
  readonly data: Scalar[][];
}

export type CellValue = Scalar | ArrayValue;

export const BLANK: BlankScalar = { kind: 'blank' };

export function numScalar(value: Rational): NumScalar {
  return { kind: 'num', value };
}
export function boolScalar(value: boolean): BoolScalar {
  return { kind: 'bool', value };
}
export function textScalar(value: string): TextScalar {
  return { kind: 'text', value };
}
export function makeArray(rows: number, cols: number, data: Scalar[][]): ArrayValue {
  return { kind: 'array', rows, cols, data };
}
export function isArrayValue(v: CellValue): v is ArrayValue {
  return v.kind === 'array';
}

/**
 * 标量上下文取格值：引用到数组锚点本身时取左上角
 * （锚格屏幕上显示的就是数组首项）；引用派生格时解析器已返回对应标量。
 */
export function scalarOf(v: CellValue): Scalar {
  if (v.kind === 'array') return v.data[0]?.[0] ?? BLANK;
  return v;
}

/** 标量的展示文本（布尔显示 TRUE/FALSE，空白显示空串）。 */
export function scalarDisplay(s: Scalar): string {
  switch (s.kind) {
    case 'num':
      return toDisplayString(s.value);
    case 'bool':
      return s.value ? 'TRUE' : 'FALSE';
    case 'text':
      return s.value;
    case 'blank':
      return '';
  }
}

/** 标量的精确表示（计算链/检查器用）。 */
export function scalarExact(s: Scalar): string {
  switch (s.kind) {
    case 'num':
      return `${s.value.num}/${s.value.den}`;
    case 'bool':
      return s.value ? 'true' : 'false';
    case 'text':
      return `"${s.value}"`;
    case 'blank':
      return 'blank';
  }
}

export function scalarTypeLabel(s: Scalar): string {
  switch (s.kind) {
    case 'num':
      return '数值';
    case 'bool':
      return '布尔';
    case 'text':
      return '文本';
    case 'blank':
      return '空白';
  }
}

/**
 * 文本按 Unicode 码点序比较（而非 UTF-16 码元），返回 -1/0/1。
 */
export function compareCodePoint(a: string, b: string): number {
  const ca = Array.from(a, (ch) => ch.codePointAt(0) ?? 0);
  const cb = Array.from(b, (ch) => ch.codePointAt(0) ?? 0);
  const n = Math.min(ca.length, cb.length);
  for (let i = 0; i < n; i++) {
    if (ca[i] !== cb[i]) return ca[i] < cb[i] ? -1 : 1;
  }
  if (ca.length === cb.length) return 0;
  return ca.length < cb.length ? -1 : 1;
}

/** 数组预览文本（计算步骤里展示，过长截断）。 */
export function arrayPreview(a: ArrayValue, maxItems = 12): string {
  const flat: string[] = [];
  for (const row of a.data) for (const s of row) flat.push(scalarDisplay(s) || '∅');
  if (flat.length <= maxItems) return flat.join(', ');
  return `${flat.slice(0, maxItems).join(', ')} …（共 ${a.rows}×${a.cols}=${a.rows * a.cols} 格）`;
}
