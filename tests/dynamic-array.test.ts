import { describe, expect, it } from 'vitest';
import { parseAddr } from '../src/core/address';
import { WorkbookEngine } from '../src/core/engine';
import { parseFormula } from '../src/core/parser';
import { FormulaParseError } from '../src/core/ast';
import { toDisplayString } from '../src/core/rational';
import { exportProject, parseProject } from '../src/core/serialize';
import { buildDynamicArraySample } from '../src/core/samples';

const A = (label: string) => parseAddr(label)!;
const set = (label: string, raw: string) => ({ addr: A(label), raw });
async function settle(wb: WorkbookEngine): Promise<void> {
  await wb.whenIdle();
}
/** 网格统一显示文本（派生格经所有权映射）。 */
const textAt = (wb: WorkbookEngine, label: string): string => wb.getCellDisplay(A(label)).text;
const codeAt = (wb: WorkbookEngine, label: string) => wb.getRuntime(A(label)).failure?.code;

describe('语法扩展：布尔常量、比较优先级、新函数', () => {
  it('TRUE/FALSE 常量与六种比较符可解析，比较低于算术且不链式', () => {
    const t = parseFormula('=TRUE');
    expect(t.kind).toBe('bool');
    expect(parseFormula('=FALSE').kind).toBe('bool');
    const cmp = parseFormula('=1+2=3');
    expect(cmp.kind).toBe('compare');
    if (cmp.kind === 'compare') {
      expect(cmp.op).toBe('=');
      expect(cmp.left.kind).toBe('bin');
    }
    expect(parseFormula('=2*3<7').kind).toBe('compare');
    expect(parseFormula('=A1<>B2').kind).toBe('compare');
    expect(parseFormula('=A1<=B2').kind).toBe('compare');
    expect(() => parseFormula('=1<2<3')).toThrow(FormulaParseError);
    expect(() => parseFormula('=A1=B1=C1')).toThrow(FormulaParseError);
  });

  it('SEQUENCE/FILTER 调用与区域参数解析，未知函数与参数个数报错', () => {
    const seq = parseFormula('=SEQUENCE(10,1,1)');
    expect(seq.kind).toBe('call');
    if (seq.kind === 'call') {
      expect(seq.name).toBe('SEQUENCE');
      expect(seq.args).toHaveLength(3);
    }
    const f = parseFormula('=FILTER(A1:C6,E1:E6)');
    expect(f.kind).toBe('call');
    if (f.kind === 'call') {
      expect(f.name).toBe('FILTER');
      expect(f.args[0].kind).toBe('region');
      expect(f.args[1].kind).toBe('region');
    }
    expect(() => parseFormula('=FOO(A1)')).toThrow(FormulaParseError);
    expect(() => parseFormula('=FILTER(A1:C6)')).toThrow(FormulaParseError);
    expect(() => parseFormula('=SEQUENCE(1,2,3,4)')).toThrow(FormulaParseError);
  });

  it('比较语义：有理数精确比、文本码点序、同类型才可比、布尔不参与算术', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([
      set('A1', '=1<2'),
      set('A2', '=1=1.0'),
      set('A3', '="abc"<"abd"'),
      set('A4', '="é"<"e"'), // U+00E9 > U+0065
      set('A5', '=TRUE=TRUE'),
      set('A6', '=TRUE<>FALSE'),
      set('A7', '=1<"2"'),
      set('A8', '=0=TRUE'),
      set('A9', '=TRUE<FALSE'),
      set('A10', '=(1>0)+1'),
      set('A11', '=0.1+0.2=0.3'),
      set('A12', '=3>=3'),
      set('A13', '=2<=1'),
      set('A14', '=1<>2'),
    ]);
    await settle(wb);
    expect(textAt(wb, 'A1')).toBe('TRUE');
    expect(textAt(wb, 'A2')).toBe('TRUE');
    expect(textAt(wb, 'A3')).toBe('TRUE');
    expect(textAt(wb, 'A4')).toBe('FALSE');
    expect(textAt(wb, 'A5')).toBe('TRUE');
    expect(textAt(wb, 'A6')).toBe('TRUE');
    expect(codeAt(wb, 'A7')).toBe('TYPE');
    expect(codeAt(wb, 'A8')).toBe('TYPE');
    expect(codeAt(wb, 'A9')).toBe('TYPE');
    expect(codeAt(wb, 'A10')).toBe('TYPE'); // 布尔不能当 1 参与算术
    expect(textAt(wb, 'A11')).toBe('TRUE'); // 精确有理数比较
    expect(textAt(wb, 'A12')).toBe('TRUE');
    expect(textAt(wb, 'A13')).toBe('FALSE');
    expect(textAt(wb, 'A14')).toBe('TRUE');
  });
});

