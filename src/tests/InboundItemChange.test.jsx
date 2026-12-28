import { screen, within, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderInboundHistory } from './helpers/renderInboundList';
import { queries } from '../../database/queries';
import { changeBlockReason, filterChangeCandidates, buildItemChangeSteps } from '../utils/inboundItemChange';

/**
 * 進貨明細更換品項
 *
 * IN-20261224-01 有兩台 3122-TX 應該是 96C，入庫時選成 192C。
 * 到設備列表改規格只改得到資產，進貨單與庫存會留在 192C；
 * 更正規格則會改掉整個 192C 品項，連早就出貨的都變。
 */
const line = (id, sn, over = {}) => ({
  id, item_id: 342, sn, quantity: 1, type: 'SERVER', brand: 'BLACKCORE', model: '3122-TX', specification: '192C', category_name: '設備', ...over,
});
const inStock = (id, over = {}) => ({ inbound_item_id: id, asset_id: 3000 + id, asset_status: 'ACTIVE', asset_master_id: 342, outbound: 0, repair: 0, lab: 0, ...over });
const MASTERS = [
  { id: 500, type: 'CABLE', brand: 'METECH', model: '3122-TX', specification: '96C', cat_name: '耗材', current_stock: 9 },
  { id: 342, type: 'SERVER', brand: 'BLACKCORE', model: '3122-TX', specification: '192C', cat_name: '設備', current_stock: 2 },
  { id: 340, type: 'SERVER', brand: 'BLACKCORE', model: '3122-SM', specification: '26C', cat_name: '設備', current_stock: 24 },
  { id: 341, type: 'SERVER', brand: 'BLACKCORE', model: '3122-TX', specification: '96C', cat_name: '設備', current_stock: 0 },
];

describe('哪些明細可以更換', () => {
  it('在庫、沒被動用過的可以', () => {
    expect(changeBlockReason(line(1, 'A'), inStock(1))).toBeNull();
  });
  it('出貨、維修、借測過，或不在庫存中的擋下並說明原因', () => {
    expect(changeBlockReason(line(1, 'A'), inStock(1, { outbound: 1 }))).toContain('出貨或借用單 1 筆');
    expect(changeBlockReason(line(1, 'A'), inStock(1, { repair: 2 }))).toContain('維修單 2 筆');
    expect(changeBlockReason(line(1, 'A'), inStock(1, { lab: 1 }))).toContain('借測調撥');
    expect(changeBlockReason(line(1, 'A'), inStock(1, { asset_status: 'SHIPPED' }))).toContain('已出貨');
  });
  it('設備沒有序號、或資產列表沒有這個序號，對不到資產就不能換', () => {
    expect(changeBlockReason(line(1, null), inStock(1))).toContain('沒有序號');
    expect(changeBlockReason(line(1, 'A'), { inbound_item_id: 1, asset_id: null })).toContain('找不到');
  });
  it('待確認的單還沒入庫，一律可以；耗材由交易檢查庫存', () => {
    expect(changeBlockReason(line(1, null), undefined, true)).toBeNull();
    expect(changeBlockReason(line(1, null, { category_name: '耗材' }), undefined)).toBeNull();
  });
});

describe('可以換成哪些品項', () => {
  it('只列同類別、不含自己，同型號的排最前面', () => {
    expect(filterChangeCandidates(MASTERS, line(1, 'A')).map((m) => m.id)).toEqual([341, 340]);
  });
  it('多個關鍵字要全部符合，不分大小寫', () => {
    expect(filterChangeCandidates(MASTERS, line(1, 'A'), 'blackcore 96c').map((m) => m.id)).toEqual([341]);
    expect(filterChangeCandidates(MASTERS, line(1, 'A'), 'blackcore 8C')).toEqual([]);
  });
});

