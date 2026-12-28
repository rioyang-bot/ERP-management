// 出機檢查表：哪些範本項目套用到哪些設備。
// 同步與「接回孤兒項目」共用同一套比對，兩邊的規則才不會各改各的。
// 使用前須有 $1：資產 id，傳 null 則為全部設備。
const CHECKLIST_TARGETS_SQL = `
    FROM checklist_groups g
    JOIN checklist_items i ON i.group_id = g.id
                          AND i.kind IN ('MAIN', 'DETAIL', 'PHOTO')
    JOIN item_master m ON m.category_id = (SELECT id FROM categories WHERE name = '設備' LIMIT 1)
                      AND (
                        COALESCE(NULLIF(TRIM(g.brand), ''), '') = ''
                        OR (
                          UPPER(TRIM(COALESCE(m.brand, ''))) = UPPER(TRIM(g.brand))
                          AND (
                            COALESCE(NULLIF(TRIM(g.model), ''), '') = ''
                            OR UPPER(TRIM(COALESCE(m.model, ''))) = UPPER(TRIM(g.model))
                          )
                        )
                      )
    JOIN assets a ON a.item_master_id = m.id
    WHERE ($1::integer IS NULL OR a.id = $1::integer)`;

// 設備上的這一列還沒有任何紀錄：沒勾選、沒填內容、沒有照片。
// 範本刪掉時只清這種；已經有紀錄的留著，交給使用者在設備上自己決定。
const CHECKLIST_ROW_UNUSED_SQL = `
      NOT COALESCE(a.is_checked, FALSE)
      AND NULLIF(TRIM(COALESCE(a.content, '')), '') IS NULL
      AND NOT EXISTS (SELECT 1 FROM asset_photos p WHERE p.checklist_item_id = a.id)`;

// 設備上目前掛載的耗材（item_lab_assignments 加總後仍大於 0 的），給出貨單／借用單帶入用。
// 使用時外層要有別名 a 的 assets。
const MOUNTED_CONSUMABLES_SQL = `(SELECT json_agg(json_build_object(
        'item_master_id', im.id, 'brand', im.brand, 'type', im.type, 'model', im.model,
        'specification', im.specification, 'unit', im.unit, 'quantity', m.qty
      ) ORDER BY im.brand, im.model)
     FROM (SELECT item_master_id, SUM(quantity)::int AS qty FROM item_lab_assignments
           WHERE asset_id = a.id GROUP BY item_master_id HAVING SUM(quantity) > 0) m
     JOIN item_master im ON im.id = m.item_master_id) as mounted_consumables`;

// ----------------------------------------------------------------------------
// 品項欄位更正（型號、規格）的查詢，與廠牌更正同一套做法（見 src/utils/itemFieldFix.js）
// ----------------------------------------------------------------------------
// 打錯時有兩種改法：
//   - 一次改全部：用到這個值的品項主檔全部改
//   - 只改一個品項：只改那一張品項主檔，帶上舊值當條件，有人剛改過就改不到
// 改完若會和既有的品項重複（同類別、類型、廠牌、型號；硬體／設備另比規格）就擋下來。
//
// 欄位名稱寫死在這裡，不從前端傳入。
// 保固到期由年數算出（見 database/migration_asset_stock_date_warranty_years.sql）：
//   原廠保固到期 = 進貨日期 + 原廠保固(年)；客戶保固到期 = 安裝日期 + 客戶保固(年)
// 有選年數、也有基準日期才算；否則保留 fallback（原本手動填的到期日）。
// 畫面上的即時預覽用 src/utils/warranty.js 的 addYears，兩邊規則相同。
const WARRANTY_FROM_YEARS = (baseDate, years, fallback) =>
  `CASE WHEN ${years} IS NOT NULL AND ${baseDate} IS NOT NULL THEN (${baseDate} + make_interval(years => ${years}::int))::date ELSE ${fallback} END`;
// 安裝日期換成 baseDate 時，客戶保固到期跟著重算（出貨、換貨等寫入安裝日期的地方共用）。
// 有 UPDATE ... FROM 另一張 assets 的查詢要傳 alias，不然欄位名稱會不明確
const CUST_WARRANTY_ON_INSTALL = (baseDate, alias = '') => {
  const col = (c) => (alias ? `${alias}.${c}` : c);
  return `customer_warranty_expire = ${WARRANTY_FROM_YEARS(baseDate, col('customer_warranty_years'), col('customer_warranty_expire'))}`;
};
const NORM_UPPER = (x) => `UPPER(TRIM(REGEXP_REPLACE(COALESCE(${x}, ''), '[[:space:]]+', ' ', 'g')))`;
const ITEM_FIX_FIELDS = {
  // 型號與新增品項時相同：去頭尾與重複空白、英文轉大寫
  Model: {
    col: 'model',
    set: (x) => NORM_UPPER(x),
    match: (col, x) => `UPPER(TRIM(${col})) = UPPER(TRIM(${x}))`,
  },
  // 規格是說明文字，不轉大寫；空白存成 NULL
  Spec: {
    col: 'specification',
    set: (x) => `NULLIF(TRIM(COALESCE(${x}, '')), '')`,
    match: (col, x) => `COALESCE(TRIM(${col}), '') = TRIM(COALESCE(${x}, ''))`,
  },
};
/** 品項的識別欄位比對；改的那一欄用新值比 */
const itemIdentityMatch = (field, newParam) => {
  const cmp = {
    type: (a) => `UPPER(TRIM(COALESCE(${a}.type, '')))`,
    brand: (a) => `UPPER(TRIM(COALESCE(${a}.brand, '')))`,
    model: (a) => `UPPER(TRIM(COALESCE(${a}.model, '')))`,
    specification: (a) => `COALESCE(TRIM(${a}.specification), '')`,
  };
  const newValue = {
    model: NORM_UPPER(newParam),
    specification: `TRIM(COALESCE(${newParam}, ''))`,
  };
  const rhs = (col) => (col === field ? newValue[col] : cmp[col]('o'));
  return [
    `${cmp.type('t')} = ${rhs('type')}`,
    `${cmp.brand('t')} = ${rhs('brand')}`,
    `${cmp.model('t')} = ${rhs('model')}`,
    `(c.name = '耗材' OR ${cmp.specification('t')} = ${rhs('specification')})`,
  ].join('\n      AND ');
};
const itemFieldFixQueries = () => Object.fromEntries(Object.entries(ITEM_FIX_FIELDS).flatMap(([S, f]) => [
  [`fetch${S}Usage`, `
    SELECT i.id, c.name AS category_name, i.type, i.brand, i.model, i.specification,
      (SELECT COUNT(*) FROM assets a WHERE a.item_master_id = i.id)::int AS asset_count,
      (SELECT string_agg(DISTINCT io.order_no, ', ' ORDER BY io.order_no)
         FROM inbound_items ii JOIN inbound_orders io ON io.id = ii.inbound_order_id
        WHERE ii.item_id = i.id) AS inbound_orders
    FROM item_master i
    LEFT JOIN categories c ON c.id = i.category_id
    WHERE ${f.match(`i.${f.col}`, '$1')}
    ORDER BY c.name, i.type, i.brand, i.model, i.id`],
  [`fetch${S}RenameConflicts`, `
    SELECT o.id, c.name AS category_name, o.type, o.brand, o.model, o.specification, t.id AS existing_id
    FROM item_master o
    JOIN categories c ON c.id = o.category_id
    JOIN item_master t ON t.id <> o.id AND t.category_id = o.category_id
      AND ${itemIdentityMatch(f.col, '$2')}
    WHERE ${f.match(`o.${f.col}`, '$1')}
    ORDER BY o.id`],
  [`renameItemMaster${S}`, `
    UPDATE item_master SET ${f.col} = ${f.set('$2')}
    WHERE ${f.match(f.col, '$1')}
    RETURNING id`],
  [`fetchItemMaster${S}Conflict`, `
    SELECT t.id AS existing_id, c.name AS category_name, o.type, o.brand, o.model, o.specification
    FROM item_master o
    JOIN categories c ON c.id = o.category_id
    JOIN item_master t ON t.id <> o.id AND t.category_id = o.category_id
      AND ${itemIdentityMatch(f.col, '$2')}
    WHERE o.id = $1::integer`],
  [`renameSingleItemMaster${S}`, `
    UPDATE item_master SET ${f.col} = ${f.set('$2')}
    WHERE id = $1::integer AND ${f.match(f.col, '$3')}
    RETURNING id`],
]));

// 進貨明細更換品項：待確認與已進貨只差在單據狀態。只能換成同類別的品項，
// 設備換成耗材的話資產與庫存的記法完全不同
const changeInboundItemMasterSql = (status) => `
    UPDATE inbound_items ii SET item_id = n.id
    FROM inbound_orders io, item_master n, item_master o
    WHERE ii.id = $1::integer AND ii.item_id = $3::integer
      AND io.id = ii.inbound_order_id AND io.status = '${status}'
      AND n.id = $2::integer AND o.id = $3::integer AND n.id <> o.id
      AND n.category_id IS NOT DISTINCT FROM o.category_id
    RETURNING ii.id, ii.item_id`;

