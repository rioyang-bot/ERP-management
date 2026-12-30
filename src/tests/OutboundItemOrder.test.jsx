import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BrowserRouter } from 'react-router-dom';
import Outbound from '../pages/Outbound';
import { RoleContext } from '../context/RoleContext';
import { createRunTransactionMock } from './helpers/mockTransaction';
import { sortOutboundItems, moveOutboundItem, diffItemOrder } from '../utils/outboundItemOrder';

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

describe('調整順序', () => {
  const HW2 = { ...HW, tempId: 'h2', sn: 'NIC-002' };
  const DEV3 = { ...DEV1, tempId: 'd3', sn: 'SRV-003' };
  const ids = (list) => list.map((i) => i.tempId);
  const items = [CSM, HW, DEV1, DEV2, HW2, DEV3];

  it('往上移排在目標之前，往下移排在目標之後；不改動原陣列', () => {
    expect(ids(moveOutboundItem(items, 'd3', 'd1'))).toEqual(['d3', 'd1', 'd2', 'h1', 'h2', 'c1']);
    expect(ids(moveOutboundItem(items, 'd1', 'd3'))).toEqual(['d2', 'd3', 'd1', 'h1', 'h2', 'c1']);
    expect(ids(items)).toEqual(['c1', 'h1', 'd1', 'd2', 'h2', 'd3']);
  });
  it('不能移到別的類別', () => {
    expect(moveOutboundItem(items, 'h1', 'd1')).toBe(items);
    expect(moveOutboundItem(items, 'd1', '不存在')).toBe(items);
  });
  it('紀錄只列出順序有變的那一段；新增、移除不算換順序', () => {
    const sn = (i) => i.sn;
    expect(diffItemOrder(items, moveOutboundItem(items, 'd3', 'd2'), sn)).toMatchObject({ label: '品項排列順序', from: 'SRV-002、SRV-003', to: 'SRV-003、SRV-002' });
    expect(diffItemOrder(items, items.filter((i) => i.tempId !== 'd2'), sn)).toBeNull();
    expect(diffItemOrder(items, [...items, { ...DEV1, tempId: 'd9', sn: 'SRV-009' }], sn)).toBeNull();
  });
});

describe('出貨單畫面', () => {
  let txSteps;
  const row = (id, sn, category_name, item_id) => ({ id, sn, category_name, item_id, brand: 'B', model: `M${item_id}`, quantity: 1, location: '' });
  const EDIT_ROWS = [row(1, 'SRV-001', '設備', 11), row(2, 'SRV-002', '設備', 11), row(3, 'NIC-001', '硬體', 21)];
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    txSteps = [];
    window.alert = vi.fn();
    const namedQuery = vi.fn(async (query) => {
      if (query === 'fetchCustomers') return { success: true, rows: [{ id: 1, name: '元大證券', contact: '王大明', phone: '0912', address: '台北市' }] };
      if (query === 'countOutboundRequests') return { success: true, rows: [{ count: '1' }] };
      if (query === 'fetchDNItems') return { success: true, rows: EDIT_ROWS };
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

  const shownSns = (container) => [...container.querySelectorAll('.outbound-item-row .item-sn strong')].map((el) => el.textContent);

  it('上移、下移只在同類別內；同類別只有一項就不顯示', async () => {
    localStorage.setItem('dn_draft_items', JSON.stringify([CSM, HW, DEV1, DEV2]));
    const { container } = renderOutbound();
    await screen.findByText('SRV-001');
    expect(screen.queryByRole('button', { name: /上移.*NIC-001/ })).toBeNull();
    expect(screen.getByRole('button', { name: /上移.*SRV-001/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /下移.*SRV-002/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /下移.*SRV-001/ }));
    expect(shownSns(container)).toEqual(['SRV-002', 'SRV-001', 'NIC-001']);
  });

  it('拖曳把手到同類別的品項上就換位置，拖到別的類別不動', async () => {
    localStorage.setItem('dn_draft_items', JSON.stringify([CSM, HW, DEV1, DEV2]));
    const { container } = renderOutbound();
    await screen.findByText('SRV-001');
    const dataTransfer = { setData: vi.fn(), setDragImage: vi.fn() };
    const rowOf = (sn) => screen.getByText(sn).closest('.outbound-item-row');
    fireEvent.dragStart(screen.getByTestId('drag-d2'), { dataTransfer });
    fireEvent.dragOver(rowOf('NIC-001'), { dataTransfer });
    fireEvent.drop(rowOf('NIC-001'), { dataTransfer });
    expect(shownSns(container)).toEqual(['SRV-001', 'SRV-002', 'NIC-001']);
    fireEvent.dragOver(rowOf('SRV-001'), { dataTransfer });
    expect(rowOf('SRV-001')).toHaveClass('drop-before');
    fireEvent.drop(rowOf('SRV-001'), { dataTransfer });
    expect(shownSns(container)).toEqual(['SRV-002', 'SRV-001', 'NIC-001']);
  });

  it('修改出貨單：調整後照新順序寫回，事件紀錄寫出順序變更', async () => {
    const editingDn = { id: 77, request_no: 'DN-77', customer: '元大證券', location: '台北市', contact_info: '', shipping_date: '2026-12-30', project_name: '', end_user: '' };
    render(
      <RoleContext.Provider value={{ authUser: { id: 1, full_name: '測試管理員', role: 'ADMIN' } }}>
        <BrowserRouter><Outbound isModalMode editingDn={editingDn} /></BrowserRouter>
      </RoleContext.Provider>
    );
    fireEvent.click(await screen.findByRole('button', { name: /上移.*SRV-002/ }));
    fireEvent.click(screen.getByRole('button', { name: /儲存修改/ }));
    await waitFor(() => expect(window.electronAPI.runTransaction).toHaveBeenCalled());
    expect(txSteps.filter((s) => s.queryName === 'insertOutboundItem').map((s) => s.params[2])).toEqual(['SRV-002', 'SRV-001', 'NIC-001']);
    await waitFor(() => expect(JSON.stringify(window.electronAPI.namedQuery.mock.calls)).toContain('品項排列順序'));
  });
});
