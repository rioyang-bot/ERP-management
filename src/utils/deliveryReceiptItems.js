/**
 * 交貨簽收單的品項來源
 *
 * 出貨單有兩種品項形狀：
 *   建單畫面上的暫存清單  數量欄是 qty
 *   資料庫讀回來的明細    數量欄是 quantity（outbound_items.quantity）
 *
 * 交貨簽收單吃的是資料庫那一種。先前建單後自動彈出的簽收單直接把畫面上的
 * 清單交過去，quantity 是 undefined，每一列就退回預設值 1 ——
 * 關掉再從出貨單列表開一次（那時是從資料庫讀的）數量才正確。
 */

/**
 * 轉成交貨簽收單看得懂的形狀。
 *
 * @param {Array} items 建單畫面上的品項清單
 * @returns {Array} 具有 quantity 欄位的品項
 */
export function toReceiptItems(items) {
  return (Array.isArray(items) ? items : []).map((item) => {
    // 已經是資料庫形狀就不要動它
    const quantity = item?.quantity ?? item?.qty;
    const n = Number(quantity);
    return { ...item, quantity: Number.isFinite(n) && n > 0 ? n : 1 };
  });
}

/**
 * 交貨簽收單「設備」欄的文字：廠牌 (類型-型號)，例如 Cisco (SWITCH-N3K-C3548P-XL)。
 * 型號本身已經寫了類型（例如 ADVA 10G-SR GBIC）就不重複加；沒有類型照舊只寫廠牌 (型號)。
 */
export function receiptDeviceName(item, index = 0) {
  const brand = String(item?.brand || '').trim();
  // 舊資料有的型號自己帶括號，例如 (SYS-1029)
  const model = String(item?.model || '').trim().replace(/^\((.*)\)$/, '$1').trim();
  const rawType = String(item?.type || '').trim();
  const type = rawType && !`${brand} ${model}`.toUpperCase().includes(rawType.toUpperCase()) ? rawType : '';
  const inner = [type, model].filter(Boolean).join('-');
  // 廠牌本身已經有括號（舊資料）就不再加一層
  if (brand && brand.includes('(')) return [brand, inner].filter(Boolean).join(' ');
  if (brand && inner) return `${brand} (${inner})`;
  return brand || inner || `品項 #${index + 1}`;
}

export default toReceiptItems;
