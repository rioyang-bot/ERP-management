import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

/** 設備編輯：按「新增掛載耗材」→ 展開類型 → 點品項；回傳視窗 */
export const pickConsumable = async (type, name) => {
  await userEvent.click(await screen.findByRole('button', { name: '新增掛載耗材' }));
  const dialog = await screen.findByRole('dialog', { name: '新增掛載耗材' });
  await userEvent.click(await within(dialog).findByRole('button', { name: `類型 ${type}` }));
  if (name) await userEvent.click(within(dialog).getByRole('button', { name }));
  return dialog;
};
