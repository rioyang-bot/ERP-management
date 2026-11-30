import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import DeliveryReceiptPrintModal from '../components/DeliveryReceiptPrintModal';

/**
 * 交貨簽收單列印：不要印出瀏覽器的頁首頁尾（左下角的網址、左上角的時間）
 *
 * 頁首頁尾印在頁面邊界裡，所以 @page 邊界設 0；紙張留白改由內容外層的 padding 負責。
 */
describe('交貨簽收單列印', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.getElementById('dr-print-iframe')?.remove();
  });

  it('頁面邊界為 0（不印網址、時間），內容外層留 15mm', () => {
    vi.useFakeTimers();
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
    const html = iframe.contentWindow.document.documentElement.outerHTML;
    expect(html).toMatch(/@page\s*{\s*size: A4 portrait;\s*margin: 0;/);
    expect(html).toMatch(/\.dr-print-page\s*{\s*padding: 15mm;/);
    expect(iframe.contentWindow.document.querySelector('.dr-print-page')?.textContent).toContain('CISCO (NIC-X25)');

    vi.advanceTimersByTime(600);
    expect(iframe.contentWindow.print).toHaveBeenCalled();
  });
});
