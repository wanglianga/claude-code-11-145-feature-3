import type { CellAddr } from './address';
import { formatAddr, iterRect, rectSize } from './address';
import type { AstNode, CompareOp } from './ast';
import { EvalFailure } from './errors';
import {
  add,
  div,
  mul,
  negate,
  parseDecimal,
  sub,
  toDisplayString,
  type Rational,
} from './rational';
import {
  arrayPreview,
  BLANK,
  compareCodePoint,
  isArrayValue,
  makeArray,
  numScalar,
  scalarDisplay,
  scalarExact,
  scalarOf,
  scalarTypeLabel,
  textScalar,
  boolScalar,
  type CellValue,
  type Scalar,
} from './value';

export interface EvalStep {
  /** 子表达式，例如 "A1+1"、"SUM(A1:A3)"、"SEQUENCE(10,1,1)"。 */
  readonly expr: string;
  /** 该步结果的展示文本（仅展示；数组为预览）。 */
  readonly result: string;
  /** 精确表示（分数 / true|false / "文本" / 数组维度）。 */
  readonly exact: string;
  /** 人类可读说明。 */
  readonly detail: string;
  readonly sources: string[];
}

/**
 * 求值期格读取器（由引擎实现）：
 * - 显式输入格返回其值；
 * - 公式锚格可能触发按需求值并返回数组；
 * - 溢出派生格由引擎映射到当前锚数组的对应偏移。
 */
export interface ValueReader {
  readValue(addr: CellAddr): CellValue;
  /** 当前求值的宿主格（用于除 0 等错误定位）。 */
  self: CellAddr;
}

const OP_TEXT = { '+': '加', '-': '减', '*': '乘', '/': '除' } as const;
const CMP_TEXT: Record<CompareOp, string> = {
  '=': '等于',
  '<>': '不等于',
  '<': '小于',
  '<=': '小于等于',
  '>': '大于',
  '>=': '大于等于',
};

const fractionText = (r: Rational): string => `${r.num}/${r.den}`;
const R0: Rational = { num: 0n, den: 1n };
const R1: Rational = { num: 1n, den: 1n };

/** 收集 AST 中直接出现的单格引用（用于把类型错误定位到具体来源格）。 */
function collectRefAddrs(node: AstNode): CellAddr[] {
  const out: CellAddr[] = [];
  const walk = (n: AstNode): void => {
    switch (n.kind) {
      case 'ref':
        out.push(n.addr);
        return;
      case 'un':
        walk(n.operand);
        return;
      case 'bin':
      case 'compare':
        walk(n.left);
        walk(n.right);
        return;
      case 'call':
        for (const a of n.args) walk(a);
        return;
      default:
        return;
    }
  };
  walk(node);
  return out;
}

/** 算术上下文取数值：空白按 0（沿用既有语义）；布尔/文本/异类型报 TYPE。 */
function asNumber(s: Scalar, sources: CellAddr[], context: string): Rational {
  if (s.kind === 'num') return s.value;
  if (s.kind === 'blank') return R0;
  if (s.kind === 'bool') {
    throw new EvalFailure(
      'TYPE',
      `布尔值 ${s.value ? 'TRUE' : 'FALSE'} 不能作为数值参与${context}；比较结果是布尔类型，不自动按 1/0 换算`,
      sources,
    );
  }
  throw new EvalFailure(
    'TYPE',
    `文本「${s.value}」不能作为数值参与${context}`,
    sources,
  );
}

