import { useEffect, useState } from 'react';
import { resolveMediaUrl } from '../utils/media';

/**
 * 上傳檔案（附件、簽收單、照片）轉成 <img>／<iframe> 能直接用的網址
 *
 * /uploads 擋在登入驗證後面，驗證看的是 Authorization 標頭；
 * <img src="/uploads/x"> 或 <iframe src="/uploads/x.pdf"> 不會帶標頭，只會拿到
 * {"success":false,"error":"尚未登入或連線階段已失效…"}。
 * 這裡先用帶標頭的請求把檔案抓成 blob 網址（桌面版是 erp-media:// 網址），
 * 換檔案或元件卸載時把 blob 網址收回。
 *
 * @param {string|null|undefined} fileName 上傳後的檔名
 * @returns {{ url: string|null, error: string|null, loading: boolean }}
 */
export default function useMediaSrc(fileName) {
  const [res, setRes] = useState({ fileName: null, url: null, error: null });

  useEffect(() => {
    if (!fileName) return undefined;
    let cancelled = false;
    let blobUrl = null;
    resolveMediaUrl(fileName)
      .then((r) => {
        if (cancelled) {
          if (r.revoke) URL.revokeObjectURL(r.url);
          return;
        }
        if (r.revoke) blobUrl = r.url;
        setRes({ fileName, url: r.error ? null : r.url, error: r.error || null });
      })
      .catch((e) => {
        if (!cancelled) setRes({ fileName, url: null, error: e?.message || '讀取檔案失敗' });
      });
    return () => {
      cancelled = true;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [fileName]);

  if (!fileName) return { url: null, error: null, loading: false };
  if (res.fileName !== fileName) return { url: null, error: null, loading: true };
  return { url: res.url, error: res.error, loading: false };
}
