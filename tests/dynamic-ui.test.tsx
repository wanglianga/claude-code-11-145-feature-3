// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../src/ui/App';

function setNativeValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto =
    el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  class RO {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  (globalThis as unknown as { ResizeObserver: typeof RO }).ResizeObserver = RO;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1200 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 });
  window.confirm = () => true;
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function loadDynamicSample(): Promise<void> {
  await act(async () => {
    root.render(<App />);
  });
  const select = container.querySelector('select') as HTMLSelectElement;
  await act(async () => {
    setNativeValue(select, 'sample-dynamic-array');
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('动态数组 UI：派生格身份与编辑权限', () => {
  it('样表加载后序列值与 SPILL 渲染；点派生格显示来源锚/偏移且不可编辑', async () => {
    await loadDynamicSample();

    // D5 是 D1=SEQUENCE(10,...) 的派生格，渲染当前数组第 5 项
    const d5 = container.querySelector('[data-addr="D5"]') as HTMLDivElement;
    expect(d5).toBeTruthy();
    expect(d5.textContent).toBe('5');
    expect(d5.classList.contains('derived-cell')).toBe(true);

    // 交叉冲突锚 G2 显示 #SPILL!
    const g2 = container.querySelector('[data-addr="G2"]') as HTMLDivElement;
    expect(g2.textContent).toBe('#SPILL!');
    expect(g2.classList.contains('error')).toBe(true);

    // 点击派生格 D5
    await act(async () => {
      d5.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      await Promise.resolve();
    });

    const bar = container.querySelector('.formula-bar') as HTMLDivElement;
    expect(bar.textContent).toContain('派生格 · 只读');
    expect(bar.textContent).toContain('D1');
    expect(bar.textContent).toContain('偏移');
    expect(bar.textContent).toContain('向下 5 行'); // D5 相对 D1 偏移 4 → 第 5 行
    // 派生格不渲染公式输入框
    expect(bar.querySelector('input')).toBeNull();

    // 检查器出现所有权清单，包含全部锚与冲突状态
    const spillList = container.querySelector('.spill-list') as HTMLDivElement;
    expect(spillList.textContent).toContain('D1');
    expect(spillList.textContent).toContain('G2');
    expect(spillList.textContent).toContain('O2');
    expect(spillList.textContent).toContain('10×1');

    // 在派生格上按字符键不应打开编辑器，只提示只读
    const grid = container.querySelector('.grid-scroll') as HTMLDivElement;
    await act(async () => {
      grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(container.querySelector('.cell-editor')).toBeNull();
    expect(container.querySelector('.toast')?.textContent).toContain('只读');

    // 公式栏来源锚按钮跳到 D1，锚格可编辑且公式正确
    const jump = container.querySelector('.derived-source .anchor-jump') as HTMLButtonElement;
    await act(async () => {
      jump.click();
      await Promise.resolve();
    });
    const addrBox = container.querySelector('.formula-bar .addr-box')?.textContent;
    expect(addrBox).toBe('D1');
    const input = container.querySelector('.formula-bar input') as HTMLInputElement;
    expect(input).toBeTruthy();
    expect(input.value).toContain('SEQUENCE(B2,B3,B4)');
  });

  it('Delete 不清派生格：选中 D2:D3 按 Delete 后派生值仍在且出现提示', async () => {
    await loadDynamicSample();
    const d2 = container.querySelector('[data-addr="D2"]') as HTMLDivElement;
    await act(async () => {
      d2.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      await Promise.resolve();
    });
    const grid = container.querySelector('.grid-scroll') as HTMLDivElement;
    await act(async () => {
      grid.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    // D2 仍由 D1 锚数组提供值
    expect((container.querySelector('[data-addr="D2"]') as HTMLDivElement).textContent).toBe('2');
    expect(container.querySelector('.toast')?.textContent).toContain('派生格');
  });
});