function rationalCompare(a: Rational, b: Rational): number {
  const lhs = a.num * b.den;
  const rhs = b.num * a.den;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

function applyCompare(op: CompareOp, l: Scalar, r: Scalar, sources: CellAddr[]): boolean {
  // 空白没有类型：与数值比较按 0，与文本比较按空串，空白互比按 0/0。
  let a: Scalar = l;
  let b: Scalar = r;
  if (a.kind === 'blank' && b.kind === 'num') a = numScalar(R0);
  else if (b.kind === 'blank' && a.kind === 'num') b = numScalar(R0);
  else if (a.kind === 'blank' && b.kind === 'text') a = textScalar('');
  else if (b.kind === 'blank' && a.kind === 'text') b = textScalar('');
  else if (a.kind === 'blank' && b.kind === 'blank') {
    a = numScalar(R0);
    b = numScalar(R0);
  }

  // 同类型标量才可比较；类型不同直接 TYPE（数值 0 与布尔 FALSE 也不例外）。
  if (a.kind !== b.kind) {
    throw new EvalFailure(
      'TYPE',
      `比较两侧类型不同：${scalarTypeLabel(l)}（${scalarDisplay(l) || '空'}）与 ${scalarTypeLabel(
        r,
      )}（${scalarDisplay(r) || '空'}）；比较只对同类型标量求值`,
      sources,
    );
  }

  let cmp: number;
  if (a.kind === 'num' && b.kind === 'num') {
    cmp = rationalCompare(a.value, b.value);
  } else if (a.kind === 'text' && b.kind === 'text') {
    cmp = compareCodePoint(a.value, b.value); // 文本按码点序
  } else if (a.kind === 'bool' && b.kind === 'bool') {
    // 布尔只支持相等/不等；大小比较无定义
    if (op !== '=' && op !== '<>') {
      throw new EvalFailure('TYPE', '布尔值只支持 = 与 <> 比较，不支持大小比较', sources);
    }
    return op === '=' ? a.value === b.value : a.value !== b.value;
  } else {
    throw new EvalFailure('TYPE', `不支持的比较类型组合：${a.kind} / ${b.kind}`, sources);
  }

  switch (op) {
    case '=':
      return cmp === 0;
    case '<>':
      return cmp !== 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
  }
}

/**
 * 对一棵 AST 求值为统一 CellValue。调用方保证依赖已按代次组织；
 * 运行期类型错误、除 0、EMPTY、循环重入均以 EvalFailure 抛出并带来源。
 * 每一步求值写入 steps，供界面展示计算链。
 */
export function evaluateValue(
  ast: AstNode,
  srcBody: string,
  reader: ValueReader,
  steps: EvalStep[],
): CellValue {
  const slice = (node: AstNode): string =>
    srcBody.slice(node.start, node.end).replace(/\s+/g, ' ');

  const argLabel = (node: AstNode): string => {
    if (node.kind === 'region' || node.kind === 'sum') return node.label;
    return slice(node);
  };

  const evalNode = (node: AstNode): CellValue => {
    switch (node.kind) {
      case 'num': {
        const v = parseDecimal(node.raw)!;
        steps.push({
          expr: slice(node),
          result: toDisplayString(v),
          exact: fractionText(v),
          detail: `十进制字面量精确表示为 ${fractionText(v)}，显示小数不回写计算链`,
          sources: [],
        });
        return numScalar(v);
      }
      case 'bool': {
        steps.push({
          expr: slice(node),
          result: node.value ? 'TRUE' : 'FALSE',
          exact: node.value ? 'true' : 'false',
          detail: `布尔常量 ${node.value ? 'TRUE（真）' : 'FALSE（假）'}；只有恰为布尔 TRUE 的条件行会被 FILTER 保留`,
          sources: [],
        });
        return boolScalar(node.value);
      }
      case 'str': {
        steps.push({
          expr: slice(node),
          result: node.value,
          exact: `"${node.value}"`,
          detail: `文本常量「${node.value}」；文本比较按 Unicode 码点序，与数值/布尔类型不同时比较报类型错误`,
          sources: [],
        });
        return textScalar(node.value);
      }
      case 'ref': {
        const value = reader.readValue(node.addr);
        const s = scalarOf(value);
        const blank = s.kind === 'blank';
        steps.push({
          expr: node.label,
          result: scalarDisplay(s),
          exact: scalarExact(s),
          detail: blank
            ? `读取单格 ${node.label}：该格为空白（或其溢出区域已收缩），算术/数值比较按 0 处理`
            : value.kind === 'array'
              ? `读取锚格 ${node.label}：该锚当前产出 ${value.rows}×${value.cols} 数组，标量上下文取左上角 ${scalarDisplay(s)}`
              : `读取单格 ${node.label}：${scalarTypeLabel(s)}值 ${scalarExact(s)}`,
          sources: [node.label],
        });
        return value;
      }
      case 'un': {
        const s = scalarOf(evalNode(node.operand));
        const v = asNumber(s, collectRefAddrs(node.operand), '取负');
        const r = negate(v);
        steps.push({
          expr: slice(node),
          result: toDisplayString(r),
          exact: fractionText(r),
          detail: `负号：对 ${fractionText(v)} 取负，得 ${fractionText(r)}`,
          sources: [],
        });
        return numScalar(r);
      }
      case 'bin': {
        const ls = scalarOf(evalNode(node.left));
        const rs = scalarOf(evalNode(node.right));
        const lv = asNumber(ls, collectRefAddrs(node.left), `「${node.op}」运算`);
        const rv = asNumber(rs, collectRefAddrs(node.right), `「${node.op}」运算`);
        let r: Rational;
        switch (node.op) {
          case '+':
            r = add(lv, rv);
            break;
          case '-':
            r = sub(lv, rv);
            break;
          case '*':
            r = mul(lv, rv);
            break;
          case '/':
            if (rv.num === 0n) {
              throw new EvalFailure(
                'DIV0',
                `除数 ${slice(node.right)} 求值为 0，除法无法进行`,
                [reader.self],
              );
            }
            r = div(lv, rv);
            break;
        }
        steps.push({
          expr: slice(node),
          result: toDisplayString(r),
          exact: fractionText(r),
          detail: `${OP_TEXT[node.op]}法：${fractionText(lv)} ${node.op} ${fractionText(rv)} = ${fractionText(r)}`,
          sources: [],
        });
        return numScalar(r);
      }
      case 'compare': {
        const ls = scalarOf(evalNode(node.left));
        const rs = scalarOf(evalNode(node.right));
        const sources = [...collectRefAddrs(node.left), ...collectRefAddrs(node.right)];
        const result = applyCompare(node.op, ls, rs, sources);
        steps.push({
          expr: slice(node),
          result: result ? 'TRUE' : 'FALSE',
          exact: result ? 'true' : 'false',
          detail: `${CMP_TEXT[node.op]}比较：${scalarDisplay(ls) || '空'} ${node.op} ${
            scalarDisplay(rs) || '空'
          }（${scalarTypeLabel(ls)}对${scalarTypeLabel(rs)}）→ ${result ? 'TRUE' : 'FALSE'}；比较优先级低于算术且不链式`,
          sources: sources.map(formatAddr),
        });
        return boolScalar(result);
      }
      case 'sum': {
        const contributions: { label: string; value: Rational }[] = [];
        let blankCount = 0;
        let acc: Rational = R0;
        for (const addr of iterRect(node.rect)) {
          const s = scalarOf(reader.readValue(addr));
          if (s.kind === 'blank') blankCount++;
          const v = asNumber(s, [addr], 'SUM 求和');
          acc = add(acc, v);
          if (v.num !== 0n) contributions.push({ label: formatAddr(addr), value: v });
        }
        const shown = contributions.slice(0, 20);
        const extra = contributions.length - shown.length;
        steps.push({
          expr: `SUM(${node.label})`,
          result: toDisplayString(acc),
          exact: fractionText(acc),
          detail:
            `矩形 ${node.label} 共 ${rectSize(node.rect)} 格逐格真实读取并求和（溢出派生格追到来源锚当前数组）：` +
            `空白 ${blankCount} 格按 0 处理，非零贡献 ${contributions.length} 格` +
            (shown.length
              ? `（${shown.map((c) => `${c.label}=${toDisplayString(c.value)}`).join('、')}${
                  extra > 0 ? `，另 ${extra} 格略` : ''
                }）`
              : '（全部为 0 或空白）') +
            `；结果精确值 ${fractionText(acc)}`,
          sources: [],
        });
        return numScalar(acc);
      }
      case 'region': {
        // 裸区域参数：逐格读取为二维标量网格（派生格经引擎所有权映射到锚数组）。
        const cols = node.rect.right - node.rect.left + 1;
        const data: Scalar[][] = [];
        let row: Scalar[] = [];
        for (const addr of iterRect(node.rect)) {
          row.push(scalarOf(reader.readValue(addr)));
          if (row.length === cols) {
            data.push(row);
            row = [];
          }
        }
        return makeArray(
          node.rect.bottom - node.rect.top + 1,
          cols,
          data,
        );
      }
      case 'call':
        return evalCall(node, argLabel, reader, steps);
    }
  };

  return evalNode(ast);
}

/** SEQUENCE / FILTER 的求值（独立函数以便阅读）。 */
function evalCall(
  node: Extract<AstNode, { kind: 'call' }>,
  argLabel: (n: AstNode) => string,
  reader: ValueReader,
  steps: EvalStep[],
): CellValue {
  if (node.name === 'SEQUENCE') {
    const [nNode, startNode, stepNode] = node.args;
    const nSrc = scalarOf(evaluateValue(nNode, '', reader, []));
    const n = asNumber(nSrc, collectRefAddrs(nNode), 'SEQUENCE 的行数 n');
    if (n.den !== 1n || n.num < 1n || n.num > 1000n) {
      throw new EvalFailure(
        'TYPE',
        `SEQUENCE 的 n 必须是 1 至 1000 的整数，实际为 ${toDisplayString(n)}`,
        collectRefAddrs(nNode).length ? collectRefAddrs(nNode) : [reader.self],
      );
    }
    const nInt = Number(n.num);
    const start =
      startNode !== undefined
        ? asNumber(scalarOf(evaluateValue(startNode, '', reader, [])), collectRefAddrs(startNode), 'SEQUENCE 的 start')
        : R1;
    const step =
      stepNode !== undefined
        ? asNumber(scalarOf(evaluateValue(stepNode, '', reader, [])), collectRefAddrs(stepNode), 'SEQUENCE 的 step')
        : R1;

    const data: Scalar[][] = [];
    let cur = start;
    for (let i = 0; i < nInt; i++) {
      data.push([numScalar(cur)]);
      cur = add(cur, step);
    }
    const arr = makeArray(nInt, 1, data);
    steps.push({
      expr: `SEQUENCE(${node.args.map(argLabel).join(',')})`,
      result: arrayPreview(arr),
      exact: `${nInt}行×1列`,
      detail:
        `生成 ${nInt} 行 1 列序列：n=${fractionText(n)}（限定 1..1000 整数），` +
        `start=${fractionText(start)}，step=${fractionText(step)}；` +
        `第 i 项 = start + i·step，全部以精确有理数递推，例如首项 ${toDisplayString(start)}、末项 ${toDisplayString(
          add(start, mul(step, { num: BigInt(nInt - 1), den: 1n })),
        )}`,
      sources: [],
    });
    return arr;
  }

  // FILTER
  const [srcNode, condNode] = node.args;
  const srcVal = evaluateValue(srcNode, '', reader, []);
  if (!isArrayValue(srcVal)) {
    throw new EvalFailure(
      'TYPE',
      `FILTER 第一参数 ${argLabel(srcNode)} 必须是二维区域或数组（如 A1:C10）`,
      collectRefAddrs(srcNode).length ? collectRefAddrs(srcNode) : [reader.self],
    );
  }
  const condVal = evaluateValue(condNode, '', reader, []);
  if (!isArrayValue(condVal)) {
    throw new EvalFailure(
      'TYPE',
      `FILTER 第二参数 ${argLabel(condNode)} 必须是一列条件区域（如 M2:M13）`,
      collectRefAddrs(condNode).length ? collectRefAddrs(condNode) : [reader.self],
    );
  }
  if (condVal.cols !== 1) {
    throw new EvalFailure(
      'TYPE',
      `FILTER 条件区域必须恰好是一列，${argLabel(condNode)} 实际为 ${condVal.cols} 列`,
      condNode.kind === 'region'
        ? [{ row: condNode.rect.top, col: condNode.rect.left }]
        : [reader.self],
    );
  }
  if (condVal.rows !== srcVal.rows) {
    throw new EvalFailure(
      'TYPE',
      `FILTER 条件长度必须与数据区域相同：数据 ${argLabel(srcNode)} 有 ${srcVal.rows} 行，条件 ${argLabel(
        condNode,
      )} 有 ${condVal.rows} 行`,
      condNode.kind === 'region'
        ? [{ row: condNode.rect.top, col: condNode.rect.left }]
        : [reader.self],
    );
  }

  // 条件列每行对应的实际格地址（裸区域时可精确定位异常条件）。
  const condAddrs: CellAddr[] | null =
    condNode.kind === 'region'
      ? Array.from({ length: condVal.rows }, (_, i) => ({
          row: condNode.rect.top + i,
          col: condNode.rect.left,
        }))
      : null;

  const keptRows: Scalar[][] = [];
  let trueCount = 0;
  for (let i = 0; i < srcVal.rows; i++) {
    const c = condVal.data[i][0] ?? BLANK;
    if (c.kind !== 'bool') {
      const addr = condAddrs?.[i];
      const shown = c.kind === 'text' ? `文本「${c.value}」` : c.kind === 'num' ? `数值 ${scalarDisplay(c)}` : '空白';
      throw new EvalFailure(
        'TYPE',
        `FILTER 条件第 ${i + 1} 行${addr ? `（格 ${formatAddr(addr)}）` : ''}是${scalarTypeLabel(
          c,
        )}（${shown}），不是恰为布尔 TRUE；条件区中的空白或非布尔值一律返回类型错误，不能跳过异常条件`,
        addr ? [addr] : [reader.self],
      );
    }
    if (c.value) {
      keptRows.push(srcVal.data[i]);
      trueCount++;
    }
  }

  if (keptRows.length === 0) {
    throw new EvalFailure(
      'EMPTY',
      `FILTER(${argLabel(srcNode)},${argLabel(condNode)}) 的 ${srcVal.rows} 行条件中没有任何一行恰为布尔 TRUE；` +
        '返回专用 #EMPTY! 错误，不占输出格、不造一行 0',
      [reader.self],
    );
  }

  const result = makeArray(keptRows.length, srcVal.cols, keptRows);
  steps.push({
    expr: `FILTER(${node.args.map(argLabel).join(',')})`,
    result: arrayPreview(result),
    exact: `${result.rows}行×${result.cols}列`,
    detail:
      `数据区域 ${argLabel(srcNode)} 共 ${srcVal.rows} 行 × ${srcVal.cols} 列，条件列 ${argLabel(condNode)} ` +
      `${condVal.rows} 行逐行严格判定：仅条件恰为布尔 TRUE 的整行按原行序保留，命中 ${trueCount} 行；` +
      `输出 ${result.rows}×${result.cols}。空白/非布尔条件会直接 TYPE 报错，全不选返回 #EMPTY!`,
    sources: [],
  });
  return result;
}