describe('更換品項的交易步驟', () => {
  it('明細、資產、兩邊庫存一起改，每一步都要改到', () => {
    const steps = buildItemChangeSteps({ lines: [line(885, 'BC026844'), line(886, 'Bc026845')], fromId: 342, toId: 341 });
    expect(steps.map((s) => [s.queryName, s.params])).toEqual([
      ['changeInboundItemMaster', [885, 341, 342]],
      ['changeInboundItemMaster', [886, 341, 342]],
      ['changeInboundAssetMaster', ['BC026844', 341, 342]],
      ['changeInboundAssetMaster', ['Bc026845', 341, 342]],
      ['adjustItemMasterStock', [-2, 342]],
      ['adjustItemMasterStock', [2, 341]],
    ]);
    expect(steps.every((s) => s.expectRows === 1 && s.errorMessage)).toBe(true);
  });
  it('耗材不動資產，可用庫存不夠就整批退回', () => {
    const steps = buildItemChangeSteps({ lines: [line(9, null, { category_name: '耗材', quantity: 5 })], fromId: 7, toId: 8 });
    expect(steps.map((s) => [s.queryName, s.params])).toEqual([
      ['changeInboundItemMaster', [9, 8, 7]],
      ['takeAvailableItemMasterStock', [5, 7]],
      ['adjustItemMasterStock', [5, 8]],
    ]);
  });
  it('待確認的單只改單據', () => {
    const steps = buildItemChangeSteps({ lines: [line(1, 'A')], fromId: 342, toId: 341, draft: true });
    expect(steps.map((s) => s.queryName)).toEqual(['changeDraftInboundItemMaster']);
  });
  it('用到的查詢都存在，單據狀態與在庫條件寫在 SQL 裡', () => {
    expect(queries.changeInboundItemMaster).toContain("io.status = 'COMPLETED'");
    expect(queries.changeDraftInboundItemMaster).toContain("io.status = 'DRAFT'");
    expect(queries.changeInboundItemMaster).toContain('n.category_id IS NOT DISTINCT FROM o.category_id');
    expect(queries.changeInboundAssetMaster).toContain("a.status = 'ACTIVE'");
    expect(queries.takeAvailableItemMasterStock).toContain("r.status = 'PENDING'");
  });
});