describe('SEQUENCE 动态序列', () => {
  it('生成 n 行 1 列精确有理数序列，派生格带所有权与偏移', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('A1', '=SEQUENCE(5,1,1)')]);
    await settle(wb);
    const rt = wb.getRuntime(A('A1'));
    expect(rt.status).toBe('ok');
    expect(rt.result?.kind).toBe('array');
    if (rt.result?.kind === 'array') {
      expect(rt.result.rows).toBe(5);
      expect(rt.result.cols).toBe(1);
    }
    expect([1, 2, 3, 4, 5].map((i) => textAt(wb, `A${i}`))).toEqual(['1', '2', '3', '4', '5']);
    const o = wb.getOwnership(A('A3'))!;
    expect(o.anchorKey).toBe('0:0');
    expect(o.offsetRow).toBe(2);
    expect(o.offsetCol).toBe(0);
    expect(wb.getSpillStats().derivedCells).toBe(4);
  });

  it('start/step 为有理数时精确递推（0.5, 0.25）', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('A1', '=SEQUENCE(4,0.5,0.25)')]);
    await settle(wb);
    expect(['A1', 'A2', 'A3', 'A4'].map((l) => textAt(wb, l))).toEqual([
      '0.5',
      '0.75',
      '1',
      '1.25',
    ]);
    expect(wb.getOwnership(A('A4'))?.offsetRow).toBe(3);
  });

  it('n 必须是 1..1000 整数；越界/小数/非数返回 TYPE 且不溢出', async () => {
    for (const bad of ['=SEQUENCE(0,1,1)', '=SEQUENCE(1001,1,1)', '=SEQUENCE(1.5,1,1)', '=SEQUENCE(-2,1,1)']) {
      const wb = new WorkbookEngine();
      wb.applyEdits([set('A1', bad)]);
      await settle(wb);
      expect(codeAt(wb, 'A1'), bad).toBe('TYPE');
      expect(wb.getSpillStats().anchors).toBe(0);
      expect(wb.getOwnership(A('A2'))).toBeUndefined();
    }
    const wb = new WorkbookEngine();
    wb.applyEdits([set('B2', '3'), set('A1', '=SEQUENCE(B2,1,1)')]);
    await settle(wb);
    expect(textAt(wb, 'A3')).toBe('3');
  });

  it('1000 行上限可生成，A1000 = 1000', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('A1', '=SEQUENCE(1000,1,1)')]);
    await settle(wb);
    expect(textAt(wb, 'A1000')).toBe('1000');
    expect(wb.getOwnership(A('A1000'))?.offsetRow).toBe(999);
    expect(wb.getSpillStats().derivedCells).toBe(999);
  });

  it('省略 start/step 时默认 1、1（兼容单参数写法）', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('A1', '=SEQUENCE(3)'), set('B1', '=SEQUENCE(3,2)')]);
    await settle(wb);
    expect(['A1', 'A2', 'A3'].map((l) => textAt(wb, l))).toEqual(['1', '2', '3']);
    expect(['B1', 'B2', 'B3'].map((l) => textAt(wb, l))).toEqual(['2', '3', '4']);
  });

  it('长度 1000 反复改 10 再改回 1000：尾部消失且引用读到当前数组', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([
      set('A1', '=SEQUENCE(1000,1,1)'),
      set('C1', '=A500'),
      set('C2', '=SUM(A1:A1000)'),
    ]);
    await settle(wb);
    expect(textAt(wb, 'A1000')).toBe('1000');
    expect(textAt(wb, 'C1')).toBe('500');
    expect(textAt(wb, 'C2')).toBe(toDisplayString({ num: 500500n, den: 1n }));

    // 缩短到 10：A11..A1000 尾部必须撤下，C1 读到空白，SUM 只算当前 10 项
    wb.applyEdits([set('A1', '=SEQUENCE(10,1,1)')]);
    await settle(wb);
    expect(textAt(wb, 'A10')).toBe('10');
    expect(textAt(wb, 'A11')).toBe('');
    expect(textAt(wb, 'A500')).toBe('');
    expect(wb.getOwnership(A('A11'))).toBeUndefined();
    expect(wb.getOwnership(A('A500'))).toBeUndefined();
    expect(wb.getSpillStats().derivedCells).toBe(9);
    expect(textAt(wb, 'C1')).toBe('');
    expect(textAt(wb, 'C2')).toBe('55');

    // 再扩大回 1000：引用恢复当前值
    wb.applyEdits([set('A1', '=SEQUENCE(1000,1,1)')]);
    await settle(wb);
    expect(textAt(wb, 'C1')).toBe('500');
    expect(textAt(wb, 'C2')).toBe('500500');
    expect(textAt(wb, 'A1000')).toBe('1000');
  });
});

