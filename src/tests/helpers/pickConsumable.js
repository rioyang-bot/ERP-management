import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

/** 設備編輯的掛載耗材：打開清單 → 展開類型 → 點品項 */
export const pickConsumable = async (type, name) => {
  await userEvent.click(await screen.findByRole('button', { name: /^要掛載的耗材/ }));
  await userEvent.click(await screen.findByRole('button', { name: `類型 ${type}` }));
  await userEvent.click(screen.getByRole('button', { name }));
};
