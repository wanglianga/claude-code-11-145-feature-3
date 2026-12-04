import { FormulaParseError } from './ast';

export type TokenType =
  | 'NUMBER'
  | 'STRING'
  | 'REF'
  | 'SUM'
  | 'FUNC'
  | 'TRUE'
  | 'FALSE'
  | 'LPAREN'
  | 'RPAREN'
  | 'COMMA'
  | 'COLON'
  | 'PLUS'
  | 'MINUS'
  | 'STAR'
  | 'SLASH'
  | 'EQ'
  | 'NE'
  | 'LT'
  | 'LE'
  | 'GT'
  | 'GE';

export interface Token {
  readonly type: TokenType;
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** STRING 记号解码后的文本值（"" 转义为一个 "）。 */
  readonly value?: string;
}

const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9';
const isLetter = (ch: string): boolean =>
  (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');

/**
 * 公式词法分析（输入不含开头的 '='）。
 * 数字与引用的合法性在语法阶段进一步校验。
 * 比较运算符（= <> < <= > >=）在此切词；双字符运算符优先。
 */
export function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t') {
      i++;
      continue;
    }
    const start = i;
    if (isDigit(ch) || (ch === '.' && isDigit(src[i + 1] ?? ''))) {
      while (i < n && (isDigit(src[i]) || src[i] === '.')) i++;
      // 科学计数法
      if (i < n && (src[i] === 'e' || src[i] === 'E')) {
        let j = i + 1;
        if (src[j] === '+' || src[j] === '-') j++;
        if (isDigit(src[j] ?? '')) {
          i = j;
          while (i < n && isDigit(src[i])) i++;
        }
      }
      tokens.push({ type: 'NUMBER', text: src.slice(start, i), start, end: i });
      continue;
    }
    if (ch === '"') {
      // 双引号字符串；"" 表示一个转义引号；按原样保留码点，比较时再按码点序。
      let j = i + 1;
      let value = '';
      let closed = false;
      while (j < n) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') {
            value += '"';
            j += 2;
            continue;
          }
          closed = true;
          j++;
          break;
        }
        value += src[j];
        j++;
      }
      if (!closed) throw new FormulaParseError('字符串缺少结束的双引号 "\""', start);
      tokens.push({ type: 'STRING', text: src.slice(start, j), start, end: j, value });
      i = j;
      continue;
    }
    if (isLetter(ch)) {
      let j = i;
      while (j < n && isLetter(src[j])) j++;
      const word = src.slice(i, j);
      const upper = word.toUpperCase();

      // 已知函数名：SUM 走专用矩形语法；SEQUENCE/FILTER 走通用调用语法。
      if (upper === 'SUM' || upper === 'SEQUENCE' || upper === 'FILTER') {
        tokens.push({
          type: upper === 'SUM' ? 'SUM' : 'FUNC',
          text: word,
          start,
          end: j,
        });
        i = j;
        continue;
      }

      // 布尔常量（后接数字时按引用候选处理，如 TRUE1 会在语法期被拒）。
      if ((upper === 'TRUE' || upper === 'FALSE') && !isDigit(src[j] ?? '')) {
        tokens.push({ type: upper, text: word, start, end: j });
        i = j;
        continue;
      }

      // 引用：字母列后必须紧跟数字行号
      let d = j;
      while (d < n && isDigit(src[d])) d++;
      if (d > j) {
        tokens.push({ type: 'REF', text: src.slice(i, d), start, end: d });
        i = d;
        continue;
      }
      throw new FormulaParseError(`无法识别的标识符 "${word}"`, start);
    }

    // 双字符比较运算符优先
    const two = src.slice(i, i + 2);
    if (two === '<>') {
      tokens.push({ type: 'NE', text: two, start, end: i + 2 });
      i += 2;
      continue;
    }
    if (two === '<=') {
      tokens.push({ type: 'LE', text: two, start, end: i + 2 });
      i += 2;
      continue;
    }
    if (two === '>=') {
      tokens.push({ type: 'GE', text: two, start, end: i + 2 });
      i += 2;
      continue;
    }

    const single: Record<string, TokenType> = {
      '(': 'LPAREN',
      ')': 'RPAREN',
      ',': 'COMMA',
      ':': 'COLON',
      '+': 'PLUS',
      '-': 'MINUS',
      '*': 'STAR',
      '/': 'SLASH',
      '=': 'EQ',
      '<': 'LT',
      '>': 'GT',
    };
    if (ch in single) {
      tokens.push({ type: single[ch], text: ch, start, end: i + 1 });
      i++;
      continue;
    }
    throw new FormulaParseError(`无法识别的字符 "${ch}"`, start);
  }
  return tokens;
}
