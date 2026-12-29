/**
 * 耗材依類型分組，供「先選類型、再選品項」的挑選畫面使用
 */

export const UNTYPED = '未分類';

const text = (v) => String(v ?? '').trim();
const compare = (a, b) => a.localeCompare(b, 'zh-Hant', { numeric: true, sensitivity: 'base' });

/** 類型底下的品項名稱：類型已經寫在上一層，這裡只留廠牌、型號、規格 */
export const consumableName = (c) => [c?.brand, c?.model, c?.specification].map(text).filter(Boolean).join(' ') || '未命名耗材';

export const hasStock = (c) => Number(c?.stock_qty) > 0;

/**
 * @param {object[]} list 耗材清單
 * @param {string} [keyword] 空白分隔的關鍵字，要全部符合；類型、廠牌、型號、規格都比對
 * @returns {{ type: string, items: object[], available: number }[]} 依類型名稱排序；
 *   類型底下有庫存的在前、沒庫存的在後，各自依名稱排序。available＝有庫存的品項數
 */
export function groupConsumablesByType(list, keyword = '') {
  const words = text(keyword).toUpperCase().split(/\s+/).filter(Boolean);
  const groups = new Map();
  for (const c of list || []) {
    const type = text(c.type).toUpperCase() || UNTYPED;
    const hay = `${type} ${consumableName(c)}`.toUpperCase();
    if (!words.every((w) => hay.includes(w))) continue;
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(c);
  }
  return [...groups.entries()]
    .map(([type, items]) => ({
      type,
      items: items.sort((a, b) => hasStock(b) - hasStock(a) || compare(consumableName(a), consumableName(b))),
      available: items.filter(hasStock).length,
    }))
    .sort((a, b) => (a.type === UNTYPED) - (b.type === UNTYPED) || compare(a.type, b.type));
}