export const queries = {
  ...itemFieldFixQueries(),
  // AssetList.jsx
  fetchAssetsList: `SELECT a.*, a.id as id, i.id as item_master_id, i.specification, i.type, i.brand, i.model, i.unit, c.name as category_name,
      -- 目前借出中的借用單號，供列表在狀態底下顯示（已歸還的單不列入）
      (SELECT string_agg(DISTINCT r.request_no, ', ' ORDER BY r.request_no)
       FROM outbound_items oi JOIN outbound_requests r ON oi.request_id = r.id
       WHERE r.request_type = 'LEND' AND r.status = 'SHIPPED'
         AND a.sn IS NOT NULL AND a.sn <> '' AND oi.sn = a.sn) as lent_request_no,
      COALESCE(a.custom_attributes->>'contact_person', p.contact_person) as partner_contact,
      COALESCE(a.custom_attributes->>'contact_phone', p.phone) as partner_phone,
      (SELECT json_agg(json_build_object('brand', comp.brand, 'model', comp.model, 'specification', comp.specification, 'sn', comp.sn, 'type', comp.type) ORDER BY NULLIF(comp.model, '') ASC NULLS LAST, NULLIF(comp.brand, '') ASC NULLS LAST, comp.sn) 
       FROM (
         SELECT COALESCE(hi.brand, '') as brand, COALESCE(hi.model, '') as model, COALESCE(hi.specification, '') as specification, ha.sn, COALESCE(hi.type, '') as type
         FROM assets ha 
         LEFT JOIN item_master hi ON ha.item_master_id = hi.id 
         WHERE ha.custom_attributes->>'server_sn' IS NOT NULL AND ha.custom_attributes->>'server_sn' != '' 
           AND a.sn IS NOT NULL AND a.sn != ''
           AND TRIM(LOWER(ha.custom_attributes->>'server_sn')) = TRIM(LOWER(a.sn))
         UNION
         SELECT '' as brand, '' as model, '' as specification, TRIM(elem) as sn, '' as type
         FROM regexp_split_to_table(COALESCE(a.custom_attributes->>'mounted_hw_sns', ''), '[,，\\s\\n]+') elem
         WHERE TRIM(elem) != ''
           AND NOT EXISTS (
             SELECT 1 FROM assets ex 
             WHERE ex.custom_attributes->>'server_sn' IS NOT NULL 
               AND a.sn IS NOT NULL AND a.sn != ''
               AND TRIM(LOWER(ex.custom_attributes->>'server_sn')) = TRIM(LOWER(a.sn))
               AND TRIM(LOWER(ex.sn)) = TRIM(LOWER(elem))
           )
       ) comp) as components,
      (SELECT json_agg(json_build_object('type', im.type, 'specification', im.specification, 'brand', im.brand, 'model', im.model, 'quantity', la.sum_qty))
       FROM (SELECT item_master_id, asset_id, SUM(quantity) as sum_qty FROM item_lab_assignments GROUP BY item_master_id, asset_id) la 
       JOIN item_master im ON la.item_master_id = im.id 
       WHERE la.asset_id = a.id AND la.sum_qty > 0) as lab_consumables
      FROM assets a 
      JOIN item_master i ON a.item_master_id = i.id 
      LEFT JOIN categories c ON i.category_id = c.id 
      LEFT JOIN partners p ON a.client = p.name AND (
        (a.custom_attributes->>'contact_person' IS NOT NULL AND p.contact_person = a.custom_attributes->>'contact_person') OR
        (a.custom_attributes->>'contact_person' IS NULL AND p.id = (
             SELECT MIN(id) FROM partners WHERE name = a.client
        ))
      )
      WHERE c.name = '設備' ORDER BY a.id DESC`,
  fetchAssetsListByBrand: `SELECT a.*, a.id as id, i.id as item_master_id, i.specification, i.type, i.brand, i.model, i.unit, c.name as category_name,
      -- 目前借出中的借用單號，供列表在狀態底下顯示（已歸還的單不列入）
      (SELECT string_agg(DISTINCT r.request_no, ', ' ORDER BY r.request_no)
       FROM outbound_items oi JOIN outbound_requests r ON oi.request_id = r.id
       WHERE r.request_type = 'LEND' AND r.status = 'SHIPPED'
         AND a.sn IS NOT NULL AND a.sn <> '' AND oi.sn = a.sn) as lent_request_no,
      COALESCE(a.custom_attributes->>'contact_person', p.contact_person) as partner_contact,
      COALESCE(a.custom_attributes->>'contact_phone', p.phone) as partner_phone,
      (SELECT json_agg(json_build_object('brand', comp.brand, 'model', comp.model, 'specification', comp.specification, 'sn', comp.sn, 'type', comp.type) ORDER BY NULLIF(comp.model, '') ASC NULLS LAST, NULLIF(comp.brand, '') ASC NULLS LAST, comp.sn) 
       FROM (
         SELECT COALESCE(hi.brand, '') as brand, COALESCE(hi.model, '') as model, COALESCE(hi.specification, '') as specification, ha.sn, COALESCE(hi.type, '') as type
         FROM assets ha 
         LEFT JOIN item_master hi ON ha.item_master_id = hi.id 
         WHERE ha.custom_attributes->>'server_sn' IS NOT NULL AND ha.custom_attributes->>'server_sn' != '' 
           AND a.sn IS NOT NULL AND a.sn != ''
           AND TRIM(LOWER(ha.custom_attributes->>'server_sn')) = TRIM(LOWER(a.sn))
         UNION
         SELECT '' as brand, '' as model, '' as specification, TRIM(elem) as sn, '' as type
         FROM regexp_split_to_table(COALESCE(a.custom_attributes->>'mounted_hw_sns', ''), '[,，\\s\\n]+') elem
         WHERE TRIM(elem) != ''
           AND NOT EXISTS (
             SELECT 1 FROM assets ex 
             WHERE ex.custom_attributes->>'server_sn' IS NOT NULL 
               AND a.sn IS NOT NULL AND a.sn != ''
               AND TRIM(LOWER(ex.custom_attributes->>'server_sn')) = TRIM(LOWER(a.sn))
               AND TRIM(LOWER(ex.sn)) = TRIM(LOWER(elem))
           )
       ) comp) as components,
      (SELECT json_agg(json_build_object('type', im.type, 'specification', im.specification, 'brand', im.brand, 'model', im.model, 'quantity', la.sum_qty))
       FROM (SELECT item_master_id, asset_id, SUM(quantity) as sum_qty FROM item_lab_assignments GROUP BY item_master_id, asset_id) la 
       JOIN item_master im ON la.item_master_id = im.id 
       WHERE la.asset_id = a.id AND la.sum_qty > 0) as lab_consumables
      FROM assets a 
      JOIN item_master i ON a.item_master_id = i.id 
      LEFT JOIN categories c ON i.category_id = c.id 
      LEFT JOIN partners p ON a.client = p.name AND (
        (a.custom_attributes->>'contact_person' IS NOT NULL AND p.contact_person = a.custom_attributes->>'contact_person') OR
        (a.custom_attributes->>'contact_person' IS NULL AND p.id = (
             SELECT MIN(id) FROM partners WHERE name = a.client
        ))
      )
      WHERE c.name = '設備' AND i.brand = $1 ORDER BY a.id DESC`,
  deleteAsset: `DELETE FROM assets WHERE id = $1`,
  // 回傳改之前的狀態：設備／硬體列表手動改狀態時，事件紀錄先前寫的是字面上的「舊狀態」
  updateAssetStatus: `
    UPDATE assets a SET status = $1
    FROM assets prev
    WHERE prev.id = a.id AND a.id = $2
    RETURNING a.id, a.sn, prev.status AS old_status`,
  updateAssetOwnership: `UPDATE assets SET ownership = $1 WHERE id = $2`,
  // 出機檢查表上直接改主機名稱與放置位置：與「編輯詳細資訊」寫同一個欄位。
  // 搭載硬體的位置跟著設備，比照編輯詳細資訊（bindHardwareToServerSn 的 COALESCE：
  // 位置清空時不動硬體）。$1 主機名稱、$2 放置位置、$3 資產 id。
  updateAssetHostLocation: `
    WITH dev AS (
      UPDATE assets SET hostname = NULLIF(TRIM($1), ''), location = NULLIF(TRIM($2), '')
      WHERE id = $3
      RETURNING id, sn, hostname, location
    ), hw AS (
      UPDATE assets h SET location = dev.location
      FROM dev
      WHERE dev.location IS NOT NULL
        AND NULLIF(TRIM(dev.sn), '') IS NOT NULL
        AND h.id <> dev.id
        AND TRIM(LOWER(h.custom_attributes->>'server_sn')) = TRIM(LOWER(dev.sn))
      RETURNING h.id
    )
    SELECT dev.id, dev.hostname, dev.location, (SELECT COUNT(*) FROM hw)::int AS mounted_hw_updated
    FROM dev`,
  updateMountedHardwareStatus: `UPDATE assets SET status = $1 WHERE custom_attributes->>'server_sn' = $2`,
  // 搭載硬體的狀態跟著設備走：設備出貨、借出、維修、回到在庫時，掛在上面的硬體一起變。
  // 先前只有設備列表手動改狀態會連動，確認出貨、借出歸還、維修、換貨、
  // 事後才掛上去的硬體都不會，硬體列表就出現「設備已出貨、硬體還在庫」，在庫數量也跟著灌水。
  // 只跟著在庫／已出貨／借出／維修中這四種；報廢、待報廢的硬體不動（可能拆下來另外處理）。
  // 序號比對忽略大小寫與前後空白，與其他搭載硬體的查詢一致。
  // 回傳改之前的狀態（prev 是同一筆的改前快照），硬體各自的事件紀錄要寫「從什麼變成什麼」。
  syncMountedHardwareToDevice: `
    UPDATE assets h SET status = d.status, updated_at = CURRENT_TIMESTAMP
    FROM assets d, assets prev
    WHERE prev.id = h.id
      AND d.sn IS NOT NULL AND TRIM(d.sn) <> '' AND TRIM(LOWER(d.sn)) = TRIM(LOWER($1))
      AND TRIM(LOWER(h.custom_attributes->>'server_sn')) = TRIM(LOWER(d.sn))
      AND d.status IN ('ACTIVE', 'SHIPPED', 'LENT', 'REPAIRING')
      AND COALESCE(h.status, '') NOT IN ('SCRAPPED', 'PENDING_SCRAP')
      AND h.status IS DISTINCT FROM d.status
    RETURNING h.id, h.sn, h.status, prev.status AS old_status`,
  // 同上，從硬體這一端：在硬體列表把這張硬體掛到某台設備上時，狀態跟著那台設備
  syncHardwareToItsDevice: `
    UPDATE assets h SET status = d.status, updated_at = CURRENT_TIMESTAMP
    FROM assets d, assets prev
    WHERE prev.id = h.id
      AND h.sn IS NOT NULL AND TRIM(LOWER(h.sn)) = TRIM(LOWER($1))
      AND d.sn IS NOT NULL AND TRIM(d.sn) <> ''
      AND TRIM(LOWER(d.sn)) = TRIM(LOWER(h.custom_attributes->>'server_sn'))
      AND d.status IN ('ACTIVE', 'SHIPPED', 'LENT', 'REPAIRING')
      AND COALESCE(h.status, '') NOT IN ('SCRAPPED', 'PENDING_SCRAP')
      AND h.status IS DISTINCT FROM d.status
    RETURNING h.id, h.sn, h.status, prev.status AS old_status, d.sn AS device_sn`,
  checkAssetSnExistsExcludeSelf: `SELECT id, sn FROM assets WHERE TRIM(sn) = TRIM($1) AND id != $2 LIMIT 1`,
  // 資產序號（公司財產編號）不可與其他設備／硬體重複；不分大小寫、忽略前後空白，帶出佔用的那一台方便查
  checkAssetNoExistsExcludeSelf: `
    SELECT a.id, a.sn, a.asset_no, i.brand, i.model
    FROM assets a
    LEFT JOIN item_master i ON a.item_master_id = i.id
    WHERE a.asset_no IS NOT NULL AND UPPER(TRIM(a.asset_no)) = UPPER(TRIM($1::text)) AND a.id <> $2::integer
    LIMIT 1`,
  checkAssetSnExists: `SELECT id, sn FROM assets WHERE TRIM(sn) = TRIM($1) LIMIT 1`,
  // 新序號還沒被任何資產用走時回一筆，被占用時回 0 筆。
  // 交易以 expectRows 擋在最前面，避免撞上唯一鍵才失敗。
  assertAssetSnFree: `
    SELECT 1 AS ok
    WHERE NOT EXISTS (SELECT 1 FROM assets WHERE UPPER(TRIM(sn)) = UPPER(TRIM($1)))`,
  // 以序號更名資產。新序號已被占用時不做事（回 0 筆），
  // 交易的 expectRows 會據此整批退回並說明原因 ——
  // 比讓唯一鍵拋例外更能講清楚是哪裡不對。
  renameAssetSn: `
    UPDATE assets SET sn = TRIM($1), updated_at = CURRENT_TIMESTAMP
    WHERE UPPER(TRIM(sn)) = UPPER(TRIM($2))
      AND NOT EXISTS (SELECT 1 FROM assets x WHERE UPPER(TRIM(x.sn)) = UPPER(TRIM($1)))
    RETURNING id, sn`,
  fetchAssetBySn: `
    SELECT a.*, im.brand, im.model, im.type, im.specification, c.name as category_name
    FROM assets a
    JOIN item_master im ON a.item_master_id = im.id
    LEFT JOIN categories c ON im.category_id = c.id
    WHERE TRIM(UPPER(a.sn)) = TRIM(UPPER($1))
    LIMIT 1
  `,
  insertRmaAssetRecord: `
    INSERT INTO assets (
      item_master_id, sn, client, end_user, hostname, location,
      installed_date, customer_warranty_expire, system_date, warranty_expire,
      os, nic, custom_attributes, ownership, status
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14, 'FOR_SALE'), COALESCE($15, 'ACTIVE')
    ) RETURNING id, sn, status
  `,
  updateAssetStatusAndAttributes: `UPDATE assets SET status = $1, custom_attributes = $2 WHERE id = $3`,
  updateMountedHardwareServerSn: `UPDATE assets SET custom_attributes = (CASE WHEN custom_attributes IS NOT NULL AND jsonb_typeof(custom_attributes) = 'object' THEN custom_attributes ELSE '{}'::jsonb END) || jsonb_build_object('server_sn', $1::text) WHERE custom_attributes->>'server_sn' IS NOT NULL AND TRIM(LOWER(custom_attributes->>'server_sn')) = TRIM(LOWER($2)) RETURNING id`,
  bindHardwareToServerSn: `UPDATE assets SET custom_attributes = (CASE WHEN custom_attributes IS NOT NULL AND jsonb_typeof(custom_attributes) = 'object' THEN custom_attributes ELSE '{}'::jsonb END) || jsonb_build_object('server_sn', $1::text), client = COALESCE($3, client), location = COALESCE($4, location), ownership = COALESCE($5, ownership) WHERE sn IS NOT NULL AND TRIM(LOWER(sn)) = TRIM(LOWER($2)) RETURNING id, sn`,
  unbindHardwareServerSn: `UPDATE assets SET custom_attributes = (CASE WHEN custom_attributes IS NOT NULL AND jsonb_typeof(custom_attributes) = 'object' THEN custom_attributes ELSE '{}'::jsonb END) - 'server_sn' WHERE sn IS NOT NULL AND TRIM(LOWER(sn)) = TRIM(LOWER($1)) RETURNING id, sn`,
  findDeviceByMountedHwSn: `
    SELECT a.id, a.sn, a.client, a.location, a.hostname, a.ownership, a.status,
           COALESCE(a.custom_attributes->>'project_name', '') as project_name,
           a.custom_attributes
    FROM assets a
    JOIN item_master i ON a.item_master_id = i.id
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '設備' 
      AND a.sn IS NOT NULL AND a.sn != ''
      AND (
        (a.custom_attributes->>'mounted_hw_sns' IS NOT NULL AND $1::text = ANY(regexp_split_to_array(a.custom_attributes->>'mounted_hw_sns', '[,，\\s\\n]+')))
        OR
        (a.custom_attributes->>'mounted_hw_sns' ILIKE '%' || $1::text || '%')
      )
    LIMIT 1
  `,
  appendMountedHwSnToDevice: `
    UPDATE assets 
    SET custom_attributes = (CASE WHEN custom_attributes IS NOT NULL AND jsonb_typeof(custom_attributes) = 'object' THEN custom_attributes ELSE '{}'::jsonb END) || 
        jsonb_build_object('mounted_hw_sns', 
          CASE 
            WHEN custom_attributes->>'mounted_hw_sns' IS NULL OR TRIM(custom_attributes->>'mounted_hw_sns') = '' THEN $2::text
            WHEN $2::text = ANY(regexp_split_to_array(custom_attributes->>'mounted_hw_sns', '[,，\\s\\n]+')) THEN custom_attributes->>'mounted_hw_sns'
            ELSE (custom_attributes->>'mounted_hw_sns') || ', ' || $2::text
          END
        )
    WHERE sn IS NOT NULL AND TRIM(LOWER(sn)) = TRIM(LOWER($1)) 
    RETURNING id, sn
  `,
  removeMountedHwSnFromDevice: `
    UPDATE assets
    SET custom_attributes = (CASE WHEN custom_attributes IS NOT NULL AND jsonb_typeof(custom_attributes) = 'object' THEN custom_attributes ELSE '{}'::jsonb END) ||
        jsonb_build_object('mounted_hw_sns', 
          COALESCE((
            SELECT string_agg(TRIM(elem), ', ')
            FROM regexp_split_to_table(COALESCE(custom_attributes->>'mounted_hw_sns', ''), '[,，\\s\\n]+') elem
            WHERE TRIM(elem) != '' AND LOWER(TRIM(elem)) != LOWER(TRIM($2::text))
          ), '')
        )
    WHERE sn IS NOT NULL AND TRIM(LOWER(sn)) = TRIM(LOWER($1))
    RETURNING id, sn
  `,
  fetchAvailableHardwares: `
    SELECT a.id, a.sn, a.status, a.custom_attributes->>'server_sn' as server_sn,
           i.brand, i.model, i.type, i.specification
    FROM assets a
    JOIN item_master i ON a.item_master_id = i.id
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '硬體' AND a.sn IS NOT NULL AND TRIM(a.sn) != ''
    ORDER BY a.sn ASC
  `,
  checkHardwareSnExists: `
    SELECT a.id, a.sn
    FROM assets a
    JOIN item_master i ON a.item_master_id = i.id
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '硬體' AND a.sn IS NOT NULL AND TRIM(LOWER(a.sn)) = TRIM(LOWER($1))
    LIMIT 1
  `,
  updateRepairItemsSn: `UPDATE repair_items SET sn = TRIM($1) WHERE sn IS NOT NULL AND UPPER(TRIM(sn)) = UPPER(TRIM($2)) RETURNING id`,
  updateOutboundItemsSn: `UPDATE outbound_items SET sn = TRIM($1) WHERE sn IS NOT NULL AND UPPER(TRIM(sn)) = UPPER(TRIM($2)) RETURNING id`,
  // 進貨明細也記著序號，改序號時一起帶過去，否則進貨單上留著一個已經
  // 不存在的序號，日後對帳會對不起來。
  updateInboundItemsSn: `UPDATE inbound_items SET sn = TRIM($1) WHERE sn IS NOT NULL AND UPPER(TRIM(sn)) = UPPER(TRIM($2)) RETURNING id`,
  // 設備端的 mounted_hw_sns 是「以逗號分隔的硬體序號字串」。
  // 硬體改序號時這份清單不會自己更新，設備的編輯視窗就會看到一個
  // 已經不存在的序號，存檔時還會把正確的那筆解綁掉。
  // 逐筆比對後替換，不用字串取代 —— 序號互為子字串時會誤傷。
  renameMountedHwSnOnDevices: `
    UPDATE assets d
    SET custom_attributes = COALESCE(d.custom_attributes, '{}'::jsonb) || jsonb_build_object(
          'mounted_hw_sns',
          (SELECT string_agg(CASE WHEN UPPER(TRIM(p)) = UPPER(TRIM($2)) THEN TRIM($1) ELSE TRIM(p) END, ', ')
           FROM unnest(string_to_array(d.custom_attributes->>'mounted_hw_sns', ',')) AS p
           WHERE TRIM(p) <> '')
        ),
        updated_at = CURRENT_TIMESTAMP
    WHERE d.custom_attributes->>'mounted_hw_sns' IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM unnest(string_to_array(d.custom_attributes->>'mounted_hw_sns', ',')) AS p
        WHERE UPPER(TRIM(p)) = UPPER(TRIM($2))
      )
    RETURNING d.id, d.sn`,
  // 品項主檔的識別欄位（廠牌／類型／型號／規格）一次更新。
  // 廠牌與類型改為可編輯後，只改型號與規格的 updateItemMasterSpecs 已不夠用。
  // 正規化方式與新增時一致：去除頭尾與重複空白、英文轉大寫，
  // 避免同一個廠牌因大小寫或空白不同而變成兩張卡片。
  updateItemMasterIdentity: `UPDATE item_master SET
      specification = $1,
      type = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g'))),
      brand = UPPER(TRIM(REGEXP_REPLACE(COALESCE($3, ''), '[[:space:]]+', ' ', 'g'))),
      model = UPPER(TRIM(REGEXP_REPLACE(COALESCE($4, ''), '[[:space:]]+', ' ', 'g')))
    WHERE id = $5 RETURNING id`,
  updateItemMasterSpecs: `UPDATE item_master SET specification = $1, model = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g'))) WHERE id = $3`,

  // --- 廠牌更名 --------------------------------------------------------------
  // 廠牌打錯（例如「元景資訊」打成「光景資訊」）時，用到它的品項主檔可能有好幾張、
  // 跨硬體與耗材。逐筆到各列表改不切實際，硬體編輯還會把共用主檔的資產拆成新卡片。
  // 這裡一次把所有用到舊名稱的主檔與廠牌清單改掉（見 utils/brandRename.js）。
  // 比對舊名稱忽略大小寫與前後空白；新名稱的正規化方式與新增品項時一致。

  // 用到這個廠牌的品項主檔，以及各自有幾筆資產、出現在哪些進貨單
  fetchBrandUsage: `
    SELECT i.id, c.name AS category_name, i.type, i.brand, i.model, i.specification,
      (SELECT COUNT(*) FROM assets a WHERE a.item_master_id = i.id)::int AS asset_count,
      (SELECT string_agg(DISTINCT io.order_no, ', ' ORDER BY io.order_no)
         FROM inbound_items ii JOIN inbound_orders io ON io.id = ii.inbound_order_id
        WHERE ii.item_id = i.id) AS inbound_orders
    FROM item_master i
    LEFT JOIN categories c ON c.id = i.category_id
    WHERE UPPER(TRIM(i.brand)) = UPPER(TRIM($1))
    ORDER BY c.name, i.type, i.model, i.id`,

  // 改名後會不會和既有的主檔撞在一起：同類別、類型、型號（硬體／設備另比規格）
  // 已經有一張是新廠牌的。撞到的要先處理，這裡不做合併。
  fetchBrandRenameConflicts: `
    SELECT o.id, c.name AS category_name, o.type, o.model, o.specification, t.id AS existing_id
    FROM item_master o
    JOIN categories c ON c.id = o.category_id
    JOIN item_master t ON t.id <> o.id AND t.category_id = o.category_id
      AND UPPER(TRIM(t.brand)) = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g')))
      AND UPPER(TRIM(COALESCE(t.type, ''))) = UPPER(TRIM(COALESCE(o.type, '')))
      AND UPPER(TRIM(COALESCE(t.model, ''))) = UPPER(TRIM(COALESCE(o.model, '')))
      AND (c.name = '耗材' OR COALESCE(TRIM(t.specification), '') = COALESCE(TRIM(o.specification), ''))
    WHERE UPPER(TRIM(o.brand)) = UPPER(TRIM($1))
    ORDER BY o.id`,

  // --- 只改單一品項的廠牌 ---------------------------------------------------
  // 一張進貨單不一定全是同一個廠牌：只有某個品項打錯時，只改那一張品項主檔，
  // 同廠牌的其他品項不動。
  fetchItemMasterUsage: `
    SELECT i.id, c.name AS category_name, i.type, i.brand, i.model, i.specification,
      (SELECT COUNT(*) FROM assets a WHERE a.item_master_id = i.id)::int AS asset_count,
      (SELECT string_agg(DISTINCT io.order_no, ', ' ORDER BY io.order_no)
         FROM inbound_items ii JOIN inbound_orders io ON io.id = ii.inbound_order_id
        WHERE ii.item_id = i.id) AS inbound_orders
    FROM item_master i
    LEFT JOIN categories c ON c.id = i.category_id
    WHERE i.id = $1::integer`,
  fetchItemMasterBrandConflict: `
    SELECT t.id AS existing_id, c.name AS category_name, o.type, o.model, o.specification
    FROM item_master o
    JOIN categories c ON c.id = o.category_id
    JOIN item_master t ON t.id <> o.id AND t.category_id = o.category_id
      AND UPPER(TRIM(t.brand)) = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g')))
      AND UPPER(TRIM(COALESCE(t.type, ''))) = UPPER(TRIM(COALESCE(o.type, '')))
      AND UPPER(TRIM(COALESCE(t.model, ''))) = UPPER(TRIM(COALESCE(o.model, '')))
      AND (c.name = '耗材' OR COALESCE(TRIM(t.specification), '') = COALESCE(TRIM(o.specification), ''))
    WHERE o.id = $1::integer`,
  renameSingleItemMasterBrand: `
    UPDATE item_master SET brand = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g')))
    WHERE id = $1::integer AND UPPER(TRIM(brand)) = UPPER(TRIM($3))
    RETURNING id`,
  // 新廠牌加進該類別的廠牌清單（已經有就不動）；舊的可能還有別的品項在用，保留
  ensureItemBrandForMaster: `
    INSERT INTO item_brands (category_id, name)
    SELECT category_id, UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g')))
    FROM item_master WHERE id = $1::integer AND category_id IS NOT NULL
    ON CONFLICT (category_id, name) DO NOTHING`,

  renameItemMasterBrand: `
    UPDATE item_master SET brand = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g')))
    WHERE UPPER(TRIM(brand)) = UPPER(TRIM($1))
    RETURNING id`,

  // 廠牌清單（item_brands）同一類別名稱唯一。新名稱在該類別已經存在時，
  // 把舊廠牌底下的型號、類型併過去再刪掉舊的；不存在就直接改名。
  // 下面四步依序執行，都在同一個交易裡。
  mergeBrandModelsDropDuplicates: `
    DELETE FROM item_models m
    USING item_brands o, item_brands t
    WHERE m.brand_id = o.id AND UPPER(TRIM(o.name)) = UPPER(TRIM($1))
      AND t.category_id = o.category_id AND t.id <> o.id
      AND t.name = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g')))
      AND EXISTS (SELECT 1 FROM item_models m2 WHERE m2.brand_id = t.id AND m2.name = m.name)`,
  mergeBrandModelsAndTypes: `
    WITH pairs AS (
      SELECT o.id AS old_id, t.id AS new_id
      FROM item_brands o JOIN item_brands t ON t.category_id = o.category_id AND t.id <> o.id
      WHERE UPPER(TRIM(o.name)) = UPPER(TRIM($1))
        AND t.name = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g')))
    ), moved_models AS (
      UPDATE item_models m SET brand_id = p.new_id FROM pairs p WHERE m.brand_id = p.old_id RETURNING m.id
    )
    UPDATE item_types ty SET brand_id = p.new_id FROM pairs p WHERE ty.brand_id = p.old_id`,
  deleteMergedBrands: `
    DELETE FROM item_brands o
    WHERE UPPER(TRIM(o.name)) = UPPER(TRIM($1))
      AND EXISTS (SELECT 1 FROM item_brands t WHERE t.category_id = o.category_id AND t.id <> o.id
        AND t.name = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g'))))`,
  renameItemBrands: `
    UPDATE item_brands SET name = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g')))
    WHERE UPPER(TRIM(name)) = UPPER(TRIM($1))`,
  countAssetsByMasterId: `SELECT COUNT(*) as count FROM assets WHERE item_master_id = $1`,
  updateAssetMasterId: `UPDATE assets SET item_master_id = $1 WHERE id = $2`,
  // asset_no 只有公司資產才有意義；改為一般銷售時一併清掉，
  // 否則畫面上看不到、資料卻還留著一組已經不適用的財產編號。
  updateAssetDetails: `UPDATE assets SET sn = $1, client = $2, hostname = $3, location = $4, installed_date = $5, customer_warranty_expire = $6, system_date = $7, warranty_expire = $8, os = $9, nic = $10, custom_attributes = $11, ownership = COALESCE($12, 'FOR_SALE'), remarks = $14, asset_no = CASE WHEN COALESCE($12, 'FOR_SALE') = 'COMPANY' THEN NULLIF(TRIM($15), '') ELSE NULL END WHERE id = $13`,
  
  fetchCompanyAssets: `
    SELECT 
      a.id, 
      a.sn, 
      a.asset_no,
      a.status, 
      a.location,
      i.brand,
      i.model,
      c.name as category_name,
      -- 保管人＝資產的 End-user；欄位與 custom_attributes 兩處都可能有，先讀欄位
      COALESCE(NULLIF(TRIM(a.end_user), ''), NULLIF(TRIM(a.custom_attributes->>'end_user'), '')) AS end_user,
      a.remarks
    FROM assets a
    JOIN item_master i ON a.item_master_id = i.id
    LEFT JOIN categories c ON i.category_id = c.id
    WHERE a.ownership = 'COMPANY'
      AND a.status IN ('ACTIVE', 'LENT')
      AND c.name IN ('設備', '硬體')
    ORDER BY a.status, i.brand, i.model
  `,
  // 盤點表直接改公司資產的盤點欄位（資產序號、存放地點、保管人、備註），其餘欄位不動。
  // End-user 有欄位與 custom_attributes 兩處（列表先讀欄位），兩處一起寫才不會顯示舊值。
  // 只限公司資產，避免拿別的資產 id 改到一般銷售的設備。
  updateCompanyAssetStocktakingInfo: `
    UPDATE assets SET
      asset_no = NULLIF(TRIM($1::text), ''),
      location = NULLIF(TRIM($2::text), ''),
      end_user = NULLIF(TRIM($3::text), ''),
      custom_attributes = (CASE WHEN custom_attributes IS NOT NULL AND jsonb_typeof(custom_attributes) = 'object' THEN custom_attributes ELSE '{}'::jsonb END)
        || jsonb_build_object('end_user', COALESCE(TRIM($3::text), '')),
      remarks = NULLIF(TRIM($4::text), ''),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = $5::integer AND ownership = 'COMPANY'
    RETURNING id`,
  // View Data Queryies
  fetchMenuAssetBrands: `SELECT DISTINCT i.brand FROM assets a JOIN item_master i ON a.item_master_id = i.id LEFT JOIN categories c ON i.category_id = c.id WHERE c.name = '設備' ORDER BY i.brand ASC`,
  fetchMenuConsumableTypes: `SELECT DISTINCT i.type FROM item_master i LEFT JOIN categories c ON i.category_id = c.id WHERE c.name = '耗材' ORDER BY i.type ASC`,
  fetchMenuNicTypes: `SELECT DISTINCT i.type FROM item_master i LEFT JOIN categories c ON i.category_id = c.id WHERE c.name = '硬體' ORDER BY i.type ASC`,
  
  // Detailed Menu Structure for Filtering Retired Items
  fetchFullDeviceStructure: `SELECT DISTINCT i.brand, i.type, i.model FROM assets a JOIN item_master i ON a.item_master_id = i.id LEFT JOIN categories c ON i.category_id = c.id WHERE c.name = '設備'`,
  fetchFullConsumableStructure: `SELECT DISTINCT i.brand, i.type, i.model FROM item_master i LEFT JOIN categories c ON i.category_id = c.id WHERE c.name = '耗材'`,
  fetchFullNicStructure: `SELECT DISTINCT i.brand, i.type, i.model FROM item_master i LEFT JOIN categories c ON i.category_id = c.id WHERE c.name = '硬體'`,
  
  // Dashboard / Misc
  getSystemSetting: `SELECT value FROM system_settings WHERE key = $1`,
  upsertSystemSetting: `INSERT INTO system_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  
  // ==========================================================================
  // 出機檢查表 (Pre-delivery Checklist)
  // --------------------------------------------------------------------------
  // 範本（主項目 + 項目）與設備實際套用的內容是分開的兩塊：
  // 設備套用時把名稱「快照」下來，範本日後被刪掉也不會讓已套用的檢查表消失。
  // ==========================================================================

  // --- 範本：主項目 ---
  fetchChecklistGroups: `
    SELECT g.*,
           (SELECT COUNT(*) FROM checklist_items i WHERE i.group_id = g.id AND i.kind = 'MAIN') AS main_count,
           (SELECT COUNT(*) FROM checklist_items i WHERE i.group_id = g.id AND i.kind = 'DETAIL') AS detail_count,
           (SELECT COUNT(*) FROM checklist_items i WHERE i.group_id = g.id AND i.kind = 'PHOTO') AS photo_count
    FROM checklist_groups g
    ORDER BY COALESCE(NULLIF(TRIM(g.brand), ''), 'zzz') ASC,
             -- 同廠牌裡，整個廠牌適用的排在各型號前面
             COALESCE(NULLIF(TRIM(g.model), ''), '') ASC,
             g.sort_order ASC, g.id ASC
  `,
  // 型號必須搭配廠牌：不同廠牌可能有同名的型號，沒有廠牌的型號對不準。
  // 因此沒有廠牌時型號一律存成 NULL。
  insertChecklistGroup: `
    INSERT INTO checklist_groups (name, brand, sort_order, model)
    VALUES (
      TRIM($1),
      NULLIF(TRIM(COALESCE($2, '')), ''),
      COALESCE($3, 0),
      CASE WHEN NULLIF(TRIM(COALESCE($2, '')), '') IS NULL THEN NULL
           ELSE NULLIF(TRIM(COALESCE($4, '')), '') END
    )
    RETURNING id, name, brand, model`,
  // $5：是否需要 MAC 表（見 migration_asset_mac_info.sql）；沒傳（NULL）就維持原本的設定
  updateChecklistGroup: `
    UPDATE checklist_groups
    SET name = TRIM($1),
        brand = NULLIF(TRIM(COALESCE($2, '')), ''),
        model = CASE WHEN NULLIF(TRIM(COALESCE($2, '')), '') IS NULL THEN NULL
                     ELSE NULLIF(TRIM(COALESCE($4, '')), '') END,
        mac_table = COALESCE($5::boolean, mac_table),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $3
    RETURNING id`,
  // 複製主項目：把來源主項目底下的所有項目（主要檢查功能、細項、拍照項目，
  // 含拍攝說明與順序）照搬到新的主項目。在資料庫裡直接搬，內容一字不差，
  // 不經過前端也不會被參數過濾改到。新主項目由同一個交易的前一步建立。
  // 拍照項目的預設照片一併帶過去（同一個檔案，不另外複製）。
  copyChecklistItems: `
    INSERT INTO checklist_items (group_id, kind, name, sort_order, description, auto_apply,
      default_photo_file, default_photo_name, default_photo_mime, default_photo_size, default_photo_by, default_photo_at)
    SELECT $1::integer, kind, name, sort_order, description, auto_apply,
      default_photo_file, default_photo_name, default_photo_mime, default_photo_size, default_photo_by, default_photo_at
    FROM checklist_items
    WHERE group_id = $2::integer
    ORDER BY kind, sort_order, id
    RETURNING id`,
  // 主項目刪除會連帶刪掉底下的項目（外鍵 CASCADE），
  // 但設備已經套用出去的內容是快照，不受影響。
  deleteChecklistGroup: `DELETE FROM checklist_groups WHERE id = $1 RETURNING id`,

  // --- 設備的 MAC Address Information（見 migration_asset_mac_info.sql、utils/macAddress.js）---
  fetchAssetMacInfo: `SELECT asset_id, base_mac, mgt_lan_mac, mgt_ipmi_mac, updated_by, updated_at FROM asset_mac_info WHERE asset_id = $1::integer`,
  // 回傳原本的三個值，事件紀錄寫「變更前 → 變更後」
  upsertAssetMacInfo: `
    WITH old AS (SELECT base_mac, mgt_lan_mac, mgt_ipmi_mac FROM asset_mac_info WHERE asset_id = $1::integer)
    INSERT INTO asset_mac_info (asset_id, base_mac, mgt_lan_mac, mgt_ipmi_mac, updated_by, updated_at)
    VALUES ($1::integer, NULLIF(TRIM(COALESCE($2, '')), ''), NULLIF(TRIM(COALESCE($3, '')), ''),
            NULLIF(TRIM(COALESCE($4, '')), ''), $5, CURRENT_TIMESTAMP)
    ON CONFLICT (asset_id) DO UPDATE SET
      base_mac = EXCLUDED.base_mac, mgt_lan_mac = EXCLUDED.mgt_lan_mac, mgt_ipmi_mac = EXCLUDED.mgt_ipmi_mac,
      updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP
    RETURNING asset_mac_info.asset_id, asset_mac_info.base_mac, asset_mac_info.mgt_lan_mac, asset_mac_info.mgt_ipmi_mac,
      (SELECT base_mac FROM old) AS prev_base_mac,
      (SELECT mgt_lan_mac FROM old) AS prev_mgt_lan_mac,
      (SELECT mgt_ipmi_mac FROM old) AS prev_mgt_ipmi_mac`,

  // --- 範本：項目（MAIN 主要檢查功能 / DETAIL 細項）---
  fetchChecklistItems: `
    SELECT i.*, g.name AS group_name, g.brand AS group_brand
    FROM checklist_items i
    JOIN checklist_groups g ON i.group_id = g.id
    ORDER BY i.group_id ASC, i.kind DESC, i.sort_order ASC, i.id ASC
  `,
  // description：拍照項目的拍攝指示，其他種類不填
  insertChecklistItem: `
    INSERT INTO checklist_items (group_id, kind, name, sort_order, description)
    VALUES ($1, $2, TRIM($3), COALESCE($4, 0), NULLIF(TRIM(COALESCE($5, '')), ''))
    RETURNING id, name, kind, description`,
  updateChecklistItemName: `UPDATE checklist_items SET name = TRIM($1) WHERE id = $2 RETURNING id`,
  // 拍照項目的預設照片：設備上這一項還沒上傳照片時使用（見 migration_checklist_default_photo.sql）。
  // 只有拍照項目能設。回傳原本的檔名，事件紀錄才寫得出換掉了哪一張；
  // prev_photo_file 是原本的存檔名，換掉後交給伺服器清掉（見 utils/uploadRelease.js）
  setChecklistItemDefaultPhoto: `
    WITH old AS (SELECT id, default_photo_name, default_photo_file FROM checklist_items WHERE id = $6::integer)
    UPDATE checklist_items i SET
      default_photo_file = $1, default_photo_name = $2, default_photo_mime = $3,
      default_photo_size = $4::bigint, default_photo_by = $5, default_photo_at = CURRENT_TIMESTAMP
    FROM old
    WHERE i.id = old.id AND i.kind = 'PHOTO'
    RETURNING i.id, i.name, i.group_id, i.default_photo_file, i.default_photo_name,
              old.default_photo_name AS prev_photo_name, old.default_photo_file AS prev_photo_file`,
  clearChecklistItemDefaultPhoto: `
    WITH old AS (SELECT id, default_photo_name, default_photo_file FROM checklist_items WHERE id = $1::integer)
    UPDATE checklist_items i SET
      default_photo_file = NULL, default_photo_name = NULL, default_photo_mime = NULL,
      default_photo_size = NULL, default_photo_by = NULL, default_photo_at = NULL
    FROM old
    WHERE i.id = old.id AND i.kind = 'PHOTO'
    RETURNING i.id, i.name, i.group_id, old.default_photo_name AS prev_photo_name, old.default_photo_file AS prev_photo_file`,
  updateChecklistItemDescription: `
    UPDATE checklist_items SET description = NULLIF(TRIM(COALESCE($1, '')), '')
    WHERE id = $2 RETURNING id, description`,
  // 範本改說明時，設備上仍連著範本的那些列跟著改（與改名的處理一致）
  syncAssetChecklistDescriptionBySource: `
    UPDATE asset_checklist_items
    SET description = NULLIF(TRIM(COALESCE($1, '')), ''), updated_at = CURRENT_TIMESTAMP
    WHERE source_item_id = $2
    RETURNING id`,

  // --- 拍照項目範例 ---
  // 使用者自己維護的常用拍照項目（項目 + 說明），新增拍照項目時可直接選取。
  // 從範例加進去之後就是獨立的一筆，之後改範例不會回頭改已經加進去的項目。
  fetchChecklistPhotoExamples: `
    SELECT id, name, description, sort_order
    FROM checklist_photo_examples
    ORDER BY sort_order ASC, id ASC`,
  insertChecklistPhotoExample: `
    INSERT INTO checklist_photo_examples (name, description, sort_order)
    VALUES (TRIM($1), NULLIF(TRIM(COALESCE($2, '')), ''), COALESCE($3, 0))
    RETURNING id, name, description`,
  updateChecklistPhotoExample: `
    UPDATE checklist_photo_examples
    SET name = TRIM($1), description = NULLIF(TRIM(COALESCE($2, '')), ''), updated_at = CURRENT_TIMESTAMP
    WHERE id = $3
    RETURNING id`,
  deleteChecklistPhotoExample: `DELETE FROM checklist_photo_examples WHERE id = $1 RETURNING id, name`,
  deleteChecklistItem: `DELETE FROM checklist_items WHERE id = $1 RETURNING id`,
  // 刪範本項目之前，先把設備上還沒有任何紀錄的同一項清掉；
  // 已經勾選、填了內容或拍了照的留著（範本刪掉後變成可自行移除的舊項目）。
  // 必須在刪範本之前執行：範本一刪，source_item_id 就被設成 NULL，對不回來了。
  deleteUnusedAssetChecklistItemsBySource: `
    DELETE FROM asset_checklist_items a
    WHERE a.source_item_id = $1 AND ${CHECKLIST_ROW_UNUSED_SQL}
    RETURNING a.id, a.asset_id`,
  deleteUnusedAssetChecklistItemsByGroup: `
    DELETE FROM asset_checklist_items a
    WHERE a.source_item_id IN (SELECT id FROM checklist_items WHERE group_id = $1)
      AND ${CHECKLIST_ROW_UNUSED_SQL}
    RETURNING a.id, a.asset_id`,
  // 拖曳排序：一次把整組的順序寫回去。
  // id 以逗號分隔的字串傳入而不是陣列 —— 具名查詢的參數前處理會把陣列
  // 轉成 JSON 字串，::integer[] 收到 ["1","2"] 會轉型失敗。
  // 順序就是字串裡的先後（WITH ORDINALITY）。
  reorderChecklistItems: `
    UPDATE checklist_items ci
    SET sort_order = o.idx
    FROM (
      SELECT t.val::integer AS id, t.ord::integer AS idx
      FROM unnest(string_to_array($1, ',')) WITH ORDINALITY AS t(val, ord)
    ) o
    WHERE ci.id = o.id
    RETURNING ci.id`,
  // 範本重新排序後，讓設備上仍連著範本的項目跟著換順序，
  // 否則畫面與列印出來的先後會與範本對不起來。
  // 範本已刪除的孤兒項目（source_item_id 為空）維持原順序。
  syncAssetChecklistOrderBySource: `
    UPDATE asset_checklist_items a
    SET sort_order = i.sort_order, updated_at = CURRENT_TIMESTAMP
    FROM checklist_items i
    WHERE a.source_item_id = i.id AND a.sort_order IS DISTINCT FROM i.sort_order
    RETURNING a.id`,

  // --- 設備實際套用的檢查表 ---
  // photo_count：拍照項目已經上傳了幾張，有照片就算完成
  // default_photo_*：範本上的預設照片；這一項沒有照片時使用，也算完成
  fetchAssetChecklist: `
    SELECT c.*,
           (SELECT COUNT(*)::int FROM asset_photos p WHERE p.checklist_item_id = c.id) AS photo_count,
           t.default_photo_file, t.default_photo_name, t.default_photo_size, t.default_photo_by
    FROM asset_checklist_items c
    LEFT JOIN checklist_items t ON t.id = c.source_item_id AND c.kind = 'PHOTO'
    WHERE c.asset_id = $1
    ORDER BY c.sort_order ASC, c.id ASC
  `,
  // 各設備的完成度，供設備列表顯示進度。
  // 單獨一支查詢而不是併進 fetchAssetsList：尚未套用資料庫變更時
  // 也只有這支會失敗，不會整個設備列表讀不出來。
  //
  //   total / done              檢查：主要檢查功能（勾選才算）+ 細項（有填內容才算）
  //   photo_total / photo_done  拍照項目：有照片才算；範本設了預設照片的也算
  //   photo_count               這台設備上傳的照片總數（含不屬於任何拍照項目的其他照片）
  // 沒有任何檢查項目、但有上傳照片的設備也要列出來，因此照片另外彙總再合併。
  fetchAssetChecklistSummary: `
    WITH items AS (
      SELECT c.asset_id,
             COUNT(*) FILTER (WHERE c.kind IN ('MAIN', 'DETAIL'))::int AS total,
             COUNT(*) FILTER (
               WHERE (c.kind = 'MAIN' AND COALESCE(c.is_checked, FALSE))
                  OR (c.kind = 'DETAIL' AND NULLIF(TRIM(COALESCE(c.content, '')), '') IS NOT NULL)
             )::int AS done,
             COUNT(*) FILTER (WHERE c.kind = 'PHOTO')::int AS photo_total,
             COUNT(*) FILTER (
               WHERE c.kind = 'PHOTO'
                 AND (EXISTS (SELECT 1 FROM asset_photos p WHERE p.checklist_item_id = c.id)
                      OR EXISTS (SELECT 1 FROM checklist_items t
                                 WHERE t.id = c.source_item_id AND t.default_photo_file IS NOT NULL))
             )::int AS photo_done
      FROM asset_checklist_items c
      GROUP BY c.asset_id
    ),
    photos AS (
      SELECT asset_id, COUNT(*)::int AS photo_count FROM asset_photos GROUP BY asset_id
    ),
    -- 需要 MAC 表的設備（符合的主項目勾了「需要 MAC 表」，比對規則同 CHECKLIST_TARGETS_SQL）
    -- 與 P1 有沒有填；設備列表在 P1 沒填時顯示警示
    mac AS (
      SELECT DISTINCT a.id AS asset_id,
             EXISTS (SELECT 1 FROM asset_mac_info mi
                     WHERE mi.asset_id = a.id AND NULLIF(TRIM(COALESCE(mi.base_mac, '')), '') IS NOT NULL) AS mac_filled
      FROM checklist_groups g
      JOIN item_master m ON m.category_id = (SELECT id FROM categories WHERE name = '設備' LIMIT 1)
                        AND (
                          COALESCE(NULLIF(TRIM(g.brand), ''), '') = ''
                          OR (
                            UPPER(TRIM(COALESCE(m.brand, ''))) = UPPER(TRIM(g.brand))
                            AND (
                              COALESCE(NULLIF(TRIM(g.model), ''), '') = ''
                              OR UPPER(TRIM(COALESCE(m.model, ''))) = UPPER(TRIM(g.model))
                            )
                          )
                        )
      JOIN assets a ON a.item_master_id = m.id
      WHERE g.mac_table
    ),
    ids AS (
      SELECT asset_id FROM items UNION SELECT asset_id FROM photos UNION SELECT asset_id FROM mac
    )
    SELECT ids.asset_id,
           COALESCE(i.total, 0) AS total,
           COALESCE(i.done, 0) AS done,
           COALESCE(i.photo_total, 0) AS photo_total,
           COALESCE(i.photo_done, 0) AS photo_done,
           COALESCE(p.photo_count, 0) AS photo_count,
           (mc.asset_id IS NOT NULL) AS mac_required,
           COALESCE(mc.mac_filled, FALSE) AS mac_filled
    FROM ids
    LEFT JOIN items i ON i.asset_id = ids.asset_id
    LEFT JOIN photos p ON p.asset_id = ids.asset_id
    LEFT JOIN mac mc ON mc.asset_id = ids.asset_id
  `,
  // 重複套用同一個項目時不重寫，避免把已經勾好的狀態洗掉
  insertAssetChecklistItem: `
    INSERT INTO asset_checklist_items (asset_id, group_name, kind, item_name, source_item_id, sort_order)
    SELECT $1::integer, TRIM($2), $3::varchar, TRIM($4), $5::integer, COALESCE($6, 0)
    WHERE NOT EXISTS (
      SELECT 1 FROM asset_checklist_items x
      WHERE x.asset_id = $1::integer
        AND UPPER(TRIM(x.group_name)) = UPPER(TRIM($2))
        AND x.kind = $3::varchar
        AND UPPER(TRIM(x.item_name)) = UPPER(TRIM($4))
    )
    RETURNING id`,
  // 細項記錄的是實際內容而不是做完沒有（例如 OS → RH9.6），因此是填值不是勾選
  setAssetChecklistItemContent: `
    UPDATE asset_checklist_items
    SET content = NULLIF(TRIM($1), ''), updated_at = CURRENT_TIMESTAMP
    WHERE id = $2
    RETURNING id, content`,
  setAssetChecklistItemChecked: `
    UPDATE asset_checklist_items
    SET is_checked = $1, updated_at = CURRENT_TIMESTAMP
    WHERE id = $2
    RETURNING id, is_checked`,
  deleteAssetChecklistItem: `DELETE FROM asset_checklist_items WHERE id = $1 RETURNING id`,
  deleteAssetChecklistGroup: `
    DELETE FROM asset_checklist_items
    WHERE asset_id = $1 AND UPPER(TRIM(group_name)) = UPPER(TRIM($2))
    RETURNING id`,
  deleteAssetChecklistAll: `DELETE FROM asset_checklist_items WHERE asset_id = $1 RETURNING id`,

  // --- 設備主機照片 ---
  // 照片掛在單一台設備上，不是掛在型號上：同型號的兩台機器，機況與配置都不一樣，
  // 日後要據以開立驗收單的也是那一台自己的照片。
  // checklist_item_id：為哪一個拍照項目拍的，NULL 為其他照片
  fetchAssetPhotos: `
    SELECT id, asset_id, file_name, original_name, mime_type, file_size,
           uploaded_by, uploaded_by_name, created_at, checklist_item_id
    FROM asset_photos
    WHERE asset_id = $1
    ORDER BY id ASC`,
  // 拍照項目必須是同一台設備的：只有對得上 asset_id 才寫入，否則記成其他照片
  insertAssetPhoto: `
    INSERT INTO asset_photos (asset_id, file_name, original_name, mime_type, file_size, uploaded_by, uploaded_by_name, checklist_item_id)
    VALUES ($1::integer, $2, $3, $4, $5::bigint, $6::integer, $7,
      (SELECT c.id FROM asset_checklist_items c
       WHERE c.id = $8::integer AND c.asset_id = $1::integer AND c.kind = 'PHOTO'))
    RETURNING id, file_name, original_name, mime_type, file_size, uploaded_by_name, created_at, checklist_item_id`,
  // 一併回傳檔名：呼叫端要據此判斷刪的是哪一張，寫進事件紀錄
  deleteAssetPhoto: `
    DELETE FROM asset_photos WHERE id = $1::integer
    RETURNING id, asset_id, file_name, original_name`,

  // --- 依廠牌自動套用 ---
  // 主項目綁定廠牌之後，該廠牌的每一台設備都要有這組「主要檢查功能」，
  // 不需要逐台按套用。這支查詢把還缺的補上（已經有的不動，勾選狀態不受影響）。
  //
  // 三種項目一律自動套用：主要檢查功能（勾選）、細項（填內容）、拍照項目（上傳照片）。
  // 細項先前要勾 auto_apply 才會帶入，沒勾的在設備上變成「先勾選再加入」，
  // 看起來像勾選項目 —— 細項一律是填寫內容，因此改為與其他兩種一樣直接套用。
  // auto_apply 欄位保留在資料表裡，不再使用。
  //
  // 廠牌留空的主項目視為通用，套用到所有設備。
  // 主項目另外指定了型號的，只套用到該廠牌的那個型號；型號留空則整個廠牌都套用。
  // 同一台設備符合的主項目全部套用（例如「LDA 共通」+「LDA NEOTAP」）。
  // 寫進去的是名稱而不是外鍵參照：範本日後被刪掉，設備上已有紀錄的內容仍然留著。
  //
  // 範本項目刪掉又用同一個名稱重建時，設備上會留著一筆同名、但已經不連著範本的舊列。
  // 先前 NOT EXISTS 只比名稱，看到舊列就當成「已經有了」跳過 —— 新範本項目與它的說明
  // 永遠套不上去。現在先把這種同名舊列接回新的範本項目（勾選、內容、照片都保留），
  // 再補上真正缺少的。回傳值只算新補上的列。
  //
  // $1 傳入資產 id 只同步那一台，傳 null 則同步全部。
  syncBrandChecklistToAssets: `
    WITH relinked AS (
      UPDATE asset_checklist_items x
      SET source_item_id = t.item_id, description = t.description,
          sort_order = t.sort_order, updated_at = CURRENT_TIMESTAMP
      FROM (
        SELECT DISTINCT ON (a.id, UPPER(TRIM(g.name)), i.kind, UPPER(TRIM(i.name)))
               a.id AS asset_id, g.name AS group_name, i.kind, i.name, i.id AS item_id,
               i.description, COALESCE(i.sort_order, 0) AS sort_order
        ${CHECKLIST_TARGETS_SQL}
        ORDER BY a.id, UPPER(TRIM(g.name)), i.kind, UPPER(TRIM(i.name)), i.id
      ) t
      WHERE x.asset_id = t.asset_id
        AND x.source_item_id IS NULL
        AND x.kind = t.kind
        AND UPPER(TRIM(x.group_name)) = UPPER(TRIM(t.group_name))
        AND UPPER(TRIM(x.item_name)) = UPPER(TRIM(t.name))
      RETURNING x.id
    )
    INSERT INTO asset_checklist_items (asset_id, group_name, kind, item_name, source_item_id, sort_order, description)
    SELECT a.id, g.name, i.kind, i.name, i.id, COALESCE(i.sort_order, 0), i.description
    ${CHECKLIST_TARGETS_SQL}
      AND NOT EXISTS (
        SELECT 1 FROM asset_checklist_items x
        WHERE x.asset_id = a.id
          AND UPPER(TRIM(x.group_name)) = UPPER(TRIM(g.name))
          AND x.kind = i.kind
          AND UPPER(TRIM(x.item_name)) = UPPER(TRIM(i.name))
      )
    RETURNING id, asset_id`,

  // 範本改名時讓已套用的內容跟著改。
  // 只更新仍連著範本的那些列（source_item_id 還在）；範本已刪除的孤兒列
  // 維持原名不動 —— 那些內容已經不歸範本管了。
  renameAssetChecklistItemsBySource: `
    UPDATE asset_checklist_items
    SET item_name = TRIM($1), updated_at = CURRENT_TIMESTAMP
    WHERE source_item_id = $2
    RETURNING id`,
  renameAssetChecklistGroupBySource: `
    UPDATE asset_checklist_items
    SET group_name = TRIM($1), updated_at = CURRENT_TIMESTAMP
    WHERE source_item_id IN (SELECT id FROM checklist_items WHERE group_id = $2)
    RETURNING id`,

  // Dashboard / Misc
  // 經銷商同時是客戶（出貨給它）與供應商（向它採購），兩邊的選單都要列出來
  fetchCustomers: `SELECT id, name, contact_person as contact, phone, address FROM partners WHERE partner_type IN ('CUSTOMER', 'DEALER') AND COALESCE(is_active, TRUE) = true ORDER BY name ASC, contact_person ASC`,
  fetchAssetSns: `SELECT sn FROM assets WHERE sn IS NOT NULL AND sn != ''`,
  // 重新匯入補齊空白欄位：先取出檔案裡這些序號在系統中目前的內容，
  // 才知道哪些欄位是空的、哪些已經有值不能動。
  //
  // 序號以逗號分隔的「字串」傳入。當初參數前處理會把陣列轉成 JSON 字串，
  // $1::text[] 收不到；現在寫明 ::text[] 轉型的參數會原樣傳陣列（server/queryParams.js），
  // 這支沿用字串寫法即可，不必改。
  // 分隔符號用逗號而不是換行，是因為參數過濾會把 CR/LF 濾掉。
  fetchAssetsBySnListForFill: `
    SELECT a.id, a.sn, a.client, a.hostname, a.location, a.remarks,
           a.installed_date, a.customer_warranty_expire, a.system_date, a.warranty_expire,
           a.stock_date, a.warranty_years, a.customer_warranty_years,
           a.status, a.ownership,
           COALESCE(a.custom_attributes, '{}'::jsonb) as custom_attributes,
           i.brand, i.type, i.model, i.specification, c.name as category_name
    FROM assets a
    LEFT JOIN item_master i ON a.item_master_id = i.id
    LEFT JOIN categories c ON i.category_id = c.id
    WHERE a.sn IS NOT NULL AND UPPER(TRIM(a.sn)) = ANY(string_to_array($1, ','))
  `,
  // 只補空白：每一欄都先看既有值，有值就維持原樣，空的才寫入帶進來的值。
  // 判斷放在 SQL 而不是只靠前端比對 —— 預覽到實際寫入之間別人若剛好填了，
  // 也不會被這次匯入蓋掉。
  // custom_attributes 以「既有的 || 這次要補的」合併，而要補的鍵值在前端
  // 已篩掉既有非空的鍵，因此不會動到原本就有內容的屬性。
  // 保固到期一樣只補空的：空的才用（補齊後的）基準日期 + 年數算，算不出來才用檔案裡的到期日。
  // 會算出跟既有到期日不同日期的基準日期／年數，前端就不會補（見 utils/assetFillImport.js）。
  // $10 進貨日期、$11 原廠保固(年)、$12 客戶保固(年)、$13 自訂屬性
  fillEmptyAssetFieldsBySn: `
    UPDATE assets SET
      client = CASE WHEN COALESCE(TRIM(client), '') = '' THEN $2 ELSE client END,
      hostname = CASE WHEN COALESCE(TRIM(hostname), '') = '' THEN $3 ELSE hostname END,
      location = CASE WHEN COALESCE(TRIM(location), '') = '' THEN $4 ELSE location END,
      remarks = CASE WHEN COALESCE(TRIM(remarks), '') = '' THEN $5 ELSE remarks END,
      installed_date = COALESCE(installed_date, $6::date),
      customer_warranty_expire = COALESCE(customer_warranty_expire, ${WARRANTY_FROM_YEARS('COALESCE(installed_date, $6::date)', 'COALESCE(customer_warranty_years, $12::smallint)', '$7::date')}),
      system_date = COALESCE(system_date, $8::date),
      warranty_expire = COALESCE(warranty_expire, ${WARRANTY_FROM_YEARS('COALESCE(stock_date, $10::date)', 'COALESCE(warranty_years, $11::smallint)', '$9::date')}),
      stock_date = COALESCE(stock_date, $10::date),
      warranty_years = COALESCE(warranty_years, $11::smallint),
      customer_warranty_years = COALESCE(customer_warranty_years, $12::smallint),
      custom_attributes = COALESCE(custom_attributes, '{}'::jsonb) || $13::jsonb,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = $1
    RETURNING id, sn`,
  // 已經登記成經銷商的就不再另建一筆同名客戶。
  // $1 要明確轉型：同一個參數同時出現在 SELECT 清單與 WHERE 比較裡，
  // PostgreSQL 推斷出兩種型別而拒絕執行（先前這支一直失敗，批次匯入從未自動建立過客戶）。
  insertCustomerIfNotExist: `INSERT INTO partners (partner_type, name) SELECT 'CUSTOMER', $1::varchar WHERE NOT EXISTS (SELECT 1 FROM partners WHERE name = $1::varchar AND partner_type IN ('CUSTOMER', 'DEALER'))`,
  
  // Assets.jsx
  fetchRecentAssets: `
      SELECT a.*, i.specification, i.type, i.brand, i.model, i.unit, c.name as category_name,
             COALESCE(a.custom_attributes->>'contact_person', p.contact_person) as partner_contact,
             COALESCE(a.custom_attributes->>'contact_phone', p.phone) as partner_phone
      FROM assets a 
      JOIN item_master i ON a.item_master_id = i.id 
      LEFT JOIN categories c ON i.category_id = c.id 
      LEFT JOIN partners p ON a.client = p.name AND (
        (a.custom_attributes->>'contact_person' IS NOT NULL AND p.contact_person = a.custom_attributes->>'contact_person') OR
        (a.custom_attributes->>'contact_person' IS NULL AND p.id = (
             SELECT MIN(id) FROM partners WHERE name = a.client
        ))
      )
      WHERE c.name = '設備' ORDER BY a.id DESC LIMIT 10`,
  fetchDeviceTypes: `
    SELECT MIN(i.id) AS id, i.type AS name
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '設備'
      AND EXISTS (SELECT 1 FROM assets a WHERE a.item_master_id = i.id)
      AND NULLIF(TRIM(COALESCE(i.type, '')), '') IS NOT NULL
      
    GROUP BY i.type
    ORDER BY i.type ASC
  `,
  fetchTypesByBrand: `SELECT id, name FROM item_types WHERE category_id = (SELECT id FROM categories WHERE name = '設備') ORDER BY name ASC`,
  // ---------------------------------------------------------------------------
  // 建檔用的下拉選單：一律讀「既有卡片」，不再讀 item_brands / item_types /
  // item_models 三張主檔表。
  //
  // 舊作法的問題：畫面上按「新增廠牌」會立刻寫進主檔表，就算後來取消整張建檔，
  // 那個廠牌也永遠留著，於是下拉裡出現一堆實際上沒有任何卡片的選項。
  // 改讀卡片之後，看得到的選項就等於列表上看得到的卡片，不會再有幽靈選項。
  //
  // 設備與硬體以「該主檔至少有一筆資產」為準；耗材沒有資產，一筆主檔就是一張卡片。
  // 回傳格式維持 { id, name }，呼叫端不需改動。
  // ---------------------------------------------------------------------------
  // 既有卡片一覽：供建檔時「從既有卡片選取」一次帶入類型／廠牌／型號／規格，
  // 以及規格欄位的建議清單。$1 為類別（設備／硬體／耗材）。
  // 設備與硬體要有資產才算一張卡片；耗材一筆主檔就是一張卡片。
  fetchExistingCards: `
    SELECT i.brand, i.type, i.model,
           COALESCE(NULLIF(TRIM(i.specification), ''), '') AS specification,
           COUNT(a.id)::int AS asset_count
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    LEFT JOIN assets a ON a.item_master_id = i.id
    WHERE c.name = $1
    GROUP BY i.brand, i.type, i.model, COALESCE(NULLIF(TRIM(i.specification), ''), '')
    HAVING $1 = '耗材' OR COUNT(a.id) > 0
    ORDER BY i.brand ASC, i.type ASC, i.model ASC, specification ASC
  `,
  fetchDeviceBrands: `
    SELECT MIN(i.id) AS id, i.brand AS name
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '設備'
      AND EXISTS (SELECT 1 FROM assets a WHERE a.item_master_id = i.id)
      AND NULLIF(TRIM(COALESCE(i.brand, '')), '') IS NOT NULL
      
    GROUP BY i.brand
    ORDER BY i.brand ASC
  `,
  fetchModelsByBrand: `
    SELECT MIN(i.id) AS id, i.model AS name
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '設備'
      AND EXISTS (SELECT 1 FROM assets a WHERE a.item_master_id = i.id)
      AND NULLIF(TRIM(COALESCE(i.model, '')), '') IS NOT NULL
      AND UPPER(TRIM(COALESCE(i.brand, ''))) = UPPER(TRIM(COALESCE($1, '')))
    GROUP BY i.model
    ORDER BY i.model ASC
  `,
  fetchModelsByBrandType: `
      SELECT DISTINCT m.name FROM item_models m 
      LEFT JOIN item_brands b ON m.brand_id = b.id
      LEFT JOIN item_types t ON m.type_id = t.id
      LEFT JOIN item_brands tb ON t.brand_id = tb.id
      WHERE (LOWER(b.name) = LOWER($1) OR LOWER(tb.name) = LOWER($1))
        AND (b.category_id = (SELECT id FROM categories WHERE name = '設備') OR t.category_id = (SELECT id FROM categories WHERE name = '設備'))
      ORDER BY m.name ASC`,
  insertDeviceType: `INSERT INTO item_types (category_id, name) VALUES ((SELECT id FROM categories WHERE name = $1), UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g')))) ON CONFLICT DO NOTHING`,
  deleteDeviceType: `DELETE FROM item_types WHERE name = $1 AND category_id = (SELECT id FROM categories WHERE name = $2)`,
  // 有幾筆品項正在用這個類型。刪除前先問，才能說清楚為什麼不給刪。
  countItemMasterByType: `
    SELECT COUNT(*)::int AS used
    FROM item_master im
    JOIN categories c ON im.category_id = c.id
    WHERE c.name = $2
      AND UPPER(TRIM(COALESCE(im.type, ''))) = UPPER(TRIM($1))
  `,
  // 沒有任何品項在用才刪得掉。條件寫在 SQL 裡而不是只靠前端先查一次：
  // 兩者之間別人可能剛好新增了一筆，而 item_models.type_id 是 ON DELETE CASCADE，
  // 誤刪會連帶把該類型底下的型號一起帶走。
  deleteItemTypeIfUnused: `
    DELETE FROM item_types t
    USING categories c
    WHERE t.category_id = c.id
      AND c.name = $2
      AND UPPER(TRIM(t.name)) = UPPER(TRIM($1))
      AND NOT EXISTS (
        SELECT 1 FROM item_master im
        JOIN categories c2 ON im.category_id = c2.id
        WHERE c2.name = $2
          AND UPPER(TRIM(COALESCE(im.type, ''))) = UPPER(TRIM($1))
      )
    RETURNING t.id, t.name
  `,
  insertDeviceModel: `
      INSERT INTO item_models (brand_id, name) 
      SELECT b.id, UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g'))) FROM item_brands b 
      WHERE LOWER(b.name) = LOWER($1) AND b.category_id = (SELECT id FROM categories WHERE name = $3) 
      ON CONFLICT DO NOTHING`,
  deleteDeviceModel: `
      DELETE FROM item_models 
      WHERE name = $1 AND (
        brand_id IN (SELECT id FROM item_brands WHERE LOWER(name) = LOWER($2) AND category_id = (SELECT id FROM categories WHERE name = $3))
        OR type_id IN (SELECT t.id FROM item_types t JOIN item_brands b ON t.brand_id = b.id WHERE LOWER(b.name) = LOWER($2) AND b.category_id = (SELECT id FROM categories WHERE name = $3))
      )`,
  insertDeviceBrand: `INSERT INTO item_brands (category_id, name) VALUES ((SELECT id FROM categories WHERE name = $1), UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g')))) ON CONFLICT ON CONSTRAINT item_brands_category_id_name_key DO NOTHING`,
  deleteDeviceBrand: `DELETE FROM item_brands WHERE name = $1 AND category_id = (SELECT id FROM categories WHERE name = $2)`,
  
  findItemMaster: `
    SELECT id, brand, type, model, specification 
    FROM item_master 
    WHERE LOWER(TRIM(COALESCE(specification, ''))) = LOWER(TRIM(COALESCE($1, ''))) 
      AND LOWER(TRIM(COALESCE(type, ''))) = LOWER(TRIM(COALESCE($2, ''))) 
      AND LOWER(TRIM(COALESCE(brand, ''))) = LOWER(TRIM(COALESCE($3, ''))) 
      AND LOWER(TRIM(COALESCE(model, ''))) = LOWER(TRIM(COALESCE($4, '')))
    ORDER BY id ASC
    LIMIT 1
  `,
  scanDuplicateItemMasters: `
    SELECT 
      c.name as category_name,
      LOWER(TRIM(i.brand)) as norm_brand,
      LOWER(TRIM(i.type)) as norm_type,
      LOWER(TRIM(i.model)) as norm_model,
      LOWER(TRIM(COALESCE(i.specification, ''))) as norm_specification,
      COUNT(*) as duplicate_count,
      array_agg(i.id ORDER BY i.id ASC) as master_ids,
      array_agg(i.brand ORDER BY i.id ASC) as brands,
      array_agg(i.type ORDER BY i.id ASC) as types,
      array_agg(i.model ORDER BY i.id ASC) as models,
      array_agg(COALESCE(i.specification, '') ORDER BY i.id ASC) as specifications,
      (
        SELECT COUNT(*) FROM assets a WHERE a.item_master_id = ANY(array_agg(i.id))
      ) as total_assets_count
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name IN ('設備', '硬體')
    GROUP BY c.name, LOWER(TRIM(i.brand)), LOWER(TRIM(i.type)), LOWER(TRIM(i.model)), LOWER(TRIM(COALESCE(i.specification, '')))
    HAVING COUNT(*) > 1
    ORDER BY c.name ASC, norm_brand ASC, norm_model ASC
  `,
  insertItemMaster: `INSERT INTO item_master (specification, type, brand, model, unit, category_id, purchase_price) VALUES ($1, UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g'))), UPPER(TRIM(REGEXP_REPLACE(COALESCE($3, ''), '[[:space:]]+', ' ', 'g'))), UPPER(TRIM(REGEXP_REPLACE(COALESCE($4, ''), '[[:space:]]+', ' ', 'g'))), $5, (SELECT id FROM categories WHERE name = $6), 0) RETURNING id`,
  // $16 進貨日期、$17 原廠保固(年)、$18 客戶保固(年)：有選年數時到期日由這裡算，沒選就存 $9／$7 手填的。
  // 只傳 15 個參數的呼叫端（例如 RMA 換貨）後三個會補成 null，行為不變
  insertAssetRecord: `INSERT INTO assets (item_master_id, sn, client, hostname, location, installed_date, customer_warranty_expire, system_date, warranty_expire, os, nic, custom_attributes, ownership, status, remarks, stock_date, warranty_years, customer_warranty_years) VALUES ($1, $2, $3, $4, $5, $6, ${WARRANTY_FROM_YEARS('$6::date', '$18::smallint', '$7::date')}, $8, ${WARRANTY_FROM_YEARS('$16::date', '$17::smallint', '$9::date')}, $10, $11, $12, $13, COALESCE($14, 'ACTIVE'), $15, $16::date, $17::smallint, $18::smallint)`,

  // ConsumableList.jsx
  fetchConsumablesList: `SELECT v.*, i.id as id, i.stock_qty, i.lab_qty, COALESCE(i.lent_qty, 0) as lent_qty,
      -- 目前借出中的借用單號。同一耗材可能同時掛在多張單上，以逗號併列
      (SELECT string_agg(DISTINCT r.request_no, ', ' ORDER BY r.request_no)
       FROM outbound_items oi JOIN outbound_requests r ON oi.request_id = r.id
       WHERE r.request_type = 'LEND' AND r.status = 'SHIPPED' AND oi.item_id = i.id) as lent_request_no, c.name as category_name FROM v_inventory_summary v JOIN item_master i ON v.item_id = i.id LEFT JOIN categories c ON i.category_id = c.id WHERE c.name = '耗材' ORDER BY i.id DESC`,
  fetchConsumablesListByType: `SELECT v.*, i.id as id, i.stock_qty, i.lab_qty, COALESCE(i.lent_qty, 0) as lent_qty,
      -- 目前借出中的借用單號。同一耗材可能同時掛在多張單上，以逗號併列
      (SELECT string_agg(DISTINCT r.request_no, ', ' ORDER BY r.request_no)
       FROM outbound_items oi JOIN outbound_requests r ON oi.request_id = r.id
       WHERE r.request_type = 'LEND' AND r.status = 'SHIPPED' AND oi.item_id = i.id) as lent_request_no, c.name as category_name FROM v_inventory_summary v JOIN item_master i ON v.item_id = i.id LEFT JOIN categories c ON i.category_id = c.id WHERE c.name = '耗材' AND v.type = $1 ORDER BY i.id DESC`,
  deleteConsumableMasterIfSafe: `
      DELETE FROM item_master i
      WHERE i.id = $1
        AND COALESCE(i.stock_qty, 0) = 0
        AND COALESCE(i.lab_qty, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.item_master_id = i.id)
        AND NOT EXISTS (SELECT 1 FROM inbound_items ii WHERE ii.item_id = i.id)
        AND NOT EXISTS (SELECT 1 FROM outbound_items oi WHERE oi.item_id = i.id)
        AND NOT EXISTS (SELECT 1 FROM item_lab_assignments la WHERE la.item_master_id = i.id)
      RETURNING id
  `,
  updateConsumableMaster: `UPDATE item_master SET brand = UPPER(TRIM(REGEXP_REPLACE(COALESCE($1, ''), '[[:space:]]+', ' ', 'g'))), type = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g'))), model = UPPER(TRIM(REGEXP_REPLACE(COALESCE($3, ''), '[[:space:]]+', ' ', 'g'))), specification = $4, unit = $5, safety_stock = $6 WHERE id = $7`,
  transferStockToLab: `UPDATE item_master SET stock_qty = stock_qty - $1, lab_qty = lab_qty + $1 WHERE id = $2`,
  transferLabToStock: `UPDATE item_master SET stock_qty = stock_qty + $1, lab_qty = lab_qty - $1 WHERE id = $2`,
  insertLabAssignment: `INSERT INTO item_lab_assignments (item_master_id, asset_id, quantity, note) VALUES ($1, $2, $3, $4) RETURNING id`,

  // --- 耗材掛載到設備上 ---
  // 掛載＝庫存移到 LAB，並在 item_lab_assignments 記一筆 +n；卸載、隨設備出貨或借出記 −n。
  // 某台設備目前掛了多少 = SUM(quantity)。每一支扣數量的查詢都帶防呆條件並回傳資料列，
  // 交給交易的 expectRows 把關：數量不夠就整筆退回。
  fetchMountedConsumables: `
    SELECT im.id AS item_master_id, im.brand, im.type, im.model, im.specification, im.unit,
           SUM(la.quantity)::int AS quantity, COALESCE(im.stock_qty, 0) AS stock_qty
    FROM item_lab_assignments la
    JOIN item_master im ON im.id = la.item_master_id
    WHERE la.asset_id = $1
    GROUP BY im.id, im.brand, im.type, im.model, im.specification, im.unit, im.stock_qty
    HAVING SUM(la.quantity) > 0
    ORDER BY im.brand, im.model`,
  mountConsumableStock: `
    UPDATE item_master SET stock_qty = stock_qty - $1::int, lab_qty = COALESCE(lab_qty, 0) + $1::int
    WHERE id = $2 AND $1::int > 0 AND COALESCE(stock_qty, 0) >= $1::int RETURNING id`,
  unmountConsumableStock: `
    UPDATE item_master SET stock_qty = COALESCE(stock_qty, 0) + $1::int, lab_qty = lab_qty - $1::int
    WHERE id = $2 AND $1::int > 0 AND COALESCE(lab_qty, 0) >= $1::int RETURNING id`,
  // 移回庫存但不指定設備：只能動 LAB 裡沒有掛在任何設備上的那部分
  transferUnassignedLabToStock: `
    UPDATE item_master SET stock_qty = COALESCE(stock_qty, 0) + $1::int, lab_qty = lab_qty - $1::int
    WHERE id = $2 AND $1::int > 0
      AND COALESCE(lab_qty, 0) - COALESCE((SELECT SUM(quantity) FROM item_lab_assignments WHERE item_master_id = $2), 0) >= $1::int
    RETURNING id`,
  // 從某台設備上扣掉 n 個（記一筆 −n）；那台設備掛的不夠就不寫入
  deductLabAssignment: `
    INSERT INTO item_lab_assignments (item_master_id, asset_id, quantity, note)
    SELECT $1::int, $2::int, -($3::int), $4
    WHERE $3::int > 0
      AND (SELECT COALESCE(SUM(quantity), 0) FROM item_lab_assignments
           WHERE item_master_id = $1::int AND asset_id = $2::int) >= $3::int
    RETURNING id`,
  // 隨設備出貨：從 LAB 扣
  updateLabQtyOnOutbound: `
    UPDATE item_master SET lab_qty = lab_qty - $1::int
    WHERE id = $2 AND COALESCE(lab_qty, 0) >= $1::int RETURNING id`,
  // 撤銷出貨：隨設備出貨的掛載耗材回到 LAB（並重新掛回那台設備）
  updateLabQtyOnOutboundRevert: `
    UPDATE item_master SET lab_qty = COALESCE(lab_qty, 0) + $1::int
    WHERE id = $2 RETURNING id`,
  // 隨設備借出：LAB 減、借出中加；歸還時回到 LAB（並重新掛回那台設備）
  updateLabQtyOnLendOut: `
    UPDATE item_master SET lab_qty = lab_qty - $1::int, lent_qty = COALESCE(lent_qty, 0) + $1::int
    WHERE id = $2 AND COALESCE(lab_qty, 0) >= $1::int RETURNING id`,
  updateLabQtyOnLendReturn: `
    UPDATE item_master SET lab_qty = COALESCE(lab_qty, 0) + $1::int, lent_qty = GREATEST(COALESCE(lent_qty, 0) - $1::int, 0)
    WHERE id = $2 RETURNING id`,
  fetchCurrentLabUsage: `
    SELECT a.id as asset_id, a.sn, a.hostname, i.brand, i.model, SUM(la.quantity) as current_qty
    FROM item_lab_assignments la
    JOIN assets a ON la.asset_id = a.id
    JOIN item_master i ON a.item_master_id = i.id
    WHERE la.item_master_id = $1
    GROUP BY a.id, a.sn, a.hostname, i.brand, i.model
    HAVING SUM(la.quantity) > 0
  `,
  fetchLabAssignments: `SELECT la.*, a.sn, a.hostname FROM item_lab_assignments la LEFT JOIN assets a ON la.asset_id = a.id WHERE la.item_master_id = $1 ORDER BY la.created_at DESC`,
  fetchAllAssetsForSelect: `SELECT a.id, a.sn, a.hostname, i.brand, i.model FROM assets a JOIN item_master i ON a.item_master_id = i.id ORDER BY a.hostname ASC, a.sn ASC`,

  // Consumables.jsx & ConsumableBatchImportModal.jsx
  // 識別鍵是「廠牌＋類型＋型號」，不含備註。
  // 備註（specification）對耗材而言只是備註 —— 既有資料裡的內容多半是廠牌名
  // 重複一次。先前把它算進識別鍵，導致同一個品項只要備註不同就能再建一筆，
  // 2026-09-29 就這樣多出四筆重複主檔。實測 78 筆耗材，移除備註後 0 組相撞。
  // 資料庫層另有唯一索引擋住所有路徑，見 migration_consumable_unique_key.sql。
  checkDuplicateConsumable: `SELECT id, brand, type, model, specification, stock_qty, lab_qty FROM item_master WHERE UPPER(TRIM(REGEXP_REPLACE(COALESCE(brand, ''), '[[:space:]]+', ' ', 'g'))) = UPPER(TRIM(REGEXP_REPLACE(COALESCE($1, ''), '[[:space:]]+', ' ', 'g'))) AND UPPER(TRIM(REGEXP_REPLACE(COALESCE(type, ''), '[[:space:]]+', ' ', 'g'))) = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g'))) AND UPPER(TRIM(REGEXP_REPLACE(COALESCE(model, ''), '[[:space:]]+', ' ', 'g'))) = UPPER(TRIM(REGEXP_REPLACE(COALESCE($3, ''), '[[:space:]]+', ' ', 'g'))) AND category_id = (SELECT id FROM categories WHERE name = '耗材')`,
  findConsumableMaster: `SELECT id, stock_qty, lab_qty, safety_stock FROM item_master WHERE LOWER(brand) = LOWER($1) AND LOWER(type) = LOWER($2) AND LOWER(model) = LOWER($3) AND LOWER(specification) = LOWER($4) AND category_id = (SELECT id FROM categories WHERE name = '耗材')`,
  // 直接指定庫存值（覆蓋模式）。回傳 id 以便呼叫端確認確實更新到。
  updateConsumableStockQtyOnImport: `UPDATE item_master SET stock_qty = $1 WHERE id = $2 RETURNING id, stock_qty`,
  // 累加模式改由資料庫自行加總，避免「先讀出再算好寫回」在同時匯入時互相覆蓋。
  incrementConsumableStockQtyOnImport: `UPDATE item_master SET stock_qty = COALESCE(stock_qty, 0) + $1 WHERE id = $2 RETURNING id, stock_qty`,
  fetchRecentConsumables: `SELECT i.* FROM item_master i LEFT JOIN categories c ON i.category_id = c.id WHERE c.name = '耗材' ORDER BY i.id DESC LIMIT 10`,
  // initial_stock_qty 與 stock_qty 同值，建立後不再變動，供品項履歷顯示初始庫存
  insertConsumableMaster: `INSERT INTO item_master (specification, type, brand, model, unit, safety_stock, stock_qty, initial_stock_qty, category_id, purchase_price) VALUES ($1, UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g'))), UPPER(TRIM(REGEXP_REPLACE(COALESCE($3, ''), '[[:space:]]+', ' ', 'g'))), UPPER(TRIM(REGEXP_REPLACE(COALESCE($4, ''), '[[:space:]]+', ' ', 'g'))), $5, $6, $7, $7, (SELECT id FROM categories WHERE name = $8), 0) RETURNING id`,
  // 型號隸屬於廠牌（item_models.brand_id）。舊版以 INNER JOIN 串接 item_models.type_id
  // 與 item_types.brand_id，但這兩個欄位是相容用的舊欄位、實際從未寫入，
  // 導致此下拉選單永遠是空的。改用與 fetchHwModelsByBrand 相同的 LEFT JOIN 寫法。
  fetchConsumableModelsByBrand: `
    SELECT MIN(i.id) AS id, i.model AS name
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '耗材'
      AND TRUE
      AND NULLIF(TRIM(COALESCE(i.model, '')), '') IS NOT NULL
      AND UPPER(TRIM(COALESCE(i.brand, ''))) = UPPER(TRIM(COALESCE($1, '')))
    GROUP BY i.model
    ORDER BY i.model ASC
  `,
  // 類型屬於各類別共用的通用庫，不綁定特定廠牌（與 fetchDeviceTypes / fetchHwTypes 一致）。
  // 舊版以 brand_id 過濾，但新增類型時並不會寫入 brand_id，導致此下拉選單永遠是空的。
  fetchConsumableTypes: `
    SELECT MIN(i.id) AS id, i.type AS name
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '耗材'
      AND TRUE
      AND NULLIF(TRIM(COALESCE(i.type, '')), '') IS NOT NULL
      
    GROUP BY i.type
    ORDER BY i.type ASC
  `,
  fetchConsumableBrands: `
    SELECT MIN(i.id) AS id, i.brand AS name
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '耗材'
      AND TRUE
      AND NULLIF(TRIM(COALESCE(i.brand, '')), '') IS NOT NULL
      
    GROUP BY i.brand
    ORDER BY i.brand ASC
  `,

  // Purchasing.jsx
  fetchPurchasingRecords: `
      SELECT pr.*, p.name as partner_name, c.name as category_name, u.full_name as purchaser_name
      FROM purchase_records pr LEFT JOIN partners p ON pr.partner_id = p.id LEFT JOIN categories c ON pr.category_id = c.id LEFT JOIN users u ON pr.purchaser_id = u.id ORDER BY pr.created_at DESC LIMIT 10`,
  fetchPurchaseRecordsByOrder: `
      SELECT pr.*, p.name as partner_name, c.name as category_name, u.full_name as purchaser_name
      FROM purchase_records pr LEFT JOIN partners p ON pr.partner_id = p.id LEFT JOIN categories c ON pr.category_id = c.id LEFT JOIN users u ON pr.purchaser_id = u.id 
      WHERE pr.order_no = $1 ORDER BY pr.id ASC`,
  deletePurchaseRecordById: `DELETE FROM purchase_records WHERE id = $1 AND COALESCE(received_quantity, 0) = 0 RETURNING id`,
  // --- 公司範本（借貨申請單、簽收單的頁首與簽章公司），所有人共用一份 ---
  // 整份範本存成一筆 JSON 文字，讀寫邏輯見 src/utils/companyPresets.js
  fetchCompanyPresets: `SELECT value, updated_at FROM system_configs WHERE key = 'company_presets'`,
  saveCompanyPresets: `
    INSERT INTO system_configs (key, value, description, updated_at)
    VALUES ('company_presets', $1, '公司範本（借貨申請單、簽收單的頁首 LOGO、頁首文字與簽章公司名稱）', CURRENT_TIMESTAMP)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
    RETURNING updated_at`,
  // 借貨申請單的「經銷商」區從這裡帶入：名稱、聯絡人（經銷商業務）、電話、地址
  fetchDealers: `SELECT id, name, contact_person as contact, phone, address FROM partners WHERE partner_type = 'DEALER' AND COALESCE(is_active, TRUE) = true ORDER BY name ASC, contact_person ASC`,
  fetchSuppliers: `SELECT id, name, contact_person as contact, phone, address FROM partners WHERE partner_type IN ('SUPPLIER', 'DEALER') AND COALESCE(is_active, TRUE) = true ORDER BY name ASC, contact_person ASC`,
  fetchCategories: `SELECT id, name FROM categories`,
  fetchBrandsByCategory: `
      SELECT DISTINCT name FROM (
        SELECT name FROM item_brands WHERE category_id = $1
        UNION
        SELECT DISTINCT brand as name FROM item_master WHERE category_id = $1 AND brand IS NOT NULL AND TRIM(brand) != ''
      ) sub ORDER BY name ASC`,
  updatePurchaseRecordFull: `UPDATE purchase_records SET partner_id = $1, category_id = $2, item_type = $3, brand = $4, model = $5, specification = $6, unit = $7, quantity = $8, remarks = $9, project_name = $10, attachments = $11::jsonb WHERE id = $12`,
  fetchTypesByCategory: `
      SELECT DISTINCT name, brand FROM (
        SELECT t.name, (SELECT name FROM item_brands WHERE id = t.brand_id) as brand 
        FROM item_types t 
        WHERE t.category_id = $1
        UNION
        SELECT DISTINCT i.type as name, i.brand 
        FROM item_master i 
        WHERE i.category_id = $1 AND i.type IS NOT NULL AND TRIM(i.type) != ''
        UNION
        SELECT DISTINCT i.type as name, NULL as brand
        FROM item_master i
        WHERE i.category_id = $1 AND i.type IS NOT NULL AND TRIM(i.type) != ''
      ) sub ORDER BY name ASC`,
  fetchModelsByCategory: `
      SELECT DISTINCT model, type, brand, specification, unit FROM (
        SELECT m.name as model, t.name as type, b.name as brand, i.specification, i.unit
        FROM item_models m 
        JOIN item_types t ON m.type_id = t.id 
        JOIN item_brands b ON t.brand_id = b.id 
        LEFT JOIN item_master i ON (i.model = m.name AND i.type = t.name AND i.brand = b.name)
        WHERE t.category_id = $1
        UNION
        SELECT i.model, i.type, i.brand, i.specification, i.unit
        FROM item_master i
        WHERE i.category_id = $1 AND i.model IS NOT NULL AND TRIM(i.model) != ''
      ) sub ORDER BY model ASC`,
  countPurchaseOrders: `WITH seqs AS (SELECT CAST(SUBSTRING(order_no FROM '-([0-9]+)$') AS INTEGER) as sq FROM purchase_records WHERE order_no LIKE $1 || '%') SELECT s.val as count FROM generate_series(1, 1000) as s(val) WHERE NOT EXISTS (SELECT 1 FROM seqs WHERE seqs.sq = s.val) ORDER BY s.val ASC LIMIT 1`,
  insertItemBrand: `INSERT INTO item_brands (category_id, name) VALUES ($1, UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g'))))`,
  insertItemType: `INSERT INTO item_types (category_id, name) VALUES ($1, UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g'))))`,
  insertPurchaseRecord: `
      INSERT INTO purchase_records (order_no, partner_id, category_id, item_type, brand, model, specification, unit, quantity, purchaser_id, status, remarks, project_name, unit_price, attachments) 
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 0, $14::jsonb)`,
      
  // ProcurementList.jsx
  fetchProcurementList: `
      SELECT pr.*, p.name as partner_name, c.name as category_name, u.full_name as purchaser_name
      FROM purchase_records pr LEFT JOIN partners p ON pr.partner_id = p.id LEFT JOIN categories c ON pr.category_id = c.id LEFT JOIN users u ON pr.purchaser_id = u.id ORDER BY pr.created_at DESC`,
  deletePurchaseRecordList: `
      DELETE FROM purchase_records
      WHERE order_no = $1
        AND NOT EXISTS (
          SELECT 1 FROM purchase_records pr2
          WHERE pr2.order_no = $1 AND COALESCE(pr2.received_quantity, 0) > 0
        )
      RETURNING id
  `,
  updatePurchaseRecordList: `UPDATE purchase_records SET quantity = $1, specification = $2, model = $3, item_type = $4, brand = $5 WHERE id = $6`,

  fetchInboundItemMaster: `SELECT i.id, i.category_id, i.specification, i.type, i.brand, i.model, i.unit,
      COALESCE(i.safety_stock, 0) as safety_stock,
      CASE 
        WHEN c.name = '耗材' THEN COALESCE(i.stock_qty, 0)
        ELSE COALESCE((SELECT COUNT(*) FROM assets a WHERE a.item_master_id = i.id AND a.status = 'ACTIVE'), 0)
      END as current_stock,
      c.name as cat_name 
      FROM item_master i LEFT JOIN categories c ON i.category_id = c.id ORDER BY i.id DESC`,
  fetchPendingPurchases: `SELECT pr.*, p.name as partner_name, c.name as category_name FROM purchase_records pr LEFT JOIN partners p ON pr.partner_id = p.id LEFT JOIN categories c ON pr.category_id = c.id WHERE pr.status != 'COMPLETED' ORDER BY pr.created_at DESC`,
  // item_master 是五張表的 ON DELETE CASCADE 母表，少檢查一張就會連帶
  // 刪掉歷史帳務且毫無警告。inventory_monthly_balances 先前漏掉了，這裡補上。
  deleteItemMasterIfOrphan: `
      DELETE FROM item_master i
      WHERE i.id = $1
        AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.item_master_id = i.id)
        AND NOT EXISTS (SELECT 1 FROM inbound_items ii WHERE ii.item_id = i.id)
        AND NOT EXISTS (SELECT 1 FROM outbound_items oi WHERE oi.item_id = i.id)
        AND NOT EXISTS (SELECT 1 FROM item_lab_assignments la WHERE la.item_master_id = i.id)
        AND NOT EXISTS (SELECT 1 FROM inventory_monthly_balances b WHERE b.item_master_id = i.id)
      RETURNING id
  `,

  // 刪掉進貨單之後，哪些品項變成「從來沒真正進過貨」的孤兒。
  // 進貨頁的「快速新增」會當場建出主檔，單子刪掉後那筆主檔仍會留在列表上，
  // 庫存 0、沒有任何單據用過 —— 正是先前要手動清掉的那種幽靈品項。
  // 條件與 deleteItemMasterIfOrphan 相同，另外要求庫存與借測都是 0。
  fetchOrphanItemMasters: `
    SELECT i.id, i.brand, i.type, i.model, i.specification, c.name AS category_name
    FROM item_master i
    LEFT JOIN categories c ON i.category_id = c.id
    WHERE i.id = ANY($1::int[])
      AND COALESCE(i.stock_qty, 0) = 0
      AND COALESCE(i.lab_qty, 0) = 0
      AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.item_master_id = i.id)
      AND NOT EXISTS (SELECT 1 FROM inbound_items ii WHERE ii.item_id = i.id)
      AND NOT EXISTS (SELECT 1 FROM outbound_items oi WHERE oi.item_id = i.id)
      AND NOT EXISTS (SELECT 1 FROM item_lab_assignments la WHERE la.item_master_id = i.id)
      AND NOT EXISTS (SELECT 1 FROM inventory_monthly_balances b WHERE b.item_master_id = i.id)
    ORDER BY i.id`,
  cleanupOrphanItemMasters: `
      DELETE FROM item_master i
      WHERE i.id IN (
        SELECT im.id FROM item_master im
        JOIN categories c ON im.category_id = c.id
        WHERE c.name IN ('設備', '硬體')
          AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.item_master_id = im.id)
          AND NOT EXISTS (SELECT 1 FROM inbound_items ii WHERE ii.item_id = im.id)
          AND NOT EXISTS (SELECT 1 FROM outbound_items oi WHERE oi.item_id = im.id)
          AND NOT EXISTS (SELECT 1 FROM item_lab_assignments la WHERE la.item_master_id = im.id)
      )
  `,
  insertInboundItemMaster: `INSERT INTO item_master (specification, type, brand, unit, category_id, purchase_price) VALUES ($1, UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g'))), UPPER(TRIM(REGEXP_REPLACE(COALESCE($3, ''), '[[:space:]]+', ' ', 'g'))), $4, (SELECT id FROM categories WHERE name = $5), 0) RETURNING id`,
  countInboundOrders: `WITH seqs AS (SELECT CAST(SUBSTRING(order_no FROM '-([0-9]+)$') AS INTEGER) as sq FROM inbound_orders WHERE order_no LIKE $1 || '%') SELECT s.val as count FROM generate_series(1, 1000) as s(val) WHERE NOT EXISTS (SELECT 1 FROM seqs WHERE seqs.sq = s.val) ORDER BY s.val ASC LIMIT 1`,
  // 進貨日期要真的存下來：先前只拿畫面上的日期編單號，order_date 落到
  // 資料庫預設的今天，補登舊貨時單號是舊的、日期卻是今天。
  insertInboundOrder: `INSERT INTO inbound_orders (order_no, partner_id, invoice_no, status, attachments, order_date, creator_id) VALUES ($1, $2, $3, $4, $5::jsonb, COALESCE($6::date, CURRENT_DATE), $7) RETURNING id`,
  // 日期打錯要改得回來，與供應商、發票號碼同一個編輯入口。
  // 只改單頭，不會動到明細、庫存或採購單的已入庫數量。
  updateInboundOrderHeader: `UPDATE inbound_orders SET partner_id = $1, invoice_no = $2, attachments = $3::jsonb, order_date = COALESCE($5::date, order_date) WHERE id = $4 RETURNING id`,
  // 進貨日期改了，這張單入庫的資產（以序號對應）進貨日期跟著改，原廠保固到期一併重算。
  // 只改進貨日期仍是舊日期（$3）或空白的 —— 在設備／硬體列表手動改過的不覆蓋。
  // 待確認的單還沒有資產，自然是 0 筆。
  syncAssetStockDateByInboundOrder: `
    UPDATE assets a SET
      stock_date = $2::date,
      warranty_expire = ${WARRANTY_FROM_YEARS('$2::date', 'a.warranty_years', 'a.warranty_expire')},
      updated_at = CURRENT_TIMESTAMP
    FROM inbound_items ii
    WHERE ii.inbound_order_id = $1::integer
      AND ii.sn IS NOT NULL AND TRIM(ii.sn) <> ''
      AND UPPER(TRIM(a.sn)) = UPPER(TRIM(ii.sn))
      AND (a.stock_date IS NULL OR a.stock_date = $3::date)
      AND a.stock_date IS DISTINCT FROM $2::date
    RETURNING a.id, a.sn, a.warranty_years, a.warranty_expire,
      (SELECT i.brand FROM item_master i WHERE i.id = a.item_master_id) AS brand,
      (SELECT i.model FROM item_master i WHERE i.id = a.item_master_id) AS model,
      (SELECT c.name FROM item_master i JOIN categories c ON c.id = i.category_id WHERE i.id = a.item_master_id) AS category_name`,
  // 訂單來源：硬體建檔頁本來就有這一欄，從進貨入庫進來的硬體先前填不了，
  // 同一批貨用不同入口建檔就會少掉這個資訊。空值不寫進 custom_attributes，
  // 免得留下一堆 "order_source": null 的雜訊。
  // $5 備註：確認進貨時從明細帶過來
  // $6 進貨單 id：進貨日期 (stock_date) 取那張單的進貨日期，舊單沒有日期就退回建單當天
  insertInboundAssets: `
    INSERT INTO assets (sn, item_master_id, status, custom_attributes, remarks, stock_date)
    VALUES (
      $1, $2, 'ACTIVE',
      jsonb_strip_nulls(jsonb_build_object(
        'project_name', NULLIF(TRIM(COALESCE($3, '')), ''),
        'order_source', NULLIF(TRIM(COALESCE($4, '')), '')
      )),
      NULLIF(TRIM(COALESCE($5, '')), ''),
      (SELECT COALESCE(order_date, created_at::date) FROM inbound_orders WHERE id = $6::integer)
    )`,
  // 整張進貨單一次填寫訂單來源。以序號比對資產，忽略大小寫與前後空白。
  // $3 為 true 時連已經填過的一併覆蓋；預設只補空的，重複執行才不會
  // 默默蓋掉先前的內容。回傳實際異動的資料列，呼叫端據此回報筆數。
  updateOrderSourceByInboundOrder: `
    UPDATE assets a
    SET custom_attributes = COALESCE(a.custom_attributes, '{}'::jsonb)
                            || jsonb_build_object('order_source', TRIM($2)),
        updated_at = CURRENT_TIMESTAMP
    FROM inbound_items ii
    WHERE ii.inbound_order_id = $1
      AND ii.sn IS NOT NULL AND TRIM(ii.sn) <> ''
      AND UPPER(TRIM(a.sn)) = UPPER(TRIM(ii.sn))
      AND ($3::boolean OR COALESCE(a.custom_attributes->>'order_source', '') = '')
    RETURNING a.id, a.sn
  `,
  // 新增的進貨單是待確認（DRAFT），還沒有資產可以放訂單來源，先記在明細上（$6），
  // 確認進貨時再寫進資產
  insertInboundItems: `INSERT INTO inbound_items (inbound_order_id, item_id, sn, quantity, purchase_record_id, unit_price, order_source) VALUES ($1, $2, $3, $4, $5, 0, NULLIF(TRIM(COALESCE($6, '')), ''))`,

  // --- 確認進貨（兩段式的第二步）--------------------------------------------
  // 只有待確認的單能確認，交易以 expectRows 把關：兩個人同時按、或單已經被
  // 確認過，第二次就整批退回，不會重複加庫存、重複建資產。
  confirmInboundOrder: `
    UPDATE inbound_orders SET status = 'COMPLETED'
    WHERE id = $1::integer AND status = 'DRAFT'
    RETURNING id, order_no`,

  // 確認進貨時才把數量記到採購單上。待確認的單不佔採購單額度，
  // 同一張採購單可能同時掛在兩張待確認的進貨單上，因此在這裡擋住超收。
  receivePurchaseRecordOnInboundConfirm: `
    UPDATE purchase_records SET
      received_quantity = COALESCE(received_quantity, 0) + $1,
      status = CASE WHEN COALESCE(received_quantity, 0) + $1 >= quantity THEN 'COMPLETED' ELSE 'PARTIAL' END,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = $2 AND COALESCE(received_quantity, 0) + $1 <= quantity
    RETURNING id`,

  // 待確認的單還沒有資產，序號與訂單來源只改明細本身。
  // 條件帶上 status = 'DRAFT'：已入庫的單必須走 buildSnRenameSteps，連資產一起改。
  updateDraftInboundItemSn: `
    UPDATE inbound_items ii SET sn = NULLIF(TRIM($2), '')
    FROM inbound_orders io
    WHERE ii.id = $1::integer AND io.id = ii.inbound_order_id AND io.status = 'DRAFT'
    RETURNING ii.id`,
  updateDraftInboundOrderSource: `
    UPDATE inbound_items ii SET order_source = TRIM($2)
    FROM inbound_orders io
    WHERE ii.inbound_order_id = $1::integer AND io.id = ii.inbound_order_id AND io.status = 'DRAFT'
      AND ii.sn IS NOT NULL AND TRIM(ii.sn) <> ''
      AND ($3::boolean OR COALESCE(ii.order_source, '') = '')
    RETURNING ii.id, ii.sn`,
  // 待確認的單才能改備註；確認進貨時寫進資產，之後到硬體／設備列表改
  updateDraftInboundItemRemarks: `
    UPDATE inbound_items ii SET remarks = NULLIF(TRIM(COALESCE($2, '')), '')
    FROM inbound_orders io
    WHERE ii.id = $1::integer AND io.id = ii.inbound_order_id AND io.status = 'DRAFT'
    RETURNING ii.id, ii.remarks`,
  updateDraftInboundItemQty: `
    UPDATE inbound_items ii SET quantity = $1::integer
    FROM inbound_orders io
    WHERE ii.id = $2::integer AND io.id = ii.inbound_order_id AND io.status = 'DRAFT'
    RETURNING ii.id, ii.item_id, ii.quantity`,
  // 待確認的單新增品項：同一個交易先鎖住單據並確認仍是待確認（0 筆 → 整批退回）
  lockDraftInboundOrder: `
    SELECT id FROM inbound_orders WHERE id = $1::integer AND status = 'DRAFT' FOR UPDATE`,
  // 待確認的單沒有加過庫存、沒建資產、沒動採購單，直接刪掉單據即可（明細由外鍵連動刪除）
  deleteDraftInboundOrder: `
    DELETE FROM inbound_orders WHERE id = $1::integer AND status = 'DRAFT' RETURNING id, order_no`,
  // 確認進貨前檢查序號是否已在資產列表裡（忽略大小寫與前後空白）
  fetchExistingAssetSns: `
    SELECT TRIM(a.sn) AS sn FROM assets a
    WHERE UPPER(TRIM(a.sn)) IN (SELECT UPPER(TRIM(x)) FROM unnest($1::text[]) AS x)`,
  updateStockQtyOnInbound: `UPDATE item_master SET stock_qty = stock_qty + $1 WHERE id = $2`,
  // 刪除進貨單時把採購單的已入庫數量退回來，狀態依退回後的數量重算。
  // 與 updatePurchaseRecordStatus 對稱；以 GREATEST 夾住下限，避免歷史資料
  // 對不上時被減成負數。
  reversePurchaseRecordOnInboundDelete: `
    UPDATE purchase_records SET
      received_quantity = GREATEST(COALESCE(received_quantity, 0) - $1, 0),
      status = CASE
        WHEN GREATEST(COALESCE(received_quantity, 0) - $1, 0) <= 0 THEN 'ORDERED'
        WHEN GREATEST(COALESCE(received_quantity, 0) - $1, 0) >= quantity THEN 'COMPLETED'
        ELSE 'PARTIAL' END,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = $2 RETURNING id`,
  // 刪除進貨單時把入庫加上的庫存扣回來
  reverseStockQtyOnInboundDelete: `UPDATE item_master SET stock_qty = GREATEST(COALESCE(stock_qty, 0) - $1, 0) WHERE id = $2 RETURNING id`,

  // --- 進貨明細數量更正 ---------------------------------------------------
  // 打錯數量原本只能整張單刪掉重開（而且得上伺服器跑腳本）。
  // 數量與庫存必須一起改，因此兩支都回傳資料列，交給交易的 expectRows 把關：
  // 任何一步改不到就整批退回，不會出現「明細改了、庫存沒改」的半套狀態。
  updateInboundItemQty: `
    UPDATE inbound_items SET quantity = $1::integer
    WHERE id = $2::integer
    RETURNING id, item_id, quantity`,

  // 差額可正可負。GREATEST 夾住 0：已經領用掉的部分無法再扣回，
  // 與 reverseStockQtyOnInboundDelete 的處理一致，不讓庫存變成負數。
  adjustItemMasterStock: `
    UPDATE item_master SET stock_qty = GREATEST(COALESCE(stock_qty, 0) + $1::integer, 0)
    WHERE id = $2::integer
    RETURNING id, stock_qty`,

  // --- 進貨明細更換品項（見 src/utils/inboundItemChange.js）----------------
  // 品項選錯時，明細、資產、兩個品項的庫存在同一個交易一起改。
  // 每一支都帶上原品項當條件：有人剛改過就改不到，由 expectRows 整批退回。
  fetchInboundItemChangeInfo: `
    SELECT ii.id AS inbound_item_id, a.id AS asset_id, a.status AS asset_status, a.item_master_id AS asset_master_id,
      (SELECT COUNT(*) FROM outbound_items oi WHERE UPPER(TRIM(oi.sn)) = UPPER(TRIM(ii.sn)))::int AS outbound,
      (SELECT COUNT(*) FROM repair_items ri WHERE UPPER(TRIM(ri.sn)) = UPPER(TRIM(ii.sn)))::int AS repair,
      (SELECT COUNT(*) FROM item_lab_assignments la WHERE la.asset_id = a.id)::int AS lab
    FROM inbound_items ii
    LEFT JOIN assets a ON TRIM(COALESCE(ii.sn, '')) <> '' AND UPPER(TRIM(a.sn)) = UPPER(TRIM(ii.sn))
    WHERE ii.id = ANY($1::int[])
    ORDER BY ii.id`,
  changeInboundItemMaster: changeInboundItemMasterSql('COMPLETED'),
  changeDraftInboundItemMaster: changeInboundItemMasterSql('DRAFT'),
  // 資產可能已經先在設備列表改成正確的品項了，那也算數；是其他品項就不動。
  // 出貨、維修、借測過的不改：庫存早已從原品項扣掉。
  changeInboundAssetMaster: `
    UPDATE assets a SET item_master_id = $2::integer, updated_at = CURRENT_TIMESTAMP
    WHERE UPPER(TRIM(a.sn)) = UPPER(TRIM($1)) AND a.item_master_id IN ($2::integer, $3::integer)
      AND a.status = 'ACTIVE'
      AND NOT EXISTS (SELECT 1 FROM outbound_items oi WHERE UPPER(TRIM(oi.sn)) = UPPER(TRIM(a.sn)))
      AND NOT EXISTS (SELECT 1 FROM repair_items ri WHERE UPPER(TRIM(ri.sn)) = UPPER(TRIM(a.sn)))
      AND NOT EXISTS (SELECT 1 FROM item_lab_assignments la WHERE la.asset_id = a.id)
    RETURNING a.id, a.sn`,
  // 耗材：扣掉已排入出貨（PENDING）的之後還夠才扣
  takeAvailableItemMasterStock: `
    UPDATE item_master i SET stock_qty = COALESCE(i.stock_qty, 0) - $1::integer
    WHERE i.id = $2::integer
      AND COALESCE(i.stock_qty, 0) - COALESCE((
        SELECT SUM(oi.quantity) FROM outbound_items oi JOIN outbound_requests r ON r.id = oi.request_id
        WHERE oi.item_id = i.id AND r.status = 'PENDING'), 0) >= $1::integer
    RETURNING i.id, i.stock_qty`,

  // --- 刪除進貨單（畫面版，與 scripts/delete-inbound-order.mjs 同一套規則）---
  // 這批貨若已經流出去就不該用「刪除進貨單」處理，應走退貨或報廢。
  // 逐一算出每支序號被動用的痕跡，有任何一項就擋下來。
  fetchInboundAssetUsage: `
    SELECT a.id, TRIM(a.sn) AS sn,
      (SELECT COUNT(*) FROM outbound_items oi WHERE TRIM(oi.sn) = TRIM(a.sn))::int AS outbound,
      (SELECT COUNT(*) FROM repair_items ri WHERE TRIM(ri.sn) = TRIM(a.sn))::int AS repair,
      (SELECT COUNT(*) FROM item_lab_assignments la WHERE la.asset_id = a.id)::int AS lab,
      (SELECT COUNT(*) FROM assets x
        WHERE TRIM(LOWER(x.custom_attributes->>'server_sn')) = TRIM(LOWER(a.sn)))::int AS mounted
    FROM assets a
    WHERE TRIM(a.sn) = ANY($1::text[])
    ORDER BY a.sn`,

  deleteAssetsBySnList: `
    DELETE FROM assets WHERE TRIM(sn) = ANY($1::text[]) RETURNING id`,

  // 明細由外鍵連動刪除
  deleteInboundOrderById: `
    DELETE FROM inbound_orders WHERE id = $1::integer RETURNING id, order_no`,
  updatePurchaseRecordStatus: `UPDATE purchase_records SET received_quantity = COALESCE(received_quantity, 0) + $1, status = CASE WHEN COALESCE(received_quantity, 0) + $1 >= quantity THEN 'COMPLETED' ELSE 'PARTIAL' END, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
  fetchInboundList: `
    SELECT io.*,
      COALESCE(io.order_date, io.created_at::date) AS effective_date,
      p.name as partner_name,
      u.full_name as creator_name,
      (SELECT COUNT(*) FROM inbound_items ii WHERE ii.inbound_order_id = io.id) as item_count,
           -- 明細的類型／廠牌／型號／規格／序號，列表上用品項搜尋找單號（utils/itemSearch.js）
           (SELECT COALESCE(json_agg(json_build_object('type', im.type, 'brand', im.brand, 'model', im.model,
                     'spec', im.specification, 'sn', x.sn, 'qty', x.quantity) ORDER BY x.id), '[]'::json)
            FROM inbound_items x LEFT JOIN item_master im ON im.id = x.item_id
            WHERE x.inbound_order_id = io.id) AS item_lines,
      (SELECT pr.project_name FROM inbound_items ii
       JOIN purchase_records pr ON ii.purchase_record_id = pr.id
       WHERE ii.inbound_order_id = io.id AND pr.project_name IS NOT NULL LIMIT 1) as project_name
    FROM inbound_orders io
    LEFT JOIN partners p ON io.partner_id = p.id
    LEFT JOIN users u ON io.creator_id = u.id
    ORDER BY io.created_at DESC`,
  fetchInboundItems: `
      SELECT ii.*, im.specification, im.brand, im.model, im.type, c.name as category_name, pr.order_no as po_order_no,
             -- 待確認的單還沒有資產，訂單來源記在明細上
             CASE WHEN io.status = 'DRAFT' THEN ii.order_source
                  ELSE a.custom_attributes->>'order_source' END AS order_source,
             -- 備註同理：待確認讀明細；已進貨讀資產（之後在硬體／設備列表改的會反映），耗材沒有資產就讀明細
             CASE WHEN io.status = 'DRAFT' THEN ii.remarks
                  ELSE COALESCE(NULLIF(TRIM(a.remarks), ''), ii.remarks) END AS remarks
      FROM inbound_items ii 
      JOIN inbound_orders io ON io.id = ii.inbound_order_id
      LEFT JOIN item_master im ON ii.item_id = im.id 
      LEFT JOIN categories c ON im.category_id = c.id 
      LEFT JOIN purchase_records pr ON ii.purchase_record_id = pr.id
      -- 訂單來源存在資產上，明細要能一眼看出哪幾筆還沒填
      LEFT JOIN assets a ON ii.sn IS NOT NULL AND TRIM(ii.sn) <> ''
        AND UPPER(TRIM(a.sn)) = UPPER(TRIM(ii.sn))
      WHERE ii.inbound_order_id = $1
      -- 沒有 ORDER BY 時回的是堆積順序：某一列被 UPDATE 過就會跑到最後面，
      -- 明細看起來像是「改完不見了」。固定以建立順序呈現。
      ORDER BY ii.id`,

  // MainLayout.jsx (使用上方已定義的同名查詢)

  // Inventory.jsx

  // Partners.jsx
  fetchPartners: `SELECT id, partner_type as type, name, contact_person as contact, phone, address, project_info, COALESCE(is_active, TRUE) as is_active FROM partners ORDER BY name ASC, contact_person ASC, id DESC`,
  insertPartner: `INSERT INTO partners (partner_type, name, contact_person, phone, address, project_info, is_active) VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
  updatePartner: `UPDATE partners SET partner_type = $1, name = $2, contact_person = $3, phone = $4, address = $5, project_info = $6 WHERE id = $7`,
  checkDuplicatePartner: `SELECT id FROM partners WHERE partner_type = $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2)) AND LOWER(TRIM(contact_person)) = LOWER(TRIM($3))`,
  checkDuplicatePartnerForUpdate: `SELECT id FROM partners WHERE partner_type = $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2)) AND LOWER(TRIM(contact_person)) = LOWER(TRIM($3)) AND id != $4`,
  updatePartnerActive: `UPDATE partners SET is_active = $1 WHERE id = $2`,
  deletePartner: `DELETE FROM partners WHERE id = $1`,
  migratePartnersActive: `ALTER TABLE partners ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE`,
  migratePartnersAddress: `ALTER TABLE partners ADD COLUMN IF NOT EXISTS address TEXT`,
  migratePartnersProjectInfo: `ALTER TABLE partners ADD COLUMN IF NOT EXISTS project_info TEXT`,
  initPartnersActive: `UPDATE partners SET is_active = TRUE WHERE is_active IS NULL`,

  // Settings.jsx
  fetchUsers: `SELECT id, username, role, full_name, is_active, menu_access FROM users ORDER BY id ASC`,
  updateUserActive: `UPDATE users SET is_active = $1 WHERE id = $2`,
  deleteUser: `DELETE FROM users WHERE id = $1`,
  updateUserAccess: `UPDATE users SET menu_access = $1::jsonb WHERE id = $2`,
  fetchUserById: `SELECT id, username, role, full_name, is_active FROM users WHERE id = $1`,
  fetchUserByUsername: `SELECT id, username, role, full_name, is_active FROM users WHERE LOWER(username) = LOWER($1)`,

  // Hardware / NIC Registration & List
  fetchNicBrands: `
    SELECT MIN(i.id) AS id, i.brand AS name
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '硬體'
      AND EXISTS (SELECT 1 FROM assets a WHERE a.item_master_id = i.id)
      AND NULLIF(TRIM(COALESCE(i.brand, '')), '') IS NOT NULL
    GROUP BY i.brand
    ORDER BY i.brand ASC
  `,
  fetchHwBrands: `
    SELECT MIN(i.id) AS id, i.brand AS name
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '硬體'
      AND EXISTS (SELECT 1 FROM assets a WHERE a.item_master_id = i.id)
      AND NULLIF(TRIM(COALESCE(i.brand, '')), '') IS NOT NULL
      
    GROUP BY i.brand
    ORDER BY i.brand ASC
  `,
  fetchHwTypes: `
    SELECT MIN(i.id) AS id, i.type AS name
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '硬體'
      AND EXISTS (SELECT 1 FROM assets a WHERE a.item_master_id = i.id)
      AND NULLIF(TRIM(COALESCE(i.type, '')), '') IS NOT NULL
      
    GROUP BY i.type
    ORDER BY i.type ASC
  `,
  fetchNicTypesByBrand: `
    SELECT MIN(i.id) AS id, i.type AS name
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '硬體'
      AND EXISTS (SELECT 1 FROM assets a WHERE a.item_master_id = i.id)
      AND NULLIF(TRIM(COALESCE(i.type, '')), '') IS NOT NULL
    GROUP BY i.type
    ORDER BY i.type ASC
  `,
  fetchHwModelsByBrand: `
    SELECT MIN(i.id) AS id, i.model AS name
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '硬體'
      AND EXISTS (SELECT 1 FROM assets a WHERE a.item_master_id = i.id)
      AND NULLIF(TRIM(COALESCE(i.model, '')), '') IS NOT NULL
      AND UPPER(TRIM(COALESCE(i.brand, ''))) = UPPER(TRIM(COALESCE($1, '')))
    GROUP BY i.model
    ORDER BY i.model ASC
  `,
  fetchNicModelsByBrandType: `
      SELECT DISTINCT m.name FROM item_models m 
      LEFT JOIN item_brands b ON m.brand_id = b.id
      LEFT JOIN item_types t ON m.type_id = t.id
      LEFT JOIN item_brands tb ON t.brand_id = tb.id
      WHERE (LOWER(b.name) = LOWER($1) OR LOWER(tb.name) = LOWER($1))
        AND (b.category_id = (SELECT id FROM categories WHERE name = '硬體') OR t.category_id = (SELECT id FROM categories WHERE name = '硬體'))
      ORDER BY m.name ASC`,
  fetchNicSpecByBrandTypeModel: `
      SELECT specification FROM item_master WHERE UPPER(TRIM(REGEXP_REPLACE(COALESCE(brand, ''), '[[:space:]]+', ' ', 'g'))) = UPPER(TRIM(REGEXP_REPLACE(COALESCE($1, ''), '[[:space:]]+', ' ', 'g'))) AND UPPER(TRIM(REGEXP_REPLACE(COALESCE(type, ''), '[[:space:]]+', ' ', 'g'))) = UPPER(TRIM(REGEXP_REPLACE(COALESCE($2, ''), '[[:space:]]+', ' ', 'g'))) AND UPPER(TRIM(REGEXP_REPLACE(COALESCE(model, ''), '[[:space:]]+', ' ', 'g'))) = UPPER(TRIM(REGEXP_REPLACE(COALESCE($3, ''), '[[:space:]]+', ' ', 'g'))) AND category_id = (SELECT id FROM categories WHERE name = '硬體') LIMIT 1`,
    fetchNicListByType: `
      SELECT a.*, i.specification, i.type, i.brand, i.model, i.unit, 
      -- 目前借出中的借用單號，供列表在狀態底下顯示（已歸還的單不列入）
      (SELECT string_agg(DISTINCT r.request_no, ', ' ORDER BY r.request_no)
       FROM outbound_items oi JOIN outbound_requests r ON oi.request_id = r.id
       WHERE r.request_type = 'LEND' AND r.status = 'SHIPPED'
         AND a.sn IS NOT NULL AND a.sn <> '' AND oi.sn = a.sn) as lent_request_no,
             a.custom_attributes->>'server_sn' as server_sn,
             s.client as server_client, s.location as server_location,
             s.hostname as server_hostname, s.os as server_os, s.nic as server_nic,
             s.custom_attributes as server_custom_attributes,
             s.custom_attributes->>'end_user' as server_end_user,
             -- 掛載的伺服器序號是否真的對應到系統中的資產。
             -- 供清單標示「掛載於不存在的設備」；之後掛到存在的設備即自動恢復。
             (s.id IS NOT NULL) as server_exists,
             COALESCE(a.custom_attributes->>'contact_person', p.contact_person) as partner_contact,
             COALESCE(a.custom_attributes->>'contact_phone', p.phone) as partner_phone
      FROM assets a 
      JOIN item_master i ON a.item_master_id = i.id 
      LEFT JOIN assets s ON (TRIM(LOWER(a.custom_attributes->>'server_sn')) = TRIM(LOWER(s.sn)) AND s.sn IS NOT NULL AND s.sn != '')
      LEFT JOIN partners p ON a.client = p.name AND (
        (a.custom_attributes->>'contact_person' IS NOT NULL AND p.contact_person = a.custom_attributes->>'contact_person') OR
        (a.custom_attributes->>'contact_person' IS NULL AND p.id = (
             SELECT MIN(id) FROM partners WHERE name = a.client
        ))
      )
      WHERE i.category_id = (SELECT id FROM categories WHERE name = '硬體') AND i.type = $1
      ORDER BY a.id DESC`,
  fetchNicList: `
      SELECT a.*, i.specification, i.type, i.brand, i.model, i.unit, 
      -- 目前借出中的借用單號，供列表在狀態底下顯示（已歸還的單不列入）
      (SELECT string_agg(DISTINCT r.request_no, ', ' ORDER BY r.request_no)
       FROM outbound_items oi JOIN outbound_requests r ON oi.request_id = r.id
       WHERE r.request_type = 'LEND' AND r.status = 'SHIPPED'
         AND a.sn IS NOT NULL AND a.sn <> '' AND oi.sn = a.sn) as lent_request_no,
             a.custom_attributes->>'server_sn' as server_sn,
             s.client as server_client, s.location as server_location,
             s.hostname as server_hostname, s.os as server_os, s.nic as server_nic,
             s.custom_attributes as server_custom_attributes,
             s.custom_attributes->>'end_user' as server_end_user,
             -- 掛載的伺服器序號是否真的對應到系統中的資產。
             -- 供清單標示「掛載於不存在的設備」；之後掛到存在的設備即自動恢復。
             (s.id IS NOT NULL) as server_exists,
             COALESCE(a.custom_attributes->>'contact_person', p.contact_person) as partner_contact,
             COALESCE(a.custom_attributes->>'contact_phone', p.phone) as partner_phone
      FROM assets a 
      JOIN item_master i ON a.item_master_id = i.id 
      LEFT JOIN assets s ON (TRIM(LOWER(a.custom_attributes->>'server_sn')) = TRIM(LOWER(s.sn)) AND s.sn IS NOT NULL AND s.sn != '')
      LEFT JOIN partners p ON a.client = p.name AND (
        (a.custom_attributes->>'contact_person' IS NOT NULL AND p.contact_person = a.custom_attributes->>'contact_person') OR
        (a.custom_attributes->>'contact_person' IS NULL AND p.id = (
             SELECT MIN(id) FROM partners WHERE name = a.client
        ))
      )
      WHERE i.category_id = (SELECT id FROM categories WHERE name = '硬體')
      ORDER BY a.id DESC`,
  updateNicDetails: `UPDATE assets SET sn = $1, client = $2, location = $3, custom_attributes = (CASE WHEN custom_attributes IS NOT NULL AND jsonb_typeof(custom_attributes) = 'object' THEN custom_attributes ELSE '{}'::jsonb END) || jsonb_build_object('server_sn', $4::text, 'order_source', $5::text, 'project_name', $8::text, 'end_user', $10::text), hostname = $6, ownership = COALESCE($9, 'FOR_SALE'), remarks = $11 WHERE id = $7`,
  updateAssetProjectName: `UPDATE assets SET custom_attributes = COALESCE(custom_attributes, '{}'::jsonb) || jsonb_build_object('project_name', $1::text) WHERE id = $2`,
  updateNicSn: `UPDATE assets SET sn = $1 WHERE id = $2`,
  findAssetBySn: `SELECT id FROM assets WHERE TRIM(LOWER(sn)) = TRIM(LOWER($1))`,
  deleteCustomAttributeKey: `UPDATE assets SET custom_attributes = custom_attributes - $1 WHERE custom_attributes ? $1`,
  fetchAssetDetailBySN: `
    SELECT a.*, i.specification, i.type, i.brand, i.model, i.unit, c.name as category_name,
    (SELECT json_agg(json_build_object(
        'item_master_id', comp.item_master_id, 
        'brand', comp.brand, 
        'model', comp.model, 
        'sn', comp.sn, 
        'type', comp.type, 
        'specification', comp.specification
      ) ORDER BY NULLIF(comp.model, '') ASC NULLS LAST, NULLIF(comp.brand, '') ASC NULLS LAST, comp.sn) 
     FROM (
       SELECT ha.item_master_id, COALESCE(hi.brand, '') as brand, COALESCE(hi.model, '') as model, ha.sn, COALESCE(hi.type, '') as type, COALESCE(hi.specification, '') as specification
       FROM assets ha 
       LEFT JOIN item_master hi ON ha.item_master_id = hi.id 
       WHERE ha.custom_attributes->>'server_sn' IS NOT NULL 
         AND a.sn IS NOT NULL AND a.sn != ''
         AND TRIM(LOWER(ha.custom_attributes->>'server_sn')) = TRIM(LOWER(a.sn))
       UNION
       SELECT NULL::integer as item_master_id, '' as brand, '' as model, TRIM(elem) as sn, '硬體' as type, '' as specification
       FROM regexp_split_to_table(COALESCE(a.custom_attributes->>'mounted_hw_sns', ''), '[,，\\s\\n]+') elem
       WHERE TRIM(elem) != ''
         AND NOT EXISTS (
           SELECT 1 FROM assets ex 
           WHERE ex.custom_attributes->>'server_sn' IS NOT NULL 
             AND a.sn IS NOT NULL AND a.sn != ''
             AND TRIM(LOWER(ex.custom_attributes->>'server_sn')) = TRIM(LOWER(a.sn))
             AND TRIM(LOWER(ex.sn)) = TRIM(LOWER(elem))
         )
     ) comp) as components,
    ${MOUNTED_CONSUMABLES_SQL}
    FROM assets a 
    JOIN item_master i ON a.item_master_id = i.id 
    LEFT JOIN categories c ON i.category_id = c.id 
    WHERE TRIM(LOWER(a.sn)) = TRIM(LOWER($1))
  `,
  
  // Outbound Workflow
  countOutboundRequests: `WITH seqs AS (SELECT CAST(SUBSTRING(request_no FROM '-([0-9]+)$') AS INTEGER) as sq FROM outbound_requests WHERE request_no LIKE $1 || '%') SELECT s.val as count FROM generate_series(1, 1000) as s(val) WHERE NOT EXISTS (SELECT 1 FROM seqs WHERE seqs.sq = s.val) ORDER BY s.val ASC LIMIT 1`,
  insertOutboundRequest: `INSERT INTO outbound_requests (request_no, customer, location, shipping_date, status, creator_id, contact_info, request_type, expected_return_date) VALUES ($1, $2, $3, $4, 'PENDING', $5, $6, $7, $8) RETURNING id`,
  insertOutboundRequestWithProject: `INSERT INTO outbound_requests (request_no, customer, location, shipping_date, status, creator_id, contact_info, request_type, expected_return_date, project_name) VALUES ($1, $2, $3, $4, 'PENDING', $5, $6, $7, $8, $9) RETURNING id`,
  updateOutboundRequestProjectName: `UPDATE outbound_requests SET project_name = $1 WHERE id = $2`,
  migrateOutboundProjectName: `ALTER TABLE outbound_requests ADD COLUMN IF NOT EXISTS project_name VARCHAR(100);`,
  updateAssetProjectAndClientBySn: `UPDATE assets SET custom_attributes = jsonb_set(COALESCE(custom_attributes, '{}'::jsonb), '{project_name}', to_jsonb($1::text)), client = COALESCE($2, client) WHERE sn IS NOT NULL AND TRIM(sn) = TRIM($3)`,
  updateMountedHardwareProjectAndClient: `UPDATE assets SET custom_attributes = jsonb_set(COALESCE(custom_attributes, '{}'::jsonb), '{project_name}', to_jsonb($1::text)), client = COALESCE($2, client) WHERE custom_attributes->>'server_sn' IS NOT NULL AND TRIM(custom_attributes->>'server_sn') = TRIM($3)`,
  // --- 更正出貨地點（已出貨的單也能改；見 utils/dnLocationFix.js） ---
  // 單頭：回傳改之前的地點，事件紀錄寫「從什麼改成什麼」
  fixOutboundRequestLocation: `
    UPDATE outbound_requests r SET location = $1
    FROM outbound_requests prev
    WHERE prev.id = r.id AND r.id = $2::integer
    RETURNING r.id, prev.location AS old_location`,
  // 品項的發送位置：原本跟單頭一樣的才改（個別指定別處的不動）
  fixOutboundItemsLocation: `
    UPDATE outbound_items SET location = $1
    WHERE request_id = $2::integer AND COALESCE(TRIM(location), '') = COALESCE(TRIM($3), '')
    RETURNING id, sn`,
  // 單上有序號、還在客戶端（已出貨）且地點還是舊地點的資產
  fixShippedAssetsLocation: `
    UPDATE assets a SET location = $1, updated_at = CURRENT_TIMESTAMP
    FROM outbound_items oi
    WHERE oi.request_id = $2::integer AND oi.sn IS NOT NULL AND TRIM(oi.sn) <> ''
      AND TRIM(a.sn) = TRIM(oi.sn) AND a.status = 'SHIPPED'
      AND COALESCE(TRIM(a.location), '') = COALESCE(TRIM($3), '')
    RETURNING a.id, a.sn`,
  // ISO 27001 設備攜出入單（見 utils/isoEquipmentForm.js）：一個月內設備的進出，
  // 只算類別為「設備」的（硬體、耗材不列），一台設備一列、列出序號；
  // 沒有序號的（例如數量 3 的進貨明細）依數量展開成多列，序號留空。
  //   進貨單（已進貨）＝攜入／進貨／供應商；出貨單（已出貨）＝攜出／出貨／客戶
  //     （換貨單產生的出貨單＝換貨、維修以庫存換貨產生的＝維修換貨）；
  //   借用單借出＝攜出／借出／客戶；借用單歸還＝攜入／歸還／客戶；
  //   換貨單換回＝攜入／換貨／客戶；
  //   客戶送修：現場取回＝攜入／維修取回／客戶、完工交回＝攜出／維修完工／客戶
  //     （以庫存換貨的單，故障機留在公司，沒有交回）；
  //   送修原廠＝攜出／送修原廠／原廠、原廠返還＝攜入／原廠返還／原廠（內部維修也算）
  // $1 起日（含）、$2 迄日（不含），YYYY-MM-DD
  fetchEquipmentMovements: `
    WITH repair_dev AS (
      -- 維修單上的設備：品項以明細記的為準，沒記的從資產（序號）找回來
      SELECT ro.*, im.brand, im.model, im.specification,
             COALESCE(NULLIF(TRIM(ri.sn), ''), NULLIF(TRIM(a.sn), '')) AS dev_sn
      FROM repair_orders ro
      JOIN repair_items ri ON ri.repair_id = ro.id
      LEFT JOIN assets a ON a.id = ri.asset_id
        OR (ri.asset_id IS NULL AND ri.sn IS NOT NULL AND TRIM(a.sn) = TRIM(ri.sn))
      JOIN item_master im ON im.id = COALESCE(ri.item_master_id, a.item_master_id)
      JOIN categories c ON c.id = im.category_id
      WHERE c.name = '設備'
    ),
    mv AS (
      SELECT COALESCE(io.order_date, io.created_at::date) AS move_date, 'IN' AS direction, '進貨' AS reason, 1 AS src,
             COALESCE(p.name, '') AS vendor, im.brand, im.model, im.specification,
             NULLIF(TRIM(ii.sn), '') AS sn, ii.quantity AS qty
      FROM inbound_items ii
      JOIN inbound_orders io ON io.id = ii.inbound_order_id
      LEFT JOIN partners p ON p.id = io.partner_id
      JOIN item_master im ON im.id = ii.item_id
      JOIN categories c ON c.id = im.category_id
      WHERE io.status = 'COMPLETED' AND c.name = '設備'
      UNION ALL
      SELECT r.shipping_date, 'OUT',
             CASE WHEN EXISTS (SELECT 1 FROM exchange_orders e WHERE e.outbound_request_id = r.id) THEN '換貨'
                  WHEN EXISTS (SELECT 1 FROM repair_orders ro WHERE ro.swap_dn_no = r.request_no) THEN '維修換貨'
                  ELSE '出貨' END,
             2, COALESCE(r.customer, ''), im.brand, im.model, im.specification, NULLIF(TRIM(oi.sn), ''), oi.quantity
      FROM outbound_items oi
      JOIN outbound_requests r ON r.id = oi.request_id
      JOIN item_master im ON im.id = oi.item_id
      JOIN categories c ON c.id = im.category_id
      WHERE COALESCE(r.request_type, 'SALE') <> 'LEND' AND r.status IN ('SHIPPED', 'RETURNED') AND c.name = '設備'
      UNION ALL
      SELECT r.shipping_date, 'OUT', '借出', 3, COALESCE(r.customer, ''), im.brand, im.model, im.specification, NULLIF(TRIM(oi.sn), ''), oi.quantity
      FROM outbound_items oi
      JOIN outbound_requests r ON r.id = oi.request_id
      JOIN item_master im ON im.id = oi.item_id
      JOIN categories c ON c.id = im.category_id
      WHERE r.request_type = 'LEND' AND r.status IN ('SHIPPED', 'RETURNED') AND c.name = '設備'
      UNION ALL
      SELECT r.actual_return_date, 'IN', '歸還', 4, COALESCE(r.customer, ''), im.brand, im.model, im.specification, NULLIF(TRIM(oi.sn), ''), oi.quantity
      FROM outbound_items oi
      JOIN outbound_requests r ON r.id = oi.request_id
      JOIN item_master im ON im.id = oi.item_id
      JOIN categories c ON c.id = im.category_id
      WHERE r.request_type = 'LEND' AND r.status = 'RETURNED' AND r.actual_return_date IS NOT NULL AND c.name = '設備'
      UNION ALL
      -- 換貨單換回的設備（換出的走它產生的出貨單）
      SELECT e.exchange_date, 'IN', '換貨', 5, COALESCE(e.customer, ''), im.brand, im.model, im.specification, NULLIF(TRIM(x.sn), ''), x.quantity
      FROM exchange_items x
      JOIN exchange_orders e ON e.id = x.exchange_id
      JOIN item_master im ON im.id = x.item_id
      JOIN categories c ON c.id = im.category_id
      WHERE x.direction = 'IN' AND c.name = '設備'
      UNION ALL
      -- 維修：從客戶那裡取回
      SELECT on_site_date, 'IN', '維修取回', 6, COALESCE(customer_name, ''), brand, model, specification, dev_sn, 1
      FROM repair_dev WHERE NOT COALESCE(is_internal, FALSE) AND on_site_date IS NOT NULL
      UNION ALL
      SELECT send_oem_date, 'OUT', '送修原廠', 7, COALESCE(NULLIF(TRIM(supplier_name), ''), '原廠'), brand, model, specification, dev_sn, 1
      FROM repair_dev WHERE send_oem_date IS NOT NULL
      UNION ALL
      SELECT oem_return_date, 'IN', '原廠返還', 8, COALESCE(NULLIF(TRIM(supplier_name), ''), '原廠'), brand, model, specification, dev_sn, 1
      FROM repair_dev WHERE oem_return_date IS NOT NULL
      UNION ALL
      -- 維修完工交回客戶；以庫存換貨的單故障機留在公司，不算
      SELECT completion_date, 'OUT', '維修完工', 9, COALESCE(customer_name, ''), brand, model, specification, dev_sn, 1
      FROM repair_dev WHERE NOT COALESCE(is_internal, FALSE) AND status = 'COMPLETED' AND completion_date IS NOT NULL
        AND COALESCE(TRIM(swap_dn_no), '') = ''
    )
    SELECT move_date, direction, reason, vendor,
           COALESCE(brand, '') AS brand, COALESCE(model, '') AS model, COALESCE(specification, '') AS specification,
           COALESCE(sn, '') AS sn
    FROM mv
    CROSS JOIN LATERAL generate_series(1, CASE WHEN mv.sn IS NULL THEN GREATEST(COALESCE(mv.qty, 1), 1) ELSE 1 END) AS g(n)
    WHERE move_date >= $1::date AND move_date < $2::date
    ORDER BY move_date, src, vendor, brand, model, specification, sn`,
  // 借貨申請單預覽裡修改並儲存的內容（見 utils/lentPrintDraft.js）。
  // 以物件傳入：伺服器的參數過濾只處理字串，物件原樣轉成 JSON，注意事項裡的 ( ) ! 等字元才不會被刪掉
  fetchLentPrintDraft: `SELECT print_draft FROM outbound_requests WHERE id = $1::integer`,
  saveLentPrintDraft: `UPDATE outbound_requests SET print_draft = $1::jsonb WHERE id = $2::integer RETURNING id`,
  clearLentPrintDraft: `UPDATE outbound_requests SET print_draft = NULL WHERE id = $1::integer RETURNING id`,
  // 出貨單的 End-user：單頭記一份，單上的設備／硬體（含搭載的硬體）寫入資產的 End-user。
  // 資產的 End-user 有欄位與 custom_attributes 兩處（設備列表先讀欄位），兩處一起寫才不會顯示舊值。
  updateOutboundRequestEndUser: `UPDATE outbound_requests SET end_user = NULLIF(TRIM($1), '') WHERE id = $2::integer RETURNING id`,
  updateAssetEndUserBySn: `
    UPDATE assets SET end_user = $1::text,
      custom_attributes = COALESCE(custom_attributes, '{}'::jsonb) || jsonb_build_object('end_user', $1::text),
      updated_at = CURRENT_TIMESTAMP
    WHERE sn IS NOT NULL AND TRIM(sn) = TRIM($2)
    RETURNING id, sn`,
  updateMountedHardwareEndUser: `
    UPDATE assets SET end_user = $1::text,
      custom_attributes = COALESCE(custom_attributes, '{}'::jsonb) || jsonb_build_object('end_user', $1::text),
      updated_at = CURRENT_TIMESTAMP
    WHERE custom_attributes->>'server_sn' IS NOT NULL AND TRIM(custom_attributes->>'server_sn') = TRIM($2)
    RETURNING id, sn`,
  // 出貨單／借用單存檔時會順手改寫資產的客戶、End-user、專案、地點：
  // 寫入前先讀回這些序號（含搭載在它們底下的硬體）目前的值，事件紀錄才寫得出「變更前 → 變更後」
  fetchAssetSideFieldsForOutbound: `
    SELECT a.id, a.sn, c.name AS category_name, a.client, a.location,
           COALESCE(NULLIF(TRIM(a.end_user), ''), a.custom_attributes->>'end_user') AS end_user,
           a.custom_attributes->>'project_name' AS project_name,
           a.custom_attributes->>'server_sn' AS server_sn
    FROM assets a
    LEFT JOIN item_master i ON a.item_master_id = i.id
    LEFT JOIN categories c ON i.category_id = c.id
    WHERE (a.sn IS NOT NULL AND TRIM(a.sn) = ANY($1::text[]))
       OR (a.custom_attributes->>'server_sn' IS NOT NULL AND TRIM(a.custom_attributes->>'server_sn') = ANY($1::text[]))`,
  // 這位客戶用過的 End-user（資產上的與出貨單上的），新增出貨單時給建議
  fetchCustomerEndUsers: `
    SELECT DISTINCT eu AS end_user FROM (
      SELECT COALESCE(NULLIF(TRIM(a.end_user), ''), NULLIF(TRIM(a.custom_attributes->>'end_user'), '')) AS eu
      FROM assets a WHERE TRIM(LOWER(COALESCE(a.client, ''))) = TRIM(LOWER($1))
      UNION
      SELECT NULLIF(TRIM(r.end_user), '') FROM outbound_requests r WHERE TRIM(LOWER(COALESCE(r.customer, ''))) = TRIM(LOWER($1))
    ) x
    WHERE eu IS NOT NULL
    ORDER BY eu
    LIMIT 200`,
  checkProjectExistsByName: `SELECT id, project_no, name FROM projects WHERE TRIM(LOWER(name)) = TRIM(LOWER($1)) LIMIT 1`,
  insertOutboundItem: `INSERT INTO outbound_items (request_id, item_id, sn, quantity, location) VALUES ($1, $2, $3, $4, $5)`,
  // 掛在設備上、隨設備一起出的耗材（lab_asset_id = 那台設備）
  insertOutboundLabItem: `INSERT INTO outbound_items (request_id, item_id, sn, quantity, location, lab_asset_id) VALUES ($1, $2, NULL, $3, $4, $5)`,
  insertLendOutboundLabItem: `INSERT INTO outbound_items (request_id, item_id, sn, quantity, location, purpose, lab_asset_id) VALUES ($1, $2, NULL, $3, $4, COALESCE($5, '運作測試'), $6)`,
  insertLendOutboundItem: `INSERT INTO outbound_items (request_id, item_id, sn, quantity, location, purpose) VALUES ($1, $2, $3, $4, $5, COALESCE($6, '運作測試'))`,
  migrateOutboundItemPurpose: `ALTER TABLE outbound_items ADD COLUMN IF NOT EXISTS purpose VARCHAR(255) DEFAULT '運作測試'`,
  searchActiveAssetSNs: `
    SELECT a.id, a.sn, a.location, a.status,
           COALESCE(c.name, '硬體') as category_name, i.brand, i.model, i.type, i.specification, i.unit,
           -- 掛在哪台設備上（硬體才有）：出貨單的勾選視窗會把它標出來，隨設備一起出貨
           NULLIF(TRIM(a.custom_attributes->>'server_sn'), '') AS server_sn
    FROM assets a 
    JOIN item_master i ON a.item_master_id = i.id 
    LEFT JOIN categories c ON i.category_id = c.id 
    WHERE UPPER(TRIM(COALESCE(a.status, 'ACTIVE'))) = 'ACTIVE' AND a.sn IS NOT NULL AND TRIM(a.sn) != '' 
    ORDER BY a.sn ASC
  `,
  fetchActiveProjects: `SELECT project_no, name as project_name FROM projects WHERE status = 'IN_PROGRESS' ORDER BY created_at DESC`,
  fetchAssetsByProject: `
    SELECT a.*, i.specification, i.type, i.brand, i.model, i.unit, c.name as category_name,
    (SELECT json_agg(json_build_object(
        'item_master_id', ha.item_master_id, 
        'brand', hi.brand, 
        'model', hi.model, 
        'sn', ha.sn, 
        'type', hi.type, 
        'specification', hi.specification
      ) ORDER BY NULLIF(hi.model, '') ASC NULLS LAST, NULLIF(hi.brand, '') ASC NULLS LAST, ha.sn) 
     FROM assets ha JOIN item_master hi ON ha.item_master_id = hi.id 
     WHERE ha.custom_attributes->>'server_sn' IS NOT NULL 
     AND TRIM(ha.custom_attributes->>'server_sn') = TRIM(a.sn)) as components,
    ${MOUNTED_CONSUMABLES_SQL}
    FROM assets a 
    JOIN item_master i ON a.item_master_id = i.id 
    LEFT JOIN categories c ON i.category_id = c.id 
    WHERE a.status = 'ACTIVE' AND (
      a.custom_attributes->>'project_name' = $1 OR 
      a.custom_attributes->>'project_name' = split_part($1, ' ', 1) OR
      (POSITION(' ' IN $1) > 0 AND a.custom_attributes->>'project_name' = substring($1 from '^[^ ]+ (.*)$'))
    )
  `,
  // 只回銷貨單。借用單有自己的列表與自己的流程（預計歸還日、逾期、撤銷借出、
  // 歸還入庫），混在出貨單列表裡只會讓同一張單在兩個地方都能被「確認」，
  // 事件紀錄還會一邊記成 OUTBOUND、一邊記成 LENT，事後對不起來。
  fetchDNList: `
    SELECT r.*, u.full_name as creator_name, 
           (SELECT COUNT(*) FROM outbound_items WHERE request_id = r.id) as item_count,
           -- 明細的類型／廠牌／型號／規格／序號，列表上用品項搜尋找單號（utils/itemSearch.js）
           (SELECT COALESCE(json_agg(json_build_object('type', im.type, 'brand', im.brand, 'model', im.model,
                     'spec', im.specification, 'sn', x.sn, 'qty', x.quantity) ORDER BY x.id), '[]'::json)
            FROM outbound_items x LEFT JOIN item_master im ON im.id = x.item_id
            WHERE x.request_id = r.id) AS item_lines,
           COALESCE(r.project_name, 
             (SELECT a.custom_attributes->>'project_name' 
              FROM outbound_items oi 
              JOIN assets a ON oi.sn = a.sn 
              WHERE oi.request_id = r.id AND a.custom_attributes->>'project_name' IS NOT NULL 
              LIMIT 1)
           ) as project_name,
           -- 換貨單自動產生的出貨單，列表上標出來源
           (SELECT e.exchange_no FROM exchange_orders e WHERE e.outbound_request_id = r.id LIMIT 1) as exchange_no
    FROM outbound_requests r
    LEFT JOIN users u ON r.creator_id = u.id
    WHERE COALESCE(r.request_type, 'SALE') <> 'LEND'
    ORDER BY r.created_at DESC
  `,
  fetchLentRequests: `
    SELECT r.*, u.full_name as creator_name, 
           (SELECT COUNT(*) FROM outbound_items WHERE request_id = r.id) as item_count,
           COALESCE(r.project_name, 
             (SELECT a.custom_attributes->>'project_name' 
              FROM outbound_items oi 
              JOIN assets a ON oi.sn = a.sn 
              WHERE oi.request_id = r.id AND a.custom_attributes->>'project_name' IS NOT NULL 
              LIMIT 1)
           ) as project_name,
           (SELECT string_agg(COALESCE(oi.sn, '') || ' ' || COALESCE(im.model, '') || ' ' || COALESCE(im.brand, ''), ' ')
            FROM outbound_items oi
            JOIN item_master im ON oi.item_id = im.id
            WHERE oi.request_id = r.id) as searchable_items,
           -- 維修代用機：借給哪張維修單
           ro.repair_no as repair_no
    FROM outbound_requests r
    LEFT JOIN users u ON r.creator_id = u.id
    LEFT JOIN repair_orders ro ON ro.id = r.repair_id
    WHERE r.request_type = 'LEND' AND r.status IN ('PENDING', 'SHIPPED', 'RETURNED')
    ORDER BY r.created_at DESC, r.expected_return_date ASC NULLS LAST
  `,
  fetchDNItems: `
    SELECT oi.*, i.brand, i.model, i.specification, i.type, i.unit, c.name as category_name,
           a.system_date, a.customer_warranty_expire, a.warranty_expire, a.installed_date, a.shipping_date,
           a.custom_attributes->>'project_name' as asset_project_name,
           a.id AS asset_id,
           -- 搭載硬體：搭在哪一台設備上（交貨簽收單只列設備本身，搭載的不另列）
           NULLIF(TRIM(a.custom_attributes->>'server_sn'), '') AS mounted_on_sn,
           -- 掛載耗材：掛在哪一台設備上（lab_asset_id 由 oi.* 帶出）
           lad.sn AS lab_device_sn
    FROM outbound_items oi
    LEFT JOIN item_master i ON oi.item_id = i.id
    LEFT JOIN categories c ON i.category_id = c.id
    LEFT JOIN assets a ON oi.sn = a.sn
    LEFT JOIN assets lad ON lad.id = oi.lab_asset_id
    WHERE oi.request_id = $1
    ORDER BY oi.id ASC
  `,
  checkItemStock: `SELECT stock_qty FROM item_master WHERE id = $1`,
  checkAssetActive: `SELECT status FROM assets WHERE sn = $1`,
  // 單據作業順帶改寫的資產欄位（客戶、地點、End-user、專案、日期）：交易前後各讀一次比對，
  // 事件紀錄寫「變更前 → 變更後」（見 utils/assetFieldSnapshot.js）。含搭載在這些序號上的硬體。
  fetchAssetFieldSnapshotBySns: `
    SELECT TRIM(a.sn) AS sn, a.client, a.location,
           COALESCE(NULLIF(TRIM(a.end_user), ''), NULLIF(TRIM(a.custom_attributes->>'end_user'), '')) AS end_user,
           a.custom_attributes->>'project_name' AS project_name,
           a.installed_date, a.shipping_date, a.customer_warranty_expire,
           c.name AS category_name
    FROM assets a
    LEFT JOIN item_master i ON i.id = a.item_master_id
    LEFT JOIN categories c ON c.id = i.category_id
    WHERE a.sn IS NOT NULL AND TRIM(a.sn) <> ''
      AND (UPPER(TRIM(a.sn)) IN (SELECT UPPER(TRIM(x)) FROM unnest($1::text[]) AS x)
        OR UPPER(TRIM(a.custom_attributes->>'server_sn')) IN (SELECT UPPER(TRIM(x)) FROM unnest($1::text[]) AS x))`,
  // 加上 RETURNING id：namedQuery 只回 { success, rows }，沒有 rowCount。
  // 沒有 RETURNING 的話，庫存不足被 WHERE 擋掉時仍會回報成功，等於默默沒扣到。
  updateStockQtyOnOutbound: `UPDATE item_master SET stock_qty = stock_qty - $1 WHERE id = $2 AND stock_qty >= $1 RETURNING id`,
  // 撤銷出貨：扣掉的庫存加回來
  updateStockQtyOnOutboundRevert: `UPDATE item_master SET stock_qty = COALESCE(stock_qty, 0) + $1 WHERE id = $2 RETURNING id`,
  // 借用單確認借出：扣庫存的同時記為借出在外，歸還時才知道要加回多少
  updateStockQtyOnLendOut: `UPDATE item_master SET stock_qty = stock_qty - $1, lent_qty = COALESCE(lent_qty, 0) + $1 WHERE id = $2 AND stock_qty >= $1 RETURNING id`,
  // 借用單登記歸還：數量回到庫存。lent_qty 以 GREATEST 夾住下限，
  // 避免歷史資料（本功能上線前就已借出、未回填到的單據）把借出中減成負數。
  updateStockQtyOnLendReturn: `UPDATE item_master SET stock_qty = stock_qty + $1, lent_qty = GREATEST(COALESCE(lent_qty, 0) - $1, 0) WHERE id = $2 RETURNING id`,
  // 回傳改之前的狀態：歸還、撤銷借出要把設備自己的「借出 ➔ 在庫」記進歷程
  updateAssetStatusAndLocationBySn: `
    UPDATE assets a SET status = $1, location = $2
    FROM assets prev
    WHERE prev.id = a.id AND a.sn = $3
    RETURNING a.id, a.sn, prev.status AS old_status`,
  updateAssetStatusLocationAndShippingDateBySn: `UPDATE assets SET status = $1, location = $2, shipping_date = $3 WHERE sn = $4`,
  updateAssetStatusLocationAndInstalledDateBySn: `UPDATE assets SET status = $1, location = $2, installed_date = $3, shipping_date = $3, ${CUST_WARRANTY_ON_INSTALL('$3::date')} WHERE sn = $4`,
  updateMountedHardwareShippingDate: `UPDATE assets SET shipping_date = $1 WHERE custom_attributes->>'server_sn' = $2`,
  updateMountedHardwareInstalledAndShippingDate: `UPDATE assets SET installed_date = $1, shipping_date = $1, ${CUST_WARRANTY_ON_INSTALL('$1::date')} WHERE custom_attributes->>'server_sn' = $2`,
  // 撤銷出貨（出貨單退回待出貨）：上面兩支的反向。
  // 只撤銷「目前還是已出貨」的資產：之後若已維修、換貨或歸還，0 筆異動，交易以 expectRows 擋下。
  // 安裝日期、出貨日期是這次出貨寫的（等於出貨日期 $2）才清掉；客戶保固到期是依安裝日期
  // 自動算的（有填客戶保固年）才一併清掉，手動填的保留。出貨前原本的值沒有留，無法還原。
  // SET 裡讀到的都是改之前的值；回傳改之前的狀態給事件紀錄用
  revertShippedAssetBySn: `
    UPDATE assets a SET status = 'ACTIVE', location = '',
      installed_date = CASE WHEN a.installed_date = $2::date THEN NULL ELSE a.installed_date END,
      shipping_date = CASE WHEN a.shipping_date = $2::date THEN NULL ELSE a.shipping_date END,
      customer_warranty_expire = CASE WHEN a.customer_warranty_years IS NOT NULL AND a.installed_date = $2::date
                                      THEN NULL ELSE a.customer_warranty_expire END,
      updated_at = CURRENT_TIMESTAMP
    FROM assets prev
    WHERE prev.id = a.id AND a.sn = $1 AND a.status = 'SHIPPED'
    RETURNING a.id, a.sn, prev.status AS old_status`,
  revertMountedHardwareShipDates: `
    UPDATE assets SET
      installed_date = CASE WHEN installed_date = $1::date THEN NULL ELSE installed_date END,
      shipping_date = CASE WHEN shipping_date = $1::date THEN NULL ELSE shipping_date END,
      customer_warranty_expire = CASE WHEN customer_warranty_years IS NOT NULL AND installed_date = $1::date
                                      THEN NULL ELSE customer_warranty_expire END
    WHERE custom_attributes->>'server_sn' = $2`,
  updateAssetShippingDate: `UPDATE assets SET shipping_date = $1 WHERE id = $2`,
  // 設備／硬體編輯視窗的日期與保固：進貨日期、安裝日期、兩種保固年數與到期日，
  // 以及一次延保 ($8)、二次延保 ($9) 到期日。
  // 有選年數時到期日由這裡算（畫面只是預覽），沒選就存畫面上手動填的到期日。
  // 另外一支而不是併進 updateAssetDetails：那支 RMA 換貨也在用，參數個數不能動。
  updateAssetWarrantyInfo: `
    UPDATE assets SET
      stock_date = $1::date,
      installed_date = $2::date,
      warranty_years = $3::smallint,
      warranty_expire = ${WARRANTY_FROM_YEARS('$1::date', '$3::smallint', '$4::date')},
      customer_warranty_years = $5::smallint,
      customer_warranty_expire = ${WARRANTY_FROM_YEARS('$2::date', '$5::smallint', '$6::date')},
      ews1_expire = $8::date,
      ews2_expire = $9::date,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = $7::integer
    RETURNING id, stock_date, installed_date, warranty_years, warranty_expire, customer_warranty_years, customer_warranty_expire, ews1_expire, ews2_expire`,
  updateAssetShippingDateBySn: `UPDATE assets SET shipping_date = $1 WHERE sn = $2`,
  updateOutboundRequestStatus: `UPDATE outbound_requests SET status = $1 WHERE id = $2`,
  updateOutboundRequestReturned: `UPDATE outbound_requests SET status = 'RETURNED', actual_return_date = $2 WHERE id = $1`,
  // 延長借用單的預計歸還日。只限借出中的借用單 —— 待借出的走編輯，已歸還的沒有意義。
  // 交易以 expectRows 把關：單若剛被歸還就改不到，整批退回。
  extendLentExpectedReturnDate: `
    UPDATE outbound_requests SET expected_return_date = $1::date
    WHERE id = $2::integer AND request_type = 'LEND' AND status = 'SHIPPED'
    RETURNING id, expected_return_date`,
  // 編輯借用單：只有「待借出」的單據可以改，已出庫的內容改了會與實際庫存不符。
  // 狀態條件寫在 SQL 裡，就算畫面漏擋也不會改到已出庫的單。
  updateOutboundRequestHeader: `
    UPDATE outbound_requests SET
      customer = $1, location = $2, shipping_date = $3,
      contact_info = $4, expected_return_date = $5, project_name = $6
    WHERE id = $7 AND status = 'PENDING'
    RETURNING id`,
  // 編輯時整批換掉明細：逐筆比對差異在這個資料量下不划算，也容易漏。
  // 與新的明細寫入放在同一個交易中，不會出現刪掉舊的卻沒寫進新的。
  deleteOutboundItemsByRequest: `DELETE FROM outbound_items WHERE request_id = $1`,
  deleteOutboundRequest: `DELETE FROM outbound_requests WHERE id = $1`,
  migrateOutboundSignedDoc: `ALTER TABLE outbound_requests ADD COLUMN IF NOT EXISTS signed_doc_url TEXT; ALTER TABLE outbound_requests ADD COLUMN IF NOT EXISTS signed_doc_name TEXT;`,
  updateOutboundSignedDoc: `UPDATE outbound_requests SET signed_doc_url = $1, signed_doc_name = $2 WHERE id = $3`,
  removeOutboundSignedDoc: `UPDATE outbound_requests SET signed_doc_url = NULL, signed_doc_name = NULL WHERE id = $1`,
  
  // --- Projects ---
  fetchProjects: `SELECT * FROM projects ORDER BY created_at DESC`,
  countProjectsByPrefix: `SELECT COUNT(*) as count FROM projects WHERE project_no LIKE $1 || '%'`,
  createProject: `INSERT INTO projects (project_no, customer_name, customer_contact, name, start_date, end_date, remarks, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
  updateProject: `UPDATE projects SET customer_name = $1, customer_contact = $2, name = $3, start_date = $4, end_date = $5, remarks = $6, status = $7, documents = $8, updated_at = CURRENT_TIMESTAMP WHERE id = $9 RETURNING *`,
  deleteProject: `DELETE FROM projects WHERE id = $1`,
  // 回傳被清掉專案標籤的設備，刪除專案的事件紀錄會列出這些序號
  clearProjectFromAssets: `UPDATE assets SET custom_attributes = custom_attributes - 'project_name' WHERE custom_attributes->>'project_name' = $1 RETURNING id, sn`,
  countProjectAssets: `SELECT COUNT(*) FROM assets WHERE custom_attributes->>'project_name' = $1`,

  // --- PJ Report (專案進出報表) ---
  fetchPJReportData: `
    SELECT 
      p.id,
      p.project_no,
      p.name as project_name,
      p.customer_name as project_customer,
      p.customer_contact as project_contact,
      p.status as project_status,
      p.start_date,
      p.end_date,
      p.created_at,
      (
        SELECT count(*) 
        FROM assets a 
        WHERE a.custom_attributes->>'project_name' = p.name
      ) as allocated_assets,
      (
        SELECT COALESCE(SUM(oi.quantity), 0)
        FROM outbound_items oi
        JOIN outbound_requests o ON oi.request_id = o.id
        WHERE o.status = 'SHIPPED'
        AND oi.sn IN (
          SELECT a.sn FROM assets a
          WHERE a.custom_attributes->>'project_name' = p.name
          AND a.sn IS NOT NULL AND a.sn != ''
        )
      ) as outbound_quantity,
      (
        SELECT json_agg(json_build_object(
          'request_no', o.request_no,
          'customer', o.customer,
          'shipping_date', o.shipping_date,
          'status', o.status,
          'sn', oi.sn,
          'quantity', oi.quantity,
          'category_name', c.name,
          'brand', im.brand,
          'model', im.model,
          'type', im.type,
          'item_name', im.brand || ' ' || im.model || ' (' || im.type || ')'
        ))
        FROM outbound_items oi
        JOIN outbound_requests o ON oi.request_id = o.id
        LEFT JOIN item_master im ON oi.item_id = im.id
        LEFT JOIN categories c ON im.category_id = c.id
        WHERE oi.sn IN (
          SELECT a.sn FROM assets a
          WHERE a.custom_attributes->>'project_name' = p.name
          AND a.sn IS NOT NULL AND a.sn != ''
        )
      ) as outbound_history,
      (
        SELECT json_agg(json_build_object(
          'sn', a.sn,
          'brand', im.brand,
          'model', im.model,
          'type', im.type,
          'item_name', im.brand || ' ' || im.model || ' (' || im.type || ')',
          'category_name', c.name,
          'status', a.status
        ))
        FROM assets a
        LEFT JOIN item_master im ON a.item_master_id = im.id
        LEFT JOIN categories c ON im.category_id = c.id
        WHERE a.custom_attributes->>'project_name' = p.name
      ) as allocated_assets_history
    FROM projects p
    ORDER BY p.created_at DESC
  `,

  // --- Stocktaking (盤點總表) ---
  // 分組多加 i.id：品項主檔與「廠牌+型號+規格」在現行資料是一對一，
  // 列數不變，但每一列有了 item_master_id 才對得上每月結存
  fetchStocktakingAssets: `
    SELECT 
      i.id AS item_master_id,
      c.name as category_name, 
      i.type, 
      i.brand, 
      i.model, 
      i.specification, 
      COUNT(a.id) as stock_qty,
      EXISTS (
        SELECT 1 FROM outbound_items oi
        JOIN outbound_requests o ON oi.request_id = o.id
        WHERE oi.item_id = i.id
          AND o.status IN ('SHIPPED', 'RETURNED')
          AND COALESCE(o.shipping_date, o.created_at::date) >= (CURRENT_DATE - INTERVAL '3 months')
      ) AS has_recent_outbound
    FROM assets a 
    JOIN item_master i ON a.item_master_id = i.id 
    JOIN categories c ON i.category_id = c.id 
    WHERE a.status = 'ACTIVE' AND c.name IN ('設備', '硬體')
    GROUP BY i.id, c.name, i.type, i.brand, i.model, i.specification
    ORDER BY c.name DESC, i.brand ASC, i.type ASC, i.model ASC
  `,
  // --- 每月結餘庫存 ---
  // 產生某個月的結存。以「目前庫存」寫入指定月份，因此必須在該月結束後
  // 才執行（每月 1 日跑上個月）。同月重複執行不會覆蓋既有紀錄。
  generateMonthlyBalances: `
    INSERT INTO inventory_monthly_balances (item_master_id, balance_month, stock_qty, lab_qty, lent_qty)
    SELECT
      im.id,
      $1::date,
      CASE WHEN c.name = '耗材' THEN COALESCE(im.stock_qty, 0)
           ELSE (SELECT COUNT(*) FROM assets a WHERE a.item_master_id = im.id AND a.status = 'ACTIVE') END,
      CASE WHEN c.name = '耗材' THEN COALESCE(im.lab_qty, 0) ELSE 0 END,
      CASE WHEN c.name = '耗材' THEN COALESCE(im.lent_qty, 0)
           ELSE (SELECT COUNT(*) FROM assets a WHERE a.item_master_id = im.id AND a.status = 'LENT') END
    FROM item_master im
    LEFT JOIN categories c ON im.category_id = c.id
    ON CONFLICT ON CONSTRAINT inventory_monthly_balances_unique DO NOTHING
    RETURNING id
  `,
  // 已經記錄到哪一個月；沒有任何紀錄時回傳 NULL
  fetchLatestBalanceMonth: `
    SELECT MAX(balance_month) AS latest_month FROM inventory_monthly_balances
  `,
  // 盤點表要用的近三個月結存，一次撈齊後由前端對應到各列
  fetchRecentMonthlyBalances: `
    SELECT
      b.item_master_id,
      to_char(b.balance_month, 'YYYY-MM') AS month,
      b.stock_qty,
      b.lab_qty,
      b.lent_qty
    FROM inventory_monthly_balances b
    WHERE b.balance_month IN (
      SELECT DISTINCT balance_month FROM inventory_monthly_balances
      ORDER BY balance_month DESC LIMIT 3
    )
    ORDER BY b.balance_month DESC
  `,
  fetchStocktakingConsumables: `
    SELECT i.id, i.id AS item_master_id, i.brand, i.model, i.specification, i.type,
           i.stock_qty, i.lab_qty, i.unit, c.name as category_name,
           EXISTS (
             SELECT 1 FROM outbound_items oi
             JOIN outbound_requests o ON oi.request_id = o.id
             WHERE oi.item_id = i.id
               AND o.status IN ('SHIPPED', 'RETURNED')
               AND COALESCE(o.shipping_date, o.created_at::date) >= (CURRENT_DATE - INTERVAL '3 months')
           ) AS has_recent_outbound
    FROM item_master i 
    JOIN categories c ON i.category_id = c.id 
    WHERE c.name = '耗材' AND (i.stock_qty > 0 OR i.lab_qty > 0)
    ORDER BY i.brand ASC, i.type ASC, i.model ASC
  `,
  fetchFlowHistory: `
    SELECT 
      'INBOUND' as transaction_type,
      COALESCE(io.order_date, io.created_at::date) as transaction_date,
      io.order_no,
      p.name as partner_name,
      ii.quantity,
      ii.sn,
      im.brand,
      im.model,
      im.specification,
      ii.created_at
    FROM inbound_items ii
    JOIN inbound_orders io ON ii.inbound_order_id = io.id
    LEFT JOIN partners p ON io.partner_id = p.id
    LEFT JOIN item_master im ON ii.item_id = im.id
    WHERE io.status = 'COMPLETED'
    
    UNION ALL

    SELECT 
      'BATCH_IMPORT' as transaction_type,
      COALESCE(a.installed_date, a.system_date, a.created_at::date) as transaction_date,
      COALESCE(a.custom_attributes->>'import_file', a.custom_attributes->>'order_source', '批次匯入') as order_no,
      COALESCE(a.client, '系統批次匯入') as partner_name,
      1 as quantity,
      a.sn,
      im.brand,
      im.model,
      im.specification,
      a.created_at
    FROM assets a
    JOIN item_master im ON a.item_master_id = im.id
    WHERE (
      a.custom_attributes->>'batch_imported' = 'true' 
      OR (a.custom_attributes->>'batch_imported')::boolean = true
      OR a.custom_attributes->>'import_file' IS NOT NULL
      OR a.custom_attributes->>'import_date' IS NOT NULL
      OR NOT EXISTS (
        SELECT 1 FROM inbound_items ii 
        WHERE ii.item_id = a.item_master_id 
          AND ii.sn IS NOT NULL AND a.sn IS NOT NULL 
          AND TRIM(LOWER(ii.sn)) = TRIM(LOWER(a.sn))
      )
    )

    UNION ALL

    SELECT 
      'BATCH_IMPORT' as transaction_type,
      im.created_at::date as transaction_date,
      '初始庫存/批次匯入' as order_no,
      '系統初始建立' as partner_name,
      -- 為何不用 stock_qty，見 fetchItemFlowHistory 同一段
      im.initial_stock_qty as quantity,
      NULL as sn,
      im.brand,
      im.model,
      im.specification,
      im.created_at
    FROM item_master im
    JOIN categories c ON im.category_id = c.id
    WHERE c.name = '耗材'
      AND COALESCE(im.initial_stock_qty, 0) > 0
    
    UNION ALL
    
    SELECT 
      CASE WHEN o.request_type = 'LEND' THEN 'OUTBOUND_LEND' ELSE 'OUTBOUND_SALE' END as transaction_type,
      COALESCE(o.shipping_date, o.created_at::date) as transaction_date,
      o.request_no as order_no,
      o.customer as partner_name,
      oi.quantity,
      oi.sn,
      im.brand,
      im.model,
      im.specification,
      o.created_at
    FROM outbound_items oi
    JOIN outbound_requests o ON oi.request_id = o.id
    LEFT JOIN item_master im ON oi.item_id = im.id
    WHERE o.status IN ('SHIPPED', 'RETURNED')
    
    ORDER BY transaction_date DESC, created_at DESC
  `,
  fetchItemFlowHistory: `
    -- 每台資產用過的序號。稽核紀錄是以序號接回資產的，換過序號（原廠就地換號、
    -- 手動改序號）之後，舊序號底下的紀錄就接不回來 —— 送修、建單那幾筆從履歷上消失，
    -- 「直接換號，承接歷史」實際上沒有承接。順著換號紀錄（newSn ← oldSn）往回找，
    -- 舊序號只認換號之前的紀錄：之後若有別的資產沿用這支序號，不會把它的紀錄算進來。
    WITH RECURSIVE sn_alias AS (
      SELECT a.id AS asset_id, UPPER(TRIM(a.sn)) AS sn_key, NULL::timestamptz AS until, 0 AS depth
      FROM assets a
      WHERE a.item_master_id = $1::integer AND a.sn IS NOT NULL AND TRIM(a.sn) <> ''
      UNION ALL
      SELECT s.asset_id, UPPER(TRIM(c.details->>'oldSn')), c.timestamp, s.depth + 1
      FROM sn_alias s
      JOIN system_audit_logs c
        ON UPPER(TRIM(c.details->>'newSn')) = s.sn_key
       AND (c.details->>'snChanged' = 'true' OR c.details->>'mode' = 'IN_PLACE')
       AND (s.until IS NULL OR c.timestamp <= s.until)
      WHERE s.depth < 10
        AND COALESCE(TRIM(c.details->>'oldSn'), '') NOT IN ('', '無序號')
        AND UPPER(TRIM(c.details->>'oldSn')) <> s.sn_key
    )
    SELECT 
      'INBOUND' as transaction_type,
      COALESCE(io.order_date, io.created_at::date) as transaction_date,
      io.order_no,
      p.name as partner_name,
      ii.quantity,
      ii.sn,
      im.brand,
      im.model,
      im.specification,
      ii.created_at,
      NULL::text as summary
    FROM inbound_items ii
    JOIN inbound_orders io ON ii.inbound_order_id = io.id
    LEFT JOIN partners p ON io.partner_id = p.id
    LEFT JOIN item_master im ON ii.item_id = im.id
    WHERE io.status = 'COMPLETED' AND ii.item_id = $1::integer
    
    UNION ALL

    SELECT 
      'BATCH_IMPORT' as transaction_type,
      COALESCE(a.installed_date, a.system_date, a.created_at::date) as transaction_date,
      COALESCE(a.custom_attributes->>'import_file', a.custom_attributes->>'order_source', '批次匯入') as order_no,
      COALESCE(a.client, '系統批次匯入') as partner_name,
      1 as quantity,
      a.sn,
      im.brand,
      im.model,
      im.specification,
      a.created_at,
      NULL::text as summary
    FROM assets a
    JOIN item_master im ON a.item_master_id = im.id
    WHERE a.item_master_id = $1::integer
      AND (
        a.custom_attributes->>'batch_imported' = 'true' 
        OR (a.custom_attributes->>'batch_imported')::boolean = true
        OR a.custom_attributes->>'import_file' IS NOT NULL
        OR a.custom_attributes->>'import_date' IS NOT NULL
        OR NOT EXISTS (
          SELECT 1 FROM inbound_items ii 
          WHERE ii.item_id = a.item_master_id 
            AND ii.sn IS NOT NULL AND a.sn IS NOT NULL 
            AND TRIM(LOWER(ii.sn)) = TRIM(LOWER(a.sn))
        )
      )

    UNION ALL

    SELECT 
      'BATCH_IMPORT' as transaction_type,
      im.created_at::date as transaction_date,
      '初始庫存/批次匯入' as order_no,
      '系統初始建立' as partner_name,
      -- 讀建立當下存下的數量，不讀 stock_qty（目前庫存）。
      -- 先前拿目前庫存當初始數量，出貨扣掉的量在這裡看不到，
      -- 履歷就變成「初始 59、出了 15、庫存還是 59」，看起來像沒扣。
      -- 從現況倒推也不行：盤點調整、覆蓋匯入之後倒推值會跟著變。
      im.initial_stock_qty as quantity,
      NULL as sn,
      im.brand,
      im.model,
      im.specification,
      im.created_at,
      NULL::text as summary
    FROM item_master im
    JOIN categories c ON im.category_id = c.id
    WHERE im.id = $1::integer AND c.name = '耗材'
      -- 先前的條件是「沒有任何進貨」：匯入 74 之後只要進過一次貨，
      -- 初始那列就整列消失。改看有沒有初始數量。
      AND COALESCE(im.initial_stock_qty, 0) > 0
    
    UNION ALL
    
    SELECT 
      CASE WHEN o.request_type = 'LEND' THEN 'OUTBOUND_LEND' ELSE 'OUTBOUND_SALE' END as transaction_type,
      COALESCE(o.shipping_date, o.created_at::date) as transaction_date,
      o.request_no as order_no,
      o.customer as partner_name,
      oi.quantity,
      oi.sn,
      im.brand,
      im.model,
      im.specification,
      o.created_at,
      NULL::text as summary
    FROM outbound_items oi
    JOIN outbound_requests o ON oi.request_id = o.id
    LEFT JOIN item_master im ON oi.item_id = im.id
    WHERE o.status IN ('SHIPPED', 'RETURNED') AND oi.item_id = $1::integer
    
    UNION ALL

    -- 入庫之後發生的事：出貨、維修、原廠 RMA 換機、報廢。
    -- 先前履歷只有進貨、批次匯入與出貨三種來源，設備送修、換機、報廢
    -- 一筆都不會出現 —— 明明 system_audit_logs 都記著，只是沒人去讀。
    -- 稽核紀錄沒有 item_master_id，靠序號對回資產再過濾主檔。
    SELECT
      -- 以 details 裡的狀態為準，文字比對只用來分辨狀態一樣、意義不同的情形。
      -- 不能直接用 summary LIKE '%RMA%'：維修單號本身就叫 RMA-20260918-01，
      -- 「建立維修單 [RMA-...]」會被誤判成原廠換機。
      CASE
        -- 客戶換貨換回的（見 utils/customerExchange.js）
        WHEN l.details->>'exchange' = 'IN' THEN 'EXCHANGE_RETURN'
        -- 序號變更由 details.snChanged 判定，不靠敘述比對。
        -- 舊資料沒有這個旗標，補一段文字比對涵蓋既有紀錄。
        WHEN l.details->>'snChanged' = 'true' THEN 'SN_CHANGE'
        WHEN l.details->>'mountChanged' = 'true' THEN 'MOUNT_CHANGE'
        WHEN l.summary LIKE '序號變更%' OR l.summary LIKE '%序號由 [%' THEN 'SN_CHANGE'
        WHEN l.summary LIKE '原廠 RMA%' THEN 'RMA_REPLACE'
        WHEN l.details->>'newStatus' = 'SCRAPPED' THEN 'SCRAP'
        WHEN l.summary LIKE '%維修單%' THEN 'REPAIR'
        WHEN l.details->>'newStatus' = 'REPAIRING' THEN 'REPAIR'
        WHEN l.details->>'newStatus' = 'SHIPPED' THEN 'OUTBOUND_SALE'
        WHEN l.details->>'newStatus' = 'LENT' THEN 'OUTBOUND_LEND'
        WHEN l.details->>'newStatus' = 'ACTIVE' THEN 'RETURN_STOCK'
        ELSE 'STATUS_CHANGE'
      END as transaction_type,
      l.timestamp::date as transaction_date,
      -- 敘述裡帶到的單號（RMA-20260918-01 這種）抓出來放單號欄
      COALESCE(substring(l.summary from '[A-Z]{2,5}-[0-9]{6,8}-[0-9]+'), '-') as order_no,
      COALESCE(NULLIF(TRIM(l.user_name), ''), '系統') as partner_name,
      1 as quantity,
      a.sn,
      im.brand,
      im.model,
      im.specification,
      l.timestamp as created_at,
      l.summary
    FROM system_audit_logs l
    JOIN sn_alias s ON s.sn_key = UPPER(TRIM(l.target_id)) AND (s.until IS NULL OR l.timestamp < s.until)
    JOIN assets a ON a.id = s.asset_id
    JOIN item_master im ON a.item_master_id = im.id
    WHERE l.module IN ('DEVICE', 'HARDWARE', 'ASSET')

    UNION ALL

    -- 沒有序號的品項（耗材），以及記在單號底下的更正。
    -- 上面那條是靠序號接回資產的，這些紀錄接不上：耗材根本沒有序號，
    -- 進貨數量更正與刪單記的是進貨單號。結果是耗材的 Stock ⇄ LAB 調撥
    -- 完全不會出現在它自己的履歷裡，進貨數量被改過也看不出痕跡。
    --
    -- 改以 details.itemMasterId 對回品項：寫紀錄時把品項 id 帶上就接得回來。
    -- 這裡刻意用文字比對，不做型別轉換 —— details 是使用者資料，
    -- 裡面可能是任何東西，轉型會讓整張履歷查詢在遇到一筆爛資料時直接失敗。
    SELECT
      CASE
        WHEN l.details->>'exchange' = 'IN' THEN 'EXCHANGE_RETURN'
        WHEN l.details->>'direction' IN ('TO_LAB', 'TO_STOCK') THEN 'LAB_TRANSFER'
        -- 盤點調整（server/stockAdjustRoutes.js）：數量欄是差額的絕對值，盤虧／盤盈看摘要
        WHEN l.details->>'stockAdjust' IN ('LOSS', 'GAIN') THEN 'STOCK_ADJUST'
        ELSE 'ADJUST'
      END as transaction_type,
      l.timestamp::date as transaction_date,
      COALESCE(substring(l.summary from '[A-Z]{2,5}-[0-9]{6,8}-[0-9]+'), '-') as order_no,
      COALESCE(NULLIF(TRIM(l.user_name), ''), '系統') as partner_name,
      -- 調撥記了數量就顯示數量，其餘（改資料、刪單）以 1 筆計
      COALESCE(NULLIF(left(regexp_replace(COALESCE(l.details->>'quantity', ''), '[^0-9]', '', 'g'), 9), '')::int, 1) as quantity,
      NULL as sn,
      im.brand,
      im.model,
      im.specification,
      l.timestamp as created_at,
      l.summary
    FROM system_audit_logs l
    JOIN item_master im ON im.id = $1::integer
    WHERE l.details->>'itemMasterId' = $1::text

    ORDER BY transaction_date DESC, created_at DESC
  `,

  // System Audit Logs (事件紀錄與稽核日誌)
  insertAuditLog: `
    INSERT INTO system_audit_logs (
      user_id, user_name, user_role, action_type, module, module_label, target_id, target_name, summary, details, ip_address
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    RETURNING *
  `,
  fetchAuditLogs: `
    SELECT 
      id,
      timestamp,
      user_id,
      user_name,
      user_role,
      action_type,
      module,
      module_label,
      target_id,
      target_name,
      summary,
      details,
      ip_address
    FROM system_audit_logs
    ORDER BY timestamp DESC
    LIMIT 2000
  `,
  fetchLiveAuditLogs: `
    SELECT 
      id,
      timestamp,
      user_id,
      user_name,
      user_role,
      action_type,
      module,
      module_label,
      target_id,
      target_name,
      summary,
      details,
      ip_address
    FROM system_audit_logs
    WHERE timestamp >= NOW() - INTERVAL '24 hours'
    ORDER BY timestamp DESC
    LIMIT 500
  `,
  fetchAuditLogStats: `
    SELECT 
      COUNT(*) as today_count,
      COUNT(CASE WHEN action_type = 'CREATE' THEN 1 END) as create_count,
      COUNT(CASE WHEN action_type = 'UPDATE' OR action_type = 'STATUS_CHANGE' THEN 1 END) as update_count,
      COUNT(CASE WHEN action_type = 'DELETE' THEN 1 END) as delete_count,
      COUNT(DISTINCT user_name) as active_users
    FROM system_audit_logs
    WHERE timestamp >= NOW() - INTERVAL '24 hours'
  `,

  // Overview.jsx (營運總覽)
  fetchOverviewStats: `
    SELECT 
      (SELECT COUNT(*) FROM purchase_records WHERE status != 'COMPLETED') as pending_purchases_count,
      (SELECT COUNT(*) FROM inbound_orders WHERE status = 'DRAFT') as draft_inbounds_count,
      (SELECT COUNT(*) FROM outbound_requests WHERE request_type = 'SALE' AND status = 'PENDING') as pending_outbounds_count,
      (SELECT COUNT(*) FROM outbound_requests WHERE request_type = 'LEND' AND status = 'SHIPPED') as active_lents_count,
      (SELECT COUNT(*) FROM outbound_requests WHERE request_type = 'LEND' AND status = 'SHIPPED' AND expected_return_date < CURRENT_DATE) as overdue_lents_count,
      (SELECT COUNT(*) FROM item_master i JOIN categories c ON i.category_id = c.id WHERE c.name = '耗材' AND COALESCE(i.safety_stock, 0) > 0 AND (COALESCE(i.stock_qty, 0) + COALESCE(i.lab_qty, 0)) <= i.safety_stock) as low_stock_consumables_count,
      (SELECT COUNT(*) FROM projects WHERE status = 'IN_PROGRESS') as active_projects_count,
      (SELECT COUNT(*) FROM repair_orders WHERE status != 'COMPLETED') as active_repairs_count,
      (SELECT COUNT(*) FROM repair_orders WHERE status = 'SENT_OEM') as sent_oem_repairs_count
  `,
  fetchOverviewActiveRepairs: `
    SELECT ro.*, u.full_name as creator_name,
      (SELECT COUNT(*) FROM repair_items WHERE repair_id = ro.id) as item_count,
      (SELECT string_agg(COALESCE(ri.brand, '') || ' ' || COALESCE(ri.model, '') || ' (' || COALESCE(ri.sn, '') || ')', ', ') 
       FROM repair_items ri 
       WHERE ri.repair_id = ro.id) as item_summary
    FROM repair_orders ro
    LEFT JOIN users u ON ro.creator_id = u.id
    WHERE ro.status != 'COMPLETED'
    ORDER BY ro.created_at DESC
    LIMIT 100
  `,
  fetchOverviewPendingPurchases: `
    SELECT pr.*, p.name as partner_name, c.name as category_name, u.full_name as purchaser_name
    FROM purchase_records pr
    LEFT JOIN partners p ON pr.partner_id = p.id
    LEFT JOIN categories c ON pr.category_id = c.id
    LEFT JOIN users u ON pr.purchaser_id = u.id
    WHERE pr.status != 'COMPLETED'
    ORDER BY pr.created_at DESC
    LIMIT 100
  `,
  fetchOverviewDraftInbounds: `
    SELECT io.*, p.name as partner_name,
      (SELECT COUNT(*) FROM inbound_items WHERE inbound_order_id = io.id) as item_count,
      (SELECT COALESCE(SUM(quantity), 0) FROM inbound_items WHERE inbound_order_id = io.id) as total_quantity
    FROM inbound_orders io
    LEFT JOIN partners p ON io.partner_id = p.id
    WHERE io.status = 'DRAFT'
    ORDER BY io.created_at DESC
    LIMIT 100
  `,
  fetchOverviewPendingOutbounds: `
    SELECT r.*, u.full_name as creator_name,
      (SELECT COUNT(*) FROM outbound_items WHERE request_id = r.id) as item_count,
      (SELECT COALESCE(SUM(quantity), 0) FROM outbound_items WHERE request_id = r.id) as total_quantity
    FROM outbound_requests r
    LEFT JOIN users u ON r.creator_id = u.id
    WHERE r.request_type = 'SALE' AND r.status = 'PENDING'
    ORDER BY r.created_at DESC
    LIMIT 100
  `,
  fetchOverviewActiveLents: `
    SELECT r.*, u.full_name as creator_name,
      (SELECT COUNT(*) FROM outbound_items WHERE request_id = r.id) as item_count,
      (SELECT string_agg(COALESCE(im.brand, '') || ' ' || COALESCE(im.model, ''), ', ') 
       FROM outbound_items oi 
       JOIN item_master im ON oi.item_id = im.id 
       WHERE oi.request_id = r.id) as item_summary,
      CASE WHEN r.expected_return_date < CURRENT_DATE THEN TRUE ELSE FALSE END as is_overdue
    FROM outbound_requests r
    LEFT JOIN users u ON r.creator_id = u.id
    WHERE r.request_type = 'LEND' AND r.status = 'SHIPPED'
    ORDER BY (CASE WHEN r.expected_return_date < CURRENT_DATE THEN 0 ELSE 1 END) ASC, r.expected_return_date ASC NULLS LAST, r.shipping_date DESC
    LIMIT 100
  `,
  fetchOverviewLowStockConsumables: `
    SELECT 
      i.id,
      i.brand,
      i.type,
      i.model,
      i.specification,
      i.unit,
      COALESCE(i.stock_qty, 0) as stock_qty,
      COALESCE(i.lab_qty, 0) as lab_qty,
      (COALESCE(i.stock_qty, 0) + COALESCE(i.lab_qty, 0)) as total_qty,
      COALESCE(i.safety_stock, 0) as safety_stock,
      (COALESCE(i.safety_stock, 0) - (COALESCE(i.stock_qty, 0) + COALESCE(i.lab_qty, 0))) as shortage_qty,
      c.name as category_name
    FROM item_master i
    JOIN categories c ON i.category_id = c.id
    WHERE c.name = '耗材'
      AND COALESCE(i.safety_stock, 0) > 0
      AND (COALESCE(i.stock_qty, 0) + COALESCE(i.lab_qty, 0)) <= i.safety_stock
    ORDER BY shortage_qty DESC, total_qty ASC, i.id DESC
    LIMIT 200
  `,

  // --- 維修單 (Repair Orders / RMA List) ---
  initRepairTables: `
    CREATE TABLE IF NOT EXISTS repair_orders (
      id SERIAL PRIMARY KEY,
      repair_no VARCHAR(50) UNIQUE NOT NULL,
      customer_name VARCHAR(100) NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'ON_SITE_HANDLING',
      on_site_date DATE,
      on_site_status TEXT,
      send_oem_date DATE,
      oem_return_date DATE,
      results TEXT,
      completion_date DATE,
      creator_id INTEGER,
      remarks TEXT,
      signed_doc_url TEXT,
      signed_doc_name TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS repair_items (
      id SERIAL PRIMARY KEY,
      repair_id INTEGER REFERENCES repair_orders(id) ON DELETE CASCADE,
      asset_id INTEGER,
      item_master_id INTEGER,
      brand VARCHAR(100),
      type VARCHAR(100),
      model VARCHAR(100),
      specification TEXT,
      sn VARCHAR(100)
    );
  `,
  countRepairOrders: `WITH seqs AS (SELECT CAST(SUBSTRING(repair_no FROM '-([0-9]+)$') AS INTEGER) as sq FROM repair_orders WHERE repair_no LIKE $1 || '%') SELECT s.val as count FROM generate_series(1, 1000) as s(val) WHERE NOT EXISTS (SELECT 1 FROM seqs WHERE seqs.sq = s.val) ORDER BY s.val ASC LIMIT 1`,
  fetchRepairOrders: `
    SELECT ro.*, u.full_name as creator_name,
           (SELECT COUNT(*) FROM repair_items WHERE repair_id = ro.id) as item_count,
           (SELECT string_agg(COALESCE(ri.brand, '') || ' ' || COALESCE(ri.type, '') || ' ' || COALESCE(ri.model, '') || ' (' || COALESCE(ri.sn, '') || ')', ', ') 
            FROM repair_items ri 
            WHERE ri.repair_id = ro.id) as item_summary,
           (SELECT json_agg(json_build_object(
              'id', ri.id,
              'brand', ri.brand,
              'type', ri.type,
              'model', ri.model,
              'specification', ri.specification,
              'sn', ri.sn,
              'asset_id', ri.asset_id,
              'item_master_id', ri.item_master_id,
              'replacement_sn', ri.replacement_sn
           )) FROM repair_items ri WHERE ri.repair_id = ro.id) as items,
           -- 維修代用機：連到這張維修單的借用單（見 migration_repair_loaner.sql）
           COALESCE((SELECT json_agg(json_build_object(
              'id', r.id,
              'request_no', r.request_no,
              'status', r.status,
              'customer', r.customer,
              'expected_return_date', r.expected_return_date,
              'actual_return_date', r.actual_return_date,
              'sns', (SELECT string_agg(oi.sn, '、' ORDER BY oi.id) FROM outbound_items oi
                      WHERE oi.request_id = r.id AND oi.sn IS NOT NULL AND TRIM(oi.sn) <> '')
           ) ORDER BY r.id) FROM outbound_requests r
             WHERE r.repair_id = ro.id AND r.request_type = 'LEND'), '[]'::json) as loaners
    FROM repair_orders ro
    LEFT JOIN users u ON ro.creator_id = u.id
    -- 已結案的排到最後：還在跑的單才是每天要盯的，結案的只是備查。
    -- 布林值排序時 false 在前，因此 ASC 就是「未結案先、結案後」。
    ORDER BY (ro.status = 'COMPLETED') ASC, ro.created_at DESC, ro.id DESC
  `,
  // 維修代用機：新建的借用單連回維修單（與建立借用單在同一個交易）
  linkLendToRepair: `
    UPDATE outbound_requests SET repair_id = $2::integer
    WHERE id = $1::integer AND request_type = 'LEND'
    RETURNING id`,
  // --- 以庫存設備換貨（見 src/utils/repairSwap.js）--------------------------
  // 客戶的設備故障，直接從庫存拿一台換給客戶，故障的那台取回。
  // 下面幾支在同一個交易裡依序執行，任何一步失敗整批退回。

  // 可以拿來換貨的：在庫、有序號的設備與硬體；掛在別台設備上的硬體不算
  fetchSwapCandidates: `
    SELECT a.id, a.sn, a.item_master_id, a.location, i.brand, i.type, i.model, i.specification,
           c.name AS category_name,
           (SELECT COUNT(*) FROM assets h
             WHERE TRIM(LOWER(h.custom_attributes->>'server_sn')) = TRIM(LOWER(a.sn)))::int AS mounted_count
    FROM assets a
    JOIN item_master i ON i.id = a.item_master_id
    JOIN categories c ON c.id = i.category_id
    WHERE a.status = 'ACTIVE' AND a.sn IS NOT NULL AND TRIM(a.sn) <> ''
      AND c.name IN ('設備', '硬體')
      AND COALESCE(TRIM(a.custom_attributes->>'server_sn'), '') = ''
    ORDER BY c.name, i.brand, i.model, a.sn`,

  // 1. 維修單結案並記下換貨出貨單號。只有客戶送修、還在現場處理的單可以換貨
  updateRepairSwapCompleted: `
    UPDATE repair_orders
    SET status = 'COMPLETED',
        completion_date = $1,
        results = $2,
        completion_remarks = NULLIF(TRIM(COALESCE($3, '')), ''),
        swap_dn_no = $5,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $4::integer AND status = 'ON_SITE_HANDLING' AND COALESCE(is_internal, FALSE) = FALSE
    RETURNING id`,

  // 2. 新設備出貨給客戶：客戶、End-user、地點、專案沿用故障的那一台。
  //    保固資訊（P 安裝日期、S 系統日期、W 原廠保固、C 客戶保固）整組照搬故障那台的 ——
  //    客戶的保固條件延續到新設備；故障那台沒填的，新設備也就沒有（不留新設備原本的）。
  //    條件要求新設備還在庫，被別人先拿走就改不到、整批退回
  swapShipReplacementAsset: `
    UPDATE assets n SET
      status = 'SHIPPED',
      client = o.client,
      end_user = o.end_user,
      location = o.location,
      installed_date = o.installed_date,
      system_date = o.system_date,
      warranty_expire = o.warranty_expire,
      customer_warranty_expire = o.customer_warranty_expire,
      -- 客戶保固(年) 跟著客戶保固到期一起沿用；原廠保固到期是照搬故障那台的，
      -- 年數清掉改成手填，否則新設備自己的進貨日期 + 年數會算出另一個日期
      warranty_years = NULL,
      customer_warranty_years = o.customer_warranty_years,
      shipping_date = $3::date,
      custom_attributes = COALESCE(n.custom_attributes, '{}'::jsonb)
        || jsonb_strip_nulls(jsonb_build_object(
             'project_name', o.custom_attributes->>'project_name',
             'end_user', o.custom_attributes->>'end_user'))
        || jsonb_build_object('swapped_from_sn', o.sn, 'swap_repair_no', $4::text, 'swap_date', $3::text),
      updated_at = CURRENT_TIMESTAMP
    FROM assets o
    WHERE n.id = $1::integer AND n.status = 'ACTIVE' AND o.id = $2::integer
    RETURNING n.id, n.sn`,

  // 3. 換回來的那台：先回到在庫（使用者要求，不標維修中；要送修再另開內部維修單），
  //    客戶、End-user、地點、出貨日期與專案清空，記下換成了哪一台。
  //    保固資訊（P/S/W/C）已經轉給新設備，這台一併清空
  swapReturnBrokenAsset: `
    UPDATE assets SET
      status = 'ACTIVE',
      client = NULL,
      end_user = NULL,
      location = NULL,
      shipping_date = NULL,
      installed_date = NULL,
      system_date = NULL,
      warranty_expire = NULL,
      customer_warranty_expire = NULL,
      warranty_years = NULL,
      customer_warranty_years = NULL,
      custom_attributes = (COALESCE(custom_attributes, '{}'::jsonb) - 'project_name' - 'end_user')
        || jsonb_build_object('swapped_to_sn', $2::text, 'swap_repair_no', $4::text, 'swap_date', $3::text),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = $1::integer AND status IN ('REPAIRING', 'SHIPPED')
    RETURNING id, sn`,

  // 4. 搭載硬體：故障機上的跟著取回（清掉客戶與專案），新設備上的跟著出貨（帶入客戶與專案）
  swapClearMountedOnBroken: `
    UPDATE assets SET client = NULL,
      custom_attributes = COALESCE(custom_attributes, '{}'::jsonb) - 'project_name',
      updated_at = CURRENT_TIMESTAMP
    WHERE TRIM(LOWER(custom_attributes->>'server_sn')) = TRIM(LOWER($1))
    RETURNING id`,
  swapShipMountedOnReplacement: `
    UPDATE assets h SET
      client = o.client,
      installed_date = $3::date,
      shipping_date = $3::date,
      ${CUST_WARRANTY_ON_INSTALL('$3::date', 'h')},
      custom_attributes = COALESCE(h.custom_attributes, '{}'::jsonb)
        || jsonb_strip_nulls(jsonb_build_object('project_name', o.custom_attributes->>'project_name')),
      updated_at = CURRENT_TIMESTAMP
    FROM assets o
    WHERE o.id = $2::integer AND TRIM(LOWER(h.custom_attributes->>'server_sn')) = TRIM(LOWER($1))
    RETURNING h.id`,

  // --- 換貨時的搭載硬體 ---------------------------------------------------
  // 有些硬體不做換貨：例如客戶那台的 NIC 不帶回，直接裝到新設備上。
  // 換貨視窗逐件選擇舊機的硬體，下面幾支依選擇執行（新設備出貨時就配好了，不在這裡動）。

  // 某台設備目前掛著的硬體（換貨視窗列出來讓使用者選）
  fetchMountedHardwareBySn: `
    SELECT a.id, a.sn, a.status, a.item_master_id, i.brand, i.model, i.type, i.specification
    FROM assets a
    JOIN item_master i ON i.id = a.item_master_id
    WHERE TRIM(LOWER(a.custom_attributes->>'server_sn')) = TRIM(LOWER($1))
    ORDER BY i.type, i.brand, i.model, a.sn`,

  // 舊機上「移到新設備（留在客戶端）」的硬體：改掛到新設備，客戶與專案與新設備一致
  // （新設備此時已經出貨、帶入了客戶）；狀態之後由 syncMountedHardwareToDevice 跟上新設備。
  // 條件帶上原本掛的設備，有人剛動過就改不到、整批退回
  swapMoveHardwareToDevice: `
    UPDATE assets h SET
      custom_attributes = COALESCE(h.custom_attributes, '{}'::jsonb)
        || jsonb_build_object('server_sn', TRIM($3))
        || jsonb_strip_nulls(jsonb_build_object('project_name', d.custom_attributes->>'project_name')),
      client = COALESCE(d.client, h.client),
      updated_at = CURRENT_TIMESTAMP
    FROM assets d
    WHERE h.id = $1::integer AND TRIM(LOWER(h.custom_attributes->>'server_sn')) = TRIM(LOWER($2))
      AND d.sn IS NOT NULL AND TRIM(LOWER(d.sn)) = TRIM(LOWER($3))
    RETURNING h.id, h.sn`,

  // 設備自己記的搭載硬體清單（custom_attributes.mounted_hw_sns）也要跟著改，
  // 否則舊機的清單還留著移走的序號，列表上會變成一筆「未建檔硬體」
  removeSnFromMountedHwList: `
    UPDATE assets d
    SET custom_attributes = COALESCE(d.custom_attributes, '{}'::jsonb) || jsonb_build_object(
          'mounted_hw_sns',
          COALESCE((SELECT string_agg(TRIM(p), ', ')
                    FROM regexp_split_to_table(d.custom_attributes->>'mounted_hw_sns', '[,，\\s\\n]+') AS p
                    WHERE TRIM(p) <> '' AND UPPER(TRIM(p)) <> UPPER(TRIM($2))), '')
        ),
        updated_at = CURRENT_TIMESTAMP
    WHERE TRIM(LOWER(d.sn)) = TRIM(LOWER($1)) AND d.custom_attributes->>'mounted_hw_sns' IS NOT NULL
    RETURNING d.id`,
  addSnToMountedHwList: `
    UPDATE assets d
    SET custom_attributes = COALESCE(d.custom_attributes, '{}'::jsonb) || jsonb_build_object(
          'mounted_hw_sns',
          CASE WHEN COALESCE(TRIM(d.custom_attributes->>'mounted_hw_sns'), '') = '' THEN TRIM($2)
               ELSE TRIM(d.custom_attributes->>'mounted_hw_sns') || ', ' || TRIM($2) END
        ),
        updated_at = CURRENT_TIMESTAMP
    WHERE TRIM(LOWER(d.sn)) = TRIM(LOWER($1))
      AND NOT EXISTS (
        SELECT 1 FROM regexp_split_to_table(COALESCE(d.custom_attributes->>'mounted_hw_sns', ''), '[,，\\s\\n]+') AS p
        WHERE UPPER(TRIM(p)) = UPPER(TRIM($2))
      )
    RETURNING d.id`,

  // 5. 維修單明細記下換給客戶的是哪一台
  updateRepairItemReplacement: `
    UPDATE repair_items SET replacement_sn = $2, replacement_asset_id = $3::integer
    WHERE id = $1::integer
    RETURNING id`,

  // 6. 換貨出貨單的明細：新設備上的搭載硬體一併列入（與一般出貨單相同）
  insertSwapMountedOutboundItems: `
    INSERT INTO outbound_items (request_id, item_id, sn, quantity, location)
    SELECT $1::integer, h.item_master_id, h.sn, 1, $3
    FROM assets h
    WHERE TRIM(LOWER(h.custom_attributes->>'server_sn')) = TRIM(LOWER($2))
    RETURNING id`,

  // --- 客戶換貨單（見 utils/customerExchange.js） -------------------------------
  // 換回的良品回在庫、換出的產生一張已出貨的出貨單；換回的不開進貨單。

  countExchangeOrders: `WITH seqs AS (SELECT CAST(SUBSTRING(exchange_no FROM '-([0-9]+)$') AS INTEGER) as sq FROM exchange_orders WHERE exchange_no LIKE $1 || '%') SELECT s.val as count FROM generate_series(1, 1000) as s(val) WHERE NOT EXISTS (SELECT 1 FROM seqs WHERE seqs.sq = s.val) ORDER BY s.val ASC LIMIT 1`,
  insertExchangeOrder: `
    INSERT INTO exchange_orders (exchange_no, customer, exchange_date, reason, remarks, creator_id, outbound_request_id, dn_no)
    VALUES ($1, $2, $3::date, $4, $5, $6, $7::integer, $8)
    RETURNING id`,
  insertExchangeItem: `
    INSERT INTO exchange_items (exchange_id, direction, item_id, asset_id, sn, quantity)
    VALUES ($1::integer, $2, $3::integer, $4::integer, $5, $6::integer)
    RETURNING id`,
  fetchExchangeOrders: `
    SELECT e.*, u.full_name AS creator_name,
      COALESCE((
        SELECT json_agg(json_build_object(
          'direction', x.direction, 'sn', x.sn, 'quantity', x.quantity, 'item_id', x.item_id,
          'brand', im.brand, 'type', im.type, 'model', im.model, 'specification', im.specification,
          'category_name', c.name) ORDER BY x.direction DESC, x.id)
        FROM exchange_items x
        LEFT JOIN item_master im ON im.id = x.item_id
        LEFT JOIN categories c ON c.id = im.category_id
        WHERE x.exchange_id = e.id
      ), '[]'::json) AS items
    FROM exchange_orders e
    LEFT JOIN users u ON u.id = e.creator_id
    ORDER BY e.exchange_date DESC, e.id DESC`,
  // 換出：在庫、沒有掛在別台設備上的資產。掛了耗材的設備要走一般出貨單（掛載耗材要一起出、從 LAB 扣）
  fetchExchangeStockAssets: `
    SELECT a.id, a.sn, a.item_master_id, a.location, COALESCE(c.name, '硬體') AS category_name,
           i.brand, i.type, i.model, i.specification,
           (SELECT COUNT(*) FROM assets h WHERE TRIM(LOWER(h.custom_attributes->>'server_sn')) = TRIM(LOWER(a.sn)))::int AS mounted_count,
           (SELECT COALESCE(SUM(la.quantity), 0) FROM item_lab_assignments la WHERE la.asset_id = a.id)::int AS mounted_consumables
    FROM assets a
    JOIN item_master i ON i.id = a.item_master_id
    LEFT JOIN categories c ON c.id = i.category_id
    WHERE a.status = 'ACTIVE' AND a.sn IS NOT NULL AND TRIM(a.sn) <> ''
      AND COALESCE(TRIM(a.custom_attributes->>'server_sn'), '') = ''
    ORDER BY c.name, i.brand, i.model, a.sn`,
  // 換回：這位客戶手上（已出貨）的資產。掛在設備上的硬體不單獨列，要先從設備卸下
  fetchCustomerShippedAssets: `
    SELECT a.id, a.sn, a.item_master_id, a.location, COALESCE(c.name, '硬體') AS category_name,
           i.brand, i.type, i.model, i.specification,
           (SELECT COUNT(*) FROM assets h WHERE TRIM(LOWER(h.custom_attributes->>'server_sn')) = TRIM(LOWER(a.sn)))::int AS mounted_count
    FROM assets a
    JOIN item_master i ON i.id = a.item_master_id
    LEFT JOIN categories c ON c.id = i.category_id
    WHERE a.status = 'SHIPPED' AND TRIM(LOWER(COALESCE(a.client, ''))) = TRIM(LOWER($1))
      AND a.sn IS NOT NULL AND TRIM(a.sn) <> ''
      AND COALESCE(TRIM(a.custom_attributes->>'server_sn'), '') = ''
    ORDER BY c.name, i.brand, i.model, a.sn`,
  // 換出的資產：在庫才能出（被別人搶先出貨就 0 筆，整筆交易回滾）
  exchangeShipAsset: `
    UPDATE assets a SET status = 'SHIPPED', client = $2, location = $3,
      installed_date = $4::date, shipping_date = $4::date, ${CUST_WARRANTY_ON_INSTALL('$4::date', 'a')},
      custom_attributes = COALESCE(a.custom_attributes, '{}'::jsonb) || jsonb_build_object('exchange_no', $5::text),
      updated_at = CURRENT_TIMESTAMP
    FROM assets prev
    WHERE prev.id = a.id AND a.id = $1::integer AND a.status = 'ACTIVE'
    RETURNING a.id, a.sn, prev.status AS old_status,
      -- 改之前與改之後的欄位，事件紀錄寫「變更前 → 變更後」（見 utils/customerExchange.js）
      prev.client AS old_client, prev.location AS old_location,
      prev.installed_date AS old_installed_date, prev.shipping_date AS old_shipping_date,
      prev.customer_warranty_expire AS old_customer_warranty_expire,
      a.client, a.location, a.installed_date, a.shipping_date, a.customer_warranty_expire`,
  // 換出設備上的搭載硬體一起帶入客戶、地點與日期（狀態由 syncMountedHardwareToDevice 跟上）
  exchangeShipMounted: `
    UPDATE assets h SET client = $2, location = $3, installed_date = $4::date, shipping_date = $4::date,
      ${CUST_WARRANTY_ON_INSTALL('$4::date')},
      updated_at = CURRENT_TIMESTAMP
    WHERE TRIM(LOWER(h.custom_attributes->>'server_sn')) = TRIM(LOWER($1))
    RETURNING h.id`,
  // 換回的資產：已出貨才能收回，回到在庫，客戶、地點、出貨日期與專案清空
  exchangeReturnAsset: `
    UPDATE assets a SET status = 'ACTIVE', client = NULL, end_user = NULL, location = NULL, shipping_date = NULL,
      custom_attributes = (COALESCE(a.custom_attributes, '{}'::jsonb) - 'project_name' - 'end_user')
        || jsonb_build_object('exchange_no', $2::text, 'exchange_date', $3::text),
      updated_at = CURRENT_TIMESTAMP
    FROM assets prev
    WHERE prev.id = a.id AND a.id = $1::integer AND a.status = 'SHIPPED'
    RETURNING a.id, a.sn, prev.status AS old_status,
      -- 被清空之前的值，事件紀錄寫「變更前 → 變更後」（見 utils/customerExchange.js）
      prev.client AS old_client, prev.location AS old_location,
      COALESCE(NULLIF(TRIM(prev.end_user), ''), NULLIF(TRIM(prev.custom_attributes->>'end_user'), '')) AS old_end_user,
      prev.custom_attributes->>'project_name' AS old_project_name,
      prev.shipping_date AS old_shipping_date`,
  // 換回的耗材：良品直接加回在庫
  exchangeReturnConsumable: `UPDATE item_master SET stock_qty = COALESCE(stock_qty, 0) + $1 WHERE id = $2 RETURNING id`,

  fetchRepairOrderItems: `
    SELECT ri.*, a.status as asset_status, a.client, a.hostname, a.location
    FROM repair_items ri
    LEFT JOIN assets a ON ri.sn = a.sn
    WHERE ri.repair_id = $1
    ORDER BY ri.id ASC
  `,
  // 同一家公司常有多位聯絡人，單上要記得住是對誰處理的
  // $9 為 true 時是公司內部維修，此時：
  //   沒有客戶，也沒有客戶聯絡人 —— 要記的是送去哪一家供應商（$10 / $11）
  //   起始階段固定是「送修原廠」，東西還在自己手上，沒有現場可去
  // 反之客戶送修固定從「現場處理／取回」起算，有客戶與客戶聯絡人、沒有供應商。
  //
  // 兩種情形的欄位組合由資料表的 CHECK 條件把關，不是只靠畫面擋 ——
  // 之後任何新的寫入路徑都會被同一條規則約束。
  // $3 是起始日期，依階段寫到對應欄位，不會留下名不副實的現場處理日期。
  createRepairOrder: `
    INSERT INTO repair_orders (
      repair_no, customer_name, status, on_site_date, on_site_status,
      creator_id, remarks, contact_person, contact_phone, is_internal,
      send_oem_date, supplier_id, supplier_name
    ) VALUES (
      $1,
      CASE WHEN $9::boolean THEN NULL ELSE NULLIF(TRIM(COALESCE($2, '')), '') END,
      CASE WHEN $9::boolean THEN 'SENT_OEM' ELSE 'ON_SITE_HANDLING' END,
      CASE WHEN $9::boolean THEN NULL ELSE $3::date END,
      $4, $5, $6,
      CASE WHEN $9::boolean THEN NULL ELSE NULLIF(TRIM(COALESCE($7, '')), '') END,
      CASE WHEN $9::boolean THEN NULL ELSE NULLIF(TRIM(COALESCE($8, '')), '') END,
      COALESCE($9::boolean, FALSE),
      CASE WHEN $9::boolean THEN $3::date ELSE NULL END,
      CASE WHEN $9::boolean THEN $10::integer ELSE NULL END,
      CASE WHEN $9::boolean THEN NULLIF(TRIM(COALESCE($11, '')), '') ELSE NULL END
    )
    RETURNING *
  `,
  createRepairOrderItem: `
    INSERT INTO repair_items (
      repair_id, asset_id, item_master_id, brand, type, model, specification, sn
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    RETURNING *
  `,
  // 每個階段各寫自己的說明欄位，不再共用 remarks —— 共用時後面的步驟會蓋掉前面的。
  // 直接寫入而不是 COALESCE：彈窗開啟時已帶入現值，使用者把內容刪光就是要清空，
  // COALESCE 會默默留著舊字，看起來像沒存到。
  // $4 / $5 是送去哪一家供應商（id 與名稱）。名稱另存，供應商日後停用或刪除仍看得出來
  updateRepairSendOEM: `
    UPDATE repair_orders
    SET status = 'SENT_OEM',
        send_oem_date = $1,
        send_oem_remarks = NULLIF(TRIM(COALESCE($2, '')), ''),
        supplier_id = $4::integer,
        supplier_name = NULLIF(TRIM(COALESCE($5::text, '')), ''),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $3
    RETURNING *
  `,
  // 維修單明細更正送修的供應商
  updateRepairSupplier: `
    UPDATE repair_orders
    SET supplier_id = $1::integer,
        supplier_name = NULLIF(TRIM(COALESCE($2::text, '')), ''),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $3
    RETURNING id, supplier_id, supplier_name
  `,
  // $5 為 true（公司內部）時，原廠返還就是終點：東西回到自己庫房，
  // 沒有客戶可以出貨。單據直接結案，完工日期就是返還日期。
  // 客戶送修則維持原樣，還要再經過一次客戶出貨。
  // 這一階段的內容是「維修與檢測結果」(results)，沒有另外的備註欄，
  // 因此參數比先前少一個：原本的 $4（id）與 $5（內部旗標）往前移成 $3 / $4。
  updateRepairOEMReturn: `
    UPDATE repair_orders
    SET status = CASE WHEN $4::boolean THEN 'COMPLETED' ELSE 'OEM_RETURNED' END,
        oem_return_date = $1,
        results = $2,
        completion_date = CASE WHEN $4::boolean THEN $1::date ELSE completion_date END,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $3
    RETURNING *
  `,
  // 標記/取消「不需送回原廠」。只有還在現場處理階段才允許改，
  // 已經送出原廠的單不該再宣稱不需送修；改不到時回 0 筆，由呼叫端說明原因。
  setRepairNoOemRequired: `
    UPDATE repair_orders
    SET no_oem_required = $1,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $2 AND status = 'ON_SITE_HANDLING'
    RETURNING id, no_oem_required
  `,
  // IT 自行維修完工結案：不經過原廠，一步從現場處理直接結案。
  // 條件帶上目前狀態與旗標，避免重複送出或在已送修的單上誤觸。
  updateRepairCompletedInHouse: `
    UPDATE repair_orders
    SET status = 'COMPLETED',
        completion_date = $1,
        results = $2,
        completion_remarks = NULLIF(TRIM(COALESCE($3, '')), ''),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $4 AND status = 'ON_SITE_HANDLING' AND no_oem_required = TRUE
    RETURNING *
  `,
  updateRepairCompleted: `
    UPDATE repair_orders 
    SET status = 'COMPLETED', 
        completion_date = $1, 
        completion_remarks = NULLIF(TRIM(COALESCE($2, '')), ''),
        updated_at = CURRENT_TIMESTAMP 
    WHERE id = $3 
    RETURNING *
  `,
  // 只改現場狀況這一欄。updateRepairOrderDetails 一次覆寫八個欄位，
  // 拿來改一段描述會把其他欄位一併寫成呼叫端當下的值，風險不必要。
  // 清空視為沒有描述（存 NULL），列表才會顯示成「-」而不是一個空白標籤。
  updateRepairOnSiteStatus: `
    UPDATE repair_orders
    SET on_site_status = NULLIF(TRIM($1), ''),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $2
    RETURNING id, on_site_status
  `,
  // 其餘三個階段的說明同樣各給一支窄查詢，理由和上面一樣：
  // 只動該欄，不會順手把別的欄位寫成呼叫端當下的值。
  // 四段內容都是描述而不是流程狀態，因此任何階段都允許更正。
  updateRepairSendOemRemarks: `
    UPDATE repair_orders
    SET send_oem_remarks = NULLIF(TRIM($1), ''),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $2
    RETURNING id, send_oem_remarks
  `,
  updateRepairResults: `
    UPDATE repair_orders
    SET results = NULLIF(TRIM($1), ''),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $2
    RETURNING id, results
  `,
  updateRepairCompletionRemarks: `
    UPDATE repair_orders
    SET completion_remarks = NULLIF(TRIM($1), ''),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $2
    RETURNING id, completion_remarks
  `,
  updateRepairOrderDetails: `
    UPDATE repair_orders 
    SET customer_name = $1, 
        on_site_date = $2, 
        on_site_status = $3, 
        send_oem_date = $4, 
        oem_return_date = $5, 
        results = $6, 
        completion_date = $7, 
        remarks = $8, 
        updated_at = CURRENT_TIMESTAMP 
    WHERE id = $9 
    RETURNING *
  `,
  deleteRepairOrder: `DELETE FROM repair_orders WHERE id = $1`,
  // 刪除維修單前，把還停在維修中的設備放回在庫。
  // 建單時會標記 REPAIRING，單據刪掉卻不還原的話，設備就永遠卡在維修中。
  // 只還原 REPAIRING 的：已完工出貨（SHIPPED）或已報廢的不該被改動。
  restoreAssetsFromRepair: `
    UPDATE assets a
    SET status = 'ACTIVE', updated_at = CURRENT_TIMESTAMP
    FROM repair_items ri
    WHERE ri.repair_id = $1
      AND ri.sn IS NOT NULL AND TRIM(ri.sn) <> ''
      AND UPPER(TRIM(a.sn)) = UPPER(TRIM(ri.sn))
      AND a.status = 'REPAIRING'
    RETURNING a.id, a.sn
  `,
  fetchAssetsForRepairSelection: `
    SELECT 
      a.id as asset_id,
      a.sn,
      a.status,
      a.client,
      a.ownership,
      a.hostname,
      a.location,
      i.id as item_master_id,
      i.brand,
      i.type,
      i.model,
      i.specification,
      c.name as category_name
    FROM assets a
    JOIN item_master i ON a.item_master_id = i.id
    JOIN categories c ON i.category_id = c.id
    WHERE a.sn IS NOT NULL AND a.sn != ''
    ORDER BY a.client ASC, i.brand ASC, a.sn ASC
    LIMIT 2000
  `,
  // 回傳改之前的狀態：維修流程的事件紀錄要寫實際的「從什麼變成什麼」，
  // 沒有回傳任何一筆就是系統裡沒有這支序號（建單時手打的），不寫設備歷程
  updateAssetStatusBySn: `
    UPDATE assets a
    SET status = $1,
        updated_at = CURRENT_TIMESTAMP
    FROM assets prev
    WHERE prev.id = a.id AND TRIM(UPPER(a.sn)) = TRIM(UPPER($2))
    RETURNING a.id, a.sn, prev.status AS old_status
  `
};

