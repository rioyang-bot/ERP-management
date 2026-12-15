import React from 'react';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import InboundList from '../pages/InboundList';
import { queries } from '../../database/queries';
import { checkAppendItems } from '../utils/inboundAppend';

/**
 * 待確認・尚未入庫的進貨單可以再新增進貨項目
 *
 * 進貨單明細原本沒有任何新增品項的入口，單建好之後只能刪掉重建。
 * 現在待確認的單有「新增進貨項目」：沿用新增進貨單的品項挑選畫面，
 * 單號、供應商、發票、附件沿用原單，送出只寫明細；交易第一步鎖住這張單
 * 並確認仍是待確認（剛被確認進貨就整批退回）。
 */
const DRAFT = {
  id: 21, order_no: 'IN-20261001-01', status: 'DRAFT', order_date: '2026-10-01', effective_date: '2026-10-01',
  created_at: '2026-10-01T09:00:00.000Z', partner_id: null, partner_name: null, invoice_no: null,
  attachments: '[]', item_count: 2, creator_name: 'Rio',
};
const DONE = { ...DRAFT, id: 11, order_no: 'IN-20260921-01', status: 'COMPLETED' };
const DRAFT_ITEMS = [
  { id: 1, item_id: 7, sn: 'BC0101', quantity: 1, brand: 'BLACKCORE', model: '3122-SM', category_name: '設備', purchase_record_id: 30 },
  { id: 2, item_id: 9, sn: null, quantity: 5, brand: 'METECH', model: 'LC-LC', category_name: '耗材', purchase_record_id: null },
];
const NEW_ITEM = { id: 3, item_id: 50, sn: 'NEW-01', quantity: 1, brand: 'SUPERMICRO', model: 'SYS-1029P', category_name: '設備', purchase_record_id: null };

describe('新增前的檢查', () => {
  it('序號和原單重複（忽略大小寫與空白）或新加的彼此重複都擋下來', () => {
    expect(checkAppendItems([{ sn: ' bc0101 ' }], DRAFT_ITEMS, [])).toBe('序號 bc0101 已經在這張進貨單裡了，請確認是否重複。');
    expect(checkAppendItems([{ sn: 'A1' }, { sn: 'a1' }], DRAFT_ITEMS, [])).toContain('重複輸入');
    expect(checkAppendItems([{ sn: 'A1' }, { sn: '' }, { sn: null }], DRAFT_ITEMS, [])).toBeNull();
  });

  it('同一筆採購品項：原單已有的數量＋這次加的不能超過尚未入庫的數量', () => {
    const po = [{ id: 30, quantity: 3, received_quantity: 1, brand: 'BLACKCORE', model: '3122-SM' }];
    expect(checkAppendItems([{ purchaseRecordId: '30', qty: 1 }], DRAFT_ITEMS, po)).toBeNull();
    expect(checkAppendItems([{ purchaseRecordId: '30', qty: 2 }], DRAFT_ITEMS, po))
      .toBe('採購項目 [BLACKCORE 3122-SM] 這張單已有 1，再加 2 會超過尚未入庫的數量 (2)。');
  });

  it('鎖單查詢只認待確認的單', () => {
    expect(queries.lockDraftInboundOrder).toContain("status = 'DRAFT'");
    expect(queries.lockDraftInboundOrder).toContain('FOR UPDATE');
  });
});

