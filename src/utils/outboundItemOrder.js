/**
 * 出貨品項的排列順序：設備在最上面，其次硬體，最後耗材（沒有類別的當耗材）。
 * 同一類別裡預設是加入的先後順序，可以在畫面上拖曳或按上移、下移調整。
 */
const RANK = { 設備: 0, 硬體: 1, 耗材: 2 };

export const categoryRank = (item) => RANK[item?.category_name] ?? RANK.耗材;

/** 不改動原陣列，回傳排好的新陣列（同類別保持原本順序） */
export function sortOutboundItems(items) {
  return (Array.isArray(items) ? items : [])
    .map((item, i) => ({ item, i }))
    .sort((a, b) => categoryRank(a.item) - categoryRank(b.item) || a.i - b.i)
    .map(({ item }) => item);
}

/**
 * 把一個品項移到另一個品項的位置，只能在同類別內移動。
 * 往下移會排在目標之後，往上移會排在目標之前。
 * 不能移動時（找不到、不同類別、同一個）回傳原陣列。
 */
export function moveOutboundItem(items, tempId, targetTempId) {
  const list = sortOutboundItems(items);
  const from = list.findIndex((i) => i.tempId === tempId);
  const to = list.findIndex((i) => i.tempId === targetTempId);
  if (from < 0 || to < 0 || from === to || categoryRank(list[from]) !== categoryRank(list[to])) return items;
  const [moved] = list.splice(from, 1);
  list.splice(to, 0, moved);
  return list;
}

/**
 * 修改單據時，原本就在單上的品項有沒有換過順序（新增、移除的不算）。
 * 只列出有變動的那一段，品項很多時紀錄才不會太長。
 * @param {(item: object) => string} describe 品項的顯示名稱
 * @returns {{ key: string, label: string, from: string, to: string } | null} 沒換過回傳 null
 */
export function diffItemOrder(before, after, describe) {
  const ids = (list) => new Set((list || []).map((i) => i.tempId));
  const beforeIds = ids(before);
  const afterIds = ids(after);
  const a = sortOutboundItems(before).filter((i) => afterIds.has(i.tempId));
  const b = sortOutboundItems(after).filter((i) => beforeIds.has(i.tempId));
  const differs = (_, i) => a[i]?.tempId !== b[i]?.tempId;
  const first = a.findIndex(differs);
  if (first < 0) return null;
  const last = a.findLastIndex(differs);
  const text = (list) => list.slice(first, last + 1).map(describe).join('、');
  return { key: 'item_order', label: '品項排列順序', from: text(a), to: text(b) };
}

export default sortOutboundItems;
