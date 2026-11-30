import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import DeliveryReceiptPrintModal from '../components/DeliveryReceiptPrintModal';
import { receiptDeviceName } from '../utils/deliveryReceiptItems';

/**
 * 交貨簽收單「設備」欄要寫出類型：廠牌 (類型-型號)，例如 Cisco (SWITCH-N3K-C3548P-XL)
 * 型號已經寫了類型就不重複；沒有類型照舊只寫廠牌 (型號)。
 */
describe('設備欄文字', () => {
  it('廠牌 (類型-型號)', () => {
    expect(receiptDeviceName({ type: 'SWITCH', brand: 'Cisco', model: 'N3K-C3548P-XL' })).toBe('Cisco (SWITCH-N3K-C3548P-XL)');
    // 型號自己帶括號的舊資料：不會變成兩層括號
    expect(receiptDeviceName({ type: 'SERVER', brand: 'SuperMicro', model: '(SYS-1029)' })).toBe('SuperMicro (SERVER-SYS-1029)');
    expect(receiptDeviceName({ type: 'NIC', model: 'X710' })).toBe('NIC-X710');
    expect(receiptDeviceName({ type: 'NIC', brand: 'INTEL' })).toBe('INTEL (NIC)');
  });

  it('型號已經寫了類型不重複；沒有類型照舊', () => {
    expect(receiptDeviceName({ type: 'GBIC', brand: 'ADVA', model: '10G-SR GBIC' })).toBe('ADVA (10G-SR GBIC)');
    expect(receiptDeviceName({ type: '  ', brand: 'Cisco', model: 'N3K' })).toBe('Cisco (N3K)');
    expect(receiptDeviceName({ brand: 'Generic', model: 'Power Cable' })).toBe('Generic (Power Cable)');
    expect(receiptDeviceName({ type: 'SWITCH' }, 2)).toBe('SWITCH');
    expect(receiptDeviceName({}, 2)).toBe('品項 #3');
  });
});

describe('交貨簽收單畫面', () => {
  it('設備欄顯示類型，同型號多個序號仍合併成一列', () => {
    const sw = { item_id: 10, type: 'SWITCH', brand: 'Cisco', model: 'N3K-C3548P-XL', category_name: '設備', system_date: '2026-02-06', customer_warranty_expire: '2029-02-11' };
    render(
      <DeliveryReceiptPrintModal
        isOpen
        onClose={vi.fn()}
        dnData={{ customer: '元大證券股份有限公司', shipping_date: '2026-02-06' }}
        items={[
          { ...sw, id: 1, sn: 'FOC1' },
          { ...sw, id: 2, sn: 'FOC2' },
          { id: 3, item_id: 30, type: 'ACCESSORY', brand: 'Generic', model: 'Power Cable', category_name: '耗材', quantity: 5 },
        ]}
      />
    );
    expect(screen.getAllByText('Cisco (SWITCH-N3K-C3548P-XL)')).toHaveLength(1);
    expect(screen.getByText('FOC1')).toBeInTheDocument();
    expect(screen.getByText('FOC2')).toBeInTheDocument();
    expect(screen.getByText('Generic (ACCESSORY-Power Cable)')).toBeInTheDocument();
  });
});