describe('FILTER 动态筛选', () => {
  function buildFilterWb(): WorkbookEngine {
    const wb = new WorkbookEngine();
    const edits = [];
    for (let i = 1; i <= 6; i++) {
      edits.push(set(`A${i}`, String(i))); // 编号
      edits.push(set(`B${i}`, String(i * 10))); // 数值
      edits.push(set(`E${i}`, `=B${i}>25`)); // 条件列：B>25 → 第 3..6 行 TRUE
    }
    // 正常筛选：输出 G1:H4（2 列 × 4 行）
    edits.push(set('G1', '=FILTER(A1:B6,E1:E6)'));
    // 全不选：专用 EMPTY
    for (let i = 10; i <= 15; i++) edits.push(set(`E${i}`, '=FALSE'));
    edits.push(set('G10', '=FILTER(A1:B6,E10:E15)'));
    // 条件长度不一致
    edits.push(set('K1', '=FILTER(A1:B6,E1:E5)'));
    // 条件区含空白（E22 留空）
    for (let i = 20; i <= 25; i++) edits.push(set(`E${i}`, '=TRUE'));
    edits.push({ addr: A('E22'), raw: '' }); // 显式空白
    edits.push(set('G20', '=FILTER(A1:B6,E20:E25)'));
    // 条件区含文本 "TRUE"（非布尔，不作真）
    for (let i = 30; i <= 35; i++) edits.push(set(`E${i}`, '=TRUE'));
    edits.push(set('E32', 'TRUE')); // 文本常量（无等号）
    edits.push(set('G30', '=FILTER(A1:B6,E30:E35)'));
    // 普通公式引用筛选派生格与矩形
    edits.push(set('K2', '=H2'));
    edits.push(set('K3', '=SUM(G1:H4)'));
    wb.applyEdits(edits);
    return wb;
  }

  it('只保留条件恰为 TRUE 的整行、按原行序，派生格可被普通公式与矩形引用', async () => {
    const wb = buildFilterWb();
    await settle(wb);
    const rt = wb.getRuntime(A('G1'));
    expect(rt.status).toBe('ok');
    expect(rt.result?.kind).toBe('array');
    if (rt.result?.kind === 'array') {
      expect(rt.result.rows).toBe(4);
      expect(rt.result.cols).toBe(2);
      expect(rt.result.data.map((r) => r[0].kind === 'num' ? (r[0] as { value: { num: bigint } }).value.num : 0n)).toEqual([3n, 4n, 5n, 6n]);
    }
    // G1:H4 逐格值（原第 3..6 行）
    expect(['G1', 'G2', 'G3', 'G4'].map((l) => textAt(wb, l))).toEqual(['3', '4', '5', '6']);
    expect(['H1', 'H2', 'H3', 'H4'].map((l) => textAt(wb, l))).toEqual(['30', '40', '50', '60']);
    expect(wb.getOwnership(A('H2'))?.anchorKey).toBe('0:6'); // G1 = (row0,col6)
    // 普通公式读派生格 / 矩形追到锚数组
    expect(textAt(wb, 'K2')).toBe('40');
    expect(textAt(wb, 'K3')).toBe('198'); // (3+4+5+6)+(30+40+50+60)
  });

  it('全不选返回专用 EMPTY 错误且不占输出格、不造 0 行', async () => {
    const wb = buildFilterWb();
    await settle(wb);
    expect(codeAt(wb, 'G10')).toBe('EMPTY');
    const rt = wb.getRuntime(A('G10'));
    expect(rt.result).toBeUndefined();
    expect(wb.getOwnership(A('G10'))).toBeUndefined();
    expect(wb.getOwnership(A('G11'))).toBeUndefined();
    expect(textAt(wb, 'G10')).toBe('#EMPTY!');
  });

  it('条件长度不同返回类型错误', async () => {
    const wb = buildFilterWb();
    await settle(wb);
    expect(codeAt(wb, 'K1')).toBe('TYPE');
    expect(wb.getRuntime(A('K1')).failure?.detail).toContain('长度');
  });

  it('条件区空白或非布尔值使 FILTER 返回 TYPE 并定位异常格，不跳过', async () => {
    const wb = buildFilterWb();
    await settle(wb);
    const eBlank = wb.getRuntime(A('G20'));
    expect(eBlank.failure?.code).toBe('TYPE');
    expect(eBlank.failure?.sources).toContain('E22');
    expect(eBlank.failure?.detail).toContain('布尔 TRUE');

    const eText = wb.getRuntime(A('G30'));
    expect(eText.failure?.code).toBe('TYPE');
    expect(eText.failure?.sources).toContain('E32');
    expect(eText.failure?.detail).toContain('文本');
  });

  it('数值 0/1 与文本 TRUE 都不能充当条件真：条件列含数字即 TYPE', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([
      set('A1', '1'),
      set('A2', '2'),
      set('A3', '3'),
      set('D1', '1'), // 数值 1，不是布尔 TRUE
      set('D2', '0'), // 数值 0，也不作真
      set('D3', '=TRUE'),
      set('F1', '=FILTER(A1:A3,D1:D3)'),
    ]);
    await settle(wb);
    expect(codeAt(wb, 'F1')).toBe('TYPE');
    expect(wb.getRuntime(A('F1')).failure?.sources).toContain('D1');
  });

  it('FILTER 第一参数可以是嵌套数组（SEQUENCE 结果）', async () => {
    const wb = new WorkbookEngine();
    const edits = [];
    for (let i = 1; i <= 6; i++) edits.push(set(`E${i}`, i % 2 === 0 ? '=TRUE' : '=FALSE'));
    edits.push(set('G1', '=FILTER(SEQUENCE(6,1,1),E1:E6)'));
    wb.applyEdits(edits);
    await settle(wb);
    expect(codeAt(wb, 'G1')).toBeUndefined();
    expect(['G1', 'G2', 'G3'].map((l) => textAt(wb, l))).toEqual(['2', '4', '6']);
  });

  it('条件变化先失效整锚：条件改窄后 FILTER 输出收缩、尾部撤下', async () => {
    const wb = new WorkbookEngine();
    const edits = [];
    for (let i = 1; i <= 10; i++) {
      edits.push(set(`A${i}`, String(i)));
      edits.push(set(`E${i}`, '=TRUE'));
    }
    edits.push(set('G1', '=FILTER(A1:A10,E1:E10)'));
    wb.applyEdits(edits);
    await settle(wb);
    expect(textAt(wb, 'G10')).toBe('10');
    expect(wb.getSpillStats().derivedCells).toBe(9);
    // 条件只留前 3 行真：把 E4:E10 改为 FALSE
    for (let i = 4; i <= 10; i++) edits.push(set(`E${i}`, '=FALSE'));
    wb.applyEdits(edits.slice(10));
    await settle(wb);
    expect(['G1', 'G2', 'G3'].map((l) => textAt(wb, l))).toEqual(['1', '2', '3']);
    expect(textAt(wb, 'G4')).toBe('');
    expect(textAt(wb, 'G10')).toBe('');
    expect(wb.getOwnership(A('G4'))).toBeUndefined();
    expect(wb.getSpillStats().derivedCells).toBe(2);
  });
});

