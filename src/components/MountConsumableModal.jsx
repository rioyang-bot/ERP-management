import React, { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, Package, Plus, Search, X } from 'lucide-react';
import { mountedLabel } from '../utils/mountedConsumables';
import { groupConsumablesByType, consumableName, hasStock } from '../utils/consumableGroups';
import './detail/DetailModal.css';

const rowBase = { width: '100%', display: 'flex', alignItems: 'center', gap: '8px', border: 'none', borderBottom: '1px solid var(--border-color)', textAlign: 'left', fontSize: '14px' };

/**
 * 新增掛載耗材的視窗：先列出類型，點類型才展開底下的品項（也可以輸入關鍵字找），
 * 選好後在下方填數量、按「掛載」。
 *
 * 用 portal 掛在 body 底下：設備編輯視窗本身會捲動，放在裡面會被截掉。
 *
 * @param {object} props
 * @param {string} props.deviceSn 要掛上去的設備序號
 * @param {object[]} props.consumables 耗材清單（含 stock_qty）
 * @param {boolean} props.busy 處理中
 * @param {(consumable: object, qty: number) => void} props.onMount
 * @param {() => void} props.onClose
 */
const MountConsumableModal = ({ deviceSn, consumables, busy = false, onMount, onClose }) => {
  const [openType, setOpenType] = useState(null);
  const [keyword, setKeyword] = useState('');
  const [pickedId, setPickedId] = useState(null);
  const [qty, setQty] = useState(1);

  const picked = consumables.find((c) => String(c.id) === String(pickedId));
  const searching = keyword.trim() !== '';
  const groups = useMemo(() => groupConsumablesByType(consumables, keyword), [consumables, keyword]);
  const close = () => { if (!busy) onClose(); };

  return createPortal(
    <div className="dm-overlay" style={{ zIndex: 1200 }} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}>
      <div className="dm-modal" role="dialog" aria-modal="true" aria-label="新增掛載耗材" style={{ width: '680px', height: '80vh' }}>
        <div style={{ padding: '20px 24px 12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Package size={20} color="#7c3aed" />
            <h3 style={{ margin: 0, flex: 1, color: 'var(--text-main)' }}>新增掛載耗材</h3>
            <button type="button" onClick={close} aria-label="關閉" style={{ background: 'none', border: 'none', padding: '4px', display: 'inline-flex', cursor: 'pointer', color: 'var(--text-muted)' }}>
              <X size={20} />
            </button>
          </div>
          <p style={{ margin: '4px 0 12px', fontSize: '13px', color: 'var(--text-muted)' }}>
            掛載到設備 <strong style={{ color: 'var(--text-main)' }}>{deviceSn || '（無序號）'}</strong>，會從庫存移到 LAB。
          </p>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--input-border)', backgroundColor: 'var(--input-bg)' }}>
            <Search size={15} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
            <input
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="點選下方類型，或直接輸入廠牌、型號搜尋"
              aria-label="搜尋耗材"
              autoFocus
              style={{ flex: 1, minWidth: 0, border: 'none', outline: 'none', backgroundColor: 'transparent', color: 'var(--input-text)', fontSize: '14px' }}
            />
          </div>
        </div>

        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', borderTop: '1px solid var(--border-color)' }}>
          {groups.length === 0 && (
            <div style={{ padding: '24px 12px', fontSize: '14px', color: 'var(--text-muted)', textAlign: 'center' }}>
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
                  style={{ ...rowBase, padding: '11px 24px', fontWeight: 800, color: 'var(--text-main)', backgroundColor: expanded ? 'rgba(124, 58, 237, 0.08)' : 'transparent', cursor: searching ? 'default' : 'pointer' }}
                >
                  {expanded ? <ChevronDown size={15} color="#7c3aed" /> : <ChevronRight size={15} color="#7c3aed" />}
                  <span style={{ flex: 1, minWidth: 0 }}>{type}</span>
                  <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                    {items.length} 項{available < items.length ? `（${available} 項有庫存）` : ''}
                  </span>
                </button>
                {expanded && items.map((c) => {
                  const ok = hasStock(c);
                  const selected = String(c.id) === String(pickedId);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setPickedId(c.id)}
                      disabled={!ok || busy}
                      aria-pressed={selected}
                      style={{ ...rowBase, padding: '9px 24px 9px 47px', fontWeight: selected ? 700 : 400, backgroundColor: selected ? 'rgba(124, 58, 237, 0.16)' : 'transparent', color: ok ? 'var(--text-main)' : 'var(--text-muted)', opacity: ok ? 1 : 0.6, cursor: ok ? 'pointer' : 'not-allowed' }}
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

        <div style={{ padding: '14px 24px', borderTop: '1px solid var(--border-color)', backgroundColor: 'var(--bg-surface-subtle)' }}>
          <div data-testid="mount-picked" style={{ fontSize: '14px', marginBottom: '10px', overflowWrap: 'anywhere', color: picked ? 'var(--text-main)' : 'var(--text-muted)', fontWeight: picked ? 700 : 400 }}>
            {picked
              ? `已選：${mountedLabel(picked)}${picked.specification ? ` ${picked.specification}` : ''}（庫存 ${picked.stock_qty || 0}）`
              : '尚未選擇耗材'}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '10px', flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 700, color: 'var(--text-main)', marginRight: 'auto' }}>
              掛載數量
              <input
                type="number"
                min={1}
                max={picked ? Number(picked.stock_qty) : undefined}
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                style={{ width: '90px', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--input-border)', backgroundColor: 'var(--input-bg)', color: 'var(--input-text)', outline: 'none', fontSize: '14px' }}
              />
            </label>
            <button type="button" className="dm-btn dm-btn-outline" onClick={close} disabled={busy}>取消</button>
            <button type="button" className="dm-btn" onClick={() => onMount(picked, qty)} disabled={busy || !picked} style={{ backgroundColor: '#7c3aed', color: '#fff' }}>
              <Plus size={15} /> {busy ? '處理中…' : '掛載'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};

export default MountConsumableModal;
