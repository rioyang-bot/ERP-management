import React, { useEffect, useMemo, useState } from 'react';
import { Replace, AlertCircle, Search } from 'lucide-react';
import { logUpdate } from '../utils/auditLogger';
import { auditModuleFor } from '../utils/brandRename';
import { isDraftOrder } from '../utils/inboundEdit';
import { changeBlockReason, filterChangeCandidates, buildItemChangeSteps, masterLabel } from '../utils/inboundItemChange';
import './detail/DetailModal.css';

/**
 * 進貨明細更換品項視窗（規則見 utils/inboundItemChange.js）
 *
 * 同一張單上同一個品項的其他明細也列出來，可以一次勾選一起換
 * （同一批貨選錯，通常不會只錯一台）。
 *
 * @param {object} props
 * @param {object} props.order 進貨單
 * @param {object} props.item 按下「更換品項」的那一筆明細
 * @param {object[]} props.orderItems 這張單的所有明細
 * @param {() => void} props.onClose
 * @param {() => void} props.onChanged
 */
const InboundItemChangeModal = ({ order, item, orderItems = [], onClose, onChanged }) => {
  const draft = isDraftOrder(order);
  const lines = useMemo(
    () => orderItems.filter((it) => it.item_id && Number(it.item_id) === Number(item.item_id)),
    [orderItems, item.item_id]
  );
  const [masters, setMasters] = useState(null); // null＝讀取中
  const [infoById, setInfoById] = useState({});
  const [loadError, setLoadError] = useState(null);
  const [checked, setChecked] = useState(() => new Set([item.id]));
  const [keyword, setKeyword] = useState('');
  const [target, setTarget] = useState(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [mRes, iRes] = await Promise.all([
          window.electronAPI.namedQuery('fetchInboundItemMaster'),
          draft ? { success: true, rows: [] } : window.electronAPI.namedQuery('fetchInboundItemChangeInfo', [lines.map((l) => l.id)]),
        ]);
        if (!alive) return;
        if (!mRes.success) throw new Error(mRes.error || '無法讀取品項');
        if (!iRes.success) throw new Error(iRes.error || '無法確認資產狀態');
        setInfoById(Object.fromEntries((iRes.rows || []).map((r) => [r.inbound_item_id, r])));
        setMasters(mRes.rows || []);
      } catch (err) {
        if (alive) setLoadError(err.message);
      }
    })();
    return () => { alive = false; };
  }, [draft, lines]);

  const loading = masters === null;
  const reasonOf = (line) => (loading ? null : changeBlockReason(line, infoById[line.id], draft));
  const selected = lines.filter((l) => checked.has(l.id) && !reasonOf(l));
  const candidates = useMemo(() => filterChangeCandidates(masters || [], item, keyword), [masters, item, keyword]);
  const lineName = (l) => l.sn || `數量 ${l.quantity}`;

  const toggle = (id) => setChecked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const handleSave = async () => {
    if (!target || selected.length === 0) return;
    const from = masterLabel(item);
    const to = masterLabel(target);
    const qty = selected.reduce((n, l) => n + (Number(l.quantity) || 0), 0);
    const poNos = [...new Set(selected.map((l) => l.po_order_no).filter(Boolean))];

    // 資產在設備列表被改成第三種品項：不知道哪個才對，不自動蓋掉
    const mismatched = selected.filter((l) => {
      const at = infoById[l.id]?.asset_master_id;
      return at && ![Number(item.item_id), Number(target.id)].includes(Number(at));
    });
    if (mismatched.length > 0) {
      alert(`以下序號在資產列表已經是另一個品項，請先確認：\n\n${mismatched.map((l) => `　· ${l.sn}`).join('\n')}`);
      return;
    }

    if (!window.confirm(
      `確定要更換品項嗎？\n\n原本：${from}\n改成：${to}\n\n`
      + selected.map((l) => `　· ${lineName(l)}`).join('\n')
      + (draft
        ? '\n\n這張單還沒確認進貨，只改單據，庫存不受影響。'
        : `\n\n進貨單、資產與庫存會一起更正（原品項庫存 -${qty}、新品項庫存 +${qty}）。`)
      + (poNos.length > 0 ? `\n來源採購單 ${poNos.join('、')} 的內容不會跟著改。` : '')
      + '\n\n此動作會記錄在事件紀錄中。'
    )) return;

    setSaving(true);
    try {
      const res = await window.electronAPI.runTransaction(buildItemChangeSteps({
        lines: selected, fromId: item.item_id, toId: target.id, draft,
      }));
      if (!res.success) throw new Error(res.error || '更換失敗');

      const sns = selected.map((l) => l.sn).filter(Boolean);
      const changes = [{ field: 'item', label: '品項', from, to }];
      const base = {
        orderNo: order.order_no, inboundItemIds: selected.map((l) => l.id), sns, quantity: qty,
        fromMasterId: item.item_id, toMasterId: target.id, changes,
      };
      const summary = `更換進貨明細品項：${from} → ${to}（${sns.length ? sns.join('、') : `數量 ${qty}`}）`;
      if (draft) {
        await logUpdate('INBOUND', order.order_no, to, `${summary}（待確認，庫存未變動）`, { ...base, draft: true });
      } else {
        // 新舊品項各記一筆，兩邊的履歷才都看得出庫存為什麼變了
        await logUpdate('INBOUND', order.order_no, from, `${summary}，原品項庫存減少 ${qty}`, { ...base, itemMasterId: item.item_id });
        await logUpdate('INBOUND', order.order_no, to, `${summary}，新品項庫存增加 ${qty}`, { ...base, itemMasterId: target.id });
        // 每一台另外記在自己的序號名下，查那支序號才找得到
        await Promise.all(sns.map((sn) => logUpdate(
          auditModuleFor(item.category_name), sn, to,
          `於進貨單 [${order.order_no}] 更換品項：${from} → ${to}`,
          { sn, orderNo: order.order_no, fromMasterId: item.item_id, toMasterId: target.id, changes }
        )));
      }

      alert(`已將 ${selected.length} 筆明細更換為「${to}」。`);
      onChanged();
    } catch (err) {
      alert(`更換品項失敗：${err.message}\n\n所有變更已全部退回。`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="dm-overlay" style={{ zIndex: 1200 }}>
      <div className="dm-modal" role="dialog" aria-label="更換品項" style={{ width: '720px', padding: '24px' }}>
        <h3 style={{ marginTop: 0, display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--text-main)' }}>
          <Replace size={20} color="#2563eb" /> 更換品項
        </h3>
        <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginTop: 0 }}>
          進貨時選錯品項用這裡改，{draft ? '只改這張單據。' : '進貨單、資產與庫存會一起更正。'}只影響勾選的明細，同品項的其他資產不動。
        </p>
        <div style={{ marginBottom: '12px', fontSize: '0.9rem' }}>
          目前品項：<strong data-testid="item-change-current">{masterLabel(item)}</strong>
        </div>

        {loadError ? (
          <div role="alert" style={{ color: '#ef4444', display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '12px' }}><AlertCircle size={16} /> {loadError}</div>
        ) : loading ? (
          <div style={{ color: 'var(--text-muted)', marginBottom: '12px' }}>讀取中…</div>
        ) : (
          <>
            <div className="dm-block" data-testid="item-change-lines">
              <div className="dm-block-title" style={{ marginBottom: '6px' }}>要更換的明細（已選 {selected.length} 筆）</div>
              <div style={{ maxHeight: '150px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {lines.map((l) => {
                  const reason = reasonOf(l);
                  return (
                    <label key={l.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.85rem', cursor: reason ? 'not-allowed' : 'pointer', color: reason ? 'var(--text-muted)' : 'var(--text-main)' }}>
                      <input type="checkbox" checked={checked.has(l.id) && !reason} disabled={!!reason || saving} onChange={() => toggle(l.id)} />
                      <span style={{ fontFamily: l.sn ? 'monospace' : undefined, fontWeight: 700 }}>{lineName(l)}</span>
                      {reason && <span style={{ color: '#d97706', fontSize: '0.75rem' }}>無法更換：{reason}</span>}
                    </label>
                  );
                })}
              </div>
            </div>

            <label htmlFor="item-change-search" style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.85rem', fontWeight: 600, margin: '12px 0 6px', color: 'var(--text-main)' }}>
              <Search size={14} /> 改成哪個品項
            </label>
            <input
              id="item-change-search"
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="輸入類型、廠牌、型號或規格，可用空白分隔多個關鍵字"
              autoFocus
              style={{ width: '100%', padding: '10px', borderRadius: '8px', border: '1px solid var(--input-border)', backgroundColor: 'var(--input-bg)', color: 'var(--input-text)', outline: 'none', boxSizing: 'border-box', marginBottom: '8px' }}
            />
            <div style={{ maxHeight: '240px', overflowY: 'auto', border: '1px solid var(--border-color)', borderRadius: '8px' }}>
              <table className="dm-items-table" data-testid="item-change-candidates">
                <thead>
                  <tr><th style={{ width: '36px' }}></th><th>類型</th><th>廠牌</th><th>型號</th><th>規格</th><th style={{ textAlign: 'center' }}>庫存</th></tr>
                </thead>
                <tbody>
                  {candidates.map((m) => (
                    <tr key={m.id} onClick={() => { if (!saving) setTarget(m); }} style={{ cursor: 'pointer', backgroundColor: target?.id === m.id ? 'rgba(37, 99, 235, 0.12)' : undefined }}>
                      <td><input type="radio" name="item-change-target" checked={target?.id === m.id} disabled={saving} onChange={() => setTarget(m)} aria-label={masterLabel(m)} /></td>
                      <td>{m.type || '-'}</td>
                      <td>{m.brand || '-'}</td>
                      <td className="dm-strong">{m.model || '-'}</td>
                      <td className="dm-strong">{m.specification || '-'}</td>
                      <td style={{ textAlign: 'center' }}>{m.current_stock ?? 0}</td>
                    </tr>
                  ))}
                  {candidates.length === 0 && (
                    <tr><td colSpan={6} style={{ textAlign: 'center', color: 'var(--text-muted)' }}>找不到符合的{item.category_name || ''}品項</td></tr>
                  )}
                </tbody>
              </table>
            </div>
            <div style={{ marginTop: '10px', fontSize: '0.85rem' }}>
              改成：<strong data-testid="item-change-target">{target ? masterLabel(target) : '（尚未選擇）'}</strong>
            </div>
          </>
        )}

        <div style={{ display: 'flex', gap: '12px', justifyContent: 'flex-end', marginTop: '20px' }}>
          <button type="button" className="dm-btn dm-btn-outline" onClick={onClose} disabled={saving}>取消</button>
          <button type="button" className="dm-btn dm-btn-primary" onClick={handleSave} disabled={saving || loading || !!loadError || !target || selected.length === 0}>
            {saving ? '處理中…' : '確定更換'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default InboundItemChangeModal;