describe('進貨單明細的「更換品項」', () => {
  const ORDER = {
    id: 66, order_no: 'IN-20261224-01', status: 'COMPLETED', order_date: '2026-12-24', effective_date: '2026-12-24',
    created_at: '2026-12-28T02:09:35.000Z', partner_id: 8, partner_name: 'BLACKCORE', invoice_no: null, attachments: '[]', item_count: 4, creator_name: 'Rio',
  };
  const ITEMS = [line(885, 'BC026844'), line(886, 'Bc026845'), line(884, 'BC026800'),
    line(887, 'BC026846', { item_id: 340, model: '3122-SM', specification: '26C' })];
  const INFO = [inStock(884, { outbound: 1 }), inStock(885), inStock(886)];
  let calls; let txSteps; let txResult; let info;

  beforeEach(() => {
    vi.clearAllMocks();
    calls = []; txSteps = []; txResult = { success: true, results: {} }; info = INFO;
    window.alert = vi.fn();
    vi.spyOn(window, 'confirm').mockImplementation(() => true);
    window.electronAPI = {
      namedQuery: vi.fn(async (query, params) => {
        calls.push({ query, params });
        if (query === 'fetchInboundList') return { success: true, rows: [ORDER] };
        if (query === 'fetchInboundItems') return { success: true, rows: ITEMS };
        if (query === 'fetchInboundItemMaster') return { success: true, rows: MASTERS };
        if (query === 'fetchInboundItemChangeInfo') return { success: true, rows: info };
        return { success: true, rows: [] };
      }),
      runTransaction: vi.fn(async (steps) => { txSteps.push(steps); return txResult; }),
      saveFile: vi.fn(), getDashboardStats: vi.fn(),
      getUserPreference: vi.fn().mockResolvedValue({ success: true, value: null }),
      setUserPreference: vi.fn().mockResolvedValue({ success: true }),
    };
  });

  const open = async () => {
    renderInboundHistory();
    await userEvent.click(await screen.findByLabelText('編輯進貨單'));
    await userEvent.click(await screen.findByLabelText('更換品項 BC026844'));
    const dialog = await screen.findByRole('dialog', { name: '更換品項' });
    await within(dialog).findByTestId('item-change-candidates');
    return dialog;
  };
  const audits = () => calls.filter((c) => c.query === 'insertAuditLog').map((c) => c.params);

  it('查看時沒有按鈕', async () => {
    renderInboundHistory();
    await userEvent.click(await screen.findByLabelText('查看進貨明細'));
    await screen.findByText('BC026844');
    expect(screen.queryByLabelText('更換品項 BC026844')).toBeNull();
  });

  it('列出同品項的明細，預設只勾按下的那一筆；已出貨的不能勾', async () => {
    const dialog = await open();
    const box = within(dialog).getByTestId('item-change-lines');
    expect(within(box).getByLabelText(/BC026844/)).toBeChecked();
    expect(within(box).getByLabelText(/Bc026845/)).not.toBeChecked();
    expect(within(box).getByLabelText(/BC026800/)).toBeDisabled();
    expect(within(box).queryByLabelText(/BC026846/)).toBeNull();
    expect(within(dialog).getByRole('button', { name: '確定更換' })).toBeDisabled();
  });

  it('兩台一起換成 96C，並留下紀錄', async () => {
    const dialog = await open();
    await userEvent.click(within(dialog).getByLabelText(/Bc026845/));
    await userEvent.click(within(dialog).getByRole('radio', { name: 'SERVER BLACKCORE 3122-TX / 96C' }));
    await userEvent.click(within(dialog).getByRole('button', { name: '確定更換' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '更換品項' })).toBeNull());

    expect(window.confirm.mock.calls.at(-1)[0]).toMatch(/192C[\s\S]*96C[\s\S]*BC026844[\s\S]*Bc026845/);
    expect(txSteps).toEqual([buildItemChangeSteps({ lines: [ITEMS[0], ITEMS[1]], fromId: 342, toId: 341 })]);
    // 舊品項、新品項各一筆，每支序號各一筆
    expect(audits()).toHaveLength(4);
    const dump = JSON.stringify(audits());
    expect(dump).toContain('於進貨單 [IN-20261224-01] 更換品項');
    // 參數前處理會濾掉「+」，因此寫成文字
    expect(dump).toContain('原品項庫存減少 2');
    expect(dump).toContain('新品項庫存增加 2');
  });

  it('按取消確認就什麼都不做', async () => {
    window.confirm.mockImplementation(() => false);
    const dialog = await open();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'SERVER BLACKCORE 3122-TX / 96C' }));
    await userEvent.click(within(dialog).getByRole('button', { name: '確定更換' }));
    expect(txSteps).toEqual([]);
  });

  it('交易失敗時說明原因、不寫紀錄、視窗留著', async () => {
    txResult = { success: false, error: '資產 [BC026844] 已經不在庫存中' };
    const dialog = await open();
    await userEvent.click(within(dialog).getByRole('radio', { name: 'SERVER BLACKCORE 3122-TX / 96C' }));
    await userEvent.click(within(dialog).getByRole('button', { name: '確定更換' }));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('已經不在庫存中')));
    expect(audits()).toEqual([]);
    expect(screen.getByRole('dialog', { name: '更換品項' })).toBeInTheDocument();
  });

  it('資產已被改成第三種品項時不自動蓋掉', async () => {
    info = [inStock(885, { asset_master_id: 340 }), inStock(886), inStock(884)];
    const dialog = await open();
    await userEvent.click(within(dialog).getByRole('radio', { name: 'SERVER BLACKCORE 3122-TX / 96C' }));
    await userEvent.click(within(dialog).getByRole('button', { name: '確定更換' }));
    expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('已經是另一個品項'));
    expect(txSteps).toEqual([]);
  });
});
