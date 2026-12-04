import { parseAddr, parseRect, rectInBounds, formatRect } from './address';
import type { AstNode, CompareOp, BinaryOp } from './ast';
import { FormulaParseError } from './ast';
import { tokenize } from './lexer';
import type { Token, TokenType } from './lexer';
import { parseDecimal } from './rational';

const COMPARE_TOKEN: Partial<Record<TokenType, CompareOp>> = {
  EQ: '=',
  NE: '<>',
  LT: '<',
  LE: '<=',
  GT: '>',
  GE: '>=',
};
const COMPARE_TYPES = new Set<TokenType>(Object.keys(COMPARE_TOKEN) as TokenType[]);

/**
 * 递归下降解析，优先级从低到高：
 *   comparison := additive [ 比较符 additive ]   （至多一个比较，禁止链式）
 *   additive   := term (('+'|'-') term)*
 *   term       := factor (('*'|'/') factor)*
 *   factor     := '-' factor | primary
 *   primary    := NUMBER | TRUE | FALSE | REF | SUM '(' REF ':' REF ')'
 *               | SEQUENCE/FILTER '(' 参数表 ')' | '(' comparison ')'
 * 函数参数可以是裸矩形区域（REF ':' REF）或任意表达式；
 * 所有地址与矩形在解析期完成越界校验与坐标规范化。
 */
class Parser {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): AstNode {
    if (this.tokens.length === 0) {
      throw new FormulaParseError('公式内容为空', 0);
    }
    const node = this.parseComparison();
    if (this.pos < this.tokens.length) {
      const t = this.tokens[this.pos];
      throw new FormulaParseError(`意外的记号 "${t.text}"`, t.start);
    }
    return node;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  /** 比较层：优先级低于算术；只允许一个比较运算符（不做链式比较）。 */
  private parseComparison(): AstNode {
    const left = this.parseAdditive();
    const t = this.peek();
    if (!t || !COMPARE_TYPES.has(t.type)) return left;
    this.pos++;
    const right = this.parseAdditive();
    const op = COMPARE_TOKEN[t.type]!;
    const next = this.peek();
    if (next && COMPARE_TYPES.has(next.type)) {
      throw new FormulaParseError(
        '不支持链式比较（如 A<B<C 或 A=B=C），请用括号分组或拆成多个比较',
        next.start,
      );
    }
    return { kind: 'compare', op, left, right, start: left.start, end: right.end };
  }

