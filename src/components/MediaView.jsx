import React from 'react';
import useMediaSrc from '../hooks/useMediaSrc';
import { downloadMedia } from '../utils/media';

/**
 * 顯示上傳的檔案（附件、簽收單）：先帶登入驗證把檔案抓回來再顯示，
 * 不直接用 /uploads/ 網址（那樣不會帶驗證，只會拿到「尚未登入」）。見 hooks/useMediaSrc.js
 */

const placeholderStyle = (style) => ({
  ...style,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  color: 'var(--text-muted)',
  fontSize: '0.75rem',
  backgroundColor: 'var(--bg-surface-subtle)',
});

/** 圖片：讀取中、讀取失敗時顯示同大小的提示框 */
export function MediaImg({ fileName, alt, style, ...props }) {
  const { url, error } = useMediaSrc(fileName);
  if (!url) {
    return (
      <span role="img" aria-label={alt} title={error || undefined} style={placeholderStyle(style)} onClick={props.onClick}>
        {error ? '讀取失敗' : '…'}
      </span>
    );
  }
  return <img src={url} alt={alt} style={style} {...props} />;
}

/** PDF 等嵌入預覽 */
export function MediaFrame({ fileName, title, style, ...props }) {
  const { url, error } = useMediaSrc(fileName);
  if (!url) {
    return (
      <div style={{ ...placeholderStyle(style), fontSize: '0.9rem' }}>
        {error ? `檔案讀取失敗：${error}` : '讀取中…'}
      </div>
    );
  }
  return <iframe src={url} title={title} style={style} {...props} />;
}

/** 「開啟 / 下載」連結：按下去才帶驗證抓檔並存下來 */
export function MediaLink({ fileName, downloadName, children, style, ...props }) {
  const onClick = async (e) => {
    e.preventDefault();
    const res = await downloadMedia(fileName, downloadName);
    if (!res.success) alert(`檔案讀取失敗：${res.error}`);
  };
  return (
    <a href="#" role="button" onClick={onClick} style={style} {...props}>
      {children}
    </a>
  );
}
