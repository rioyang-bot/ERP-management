import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import DeliveryReceiptPrintModal from '../components/DeliveryReceiptPrintModal';

/**
 * 交貨簽收單列印
 *
 * - 不印瀏覽器的頁首頁尾（上方的時間標題、左下角的網址）：頁首頁尾印在頁面邊界裡，所以 @page 邊界設 0
 * - 文字格式（字型、粗細、字級）與「下載圖檔」一樣：圖檔是把畫面上的單據拍下來，
 *   列印就直接沿用畫面上的樣式表，套在同一個 .delivery-receipt-sheet 上，留白也與畫面相同
 */
describe('交貨簽收單列印', () => {
  let appStyle;
  afterEach(() => {
    vi.useRealTimers();
    document.getElementById('dr-print-iframe')?.remove();
    appStyle?.remove();
  });

  it('沿用畫面的樣式表、頁面邊界為 0，等樣式與 Logo 載入後列印', async () => {
    vi.useFakeTimers();
    // 代表 App 的樣式表（index.css 的全域字型規則）
    appStyle = document.createElement('style');
    appStyle.id = 'app-style';
    appStyle.textContent = "* { font-family: 'Inter', 'Segoe UI', 'Noto Sans TC', sans-serif; }";
    document.head.appendChild(appStyle);

    render(
      <DeliveryReceiptPrintModal
        isOpen
        onClose={vi.fn()}
        dnData={{ customer: '元大證券股份有限公司', shipping_date: '2026-12-01' }}
        items={[{ id: 1, item_id: 10, type: 'NIC', brand: 'CISCO', model: 'X25', category_name: '硬體', sn: 'SFOC1' }]}
      />
    );
    const iframe = document.createElement('iframe');
    iframe.id = 'dr-print-iframe';
    document.body.appendChild(iframe);
    iframe.contentWindow.print = vi.fn();

    fireEvent.click(screen.getByRole('button', { name: /列印單據/ }));
    const doc = iframe.contentWindow.document;
    const html = doc.documentElement.outerHTML;
    // 畫面的樣式表一併帶過去
    expect(doc.getElementById('app-style')?.textContent).toContain("'Noto Sans TC'");
    expect(html).toMatch(/@page\s*{\s*size: A4 portrait;\s*margin: 0;/);
    // 單據外層與畫面同一個 class，留白與畫面相同
    const sheet = doc.querySelector('.delivery-receipt-sheet.dr-printing');
    expect(sheet?.textContent).toContain('CISCO (NIC-X25)');
    expect(html).toMatch(/\.delivery-receipt-sheet\.dr-printing\s*{[^}]*padding: 40px 48px 50px 48px !important;/);
    // 舊的手寫列印樣式（微軟正黑體）不再使用
    expect(html).not.toContain('Microsoft JhengHei');

    // 測試環境的 Logo 不會真的載入完成：最多等 3 秒就照樣列印
    await vi.advanceTimersByTimeAsync(3400);
    expect(iframe.contentWindow.print).toHaveBeenCalled();
  });
});
