/**
 * 出貨品項的排列順序：設備在最上面，其次硬體，最後耗材（沒有類別的當耗材）。
 * 同一類別裡維持加入的先後順序。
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

export default sortOutboundItems;
