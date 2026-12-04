import type { CellAddr } from './address';

export interface SampleEntry {
  addr: CellAddr;
  raw: string;
}

export interface SampleWorkbook {
  id: string;
  name: string;
  description: string;
  entries: SampleEntry[];
}

const at = (col: number, row: number): CellAddr => ({ col, row }); // row 为 0 基

/** 报价单样表：数量 × 单价 = 小计，底部 SUM 汇总，改一个单价即可看到总额联动与来源。 */
export function buildQuoteSample(): SampleWorkbook {
  const entries: SampleEntry[] = [];
  const put = (col: number, row1: number, raw: string): void => {
    entries.push({ addr: at(col, row1 - 1), raw });
  };

  put(0, 1, '项目');
  put(1, 1, '数量');
  put(2, 1, '单价');
  put(3, 1, '小计');

  const items: [string, string, string][] = [
    ['钢制桥架 200x100', '120', '85.5'],
    ['阻燃电缆 ZR-YJV 4x25', '360', '42.8'],
    ['照明配电箱', '8', '1250'],
    ['LED 平板灯 600x600', '146', '79.9'],
    ['镀锌钢管 DN50', '480', '23.75'],
    ['微型断路器 16A', '120', '32.4'],
    ['人工费（米）', '2000', '15'],
    ['运输及措施费', '1', '6800'],
  ];
  items.forEach(([name, qty, price], i) => {
    const r = i + 2;
    put(0, r, name);
    put(1, r, qty);
    put(2, r, price);
    put(3, r, `=B${r}*C${r}`);
  });

  const last = items.length + 1; // 第 9 行
  put(0, last + 1, '合计（税前）');
  put(3, last + 1, `=SUM(D2:D${last})`);
  put(0, last + 2, '税率');
  put(3, last + 2, '0.09');
  put(0, last + 3, '税额');
  put(3, last + 3, `=D${last + 1}*D${last + 2}`);
  put(0, last + 4, '含税总额（点击本格查看来源与步骤）');
  put(3, last + 4, `=D${last + 1}+D${last + 3}`);

  return {
    id: 'sample-quote',
    name: '工程报价单样表',
    description:
      '8 个分项，小计为 数量×单价，税前合计为 SUM 矩形，税额与含税总额逐格引用；修改 C2 单价后 D 列与底部汇总一起更新。',
    entries,
  };
}

/** 分项样表：含空白、文本、跨段 SUM、错误演示与循环演示，覆盖空白/文本语义差异。 */
export function buildItemizedSample(): SampleWorkbook {
  const entries: SampleEntry[] = [];
  const put = (col: number, row1: number, raw: string): void => {
    entries.push({ addr: at(col, row1 - 1), raw });
  };

  put(0, 1, '分项编号');
  put(1, 1, '分项名称');
  put(2, 1, '一月');
  put(3, 1, '二月');
  put(4, 1, '三月');
  put(5, 1, '分项合计');

  const rows: [string, string, (string | null)[], string][] = [
    ['01', '土建', ['1200.5', '980.25', '1500'], ''],
    ['02', '机电', ['860', null, '1140.75'], ''], // 留一个空白：SUM 当 0
    ['03', '装饰', ['530.5', '720', '待核价'], ''], // 文本：SUM 报类型错误并带来源
    ['04', '弱电', ['410', '395.5', '602'], ''],
  ];
  rows.forEach(([code, name, vals], i) => {
    const r = i + 2;
    put(0, r, code);
    put(1, r, name);
    vals.forEach((v, j) => {
      if (v !== null) put(2 + j, r, v);
    });
    put(5, r, `=SUM(C${r}:E${r})`);
  });

  put(0, 7, '月度合计（空白按 0，文本会使对应列报错）');
  put(2, 7, '=SUM(C2:C5)');
  put(3, 7, '=SUM(D2:D5)');
  put(4, 7, '=SUM(E2:E5)');
  put(5, 7, '=SUM(F2:F5)');

  put(0, 9, '演示：自引用');
  put(2, 9, '=C9+1');
  put(0, 10, '演示：两格循环');
  put(2, 10, '=C11*2');
  put(3, 10, '=C10+3');
  put(0, 11, '（把 C10 改成普通数字即可解除环）');
  put(0, 12, '演示：除 0 可定位');
  put(2, 12, '=1/0');
  put(0, 13, '演示：普通算术读空白为 0');
  put(2, 13, '=Z99+1');
  put(0, 14, '精确性演示：0.1+0.2');
  put(2, 14, '=0.1+0.2');

  return {
    id: 'sample-itemized',
    name: '分项汇总与错误演示样表',
    description:
      '含空白格、文本格、跨段 SUM、自引用、两格循环、除 0 与 0.1+0.2 精确性演示；错误格仍可继续编辑，改式可解除循环。',
    entries,
  };
}

