import React, { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi } from 'vitest';
import ConsumablePicker from '../components/ConsumablePicker';
import { groupConsumablesByType } from '../utils/consumableGroups';

/**
 * 設備掛載耗材的挑選：先選類型，展開後再選品項
 *
 * 原本一個下拉選單列出全部耗材，一百項左右要從頭捲著找。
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

describe('挑選畫面', () => {
  const onChange = vi.fn();
  const Host = ({ initial = '' }) => {
    const [value, setValue] = useState(initial);
    return <ConsumablePicker label="要掛載的耗材" consumables={LIST} value={value} onChange={(id) => { onChange(id); setValue(id); }} />;
  };
  const trigger = () => screen.getByRole('button', { name: /^要掛載的耗材/ });
  const type = (t) => screen.getByRole('button', { name: `類型 ${t}` });

  it('打開先只看到類型，點了才展開品項，一次只展開一類', async () => {
    render(<Host />);
    expect(screen.queryByTestId('consumable-picker-panel')).toBeNull();
    await userEvent.click(trigger());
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

  it('點品項就選好並收起；再打開會停在它的類型', async () => {
    render(<Host />);
    await userEvent.click(trigger());
    await userEvent.click(type('DAC CABLE'));
    await userEvent.click(screen.getByRole('button', { name: /DAC-10G 2M/ }));
    expect(onChange).toHaveBeenLastCalledWith(3);
    expect(screen.queryByTestId('consumable-picker-panel')).toBeNull();
    expect(trigger()).toHaveTextContent('DAC CABLE - METECH DAC-10G 2M（庫存 5）');

    await userEvent.click(trigger());
    const panel = screen.getByTestId('consumable-picker-panel');
    expect(within(panel).getByRole('button', { name: /DAC-10G 2M/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('沒有庫存的看得到但不能選', async () => {
    render(<Host />);
    await userEvent.click(trigger());
    await userEvent.click(type('DAC CABLE'));
    expect(screen.getByRole('button', { name: /DAC-10G 1M/ })).toBeDisabled();
  });

  it('輸入關鍵字直接展開符合的品項', async () => {
    render(<Host />);
    await userEvent.click(trigger());
    await userEvent.type(screen.getByLabelText('搜尋耗材'), '10g-tek asf');
    expect(screen.getByText('10G-TEK ASF-10G-T RJ45')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '類型 DAC CABLE' })).toBeNull();
    await userEvent.type(screen.getByLabelText('搜尋耗材'), 'zzz');
    expect(screen.getByText(/沒有符合/)).toBeInTheDocument();
  });

  it('按 Esc 收起清單', async () => {
    render(<Host />);
    await userEvent.click(trigger());
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('consumable-picker-panel')).toBeNull();
    expect(trigger()).toHaveFocus();
  });
});