describe('溢出冲突、边界与统一提交', () => {
  it('扩大序列覆盖第 500 行普通输入 → 双方规则中的输入冲突，整块旧溢出撤下；清障碍自动恢复', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('A1', '=SEQUENCE(10,1,1)')]);
    await settle(wb);
    expect(textAt(wb, 'A10')).toBe('10');

    // 在不受占用的第 500 位置先写普通值（此时 10 行序列够不到）
    wb.applyEdits([set('A500', '障碍物')]);
    await settle(wb);
    expect(textAt(wb, 'A500')).toBe('障碍物');
    expect(wb.getOwnership(A('A500'))).toBeUndefined();

    // 扩大到 1000：候选矩形覆盖 A500 原输入 → SPILL，障碍来源 A500
    wb.applyEdits([set('A1', '=SEQUENCE(1000,1,1)')]);
    await settle(wb);
    expect(codeAt(wb, 'A1')).toBe('SPILL');
    const f = wb.getRuntime(A('A1')).failure!;
    expect(f.sources).toContain('A500');
    expect(f.detail).toContain('A500');
    // 整块旧派生区撤下，不留半旧半新
    expect(wb.getOwnership(A('A2'))).toBeUndefined();
    expect(wb.getOwnership(A('A10'))).toBeUndefined();
    expect(wb.getOwnership(A('A500'))).toBeUndefined();
    expect(textAt(wb, 'A2')).toBe('');
    expect(textAt(wb, 'A1')).toBe('#SPILL!');
    // 原输入未被触碰
    expect(textAt(wb, 'A500')).toBe('障碍物');
    expect(wb.getSpillStats().conflicts).toBe(1);
    expect(wb.getSpillStats().derivedCells).toBe(0);

    // 障碍清除 → 下一次重算自动恢复
    wb.applyEdits([set('A500', '')]);
    await settle(wb);
    expect(codeAt(wb, 'A1')).toBeUndefined();
    expect(textAt(wb, 'A1000')).toBe('1000');
    expect(wb.getOwnership(A('A500'))?.offsetRow).toBe(499);
  });

  it('两个候选矩形相交（即使值完全相同）→ 双方都 SPILL，不按先后抢格', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([
      set('G2', '=SEQUENCE(10,1,1)'), // G2:G11
      set('G6', '=SEQUENCE(10,1,1)'), // G6:G15，与前者 G6:G11 相交
    ]);
    await settle(wb);
    expect(codeAt(wb, 'G2')).toBe('SPILL');
    expect(codeAt(wb, 'G6')).toBe('SPILL');
    expect(wb.getRuntime(A('G2')).failure?.sources).toContain('G6');
    expect(wb.getRuntime(A('G6')).failure?.sources).toContain('G6');
    expect(wb.getOwnership(A('G7'))).toBeUndefined();
    expect(wb.getOwnership(A('G12'))).toBeUndefined();
    expect(textAt(wb, 'G2')).toBe('#SPILL!');
    expect(textAt(wb, 'G6')).toBe('#SPILL!');
    expect(wb.getSpillStats().conflicts).toBe(2);

    // 撤掉第二个锚（清空 G6 公式，该格不再是原输入）后第一个数组恢复并接替 G6 位置
    wb.applyEdits([set('G6', '')]);
    await settle(wb);
    expect(codeAt(wb, 'G2')).toBeUndefined();
    expect(textAt(wb, 'G11')).toBe('10');
    expect(wb.getOwnership(A('G6'))?.anchorKey).toBe('1:6'); // G2=(row1,col6)
    expect(wb.getOwnership(A('G6'))?.offsetRow).toBe(4); // G6 在 G2 输出中偏移 4
    expect(textAt(wb, 'G6')).toBe('5'); // 旧锚格成为 G2 的派生格，值由当前锚数组给出
  });

  it('输出越表界 → SPILL 且不建立所有权', async () => {
    const wb = new WorkbookEngine();
    const edits = [
      set('A1', '1'),
      set('A2', '2'),
      set('B1', '3'),
      set('B2', '4'),
      set('D1', '=TRUE'),
      set('D2', '=TRUE'),
      set('DX1', '=FILTER(A1:B2,D1:D2)'), // 输出 2 行×2 列，从最后一列 DX(127) 起 → 右界 128 越界
    ];
    wb.applyEdits(edits);
    await settle(wb);
    expect(codeAt(wb, 'DX1')).toBe('SPILL');
    expect(wb.getRuntime(A('DX1')).failure?.detail).toContain('表界');
    expect(wb.getOwnership(A('DX1'))).toBeUndefined();
  });

  it('覆盖别的锚点（锚格本身是不可覆盖输入）→ 冲突', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([
      set('A1', '=SEQUENCE(5,1,1)'), // A1:A5
      set('A3', '=SEQUENCE(3,1,1)'), // A3:A5，第二锚落在第一锚矩形内
    ]);
    await settle(wb);
    expect(codeAt(wb, 'A1')).toBe('SPILL');
    expect(codeAt(wb, 'A3')).toBe('SPILL');
  });

  it('锚公式经派生位置间接引用自身仍是循环，且不递归卡死', async () => {
    const wb = new WorkbookEngine();
    // B1 的序列输出覆盖 B2；start 参数读取 B2（自己的派生位置）→ 循环重入闸
    wb.applyEdits([set('B1', '=SEQUENCE(3,1,B2)')]);
    await settle(wb);
    expect(codeAt(wb, 'B1')).toBe('CYCLE');
    expect(wb.getSpillStats().anchors).toBe(0);
    expect(wb.getOwnership(A('B2'))).toBeUndefined();
  });

  it('取消已调度重算不产生半溢出，随后同步重算可恢复', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('A1', '=SEQUENCE(5,1,1)')]);
    wb.cancelRecalc();
    await wb.whenIdle();
    expect(wb.getDiagnostics().staleDropped).toBeGreaterThan(0);
    expect(wb.getSpillStats().anchors).toBe(0);
    wb.recalcNow();
    expect(textAt(wb, 'A5')).toBe('5');
    expect(wb.getOwnership(A('A2'))?.anchorKey).toBe('0:0');
  });
});

