import type { CellAddr, Rect } from './address';

export type BinaryOp = '+' | '-' | '*' | '/';

/** 比较运算符；优先级低于算术，且不允许链式比较。 */
export type CompareOp = '=' | '<>' | '<' | '<=' | '>' | '>=';

export type ArrayFuncName = 'SEQUENCE' | 'FILTER';

export interface AstNodeBase {
  readonly start: number; // 在等号之后源码中的起始下标
  readonly end: number; //  exclusive
}

export interface NumberNode extends AstNodeBase {
  readonly kind: 'num';
  readonly raw: string;
}

export interface BoolNode extends AstNodeBase {
  readonly kind: 'bool';
  readonly value: boolean;
}

export interface StringNode extends AstNodeBase {
  readonly kind: 'str';
  readonly value: string;
}

export interface RefNode extends AstNodeBase {
  readonly kind: 'ref';
  readonly addr: CellAddr;
  readonly label: string;
}

export interface UnaryNode extends AstNodeBase {
  readonly kind: 'un';
  readonly op: '-';
  readonly operand: AstNode;
}

export interface BinaryNode extends AstNodeBase {
  readonly kind: 'bin';
  readonly op: BinaryOp;
  readonly left: AstNode;
  readonly right: AstNode;
}

export interface CompareNode extends AstNodeBase {
  readonly kind: 'compare';
  readonly op: CompareOp;
  readonly left: AstNode;
  readonly right: AstNode;
}

export interface SumNode extends AstNodeBase {
  readonly kind: 'sum';
  readonly rect: Rect;
  readonly label: string;
}

/** 函数调用中的裸矩形参数，如 FILTER(J2:L13, M2:M13) 里的区域。 */
export interface RegionNode extends AstNodeBase {
  readonly kind: 'region';
  readonly rect: Rect;
  readonly label: string;
}

/** 动态数组函数调用：SEQUENCE(n,start,step) / FILTER(区域,条件列)。 */
export interface CallNode extends AstNodeBase {
  readonly kind: 'call';
  readonly name: ArrayFuncName;
  readonly args: AstNode[];
}

export type AstNode =
  | NumberNode
  | BoolNode
  | StringNode
  | RefNode
  | UnaryNode
  | BinaryNode
  | CompareNode
  | SumNode
  | RegionNode
  | CallNode;

export class FormulaParseError extends Error {
  readonly position: number;
  constructor(message: string, position: number) {
    super(`${message}（位置 ${position}）`);
    this.name = 'FormulaParseError';
    this.position = position;
  }
}
