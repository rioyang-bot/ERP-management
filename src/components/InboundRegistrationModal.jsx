import React, { useState, useEffect } from 'react';
import { X, ArrowDownToLine } from 'lucide-react';
import Inbound from '../pages/Inbound';

/** appendTo：加品項到既有的待確認進貨單（見 Inbound 的 appendTo），標題與單號跟著換 */
const InboundRegistrationModal = ({ isOpen, onClose, onSuccess, appendTo = null }) => {
  const [nextOrderNo, setOrderNo] = useState('');
  const appending = !!appendTo;
  const orderNo = appendTo ? appendTo.order_no : nextOrderNo;

  useEffect(() => {
    if (!isOpen || appending) return;
    const fetchNext = async () => {
      try {
        const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const countRes = await window.electronAPI.namedQuery('countInboundOrders', [`IN-${today}-`]);
        const nextNum = countRes.success ? Number(countRes.rows[0].count) : 1;
        const paddedNum = nextNum.toString().padStart(2, '0');
        setOrderNo(`IN-${today}-${paddedNum}`);
      } catch (e) {
        console.error('Fetch next Inbound orderNo error:', e);
      }
    };
    fetchNext();
  }, [isOpen, appending]);

  if (!isOpen) return null;

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0, 0, 0, 0.65)', backdropFilter: 'blur(5px)', padding: '20px' }}>
      <div style={{ backgroundColor: 'var(--bg-surface)', width: '96vw', maxWidth: '1200px', maxHeight: '92vh', borderRadius: '16px', border: '1px solid var(--border-color)', boxShadow: '0 20px 40px rgba(0,0,0,0.3)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        
        {/* Modal Header */}
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', backgroundColor: 'var(--bg-surface-subtle)' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <h2 style={{ fontSize: '20px', fontWeight: '900', margin: 0, display: 'flex', alignItems: 'center', gap: '10px', color: 'var(--text-main)' }}>
                <ArrowDownToLine size={22} color="var(--primary-color)" /> {appendTo ? '新增進貨項目' : '新增進貨入庫單 (Stock In Registration)'}
              </h2>
              {orderNo && (
                <span style={{
                  padding: '4px 10px',
                  borderRadius: '6px',
                  backgroundColor: 'rgba(37, 99, 235, 0.12)',
                  color: 'var(--primary-color)',
                  fontWeight: 800,
                  fontSize: '13px',
                  border: '1px solid rgba(37, 99, 235, 0.3)'
                }}>
                  單號: {orderNo}
                </span>
              )}
            </div>
            <p style={{ color: 'var(--text-muted)', fontSize: '13px', margin: '4px 0 0 0' }}>管理並登記從供應商收到的實體物品與物料，入庫並增加庫存量。</p>
          </div>
          <button
            onClick={onClose}
            style={{ width: '36px', height: '36px', borderRadius: '8px', border: '1px solid var(--border-color)', backgroundColor: 'var(--bg-surface)', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
          >
            <X size={18} />
          </button>
        </div>

        {/* Modal Body */}
        <div style={{ padding: '24px', overflowY: 'auto', flex: 1 }}>
          <Inbound
            isSplitMode={true}
            isModalMode={true}
            appendTo={appendTo}
            onClose={() => {
              if (onSuccess) onSuccess();
              onClose();
            }}
          />
        </div>
      </div>
    </div>
  );
};

export default InboundRegistrationModal;