  private parseAdditive(): AstNode {
    let left = this.parseTerm();
    while (true) {
      const t = this.peek();
      if (!t || (t.type !== 'PLUS' && t.type !== 'MINUS')) break;
      this.pos++;
      const right = this.parseTerm();
      const op: BinaryOp = t.type === 'PLUS' ? '+' : '-';
      left = { kind: 'bin', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  private parseTerm(): AstNode {
    let left = this.parseFactor();
    while (true) {
      const t = this.peek();
      if (!t || (t.type !== 'STAR' && t.type !== 'SLASH')) break;
      this.pos++;
      const right = this.parseFactor();
      const op: BinaryOp = t.type === 'STAR' ? '*' : '/';
      left = { kind: 'bin', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  private parseFactor(): AstNode {
    const t = this.peek();
    if (!t) throw new FormulaParseError('公式在此突然结束', this.tokens.at(-1)?.end ?? 0);
    if (t.type === 'MINUS') {
      this.pos++;
      const operand = this.parseFactor();
      return { kind: 'un', op: '-', operand, start: t.start, end: operand.end };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): AstNode {
    const t = this.peek();
    if (!t) throw new FormulaParseError('公式在此突然结束', 0);

    if (t.type === 'NUMBER') {
      this.pos++;
      if (parseDecimal(t.text) === null) {
        throw new FormulaParseError(`非法数字 "${t.text}"`, t.start);
      }
      return { kind: 'num', raw: t.text, start: t.start, end: t.end };
    }

    if (t.type === 'TRUE' || t.type === 'FALSE') {
      this.pos++;
      return { kind: 'bool', value: t.type === 'TRUE', start: t.start, end: t.end };
    }

    if (t.type === 'STRING') {
      this.pos++;
      return { kind: 'str', value: t.value ?? t.text.slice(1, -1), start: t.start, end: t.end };
    }

    if (t.type === 'REF') {
      this.pos++;
      const addr = parseAddr(t.text);
      if (!addr) throw new FormulaParseError(`非法或越界引用 "${t.text}"`, t.start);
      return { kind: 'ref', addr, label: t.text.toUpperCase(), start: t.start, end: t.end };
    }

    if (t.type === 'SUM') {
      this.pos++;
      return this.parseSum(t);
    }

    if (t.type === 'FUNC') {
      this.pos++;
      return this.parseArrayCall(t);
    }

    if (t.type === 'LPAREN') {
      this.pos++;
      const inner = this.parseComparison();
      const close = this.peek();
      if (!close || close.type !== 'RPAREN') {
        throw new FormulaParseError('缺少右括号 ")"', t.start);
      }
      this.pos++;
      return { ...inner, start: t.start, end: close.end };
    }

    throw new FormulaParseError(`意外的记号 "${t.text}"`, t.start);
  }

  private parseSum(sumToken: Token): AstNode {
    const lp = this.peek();
    if (!lp || lp.type !== 'LPAREN') {
      throw new FormulaParseError('SUM 后缺少 "("', sumToken.start);
    }
    this.pos++;
    const a = this.peek();
    if (!a || a.type !== 'REF') {
      throw new FormulaParseError('SUM 内必须是 A1:B2 形式的矩形', lp.start);
    }
    this.pos++;
    const colon = this.peek();
    if (!colon || colon.type !== 'COLON') {
      throw new FormulaParseError('SUM 内缺少 ":" 矩形分隔符', a.end);
    }
    this.pos++;
    const b = this.peek();
    if (!b || b.type !== 'REF') {
      throw new FormulaParseError('SUM 矩形缺少结束地址', colon.end);
    }
    this.pos++;
    const close = this.peek();
    if (!close || close.type !== 'RPAREN') {
      throw new FormulaParseError('SUM 缺少右括号 ")"', b.end);
    }
    this.pos++;
    const rect = parseRect(`${a.text}:${b.text}`);
    if (!rect || !rectInBounds(rect)) {
      throw new FormulaParseError(
        `SUM 矩形 "${a.text}:${b.text}" 非法或超出 2000 行 × 128 列边界`,
        a.start,
      );
    }
    return {
      kind: 'sum',
      rect,
      label: formatRect(rect),
      start: sumToken.start,
      end: close.end,
    };
  }

  /**
   * 解析 SEQUENCE / FILTER 调用。参数按逗号切分；
   * 每个参数若呈现 REF ':' REF 形态则解析为裸区域节点，否则按完整表达式解析
   * （因此嵌套函数、比较、算术都可以作为参数）。
   */
  private parseArrayCall(fnToken: Token): AstNode {
    const name = fnToken.text.toUpperCase();
    const lp = this.peek();
    if (!lp || lp.type !== 'LPAREN') {
      throw new FormulaParseError(`${name} 后缺少 "("`, fnToken.start);
    }
    this.pos++;

    const args: AstNode[] = [];
    if (this.peek()?.type !== 'RPAREN') {
      args.push(this.parseCallArg());
      while (this.peek()?.type === 'COMMA') {
        this.pos++;
        if (this.peek()?.type === 'RPAREN') {
          throw new FormulaParseError(`${name} 参数列表末尾多了一个逗号`, this.peek()!.start);
        }
        args.push(this.parseCallArg());
      }
    }

    const close = this.peek();
    if (!close || close.type !== 'RPAREN') {
      throw new FormulaParseError(`${name} 缺少右括号 ")"`, fnToken.start);
    }
    this.pos++;

    if (name === 'FILTER') {
      if (args.length !== 2) {
        throw new FormulaParseError(
          'FILTER 需要恰好两个参数：FILTER(二维区域, 一列条件区域)',
          fnToken.start,
        );
      }
    } else if (name === 'SEQUENCE') {
      if (args.length < 1 || args.length > 3) {
        throw new FormulaParseError(
          'SEQUENCE 需要 1 至 3 个参数：SEQUENCE(n,start,step)',
          fnToken.start,
        );
      }
    } else {
      throw new FormulaParseError(`未知函数 "${fnToken.text}"`, fnToken.start);
    }

    return {
      kind: 'call',
      name: name === 'FILTER' ? 'FILTER' : 'SEQUENCE',
      args,
      start: fnToken.start,
      end: close.end,
    };
  }

  /** 解析一个调用参数：优先识别裸矩形区域，否则走完整比较表达式。 */
  private parseCallArg(): AstNode {
    const t0 = this.peek();
    const t1 = this.tokens[this.pos + 1];
    const t2 = this.tokens[this.pos + 2];
    if (t0?.type === 'REF' && t1?.type === 'COLON' && t2?.type === 'REF') {
      this.pos += 3;
      const rect = parseRect(`${t0.text}:${t2.text}`);
      if (!rect || !rectInBounds(rect)) {
        throw new FormulaParseError(
          `区域 "${t0.text}:${t2.text}" 非法或超出 2000 行 × 128 列边界`,
          t0.start,
        );
      }
      return { kind: 'region', rect, label: formatRect(rect), start: t0.start, end: t2.end };
    }
    return this.parseComparison();
  }
}

/** 解析完整公式输入（含开头 '='），返回 AST；语法/越界错误抛 FormulaParseError。 */
export function parseFormula(input: string): AstNode {
  const body = input.startsWith('=') ? input.slice(1) : input;
  const tokens = tokenize(body);
  return new Parser(tokens).parse();
}

/** 收集 AST 内全部引用（单格 + 矩形/区域内每一格），用于建立语法依赖。 */
export function collectRefs(ast: AstNode): {
  cells: { row: number; col: number }[];
  ranges: { top: number; left: number; bottom: number; right: number }[];
} {
  const cells: { row: number; col: number }[] = [];
  const ranges: { top: number; left: number; bottom: number; right: number }[] = [];
  const pushRect = (rect: { top: number; left: number; bottom: number; right: number }): void => {
    ranges.push(rect);
    for (let r = rect.top; r <= rect.bottom; r++) {
      for (let c = rect.left; c <= rect.right; c++) {
        cells.push({ row: r, col: c });
      }
    }
  };
  const walk = (node: AstNode): void => {
    switch (node.kind) {
      case 'num':
      case 'bool':
      case 'str':
        return;
      case 'ref':
        cells.push(node.addr);
        return;
      case 'region':
      case 'sum':
        pushRect(node.rect);
        return;
      case 'un':
        walk(node.operand);
        return;
      case 'bin':
      case 'compare':
        walk(node.left);
        walk(node.right);
        return;
      case 'call':
        for (const arg of node.args) walk(arg);
        return;
    }
  };
  walk(ast);
  return { cells, ranges };
}
