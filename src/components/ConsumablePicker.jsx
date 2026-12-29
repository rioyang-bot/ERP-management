import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ChevronUp, Search } from 'lucide-react';
import { mountedLabel } from '../utils/mountedConsumables';
import { groupConsumablesByType, consumableName, hasStock } from '../utils/consumableGroups';

/**
 * 耗材挑選：先列出類型，點類型才展開底下的品項；也可以直接輸入關鍵字找。
 *
 * 原本是一個下拉選單列出全部耗材（一百項左右），要從頭捲著找。
 * 清單直接展開在版面裡而不是浮在上面：這個區塊在可捲動的視窗中，浮層會被截掉。
 *
 * @param {object} props
 * @param {object[]} props.consumables 耗材清單（含 stock_qty）
 * @param {string|number} props.value 選到的耗材 id，未選為空字串
 * @param {(id: string|number) => void} props.onChange
 * @param {string} props.label 給報讀軟體的名稱
 */
const ConsumablePicker = ({ consumables, value, onChange, label, disabled = false, style }) => {
  const [open, setOpen] = useState(false);
  const [openType, setOpenType] = useState(null);
  const [keyword, setKeyword] = useState('');
  const panelRef = useRef(null);
  const buttonRef = useRef(null);

  const picked = consumables.find((c) => String(c.id) === String(value));
  const searching = keyword.trim() !== '';
  const groups = useMemo(() => groupConsumablesByType(consumables, keyword), [consumables, keyword]);

  // 展開的清單可能在視窗可見範圍以下，捲到看得見的位置
  useEffect(() => {
    if (open) panelRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open, openType]);

  const toggle = () => {
    if (!open) {
      setKeyword('');
      // 已經選過就停在它的類型，方便換成同類型的另一個
      setOpenType(picked ? groupConsumablesByType([picked])[0].type : null);
    }
    setOpen(!open);
  };
  const close = () => { setOpen(false); buttonRef.current?.focus(); };
  const choose = (c) => { onChange(c.id); close(); };

  const rowBase = { width: '100%', display: 'flex', alignItems: 'center', gap: '8px', border: 'none', borderBottom: '1px solid var(--border-color)', textAlign: 'left', fontSize: '13px', color: 'var(--text-main)' };

  return (
    <div
      style={{ flex: 1, minWidth: 0 }}
      onKeyDown={(e) => { if (open && e.key === 'Escape') { e.stopPropagation(); close(); } }}
    >
      <button
        ref={buttonRef}
        type="button"
        onClick={toggle}
        disabled={disabled}
        aria-label={`${label}：${picked ? mountedLabel(picked) : '尚未選擇'}`}
        aria-expanded={open}
        style={{ ...style, width: '100%', display: 'flex', alignItems: 'center', gap: '8px', textAlign: 'left', cursor: disabled ? 'not-allowed' : 'pointer' }}
      >
        <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere', color: picked ? undefined : 'var(--text-muted)' }}>
          {picked ? `${mountedLabel(picked)}${picked.specification ? ` ${picked.specification}` : ''}（庫存 ${picked.stock_qty || 0}）` : '選擇要掛載的耗材…'}
        </span>
        {open ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
      </button>

      {open && (
        <div ref={panelRef} data-testid="consumable-picker-panel" style={{ marginTop: '4px', border: '1px solid var(--border-color)', borderRadius: '8px', backgroundColor: 'var(--bg-surface)', overflow: 'hidden' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 10px', borderBottom: '1px solid var(--border-color)', backgroundColor: 'var(--bg-surface-subtle)' }}>
            <Search size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
            <input
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="點選下方類型，或直接輸入廠牌、型號搜尋"
              aria-label="搜尋耗材"
              autoFocus
              style={{ flex: 1, minWidth: 0, border: 'none', outline: 'none', backgroundColor: 'transparent', color: 'var(--input-text)', fontSize: '13px' }}
            />
          </div>
          <div style={{ maxHeight: '320px', overflowY: 'auto' }}>
            {groups.length === 0 && (
              <div style={{ padding: '14px 12px', fontSize: '13px', color: 'var(--text-muted)', textAlign: 'center' }}>
                {searching ? `沒有符合「${keyword.trim()}」的耗材` : '沒有耗材資料'}
              </div>
            )}
            {groups.map(({ type, items, available }) => {
              // 搜尋時符合的類型全部展開；平常一次只展開一個
              const expanded = searching || openType === type;
              return (
                <div key={type}>
                  <button
                    type="button"
                    onClick={() => setOpenType(openType === type ? null : type)}
                    disabled={searching}
                    aria-expanded={expanded}
                    aria-label={`類型 ${type}`}
                    style={{ ...rowBase, padding: '9px 10px', fontWeight: 800, backgroundColor: expanded ? 'rgba(124, 58, 237, 0.08)' : 'transparent', cursor: searching ? 'default' : 'pointer' }}
                  >
                    {expanded ? <ChevronDown size={14} color="#7c3aed" /> : <ChevronRight size={14} color="#7c3aed" />}
                    <span style={{ flex: 1, minWidth: 0 }}>{type}</span>
                    <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                      {items.length} 項{available < items.length ? `（${available} 項有庫存）` : ''}
                    </span>
                  </button>
                  {expanded && items.map((c) => {
                    const ok = hasStock(c);
                    const selected = String(c.id) === String(value);
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => choose(c)}
                        disabled={!ok}
                        aria-pressed={selected}
                        style={{ ...rowBase, padding: '7px 10px 7px 32px', backgroundColor: selected ? 'rgba(124, 58, 237, 0.14)' : 'transparent', color: ok ? 'var(--text-main)' : 'var(--text-muted)', opacity: ok ? 1 : 0.6, cursor: ok ? 'pointer' : 'not-allowed' }}
                      >
                        <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{consumableName(c)}</span>
                        <span style={{ whiteSpace: 'nowrap', fontSize: '12px', fontWeight: 700, color: ok ? '#10b981' : 'var(--text-muted)' }}>庫存 {c.stock_qty || 0}</span>
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

export default ConsumablePicker;