describe('持久化与样例', () => {
  it('导出只保原输入；导入重建溢出并逐格核对读值与所有权身份', async () => {
    const wb = new WorkbookEngine();
    const edits = [];
    for (let i = 1; i <= 4; i++) {
      edits.push(set(`A${i}`, String(i)));
      edits.push(set(`E${i}`, '=TRUE'));
    }
    edits.push(set('G1', '=FILTER(A1:A4,E1:E4)'));
    edits.push(set('C1', '=G3'));
    wb.applyEdits(edits);
    await settle(wb);
    expect(textAt(wb, 'G4')).toBe('4');
    expect(textAt(wb, 'C1')).toBe('3');

    const project = exportProject(wb, '2026-12-04T00:00:00.000Z');
    const json = JSON.stringify(project);
    expect(json).not.toContain('runtime');
    expect(project.cells.some((c) => c.addr === 'G2')).toBe(false); // 派生格不另存
    expect(project.cells.find((c) => c.addr === 'G1')?.raw).toContain('FILTER');

    const restored = new WorkbookEngine();
    const { entries } = parseProject(project);
    restored.replaceAll(entries);
    expect(textAt(restored, 'G1')).toBe('1');
    expect(textAt(restored, 'G4')).toBe('4');
    expect(textAt(restored, 'C1')).toBe('3');
    const o = restored.getOwnership(A('G3'));
    expect(o?.anchorKey).toBe(`${A('G1').row}:${A('G1').col}`);
    expect(o?.offsetRow).toBe(2);
    // 每个所有权格都能经锚数组读到非异常值
    for (const ov of restored.getSpillOverview()) {
      if (ov.status === 'ok') {
        for (let r = 0; r < ov.rows; r++) {
          for (let c = 0; c < ov.cols; c++) {
            const addr = { row: A(ov.addr).row + r, col: A(ov.addr).col + c };
            expect(restored.getCellDisplay(addr).text).not.toBe('#SPILL!');
          }
        }
      }
    }
  });

  it('撤销清锚与重做恢复溢出身份一致', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('A1', '=SEQUENCE(3,1,1)')]);
    await settle(wb);
    expect(wb.getOwnership(A('A2'))?.anchorKey).toBe('0:0');
    expect(wb.undo()).toBe(true);
    await settle(wb);
    expect(wb.getContent(A('A1'))).toBeUndefined();
    expect(wb.getOwnership(A('A2'))).toBeUndefined();
    expect(textAt(wb, 'A2')).toBe('');
    expect(wb.redo()).toBe(true);
    await settle(wb);
    expect(textAt(wb, 'A3')).toBe('3');
    expect(wb.getOwnership(A('A2'))?.anchorKey).toBe('0:0');
  });

  it('动态数组样表可加载：含 1000 序列控制点、交叉冲突、EMPTY 与布尔错误样例', () => {
    const sample = buildDynamicArraySample();
    const wb = new WorkbookEngine();
    wb.replaceAll(sample.entries);
    const overview = wb.getSpillOverview();
    const labels = overview.map((o) => o.addr).sort();
    // 至少包含主序列锚、两个交叉锚、FILTER 锚
    expect(labels).toContain('D1');
    expect(labels).toContain('G2');
    expect(labels).toContain('G6');
    expect(labels).toContain('O2');
    const d1 = overview.find((o) => o.addr === 'D1')!;
    expect(d1.status).toBe('ok');
    expect(d1.rows).toBe(10); // 样表初始 n=10
    const cross = overview.filter((o) => o.addr === 'G2' || o.addr === 'G6');
    expect(cross.every((o) => o.status === 'spill')).toBe(true);
    expect(codeAt(wb, 'O11')).toBe('EMPTY');
    expect(codeAt(wb, 'O15')).toBe('TYPE'); // 含空白/文本条件
    // 引用派生格的样例公式有值
    expect(textAt(wb, 'E2')).toBe('5'); // =D5
    expect(textAt(wb, 'E4')).toBe('55'); // =SUM(D1:D1000)，初始长度 10
  });
});
