import React from 'react';
import fs from 'fs';
import path from 'path';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MediaImg, MediaFrame, MediaLink } from '../components/MediaView';

/**
 * 附件、簽收單的預覽要帶登入驗證
 *
 * /uploads 擋在登入驗證後面（看 Authorization 標頭）。直接 <iframe src="/uploads/x.pdf">
 * 不會帶標頭，預覽只會出現 {"success":false,"error":"尚未登入或連線階段已失效…"}。
 * 改成先用帶驗證的請求（electronAPI.loadMedia）把檔案抓回來，再用 blob 網址顯示。
 */
let created;
beforeEach(() => {
  created = [];
  globalThis.URL.createObjectURL = vi.fn(() => { const u = `blob:file-${created.length + 1}`; created.push(u); return u; });
  globalThis.URL.revokeObjectURL = vi.fn();
  window.alert = vi.fn();
  window.electronAPI = {
    loadMedia: vi.fn(async (name) => (name === 'missing.pdf'
      ? { success: false, error: 'HTTP 404' }
      : { success: true, blob: new Blob(['%PDF'], { type: 'application/pdf' }) })),
  };
});
afterEach(() => { delete window.electronAPI; });

describe('預覽元件', () => {
  it('PDF：帶驗證讀回檔案，iframe 用 blob 網址；關掉時收回', async () => {
    const { unmount } = render(<MediaFrame fileName="invoice-1208.pdf" title="預覽" style={{ width: 100 }} />);
    expect(screen.getByText('讀取中…')).toBeInTheDocument();
    const frame = await screen.findByTitle('預覽');
    expect(window.electronAPI.loadMedia).toHaveBeenCalledWith('invoice-1208.pdf');
    expect(frame.getAttribute('src')).toBe('blob:file-1');
    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:file-1');
  });

  it('讀不到檔案：顯示原因，不顯示伺服器的錯誤 JSON', async () => {
    render(<MediaFrame fileName="missing.pdf" title="預覽" />);
    expect(await screen.findByText('檔案讀取失敗：HTTP 404')).toBeInTheDocument();
    expect(screen.queryByTitle('預覽')).toBeNull();
  });

  it('圖片縮圖：同樣帶驗證讀回', async () => {
    const onClick = vi.fn();
    render(<MediaImg fileName="photo.jpg" alt="照片" style={{ width: 40 }} onClick={onClick} />);
    await waitFor(() => expect(screen.getByAltText('照片').tagName).toBe('IMG'));
    expect(screen.getByAltText('照片').getAttribute('src')).toMatch(/^blob:/);
    fireEvent.click(screen.getByAltText('照片'));
    expect(onClick).toHaveBeenCalled();
  });

  it('「開啟 / 下載」：按下去才帶驗證抓檔，用原本的檔名存', async () => {
    const downloads = [];
    const realClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function stub() { downloads.push({ href: this.href, name: this.download }); };
    try {
      render(<MediaLink fileName="signed-1.pdf" downloadName="出貨簽收單.pdf">開啟 / 下載查驗</MediaLink>);
      expect(window.electronAPI.loadMedia).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '開啟 / 下載查驗' }));
      await waitFor(() => expect(downloads).toEqual([{ href: 'blob:file-1', name: '出貨簽收單.pdf' }]));
    } finally {
      HTMLAnchorElement.prototype.click = realClick;
    }
  });
});

describe('各頁不再直接用 /uploads 網址', () => {
  const pages = ['Inbound', 'InboundList', 'DNList', 'LentList', 'Purchasing'];
  it.each(pages)('%s 的附件預覽改用帶驗證的元件', (page) => {
    const src = fs.readFileSync(path.join(__dirname, `../pages/${page}.jsx`), 'utf8');
    expect(src).not.toContain('getMediaSrc');
    expect(src).not.toContain('erp-media:///');
    expect(src).toContain("from '../components/MediaView'");
  });
});
