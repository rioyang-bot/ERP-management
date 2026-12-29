import React, { useLayoutEffect, useRef } from 'react';

/**
 * 依內容自動增高的多行輸入框。
 *
 * 只有一行時看起來和一般輸入框一樣高，內容變長就往下長，不會被截在右邊看不到；
 * 超過 maxHeight 才在框內捲動。其餘屬性原樣交給 textarea。
 */
const AutoGrowTextarea = ({ value, style, maxHeight = 240, ...props }) => {
  const ref = useRef(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const fit = () => {
      // 先縮回去再量，刪掉內容時高度才會跟著變矮
      el.style.height = 'auto';
      const border = el.offsetHeight - el.clientHeight;
      const full = el.scrollHeight + border;
      el.style.height = `${Math.min(full, maxHeight)}px`;
      el.style.overflowY = full > maxHeight ? 'auto' : 'hidden';
    };
    fit();
    // 視窗變窄時同樣的內容會多折幾行
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [value, maxHeight]);

  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      style={{ ...style, display: 'block', boxSizing: 'border-box', resize: 'none', fontFamily: 'inherit', lineHeight: 1.5, overflowWrap: 'anywhere' }}
      {...props}
    />
  );
};

export default AutoGrowTextarea;
