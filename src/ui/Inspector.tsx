import type { CellAddr } from '../core/address';
import { addrKey, formatAddr, keyToAddr, parseAddr } from '../core/address';
import type { WorkbookEngine } from '../core/engine';
import { toDisplayString } from '../core/rational';
import { isArrayValue, scalarDisplay, scalarExact, scalarOf } from '../core/value';

interface Props {
  engine: WorkbookEngine;
  version: unknown;
  focus: CellAddr;
  onJump: (addr: CellAddr) => void;
}

/** 侧栏：格信息、求值步骤、依赖/来源链接、错误定位、动态数组所有权状态。 */
export function Inspector({ engine, version, focus, onJump }: Props) {
  void version;
  const content = engine.getContent(focus);
  const runtime = engine.getRuntime(focus);
  const precedents = engine.precedentsOf(focus);
  const dependents = engine.dependentsOf(focus);
  const ranges = engine.rangesOf(focus);
  const cycle = engine.cycleOf(focus);
  const ownership = engine.getOwnership(focus);
  const spillOverview = engine.getSpillOverview();
  const spillStats = engine.getSpillStats();

  const statePill = (() => {
    if (ownership) return <span className="pill derived">派生只读</span>;
    if (!content || content.kind !== 'formula') return null;
    if (runtime.status === 'waiting')
      return <span className="pill wait">等待重算</span>;
    if (runtime.status === 'error')
      return <span className="pill err">{runtime.failure?.label ?? '错误'}</span>;
    return <span className="pill ok">已求值</span>;
  })();

  return (
    <div className="side-section">
      <h3>
        格检查器 — {formatAddr(focus)} {statePill}
      </h3>

      {ownership && (
        <div className="spill-identity">
          <div className="kv">
            <dt>身份</dt>
            <dd>动态数组派生格（只读，不能直接编辑）</dd>
            <dt>来源锚</dt>
            <dd>
              <button className="link-btn" onClick={() => onJump(ownership.anchor)}>
                {formatAddr(ownership.anchor)}
              </button>
              <span className="muted">（点击跳到锚点编辑公式）</span>
            </dd>
            <dt>偏移</dt>
            <dd>
              相对锚向下 {ownership.offsetRow + 1} 行、向右 {ownership.offsetCol + 1} 列
            </dd>
            <dt>当前值</dt>
            <dd>{engine.getCellDisplay(focus).text || '（空）'}</dd>
          </div>
        </div>
      )}

      <dl className="kv">
        <dt>原始输入</dt>
        <dd>{content?.raw || (ownership ? '（派生格，无独立输入）' : '（空白）')}</dd>
        <dt>内容类型</dt>
        <dd>
          {ownership
            ? '派生值'
            : content
              ? ({ blank: '空白', text: '文本', number: '数值', formula: '公式' } as const)[
                  content.kind
                ]
              : '空白'}
        </dd>
        {content?.kind === 'number' && (
          <>
            <dt>精确值</dt>
            <dd>{`${content.value!.num}/${content.value!.den}`}</dd>
            <dt>显示值</dt>
            <dd>{toDisplayString(content.value!)}（不回写计算链）</dd>
          </>
        )}
        {content?.kind === 'formula' && runtime.status === 'ok' && runtime.result && (
          <>
            {isArrayValue(runtime.result) ? (
              <>
                <dt>数组形状</dt>
                <dd>
                  {runtime.result.rows} 行 × {runtime.result.cols} 列，共{' '}
                  {runtime.result.rows * runtime.result.cols} 格
                </dd>
                <dt>锚格值</dt>
                <dd>{scalarDisplay(scalarOf(runtime.result))}</dd>
              </>
            ) : (
              <>
                <dt>精确结果</dt>
                <dd>{scalarExact(runtime.result)}</dd>
                <dt>显示结果</dt>
                <dd>{scalarDisplay(runtime.result)}</dd>
              </>
            )}
          </>
        )}
        {content?.semanticKey && (
          <>
            <dt>语义标识</dt>
            <dd style={{ wordBreak: 'break-all' }}>{content.semanticKey}</dd>
          </>
        )}
      </dl>

      {runtime.status === 'error' && (
        <div style={{ marginBottom: 10 }}>
          <strong style={{ color: 'var(--danger)' }}>{runtime.failure?.label}</strong>
          <div style={{ color: 'var(--muted)', margin: '4px 0' }}>{runtime.failure?.detail}</div>
          {runtime.failure?.sources?.length ? (
            <div className="link-list">
              <span style={{ color: 'var(--muted)' }}>来源/障碍：</span>
              {runtime.failure.sources.map((s) => {
                const addr = parseAddr(s);
                return (
                  <button key={s} disabled={!addr} onClick={() => addr && onJump(addr)}>
                    {s}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      )}

      {cycle && (
        <div style={{ marginBottom: 10, color: 'var(--danger)' }}>
          循环成员：{cycle.map((k) => formatAddr(keyToAddr(k))).join(' → ')}
        </div>
      )}

      <h3>动态数组所有权（存量 {spillStats.derivedCells} 派生格 · 锚 {spillStats.anchors} · 冲突{' '}
        {spillStats.conflicts} · 求值访问 {spillStats.lookups}）</h3>
      <div className="spill-list">
        {spillOverview.length === 0 && (
          <span style={{ color: 'var(--muted)' }}>暂无动态数组溢出；在锚格输入 =SEQUENCE(...) 或 =FILTER(...) 试试</span>
        )}
        {spillOverview.map((o) => (
          <div key={o.key} className={`spill-row ${o.status === 'spill' ? 'is-conflict' : ''}`}>
            <button className="spill-anchor-btn" onClick={() => onJump(parseAddr(o.addr)!)}>
              {o.addr}
            </button>
            <span className={`pill ${o.status === 'spill' ? 'err' : 'ok'}`}>
              {o.status === 'spill' ? '#SPILL!' : '溢出中'}
            </span>
            <span className="spill-rect">{o.rectLabel}</span>
            <span className="spill-dim">
              {o.rows}×{o.cols}
              {o.status === 'ok' ? ` · 派生 ${o.derivedCells}` : ''}
            </span>
            {o.blockers.length > 0 && (
              <div className="spill-blockers">
                {o.blockers.slice(0, 4).map((b, i) => (
                  <div key={i} className="spill-blocker">
                    <button className="link-btn" onClick={() => onJump(b.addr)}>
                      {formatAddr(b.addr)}
                    </button>
                    <span>{b.label}</span>
                  </div>
                ))}
                {o.blockers.length > 4 && <div className="muted">另有 {o.blockers.length - 4} 条障碍…</div>}
              </div>
            )}
          </div>
        ))}
      </div>

      {ranges.length > 0 && (
        <>
          <h3>矩形依赖（实际保存的范围）</h3>
          <div className="range-list">
            {ranges.map((r) => (
              <div key={r.label}>{r.label}</div>
            ))}
          </div>
        </>
      )}

      <h3>直接引用（前序 {precedents.length} 格）</h3>
      <div className="link-list">
        {precedents.length === 0 && <span style={{ color: 'var(--muted)' }}>无</span>}
        {precedents.map((a) => (
          <button key={addrKey(a)} onClick={() => onJump(a)}>
            {formatAddr(a)}
          </button>
        ))}
      </div>

      <h3>反向引用（依赖本格 {dependents.length} 格）</h3>
      <div className="link-list">
        {dependents.length === 0 && <span style={{ color: 'var(--muted)' }}>无</span>}
        {dependents.map((a) => (
          <button key={addrKey(a)} onClick={() => onJump(a)}>
            {formatAddr(a)}
          </button>
        ))}
      </div>

      {content?.kind === 'formula' && runtime.steps && runtime.steps.length > 0 && (
        <>
          <h3>求值步骤（计算链）</h3>
          <ol className="steps">
            {runtime.steps.map((step, i) => (
              <li key={i}>
                <span className="expr">{step.expr}</span>
                <span className="result">
                  {step.result} <small style={{ color: 'var(--muted)' }}>{step.exact}</small>
                </span>
                <div className="detail">{step.detail}</div>
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}