/**
 * 压测样表：B1:B40 放 40 个 SUM(A1:A1000)，逻辑订阅 40000 项、实际矩形 40 个。
 * A 列每 10 行放一个精确小数；可反复改 A500，并把某个 B 格的范围缩短观察索引重建。
 */
export function buildStressSample(): SampleWorkbook {
  const entries: SampleEntry[] = [];
  const put = (col: number, row1: number, raw: string): void => {
    entries.push({ addr: at(col, row1 - 1), raw });
  };

  for (let r = 1; r <= 1000; r++) {
    if (r % 10 === 0) put(0, r, (r / 10).toString());
  }
  put(0, 500, '7.25'); // 编辑者反复修改的输入格
  for (let r = 1; r <= 40; r++) {
    put(1, r, '=SUM(A1:A1000)');
  }
  put(3, 1, '逻辑订阅：40 个公式 × 1000 格 = 40000 条逐格边');
  put(3, 2, '实际矩形：40 个（反向点查询命中 A500 一次即可找出 40 个订阅者）');
  put(3, 3, '操作：反复编辑 A500，再把 B1 改为 =SUM(A1:A500) 观察范围重建计数');

  return {
    id: 'sample-stress',
    name: '40×SUM 长范围压测样表',
    description:
      'B1:B40 均为 SUM(A1:A1000)，验证矩形表示、反向点查询与增量重建；诊断面板显示逻辑边、实际矩形、反查访问与重建工作量。',
    entries,
  };
}

export const SAMPLE_WORKBOOKS: SampleWorkbook[] = [
  buildDynamicArraySample(),
  buildQuoteSample(),
  buildItemizedSample(),
  buildStressSample(),
];

/**
 * 动态数组样表（本任务主样例）：
 * 1. D1 = SEQUENCE(B2,B3,B4)，初始 n=10；把 B2 在 10 / 1000 间反复改，
 *    观察 D 列伸缩与尾部消失；按提示在 C500 旁的 D500 写普通值后扩大到 1000，
 *    D1 即 #SPILL! 并标出障碍 D500，清空 D500 自动恢复。
 * 2. G2 / G6 两个同列序列候选矩形相交 → 双方 #SPILL!（值相同也冲突）。
 * 3. O2 = FILTER(J2:L13, M2:M13) 正常筛选（比较条件）；O11 全不选 → #EMPTY!；
 *    O15 条件列 R2:R13 含空白与文本 "TRUE" → #类型错误! 并定位异常格。
 * E 列公式演示普通引用/矩形 SUM 追到锚当前数组；A13:A22 演示比较与布尔语义。
 */