describe('進貨單明細：新增進貨項目', () => {
  let calls;
  let txSteps;
  let items;
  beforeEach(() => {
    vi.clearAllMocks();
    calls = [];
    txSteps = [];
    items = [...DRAFT_ITEMS];
    window.alert = vi.fn();
    vi.spyOn(window, 'confirm').mockImplementation(() => true);
    window.electronAPI = {
      namedQuery: vi.fn(async (query, params) => {
        calls.push({ query, params });
        if (query === 'fetchInboundList') return { success: true, rows: [DRAFT, DONE] };
        if (query === 'fetchInboundItems') return { success: true, rows: params[0] === 21 ? items : [] };
        return { success: true, rows: [] };
      }),
      runTransaction: vi.fn(async (steps) => { txSteps.push(steps); items = [...items, NEW_ITEM]; return { success: true, results: {} }; }),
      saveFile: vi.fn(),
      getDashboardStats: vi.fn(),
      getUserPreference: vi.fn().mockResolvedValue({ success: true, value: null }),
      setUserPreference: vi.fn().mockResolvedValue({ success: true }),
    };
  });

  const openDraft = async () => {
    render(<MemoryRouter><InboundList /></MemoryRouter>);
    await screen.findByText(DRAFT.order_no);
    await userEvent.click(screen.getByLabelText('查看進貨明細'));
    await screen.findByText('BC0101');
  };

  const quickAddServer = async () => {
    await userEvent.click(await screen.findByTestId('open-item-select-btn-1'));
    await userEvent.click(await screen.findByRole('button', { name: /快速新增品項/i }));
    await screen.findByText('快速建檔品項範本');
    await userEvent.type(screen.getByPlaceholderText('例如：SUPERMICRO'), 'SUPERMICRO');
    await userEvent.type(screen.getByPlaceholderText('例如：SERVER'), 'SERVER');
    await userEvent.type(screen.getByPlaceholderText('例如：SYS-1029P'), 'SYS-1029P');
    await userEvent.click(screen.getByRole('button', { name: /儲存並帶入單據/ }));
  };

  it('待確認的單有按鈕；已進貨的單沒有', async () => {
    await openDraft();
    expect(screen.getByRole('button', { name: /新增進貨項目/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /關閉視窗/ }));
    fireEvent.click(screen.getByTestId('inbound-tab-history'));
    await userEvent.click(screen.getByLabelText('查看進貨明細'));
    await waitFor(() => expect(calls.filter((c) => c.query === 'fetchInboundItems')).toHaveLength(2));
    expect(screen.queryByRole('button', { name: /新增進貨項目/ })).not.toBeInTheDocument();
  });

  it('加到原單：沿用單號、不建新單，鎖單後只寫明細，明細清單跟著更新', async () => {
    await openDraft();
    await userEvent.click(screen.getByRole('button', { name: /新增進貨項目/ }));
    expect(await screen.findByTestId('inbound-append-target')).toHaveTextContent('IN-20261001-01');
    // 原單的單頭與附件不在這裡改
    expect(screen.queryByPlaceholderText('請輸入紙本發票號碼')).not.toBeInTheDocument();
    expect(screen.queryByText('+ 新增附件')).not.toBeInTheDocument();
    expect(calls.some((c) => c.query === 'countInboundOrders')).toBe(false);

    await quickAddServer();
    // 序號和原單重複：不送出
    await userEvent.type(screen.getByPlaceholderText('SN / 序號'), 'bc0101');
    await userEvent.click(screen.getByRole('button', { name: /加入進貨單/ }));
    expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('已經在這張進貨單裡了'));
    expect(txSteps).toHaveLength(0);

    await userEvent.clear(screen.getByPlaceholderText('SN / 序號'));
    await userEvent.type(screen.getByPlaceholderText('SN / 序號'), 'NEW-01');
    await userEvent.click(screen.getByRole('button', { name: /加入進貨單/ }));
    await waitFor(() => expect(txSteps).toHaveLength(1));

    const steps = txSteps[0];
    expect(steps[0]).toMatchObject({ queryName: 'lockDraftInboundOrder', params: [21], expectRows: 1 });
    expect(steps.map((s) => s.queryName)).not.toContain('insertInboundOrder');
    const line = steps.find((s) => s.queryName === 'insertInboundItems');
    expect(line.params[0]).toBe(21);
    expect(line.params[2]).toBe('NEW-01');
    expect(window.alert).toHaveBeenCalledWith('已加入 1 筆品項到進貨單 [IN-20261001-01]。');

    // 視窗關掉、明細重新讀取
    await waitFor(() => expect(screen.queryByTestId('inbound-append-target')).not.toBeInTheDocument());
    expect(await screen.findByText('NEW-01')).toBeInTheDocument();
    expect(screen.getByText('進貨項目 (3)')).toBeInTheDocument();
    const audit = calls.find((c) => c.query === 'insertAuditLog');
    expect(audit && JSON.stringify(audit.params)).toContain('待確認進貨單新增 1 筆品項 [IN-20261001-01]');
  });

  it('單據剛被確認進貨：交易退回，顯示原因', async () => {
    window.electronAPI.runTransaction = vi.fn(async () => ({ success: false, error: '這張進貨單已經不是待確認狀態（可能剛被確認進貨），請重新整理後再操作' }));
    await openDraft();
    await userEvent.click(screen.getByRole('button', { name: /新增進貨項目/ }));
    await quickAddServer();
    await userEvent.type(screen.getByPlaceholderText('SN / 序號'), 'NEW-02');
    await userEvent.click(screen.getByRole('button', { name: /加入進貨單/ }));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('加入品項失敗')));
    expect(within(document.body).getByTestId('inbound-append-target')).toBeInTheDocument();
  });
});
