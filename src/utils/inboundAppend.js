/**
 * 待確認進貨單「新增進貨項目」送出前的檢查（建立新單時的一般檢查另外做）：
 *  - 序號不能和這張單已有的明細重複，新加的彼此也不能重複（忽略大小寫與前後空白）
 *  - 同一筆採購品項：這張單原本的數量＋這次要加的，不能超過採購單還沒入庫的數量
 * 沒問題回 null，有問題回要顯示的訊息。
 */
const snKey = (sn) => String(sn ?? '').trim().toUpperCase();

export function checkAppendItems(items = [], existingItems = [], pendingPurchases = []) {
  const existing = new Set(existingItems.map((i) => snKey(i.sn)).filter(Boolean));
  const seen = new Set();
  for (const item of items) {
    const key = snKey(item.sn);
    if (!key) continue;
    if (existing.has(key)) return `序號 ${String(item.sn).trim()} 已經在這張進貨單裡了，請確認是否重複。`;
    if (seen.has(key)) return `序號 ${String(item.sn).trim()} 重複輸入了兩次。`;
    seen.add(key);
  }

  const qty = {};
  for (const i of existingItems) {
    if (i.purchase_record_id) qty[i.purchase_record_id] = (qty[i.purchase_record_id] || 0) + (Number(i.quantity) || 0);
  }
  const adding = {};
  for (const i of items) {
    if (i.purchaseRecordId) adding[i.purchaseRecordId] = (adding[i.purchaseRecordId] || 0) + (parseInt(i.qty, 10) || 1);
  }
  for (const [poId, add] of Object.entries(adding)) {
    const po = pendingPurchases.find((p) => String(p.id) === String(poId));
    if (!po) continue;
    const remaining = po.quantity - (po.received_quantity || 0);
    const already = qty[poId] || 0;
    if (already + add > remaining) {
      const label = [po.brand, po.model, po.specification].filter(Boolean).join(' ') || '未命名項目';
      return `採購項目 [${label}] 這張單已有 ${already}，再加 ${add} 會超過尚未入庫的數量 (${remaining})。`;
    }
  }
  return null;
}

export default checkAppendItems;
