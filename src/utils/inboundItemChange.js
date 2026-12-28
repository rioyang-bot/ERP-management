/**
 * 進貨明細「更換品項」：入庫時選錯品項（例如規格 96C 選成 192C），改對應到正確的品項
 *
 * 與「更正廠牌／型號／規格」（utils/itemFieldFix.js）不同：那是品項本身的內容打錯，
 * 改了之後用到這個品項的所有資產與單據都會變；這裡是品項沒錯、這幾筆選錯，
 * 只動勾選的這幾筆明細，同品項的其他資產（可能早就出貨了）不受影響。
 *
 * 已進貨的單有三個地方記著品項：進貨明細、資產、兩個品項各自的庫存。
 * 只到設備列表改規格的話只改得到資產，單據與庫存會留在舊品項，
 * 因此三處放在同一個交易，任何一步改不到就整批退回。
 */
import { ASSET_CATEGORIES } from './inboundEdit.js';

const text = (v) => String(v ?? '').trim();

export const masterLabel = (m) => {
  const name = [m?.type, m?.brand, m?.model].filter(Boolean).join(' ') || '品項';
  return m?.specification ? `${name} / ${m.specification}` : name;
};

const isAssetLine = (line) => ASSET_CATEGORIES.has(line?.category_name);

const STATUS_LABELS = { SHIPPED: '已出貨', LENT: '借出中', REPAIRING: '維修中', SCRAPPED: '已報廢', LAB: '在 LAB' };

/**
 * 這筆明細為什麼不能更換；可以更換回傳 null。
 *
 * 已出貨／維修／借測的一律擋下：庫存早就從舊品項扣掉，單據上也記著舊品項，
 * 這時只搬進貨這一頭，兩個品項的庫存都會錯。
 *
 * @param {object} line 進貨明細
 * @param {object} [info] fetchInboundItemChangeInfo 的一列
 * @param {boolean} draft 待確認的單還沒有資產與庫存，只有單據本身，一律可以換
 */
export function changeBlockReason(line, info, draft = false) {
  if (draft) return null;
  if (!isAssetLine(line)) return null; // 耗材看庫存夠不夠，由交易把關
  if (!text(line.sn)) return '沒有序號，無法確定是哪一筆資產';
  if (!info?.asset_id) return '資產列表裡找不到這個序號';
  const used = [];
  if (Number(info.outbound)) used.push(`出貨或借用單 ${info.outbound} 筆`);
  if (Number(info.repair)) used.push(`維修單 ${info.repair} 筆`);
  if (Number(info.lab)) used.push(`借測調撥 ${info.lab} 筆`);
  if (used.length) return `已經用在${used.join('、')}`;
  if (info.asset_status !== 'ACTIVE') return `資產不在庫存中（${STATUS_LABELS[info.asset_status] || info.asset_status || '未知'}）`;
  return null;
}

/** 依關鍵字（空白分隔，全部符合）篩選同類別的品項，和原品項越像的排越前面 */
export function filterChangeCandidates(masters = [], item, keyword = '') {
  const same = (a, b) => text(a).toUpperCase() === text(b).toUpperCase();
  const words = text(keyword).toUpperCase().split(/\s+/).filter(Boolean);
  const score = (m) => (same(m.brand, item?.brand) ? 1 : 0) + (same(m.type, item?.type) ? 1 : 0) + (same(m.model, item?.model) ? 2 : 0);
  return masters
    .filter((m) => Number(m.id) !== Number(item?.item_id) && text(m.cat_name) === text(item?.category_name))
    .filter((m) => {
      const hay = masterLabel(m).toUpperCase();
      return words.every((w) => hay.includes(w));
    })
    .map((m) => ({ m, s: score(m) }))
    .sort((a, b) => b.s - a.s || masterLabel(a.m).localeCompare(masterLabel(b.m), 'zh-Hant', { numeric: true }))
    .map(({ m }) => m);
}

/**
 * 更換品項的交易步驟。lines 必須都是同一個舊品項（fromId）的明細。
 *
 * 有序號的以資產狀態為準（在庫才會走到這裡），舊品項的庫存沿用 adjustItemMasterStock 夾住 0；
 * 耗材沒有資產可以查，改用「可用庫存足夠才扣」把關 —— 已經領走的不能當成還在。
 */
export function buildItemChangeSteps({ lines = [], fromId, toId, draft = false }) {
  const steps = lines.map((line) => ({
    queryName: draft ? 'changeDraftInboundItemMaster' : 'changeInboundItemMaster',
    params: [line.id, toId, fromId],
    expectRows: 1,
    errorMessage: '這筆進貨明細已經被修改過，或單據狀態已改變，請重新開啟後再試',
  }));
  if (draft) return steps;

  const assetLines = lines.filter(isAssetLine);
  const otherLines = lines.filter((l) => !isAssetLine(l));
  const sum = (list) => list.reduce((n, l) => n + (Number(l.quantity) || 0), 0);

  for (const line of assetLines) {
    steps.push({
      queryName: 'changeInboundAssetMaster',
      params: [text(line.sn), toId, fromId],
      expectRows: 1,
      errorMessage: `資產 [${text(line.sn)}] 已經不在庫存中，或已被改成別的品項，請重新開啟後再試`,
    });
  }
  if (assetLines.length > 0) {
    steps.push({
      queryName: 'adjustItemMasterStock',
      params: [-sum(assetLines), fromId],
      expectRows: 1,
      errorMessage: '找不到原本的品項，庫存未調整',
    });
  }
  if (otherLines.length > 0) {
    steps.push({
      queryName: 'takeAvailableItemMasterStock',
      params: [sum(otherLines), fromId],
      expectRows: 1,
      errorMessage: '原本品項的可用庫存不足（可能已經領用或排入出貨），無法更換',
    });
  }
  steps.push({
    queryName: 'adjustItemMasterStock',
    params: [sum(lines), toId],
    expectRows: 1,
    errorMessage: '找不到要換成的品項，庫存未調整',
  });
  return steps;
}
