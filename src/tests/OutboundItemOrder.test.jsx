import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BrowserRouter } from 'react-router-dom';
import Outbound from '../pages/Outbound';
import { RoleContext } from '../context/RoleContext';
import { createRunTransactionMock } from './helpers/mockTransaction';
import { sortOutboundItems } from '../utils/outboundItemOrder';

/**
 * 出貨單右側「已排定出貨品項」：設備固定在最上面，其次硬體，最後耗材；
 * 同一類別維持加入的先後順序。存檔寫入明細、建單後跳出的交貨簽收單也是同一個順序。
 */
const CSM = { tempId: 'c1', item_id: 31, brand: 'Generic', model: 'Power Cable', category_name: '耗材', sn: '', qty: 3, isSerialized: false };
const HW = { tempId: 'h1', item_id: 21, item_master_id: 21, brand: 'INTEL', model: 'X710', category_name: '硬體', sn: 'NIC-001', qty: 1, isSerialized: true, components: [] };
const DEV1 = { tempId: 'd1', item_id: 11, item_master_id: 11, brand: 'SUPERMICRO', model: 'SYS-1029', category_name: '設備', sn: 'SRV-001', qty: 1, isSerialized: true, components: [] };
const DEV2 = { ...DEV1, tempId: 'd2', sn: 'SRV-002' };
const NO_CAT = { tempId: 'x1', item_id: 41, brand: 'Misc', model: 'Label', sn: '', qty: 1, isSerialized: false };

describe('排序規則', () => {
  it('設備 → 硬體 → 耗材（沒有類別的當耗材），同類別照加入順序；不改動原陣列', () => {
    const items = [CSM, HW, DEV1, NO_CAT, DEV2];
    expect(sortOutboundItems(items).map((i) => i.tempId)).toEqual(['d1', 'd2', 'h1', 'c1', 'x1']);
    expect(items.map((i) => i.tempId)).toEqual(['c1', 'h1', 'd1', 'x1', 'd2']);
  });
});

describe('出貨單畫面', () => {
  let txSteps;
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    txSteps = [];
    window.alert = vi.fn();
    const namedQuery = vi.fn(async (query) => {
      if (query === 'fetchCustomers') return { success: true, rows: [{ id: 1, name: '元大證券', contact: '王大明', phone: '0912', address: '台北市' }] };
      if (query === 'countOutboundRequests') return { success: true, rows: [{ count: '1' }] };
      if (query === 'insertOutboundRequestWithProject') return { success: true, rows: [{ id: 888 }] };
      return { success: true, rows: [] };
    });
    const tx = createRunTransactionMock(namedQuery);
    window.electronAPI = { namedQuery, runTransaction: vi.fn((steps) => { txSteps = steps; return tx(steps); }) };
    // 先加耗材、硬體，最後才加設備
    localStorage.setItem('dn_draft_items', JSON.stringify([CSM, HW, DEV1]));
  });

  const renderOutbound = () => render(
    <RoleContext.Provider value={{ authUser: { id: 1, full_name: '測試管理員', role: 'ADMIN' } }}>
      <BrowserRouter><Outbound /></BrowserRouter>
    </RoleContext.Provider>
  );

  it('已排定出貨品項：設備在最上面，其次硬體，最後耗材', async () => {
    const { container } = renderOutbound();
    await screen.findByText('SRV-001');
    const pills = [...container.querySelectorAll('.outbound-item-row .cat-pill')].map((el) => el.textContent.trim());
    expect(pills).toEqual(['設備', '硬體', '耗材']);
  });

  it('存檔時明細也照這個順序寫入', async () => {
    renderOutbound();
    await waitFor(() => expect(screen.getByRole('option', { name: /元大證券/ })).toBeInTheDocument());
    fireEvent.change(screen.getByDisplayValue('請選擇客戶...'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: /送出並建立出貨單/ }));
    await waitFor(() => expect(window.electronAPI.runTransaction).toHaveBeenCalled());
    const itemIds = txSteps.filter((s) => s.queryName === 'insertOutboundItem').map((s) => s.params[1]);
    expect(itemIds).toEqual([11, 21, 31]);
  });
});
