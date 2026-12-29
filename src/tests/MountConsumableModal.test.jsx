import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import MountConsumableModal from '../components/MountConsumableModal';
import { groupConsumablesByType } from '../utils/consumableGroups';

/**
 * 設備掛載耗材的挑選：先選類型，展開後再選品項
 *
 * 按「新增掛載耗材」跳出視窗。原本一個下拉選單列出全部耗材，一百項左右要從頭捲著找。
 */
const LIST = [
  { id: 1, type: 'GBIC', brand: '10G-TEK', model: 'AXS85-192-M3', stock_qty: 20 },
  { id: 2, type: 'DAC CABLE', brand: 'METECH', model: 'DAC-10G 10M', stock_qty: 3 },
  { id: 3, type: 'DAC CABLE', brand: 'METECH', model: 'DAC-10G 2M', stock_qty: 5 },
  { id: 4, type: 'DAC CABLE', brand: 'METECH', model: 'DAC-10G 1M', stock_qty: 0 },
  { id: 5, type: '', brand: 'X', model: '無類型', stock_qty: 1 },
  { id: 6, type: 'gbic ', brand: '10G-TEK', model: 'ASF-10G-T', specification: 'RJ45', stock_qty: 11 },
];

describe('依類型分組', () => {
  it('類型依名稱排序，未分類放最後；大小寫與空白不同仍算同一類', () => {
    expect(groupConsumablesByType(LIST).map((g) => [g.type, g.items.length, g.available]))
      .toEqual([['DAC CABLE', 3, 2], ['GBIC', 2, 2], ['未分類', 1, 1]]);
  });
  it('有庫存的在前，數字依大小排（2M 在 10M 前面）', () => {
    expect(groupConsumablesByType(LIST)[0].items.map((c) => c.id)).toEqual([3, 2, 4]);
  });
  it('關鍵字要全部符合，類型與規格也比對得到', () => {
    const ids = (k) => groupConsumablesByType(LIST, k).flatMap((g) => g.items.map((c) => c.id));
    expect(ids('dac 2m')).toEqual([3]);
    expect(ids('gbic rj45')).toEqual([6]);
    expect(ids('查無此項')).toEqual([]);
  });
});

describe('新增掛載耗材視窗', () => {
  const onMount = vi.fn();
  const onClose = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    render(<MountConsumableModal deviceSn="SRV-001" consumables={LIST} onMount={onMount} onClose={onClose} />);
  });
  const type = (t) => screen.getByRole('button', { name: `類型 ${t}` });

  it('先只看到類型，點了才展開品項，一次只展開一類', async () => {
    expect(screen.getByRole('dialog', { name: '新增掛載耗材' })).toHaveTextContent('SRV-001');
    expect(type('DAC CABLE')).toHaveTextContent('3 項（2 項有庫存）');
    expect(screen.queryByText('METECH DAC-10G 2M')).toBeNull();

    await userEvent.click(type('DAC CABLE'));
    expect(screen.getByText('METECH DAC-10G 2M')).toBeInTheDocument();
    await userEvent.click(type('GBIC'));
    expect(screen.queryByText('METECH DAC-10G 2M')).toBeNull();
    expect(screen.getByText('10G-TEK ASF-10G-T RJ45')).toBeInTheDocument();
    await userEvent.click(type('GBIC'));
    expect(type('GBIC')).toHaveAttribute('aria-expanded', 'false');
  });

  it('選品項、填數量，按掛載才送出', async () => {
    const mount = screen.getByRole('button', { name: '掛載' });
    expect(mount).toBeDisabled();
    await userEvent.click(type('DAC CABLE'));
    await userEvent.click(screen.getByRole('button', { name: /DAC-10G 2M/ }));
    expect(screen.getByTestId('mount-picked')).toHaveTextContent('已選：DAC CABLE - METECH DAC-10G 2M（庫存 5）');
    expect(onMount).not.toHaveBeenCalled();
    await userEvent.clear(screen.getByLabelText('掛載數量'));
    await userEvent.type(screen.getByLabelText('掛載數量'), '4');
    await userEvent.click(mount);
    expect(onMount).toHaveBeenCalledWith(LIST[2], '4');
  });

  it('沒有庫存的看得到但不能選', async () => {
    await userEvent.click(type('DAC CABLE'));
    expect(screen.getByRole('button', { name: /DAC-10G 1M/ })).toBeDisabled();
  });

  it('輸入關鍵字直接展開符合的品項', async () => {
    await userEvent.type(screen.getByLabelText('搜尋耗材'), '10g-tek asf');
    expect(screen.getByText('10G-TEK ASF-10G-T RJ45')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '類型 DAC CABLE' })).toBeNull();
    await userEvent.type(screen.getByLabelText('搜尋耗材'), 'zzz');
    expect(screen.getByText(/沒有符合/)).toBeInTheDocument();
  });

  it('取消、右上角關閉、Esc 都能關掉', async () => {
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: '取消' }));
    await userEvent.click(screen.getByRole('button', { name: '關閉' }));
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(onMount).not.toHaveBeenCalled();
  });
});
