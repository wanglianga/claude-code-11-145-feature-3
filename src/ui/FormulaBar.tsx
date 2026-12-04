import { useEffect, useRef, useState } from 'react';
import type { CellAddr } from '../core/address';
import { formatAddr } from '../core/address';
import type { WorkbookEngine } from '../core/engine';

interface Props {
  engine: WorkbookEngine;
  version: unknown;
  focus: CellAddr;
  onCommit: (addr: CellAddr, raw: string) => void;
  onJump?: (addr: CellAddr) => void;
}

/**
 * 公式栏：
 * - 普通格/锚点：显示并编辑原始输入（公式含 '='），与格内编辑器共用提交入口；
 * - 溢出派生格：只读，展示来源锚、偏移与当前值，可一键跳到锚点编辑。
 */
export function FormulaBar({ engine, version, focus, onCommit, onJump }: Props) {
  const [draft, setDraft] = useState(engine.getRaw(focus));
  const lastAddr = useRef(formatAddr(focus));
  const inputRef = useRef<HTMLInputElement>(null);
  void version;

  useEffect(() => {
    const label = formatAddr(focus);
    if (lastAddr.current !== label) {
      lastAddr.current = label;
      setDraft(engine.getRaw(focus));
    }
  }, [focus, engine]);

  const owner = engine.getOwnership(focus);

  if (owner) {
    const anchor = owner.anchor;
    const derived = engine.getCellDisplay(focus);
    return (
      <div className="formula-bar derived-bar">
        <div className="addr-box">{formatAddr(focus)}</div>
        <span className="derived-badge">派生格 · 只读</span>
        <div className="derived-source">
          来源锚{' '}
          <button
            type="button"
            className="anchor-jump"
            onClick={() => onJump?.(anchor)}
            title={`跳到来源锚 ${formatAddr(anchor)} 编辑公式`}
          >
            {formatAddr(anchor)}
          </button>
          <span className="derived-offset">
            偏移 向下 {owner.offsetRow + 1} 行 · 向右 {owner.offsetCol + 1} 列
          </span>
          <span className="derived-value">当前值：{derived.text || '（空）'}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="formula-bar">
      <div className="addr-box">{formatAddr(focus)}</div>
      <span className="hint">fx</span>
      <input
        ref={inputRef}
        value={draft}
        spellCheck={false}
        placeholder="输入文本、十进制数字，或以 = 开头的公式（支持 TRUE/FALSE、比较、SEQUENCE、FILTER）"
        onChange={(e) => setDraft(e.target.value)}
        onFocus={() => setDraft(engine.getRaw(focus))}
        onBlur={() => {
          if (draft !== engine.getRaw(focus)) onCommit(focus, draft);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onCommit(focus, draft);
            inputRef.current?.blur();
          } else if (e.key === 'Escape') {
            setDraft(engine.getRaw(focus));
            inputRef.current?.blur();
          }
        }}
      />
    </div>
  );
}
