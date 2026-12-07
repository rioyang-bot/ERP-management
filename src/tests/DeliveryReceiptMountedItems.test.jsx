import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import DeliveryReceiptPrintModal from '../components/DeliveryReceiptPrintModal';
import { receiptListedItems } from '../utils/deliveryReceiptItems';
import { queries } from '../../database/queries';

/**
 * 交貨簽收單的交付品項預設只列設備本身：
 * 設備上搭載的硬體、掛載的耗材隨設備出貨，但不另外列一行；單獨出貨的硬體、耗材照常列。
 * 勾「列出搭載／掛載項目」才連搭載、掛載的一起列。
 *
 * 從資料庫讀回的明細（出貨單列表開的簽收單）裡，搭載硬體是獨立一列，
 * 靠資產的 server_sn（mounted_on_sn）認出搭在哪台設備上；掛載耗材則有 lab_asset_id。
 */
const SERVER = { id: 1, item_id: 10, type: 'SERVER', brand: 'SUPERMICRO', model: 'SYS-1029', category_name: '設備', sn: 'SRV-001', asset_id: 501 };
const NIC_ON_SERVER = { id: 2, item_id: 20, type: 'NIC', brand: 'INTEL', model: 'X710', category_name: '硬體', sn: 'NIC-001', mounted_on_sn: 'SRV-001' };
const CABLE_ON_SERVER = { id: 3, item_id: 30, type: 'CABLE', brand: 'Generic', model: 'DAC 1M', category_name: '耗材', sn: null, quantity: 2, lab_asset_id: 501 };
const SPARE_NIC = { id: 4, item_id: 20, type: 'NIC', brand: 'INTEL', model: 'X710', category_name: '硬體', sn: 'NIC-SPARE' };
const LOOSE_CABLE = { id: 5, item_id: 31, type: 'CORD', brand: 'Generic', model: 'Power', category_name: '耗材', sn: null, quantity: 5 };

describe('只列設備本身', () => {
  it('搭載硬體、掛載耗材不列；單獨出貨的硬體、耗材照常列', () => {
    const listed = receiptListedItems([SERVER, NIC_ON_SERVER, CABLE_ON_SERVER, SPARE_NIC, LOOSE_CABLE]);
    expect(listed.map((i) => i.id)).toEqual([1, 4, 5]);
  });

  it('剛建單時畫面上的清單：硬體帶著資產的 server_sn 也認得出來；序號大小寫、空白不影響', () => {
    const hw = { ...SPARE_NIC, sn: 'NIC-009', custom_attributes: { server_sn: ' srv-001 ' } };
    expect(receiptListedItems([SERVER, hw]).map((i) => i.sn)).toEqual(['SRV-001']);
  });

  it('搭的那台設備不在這張單上：當作單獨出貨，照常列', () => {
    const hw = { ...NIC_ON_SERVER, mounted_on_sn: 'OTHER-SRV' };
    expect(receiptListedItems([SERVER, hw]).map((i) => i.sn)).toEqual(['SRV-001', 'NIC-001']);
  });

  it('出貨明細查詢帶出搭在哪台設備上', () => {
    expect(queries.fetchDNItems).toContain("custom_attributes->>'server_sn'");
    expect(queries.fetchDNItems).toContain('AS mounted_on_sn');
  });
});

describe('交貨簽收單畫面', () => {
  it('交付品項只有設備本身與單獨出貨的品項', () => {
    render(
      <DeliveryReceiptPrintModal
        isOpen
        onClose={vi.fn()}
        dnData={{ customer: '元大證券股份有限公司', shipping_date: '2026-12-07' }}
        items={[SERVER, NIC_ON_SERVER, CABLE_ON_SERVER, SPARE_NIC]}
      />
    );
    expect(screen.getByText('SUPERMICRO (SERVER-SYS-1029)')).toBeInTheDocument();
    expect(screen.getByText('SRV-001')).toBeInTheDocument();
    expect(screen.queryByText('NIC-001')).not.toBeInTheDocument();
    expect(screen.queryByText('Generic (CABLE-DAC 1M)')).not.toBeInTheDocument();
    // 單獨出貨的網卡照常列
    expect(screen.getByText('NIC-SPARE')).toBeInTheDocument();
    // 預設不勾「列出搭載／掛載項目」
    expect(screen.getByRole('checkbox', { name: '列出搭載／掛載項目' })).not.toBeChecked();
  });

  it('勾「列出搭載／掛載項目」：搭載硬體與掛載耗材也各列一行，取消勾選又只剩設備本身', () => {
    render(
      <DeliveryReceiptPrintModal
        isOpen
        onClose={vi.fn()}
        dnData={{ customer: '元大證券股份有限公司', shipping_date: '2026-12-07' }}
        items={[SERVER, NIC_ON_SERVER, CABLE_ON_SERVER]}
      />
    );
    const toggle = screen.getByRole('checkbox', { name: '列出搭載／掛載項目' });
    fireEvent.click(toggle);
    expect(screen.getByText('NIC-001')).toBeInTheDocument();
    expect(screen.getByText('Generic (CABLE-DAC 1M)')).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.queryByText('NIC-001')).not.toBeInTheDocument();
    expect(screen.queryByText('Generic (CABLE-DAC 1M)')).not.toBeInTheDocument();
  });

  it('單上沒有搭載或掛載的品項：不顯示這個勾選', () => {
    render(
      <DeliveryReceiptPrintModal
        isOpen
        onClose={vi.fn()}
        dnData={{ customer: '元大證券股份有限公司', shipping_date: '2026-12-07' }}
        items={[SERVER, SPARE_NIC]}
      />
    );
    expect(screen.queryByRole('checkbox', { name: '列出搭載／掛載項目' })).toBeNull();
  });
});