export function buildDynamicArraySample(): SampleWorkbook {
  const entries: SampleEntry[] = [];
  const put = (col: number, row1: number, raw: string): void => {
    entries.push({ addr: at(col, row1 - 1), raw });
  };

  // —— 演示 1：SEQUENCE 长度伸缩 + 第 500 行障碍 ——
  put(0, 1, '【演示1】SEQUENCE(n,start,step)：锚 D1 向下展开 n 行 1 列；改 B2 的 n（试 10 与 1000）');
  put(0, 2, 'n（1..1000 整数）');
  put(1, 2, '10');
  put(0, 3, 'start（有理数）');
  put(1, 3, '1');
  put(0, 4, 'step（有理数）');
  put(1, 4, '1');
  put(
    0,
    5,
    '冲突演练：先在 D500 输入任意普通值（如 999），再把 B2 改成 1000 → D1 显示 #SPILL!、障碍来源 D500、旧 D1:D10 整块撤下；清空 D500 后自动恢复 1000 行',
  );
  put(2, 500, '← 可在右侧 D500 写普通值制造溢出障碍（本格是提示，不占 D 列）');
  put(3, 1, '=SEQUENCE(B2,B3,B4)');

  put(4, 1, '普通公式引用派生格 / 矩形追锚：');
  put(4, 2, '=D5'); // → 5
  put(4, 3, '=D5*2'); // → 10
  put(4, 4, '=SUM(D1:D1000)'); // 初始 n=10 → 55；n=1000 → 500500
  put(4, 5, '=D10'); // → 10
  put(4, 6, '=D11'); // n=10 时第 11 格已非派生 → 空白（无尾巴）

  // 比较与布尔语义小演示（A13:A22，均不与 D 列溢出相交）
  put(0, 12, '比较优先级低于算术、不链式；同类型才可比；结果为布尔');
  put(0, 13, '=1<2');
  put(0, 14, '=1+1=2');
  put(0, 15, '=0.1+0.2=0.3');
  put(0, 16, '="abc"<"abd"');
  put(0, 17, '=TRUE=FALSE');
  put(0, 18, '=1="1"'); // 数值 vs 文本 → #类型错误!
  put(0, 19, '=0=TRUE'); // 数值 vs 布尔 → #类型错误!（0 不是真）
  put(0, 20, '=1<2<3'); // 链式比较 → #语法错误!
  put(0, 21, '=TRUE');
  put(0, 22, '=FALSE');

  // —— 演示 2：两个候选矩形交叉 ——
  put(6, 1, '【演示2】两个候选输出矩形相交 → 双方 #SPILL!（同代先取全部候选再统一裁决，不按先后抢格；值相同也冲突）');
  put(5, 2, '锚 G2：SEQUENCE(10) → G2:G11');
  put(6, 2, '=SEQUENCE(10,1,1)');
  put(7, 2, '相邻列 H 不受影响');
  put(5, 6, '锚 G6：SEQUENCE(10) → G6:G15，与 G2 在 G6:G11 相交');
  put(6, 6, '=SEQUENCE(10,1,1)');

  // —— 演示 3：FILTER 正常 / EMPTY / 布尔错误 ——
  put(9, 1, '编号');
  put(10, 1, '类别');
  put(11, 1, '数值');
  put(12, 1, '条件 =L>50（布尔公式列）');
  const cats = ['甲', '乙'];
  for (let i = 1; i <= 12; i++) {
    const r = i + 1; // 数据行 2..13
    put(9, r, String(i));
    put(10, r, cats[i % 2]);
    put(11, r, String(i * 10));
    put(12, r, `=L${r}>50`);
  }

  put(14, 1, '【演示3】FILTER(二维区域, 一列条件)：锚 O2 仅保留条件恰为 TRUE 的整行（输出 O2:Q8）');
  put(14, 2, '=FILTER(J2:L13,M2:M13)');

  // 全不选条件列 N2:N13
  put(13, 1, '全 FALSE 条件列');
  for (let i = 2; i <= 13; i++) put(13, i, '=FALSE');
  put(14, 10, '全不选 → 专用 #EMPTY!（锚 O11，不造 0 行、不占输出格）');
  put(14, 11, '=FILTER(J2:L13,N2:N13)');

  // 异常条件列 R2:R13：R3 留空白、R5 放文本 "TRUE"（无等号 → 文本类型），其余 =TRUE
  put(17, 1, '含空白/文本 TRUE 的异常条件列');
  for (let i = 2; i <= 13; i++) {
    if (i === 3) continue; // R3 空白条件
    if (i === 5) {
      put(17, i, 'TRUE'); // 文本常量，不是布尔 TRUE
      continue;
    }
    put(17, i, '=TRUE');
  }
  put(14, 14, '条件区有空白(R3)与文本 TRUE(R5) → #类型错误! 并定位，不跳过异常条件（锚 O15）');
  put(14, 15, '=FILTER(J2:L13,R2:R13)');

  return {
    id: 'sample-dynamic-array',
    name: '动态数组：SEQUENCE/FILTER 溢出与冲突样表',
    description:
      'SEQUENCE 10/1000 伸缩与 D500 障碍冲突恢复、两个序列矩形交叉双 SPILL、FILTER 正常筛选/全不选 #EMPTY!/空白与文本条件 #类型错误!，并演示比较优先级与布尔语义；派生格只读、可查来源锚与偏移。',
    entries,
  };
}

