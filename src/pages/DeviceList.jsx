import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Search, Columns3, Edit2, X, Save, MoreHorizontal, MoreVertical, MapPin, User, Trash2, CheckCircle, ShoppingBag, Wrench, ShieldAlert, Cpu, Archive, RotateCcw, Server, Send, History, Building2, RefreshCw, Plus, ClipboardCheck, Package, AlertTriangle } from 'lucide-react';
import ItemLedgerModal from '../components/ItemLedgerModal';
import DeviceRegistrationModal from '../components/DeviceRegistrationModal';
import RmaReplacementModal from '../components/RmaReplacementModal';
import { logUpdate, logDelete, logStatusChange, logSnChange, logMountChange, logMountedHwStatusSync, logFieldChanges, diffFields, describeChanges } from '../utils/auditLogger';
import { actionMenuPosition, isScrollInsideMenu } from '../utils/actionMenuPosition';
import { useCardColumns } from '../utils/useCardColumns';
import { usePageSize } from '../utils/usePageSize';
import PageSizeSelector from '../components/common/PageSizeSelector';
import AutoGrowTextarea from '../components/common/AutoGrowTextarea';
import FilterResultSummary from '../components/common/FilterResultSummary';
import { parseSearchQuery, matchesSearchQuery, SEARCH_PLACEHOLDER } from '../utils/searchQuery';
import { isItemRetired, getItemAggregationKey, aggregateCards, computeNewRetiredKeys, getCardTitle, showsModelSubtitle, getCardSearchText, ASSET_AGGREGATION_MODES } from '../utils/cardAggregation';
import ColumnVisibilityModal from '../components/ColumnVisibilityModal';
import CardAggregationLegend from '../components/CardAggregationLegend';
import DrilldownCards from '../components/common/DrilldownCards';
import { getAssetDrilldown, buildDrilldownCards, matchesDrilldown, getDrilldownParentTitle, describeDrilldownKey, assetDrillCard, TYPE_KEY_PREFIX } from '../utils/cardAggregation';
import WarrantyInfoCell from '../components/common/WarrantyInfoCell';
import WarrantyFields from '../components/common/WarrantyFields';
import { isFullyOutOfWarranty, pickWarrantyFields, finalizeWarrantyFields, warrantyInfoParams, diffWarrantyFields, describeWarrantyChanges } from '../utils/warranty';
import { getActiveSnTerm, filterMountableHw, getCommittedSns, toggleMountedSn } from '../utils/mountedHwFilter';
import { useColumnPreferences } from '../hooks/useColumnPreferences';
import AssetIdentityCell from '../components/common/AssetIdentityCell';
import CardAggregationSelect from '../components/common/CardAggregationSelect';
import { useCardLayoutByMode } from '../hooks/useCardLayout';
import DeviceChecklistModal from '../components/DeviceChecklistModal';
import MountedConsumablesSection from '../components/MountedConsumablesSection';
import { groupMountedHwByType, groupMountedConsumablesByType, UNREGISTERED } from '../utils/mountedHwGroups';
import { sameAssetNo, checkDuplicateAssetNo } from '../utils/assetNo';

// 設備列表的欄位清單：id 對應表格的每一欄，always 代表不可隱藏
const DEVICE_COLUMNS = [
  { id: 'brand', label: '類型 / 廠牌 / 型號 / 規格', always: true },
  { id: 'sn', label: '序號 (SN)' },
  { id: 'project', label: '專案編號/名稱 (Project)' },
  { id: 'hostname', label: '主機名稱' },
  { id: 'components', label: '搭載硬體/耗材' },
  { id: 'client', label: '客戶 / End-user' },
  { id: 'location', label: '位置' },
  { id: 'remarks', label: '備註' },
  { id: 'warranty', label: '保固資訊 (I/P/S/W/C)' },
  { id: 'status', label: '狀態' },
  { id: 'checklist', label: '出機檢查' },
  { id: 'actions', label: '功能', always: true },
];

/** 資產歸屬代碼 → 畫面上的名稱 */
const ownershipText = (v) => ((v || 'FOR_SALE') === 'COMPANY' ? '公司資產' : '一般銷售');

/**
 * 編輯視窗的欄位，事件紀錄比對「變更前 → 變更後」用（標籤與畫面一致）。
 * 序號另由 logSnChange 記、搭載硬體另由 logMountChange 記，不列在這裡。
 */
const DEVICE_EDIT_FIELDS = [
  { key: 'brand', label: '廠牌' },
  { key: 'type', label: '類型' },
  { key: 'model', label: '型號' },
  { key: 'specification', label: '規格' },
  { key: 'ownership', label: '資產歸屬', format: ownershipText },
  { key: 'asset_no', label: '資產序號' },
  { key: 'project_name', label: '專案名稱' },
  { key: 'hostname', label: '主機名稱' },
  { key: 'client', label: '客戶' },
  { key: 'end_user', label: 'End-user' },
  { key: 'contact_person', label: '聯絡人' },
  { key: 'contact_phone', label: '聯絡電話' },
  { key: 'location', label: '放置位置' },
  { key: 'system_date', label: '系統日期' },
  { key: 'remarks', label: '備註' },
];

/**
 * 從編輯中的設備取出要比對的欄位值。
 * 資產序號只有公司資產才會存（updateAssetDetails 改回一般銷售會清掉），比對也照這個規則。
 */
const deviceEditFields = (f) => {
  const attrs = (f.custom_attributes && typeof f.custom_attributes === 'object') ? f.custom_attributes : {};
  const ownership = f.ownership || 'FOR_SALE';
  return {
    brand: f.brand, type: f.type, model: f.model, specification: f.specification,
    ownership,
    asset_no: ownership === 'COMPANY' ? f.asset_no : '',
    project_name: attrs.project_name,
    hostname: f.hostname, client: f.client, end_user: f.end_user,
    contact_person: f.contact_person, contact_phone: f.contact_phone,
    location: f.location, system_date: f.system_date, remarks: f.remarks,
  };
};

/** 品項主檔跟著廠牌／類型／型號／規格怎麼改的，寫成一句話 */
const describeItemMasterChange = (c) => {
  if (!c) return '';
  if (c.action === 'RENAME') return `品項主檔 #${c.fromMasterId} 直接更名（只有這一台在用）`;
  const target = c.action === 'REPOINT_EXISTING' ? `既有品項主檔 #${c.toMasterId}` : `新建品項主檔 #${c.toMasterId ?? '（建立失敗）'}`;
  return `品項主檔改對應：#${c.fromMasterId ?? '—'} → ${target}${c.orphanDeleted ? `；原主檔 #${c.fromMasterId} 已無人使用而刪除` : ''}`;
};

/** 刪除設備時留在事件紀錄裡的快照：刪掉之後資料庫就查不到了 */
const deviceDeleteSnapshot = (item) => {
  let attrs = {};
  try { attrs = typeof item.custom_attributes === 'string' ? JSON.parse(item.custom_attributes) : (item.custom_attributes || {}); } catch { attrs = {}; }
  const dateText = (v) => {
    if (!v) return '';
    try { return new Date(v).toISOString().split('T')[0]; } catch { return String(v); }
  };
  return {
    id: item.id,
    sn: item.sn || '',
    brand: item.brand || '',
    type: item.type || '',
    model: item.model || '',
    specification: item.specification || '',
    status: item.status || '',
    ownership: ownershipText(item.ownership),
    asset_no: item.asset_no || '',
    hostname: item.hostname || '',
    client: item.client || '',
    end_user: item.end_user || attrs.end_user || '',
    contact_person: attrs.contact_person || item.partner_contact || '',
    contact_phone: attrs.contact_phone || item.partner_phone || '',
    location: item.location || '',
    project_name: attrs.project_name || '',
    mounted_hw_sns: attrs.mounted_hw_sns || '',
    system_date: dateText(item.system_date),
    remarks: item.remarks || '',
    ...pickWarrantyFields(item),
  };
};

const DeviceList = ({ isSplitMode = false }) => {
  // 卡片區一列幾張：依卡片區寬度決定，最多 6 張（見 utils/useCardColumns.js）
  const [cardGridRef, cardColumns] = useCardColumns();
  const [items, setItems] = useState([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [loading, setLoading] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const [customers, setCustomers] = useState([]);
  // 編輯視窗的廠牌／類型下拉選單來源
  const [brandOptions, setBrandOptions] = useState([]);
  const [typeOptions, setTypeOptions] = useState([]);
  const [projects, setProjects] = useState([]);
  const [activeMenuId, setActiveMenuId] = useState(null);
  // 出機檢查表：目前開啟的設備，以及各設備的完成度（asset_id -> { total, done }）
  const [checklistDevice, setChecklistDevice] = useState(null);
  const [checklistSummary, setChecklistSummary] = useState(() => new Map());
  const [menuPosition, setMenuPosition] = useState(null);
  const brandFilter = searchParams.get('brand');
  const [selectedCardKey, setSelectedCardKey] = useState(null);
  const [aggregationMode, setAggregationMode] = useState(() => {
    return localStorage.getItem('device_aggregation_mode') || 'SPEC';
  });
  const [retiredKeys, setRetiredKeys] = useState(() => {
    const saved = localStorage.getItem('device_list_retired_keys');
    return saved ? JSON.parse(saved) : [];
  });

  const loadChecklistSummary = useCallback(async () => {
    try {
      const res = await window.electronAPI.namedQuery('fetchAssetChecklistSummary');
      if (!res.success) return;
      const map = new Map();
      (res.rows || []).forEach((r) => map.set(r.asset_id, {
        total: Number(r.total) || 0,
        done: Number(r.done) || 0,
        photoTotal: Number(r.photo_total) || 0,
        photoDone: Number(r.photo_done) || 0,
        photoCount: Number(r.photo_count) || 0,
        // 需要 MAC 表的設備（LDA FIREWALL 等）P1 有沒有填
        macRequired: Boolean(r.mac_required),
        macFilled: Boolean(r.mac_filled),
      }));
      setChecklistSummary(map);
    } catch {
      // 尚未套用資料庫變更時讀不到，這時不顯示進度即可，不影響設備列表
    }
  }, []);

  useEffect(() => { loadChecklistSummary(); }, [loadChecklistSummary]);

  // 點了卡片後又點了它底下的哪一張子卡片。記下是哪張卡片底下的，
  // 換卡片或換聚合規則就自然失效（不用 effect 去清）
  const [drillSel, setDrillSel] = useState({ parent: null, key: null });
  const drillParent = `${aggregationMode}|${selectedCardKey || ''}`;
  const selectedSubKey = drillSel.parent === drillParent ? drillSel.key : null;
  const setSelectedSubKey = (key) => setDrillSel({ parent: drillParent, key });

  const handleAggregationModeChange = (mode) => {
    setAggregationMode(mode);
    localStorage.setItem('device_aggregation_mode', mode);
    setSelectedCardKey(null);
  };
  
  // 當側邊欄分類變動時，清除搜尋關鍵字與選取卡片
  useEffect(() => {
    setSearchTerm('');
    setSelectedCardKey(null);
    setActiveMenuId(null);
    setMenuPosition(null);
  }, [brandFilter]);

  // 監聽外部點擊與視窗滾動以關閉選單
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (activeMenuId && !e.target.closest('.dropdown-action-menu') && !e.target.closest('.action-menu-btn')) {
        setActiveMenuId(null);
        setMenuPosition(null);
      }
    };
    const handleScroll = (e) => {
      // 選單太長、在選單裡捲動時不要關掉
      if (isScrollInsideMenu(e)) return;
      if (activeMenuId) {
        setActiveMenuId(null);
        setMenuPosition(null);
      }
    };
    window.addEventListener('click', handleClickOutside);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      window.removeEventListener('click', handleClickOutside);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [activeMenuId]);
  
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = usePageSize('device_list', 10);

  // 自訂顯示欄位（每位使用者各自儲存）
  const [showColumnModal, setShowColumnModal] = useState(false);
  const { isVisible, toggle: toggleColumn, showAll: showAllColumns, hiddenCount } = useColumnPreferences('deviceListColumns', DEVICE_COLUMNS);
  // 隱藏的欄位直接不佔版面，表格就會變窄、不必左右捲動
  const hideCol = (id) => (isVisible(id) ? null : { display: 'none' });

  const [editItem, setEditItem] = useState(null);
  const [showEditModal, setShowEditModal] = useState(false);
  const [confirmModal, setConfirmModal] = useState({ show: false, msg: '', onConfirm: null });
  const [expandedItems, setExpandedItems] = useState({}); // 控制摺疊狀態
  const [expandedConsumables, setExpandedConsumables] = useState({}); // 掛載耗材的摺疊狀態
// 控制 LAB 耗材摺疊
  const [ledgerItem, setLedgerItem] = useState(null); // 品項履歷 Modal
  const [rmaAsset, setRmaAsset] = useState(null); // 原廠換新 RMA Modal
  const [availableHardwares, setAvailableHardwares] = useState([]); // 可供掛載之硬體清單
  const [showHwDropdown, setShowHwDropdown] = useState(false); // 控制硬體下拉選單

  const statusConfig = {
    ACTIVE: { label: '在庫', color: '#047857', bgColor: '#dcfce7', borderColor: '#bbf7d0' },
    REPAIRING: { label: '異常/維修中', color: '#fa8c16', bgColor: '#fff7e6', borderColor: '#ffd591' },
    PENDING_SCRAP: { label: '停用/待報廢', color: '#595959', bgColor: '#f5f5f5', borderColor: '#d9d9d9' },
    SCRAPPED: { label: '已報廢', color: '#f5222d', bgColor: '#fff1f0', borderColor: '#ffccc7' },
    SHIPPED: { label: '已出貨', color: '#1d4ed8', bgColor: '#dbeafe', borderColor: '#bfdbfe' },
    LENT: { label: '借出/借用', color: '#b45309', bgColor: '#fef3c7', borderColor: '#fde68a' }
  };

  const fetchAssets = useCallback(async () => {
    setLoading(true);
    let res = brandFilter 
      ? await window.electronAPI.namedQuery('fetchAssetsListByBrand', [brandFilter])
      : await window.electronAPI.namedQuery('fetchAssetsList');
    
    if (res.success) setItems(res.rows);
    setLoading(false);
  }, [brandFilter]);

  // 廠牌與類型主檔，供編輯視窗的下拉選單使用。
  // 讓使用者從既有清單挑選而不是自由輸入，改錯字的同時也不會再造出新的錯字。
  const fetchBrandTypeOptions = useCallback(async () => {
    const [b, t] = await Promise.all([
      window.electronAPI.namedQuery('fetchDeviceBrands'),
      window.electronAPI.namedQuery('fetchDeviceTypes'),
    ]);
    if (b.success) setBrandOptions(b.rows || []);
    if (t.success) setTypeOptions(t.rows || []);
  }, []);

  const fetchCustomers = useCallback(async () => {
    const res = await window.electronAPI.namedQuery('fetchCustomers');
    if (res.success) setCustomers(res.rows);
  }, []);

  const fetchProjects = useCallback(async () => {
    const res = await window.electronAPI.namedQuery('fetchActiveProjects');
    if (res.success) setProjects(res.rows);
  }, []);

  useEffect(() => {
    const initPage = async () => {
      setCurrentPage(1);
      await Promise.all([fetchAssets(), fetchCustomers(), fetchProjects()]);
    };
    initPage();
  }, [fetchAssets, fetchCustomers, fetchProjects]);


  const handleEditClick = (item) => {
    fetchBrandTypeOptions();
    const f = { ...item };
    f._origSn = (f.sn || '').trim();
    f._origModel = f.model || '';
    f._origBrand = f.brand || '';
    f._origType = f.type || '';
    f._origSpec = f.specification || '';
    f._origComponents = Array.isArray(f.components) ? f.components : [];
    f._origAssetNo = f.asset_no || '';
    
    let attrs = {};
    try { attrs = typeof f.custom_attributes === 'string' ? JSON.parse(f.custom_attributes) : (f.custom_attributes || {}); } catch { attrs = {}; }
    f.custom_attributes = attrs;

    const compSns = f._origComponents.map(c => c.sn).filter(Boolean);
    const attrSns = (attrs.mounted_hw_sns || '')
      .split(/[,，\s\n]+/)
      .map(s => s.trim())
      .filter(Boolean);
    const allHwSns = Array.from(new Set([...compSns, ...attrSns]));
    f._origMountedHwSns = [...allHwSns];
    f.mounted_hw_sns = allHwSns.join(', ');

    f.ownership = f.ownership || 'FOR_SALE';
    ['installed_date', 'customer_warranty_expire', 'system_date', 'warranty_expire'].forEach(k => {
      if (f[k]) {
        try { f[k] = new Date(f[k]).toISOString().split('T')[0]; } catch { f[k] = ''; }
      } else { f[k] = ''; }
    });
    // 進貨日期、保固年數：存檔時比對才知道改了什麼，寫進事件紀錄
    Object.assign(f, pickWarrantyFields(f));
    f._origWarranty = pickWarrantyFields(f);
    f.end_user = f.end_user || attrs.end_user || '';
    f.contact_person = attrs.contact_person || f.partner_contact || '';
    f.contact_phone = attrs.contact_phone || f.partner_phone || '';
    // 編輯前的各欄位（與編輯視窗帶入的值同一套換算），存檔時比對出「舊 → 新」寫進事件紀錄
    f._origFields = deviceEditFields(f);
    setEditItem(f);
    setShowEditModal(true);
    setShowHwDropdown(false);
    setActiveMenuId(null);

    // 取得可供掛載之硬體清單
    if (window.electronAPI && typeof window.electronAPI.namedQuery === 'function') {
      window.electronAPI.namedQuery('fetchAvailableHardwares').then(res => {
        if (res && res.success && Array.isArray(res.rows)) {
          setAvailableHardwares(res.rows);
        }
      }).catch(err => console.error('fetchAvailableHardwares error:', err));
    }
  };

  const handleUpdateOwnership = async (id, sn, newOwnership, label) => {
    if (!window.confirm(`確定要將設備 [${sn || id}] 的資產歸屬變更為「${label}」嗎？`)) return;
    // 變更前的歸屬取列表上這一筆（改之前讀回來的值）
    const oldOwnership = items.find(i => i.id === id)?.ownership || 'FOR_SALE';
    const res = await window.electronAPI.namedQuery('updateAssetOwnership', [newOwnership, id]);
    if (res.success) {
      const changes = diffFields({ ownership: oldOwnership }, { ownership: newOwnership },
        [{ key: 'ownership', label: '資產歸屬', format: ownershipText }]);
      logUpdate('DEVICE', sn || id, '設備',
        `變更設備資產歸屬為「${label}」${changes.length ? `：${describeChanges(changes)}` : ''}`,
        { id, sn, oldOwnership, newOwnership, label, changes });
      window.dispatchEvent(new CustomEvent('db-update'));
      setActiveMenuId(null);
      fetchAssets();
    } else {
      alert('變更資產歸屬失敗：' + (res.error || '未知錯誤'));
    }
  };

  const handleDelete = async (id, sn) => {
    const targetItem = items.find(i => i.id === id);
    const displayName = sn || (targetItem ? `${targetItem.brand || ''} ${targetItem.model || ''}`.trim() : id);

    // 還掛著耗材就不能刪：刪掉設備會連帶刪掉掛載紀錄，LAB 數量卻還在，帳就對不起來
    try {
      const mountedRes = await window.electronAPI.namedQuery('fetchMountedConsumables', [id]);
      if (mountedRes.success && (mountedRes.rows || []).length > 0) {
        alert(`⚠️ 設備 [${displayName}] 還掛載著耗材：\n\n`
          + mountedRes.rows.map((m) => `· ${m.brand || ''} ${m.model || ''} × ${m.quantity}`).join('\n')
          + '\n\n請先在設備的編輯視窗「掛載耗材」卸載，再刪除設備。');
        return;
      }
    } catch (e) {
      console.error('檢查掛載耗材失敗:', e);
    }
    
    // 檢查是否有搭載硬體
    let mountedSns = [];
    if (targetItem) {
      let attrs = {};
      try { attrs = typeof targetItem.custom_attributes === 'string' ? JSON.parse(targetItem.custom_attributes) : (targetItem.custom_attributes || {}); } catch { /* 欄位不是合法 JSON 就當作沒有屬性 */ }
      const attrSns = (attrs.mounted_hw_sns || '').split(/[,，\s\n]+/).map(s => s.trim()).filter(Boolean);
      const compSns = (targetItem.components || []).map(c => c.sn).filter(Boolean);
      mountedSns = Array.from(new Set([...attrSns, ...compSns]));
    }

    const confirmMsg = mountedSns.length > 0
      ? `【提醒】設備 [${displayName}] 目前搭載有 ${mountedSns.length} 件硬體零組件 [${mountedSns.join(', ')}]！\n確認刪除將會一併解除這些硬體的伺服器綁定記錄。確定要刪除此設備嗎？`
      : `確定要刪除設備 [${displayName}] 嗎？`;

    if (!window.confirm(confirmMsg)) return;

    // 解除搭載硬體對此伺服器的綁定
    if (mountedSns.length > 0) {
      for (const hwSn of mountedSns) {
        try {
          await window.electronAPI.namedQuery('unbindHardwareServerSn', [hwSn]);
        } catch (e) {
          console.error(`[unbindHardwareServerSn] 刪除設備時解除硬體綁定失敗 (${hwSn}):`, e);
        }
      }
    }

    const res = await window.electronAPI.namedQuery('deleteAsset', [id]);
    if (res && res.success) {
      // 刪掉之後就查不到了：把這台設備的主要欄位留一份在紀錄裡
      const deleted = targetItem ? deviceDeleteSnapshot(targetItem) : { id, sn };
      const keyText = [
        `${deleted.brand || ''} ${deleted.model || ''}`.trim(),
        deleted.specification ? `規格 ${deleted.specification}` : '',
        `序號 ${deleted.sn || '無'}`,
        deleted.client ? `客戶 ${deleted.client}` : '',
        deleted.location ? `位置 ${deleted.location}` : '',
        deleted.status ? `狀態 ${statusConfig[deleted.status]?.label || deleted.status}` : '',
      ].filter(Boolean).join('，');
      logDelete('DEVICE', sn || id, '設備', `刪除設備紀錄 [${displayName}]（${keyText}）`,
        { id, sn, unmountedHardwares: mountedSns, deleted });
      setActiveMenuId(null);
      fetchAssets();
    } else {
      alert('刪除設備失敗：' + (res?.error || '未知錯誤'));
    }
  };

  const handleUpdateStatus = async (id, sn, newStatus, label) => {
    if (!window.confirm(`確定要變更為「${label}」嗎？`)) return;
    const res = await window.electronAPI.namedQuery('updateAssetStatus', [newStatus, id]);
    if (res.success) {
      // 原狀態以資料庫改之前的為準（先前寫的是字面上的「舊狀態」）
      const oldStatus = res.rows?.[0]?.old_status || 'UNKNOWN';
      const summary = `變更設備 [${sn || id}] 狀態為「${label}」`;
      await logStatusChange('DEVICE', sn || id, '設備', oldStatus, newStatus, summary, { id, sn, newStatus, label });
      // 掛在設備上的硬體狀態跟著設備（在庫／已出貨／借出／維修中；報廢不連動，見 syncMountedHardwareToDevice），
      // 狀態有變的硬體各記一筆
      if (sn) {
        const hw = await window.electronAPI.namedQuery('syncMountedHardwareToDevice', [sn]);
        await logMountedHwStatusSync(sn, hw?.success ? hw.rows : [], summary);
      }
      window.dispatchEvent(new CustomEvent('db-update'));
      setActiveMenuId(null);
      fetchAssets();
    }
  };

  const handleUpdate = async () => {
    if (!editItem) return;

    const newModel = (editItem.model || '').trim();
    const newSpec = (editItem.specification || '').trim();
    const newSn = (editItem.sn || '').trim();
    const origSn = (editItem._origSn || '').trim();
    const isSnChanged = newSn !== origSn;

    if (!newModel) {
      alert('請輸入型號 (Model)！');
      return;
    }

    // 序號防重檢查
    if (isSnChanged && newSn) {
      const checkRes = await window.electronAPI.namedQuery('checkAssetSnExistsExcludeSelf', [newSn, editItem.id]);
      if (checkRes.success && checkRes.rows?.length > 0) {
        alert(`序號「${newSn}」已存在於其他設備或資產，請勿重複使用！`);
        return;
      }
    }

    // 資產序號防重：只有公司資產會存編號，且只在編號有改時檢查
    if ((editItem.ownership || 'FOR_SALE') === 'COMPANY' && !sameAssetNo(editItem.asset_no, editItem._origAssetNo)) {
      const dupMsg = await checkDuplicateAssetNo(editItem.asset_no, editItem.id);
      if (dupMsg) {
        alert(dupMsg);
        return;
      }
    }

    // 解析設定之搭載硬體序號
    const origHwSns = editItem._origMountedHwSns || [];
    const targetHwSns = (editItem.mounted_hw_sns || '')
      .split(/[,，\s\n]+/)
      .map(s => s.trim())
      .filter(Boolean);
    const uniqueTargetHwSns = Array.from(new Set(targetHwSns));

    if (uniqueTargetHwSns.length > 0 && !newSn) {
      alert('請先填寫設備序號 (SN)，方可綁定搭載硬體！');
      return;
    }

    // 驗證填寫之搭載硬體 SN 是否皆已在系統中建檔
    if (uniqueTargetHwSns.length > 0) {
      const notFoundHwSns = [];
      for (const hwSn of uniqueTargetHwSns) {
        // 先檢查當前載入之可用硬體與原設備掛載硬體清單
        const matchedHw = (availableHardwares || []).find(h => (h.sn || '').trim().toLowerCase() === hwSn.toLowerCase()) || 
                          (editItem._origComponents || []).find(c => (c.sn || '').trim().toLowerCase() === hwSn.toLowerCase()) ||
                          origHwSns.find(s => s.trim().toLowerCase() === hwSn.toLowerCase());
        
        if (!matchedHw) {
          // 若快取/原掛載清單中查無，進一步向資料庫查詢確認
          try {
            const checkRes = await window.electronAPI.namedQuery('checkHardwareSnExists', [hwSn.trim()]);
            if (!checkRes || !checkRes.success || !checkRes.rows || checkRes.rows.length === 0) {
              notFoundHwSns.push(hwSn.trim());
            }
          } catch (err) {
            console.error(`[checkHardwareSnExists error] ${hwSn}:`, err);
            notFoundHwSns.push(hwSn.trim());
          }
        }
      }

      if (notFoundHwSns.length > 0) {
        alert(`【警告】以下搭載硬體 SN 尚未在系統中建檔：\n[${notFoundHwSns.join(', ')}]\n\n系統不允許自動建立未登記之硬體 SN！\n請確認硬體序號是否正確，或先至「硬體清單」建立該硬體資產後再進行綁定。`);
        return;
      }
    }

    // 若原設備有掛載硬體且序號發生變更，提示確認連動更新
    const mountedComponents = editItem._origComponents || [];
    if (isSnChanged && origSn && mountedComponents.length > 0) {
      const confirmSync = window.confirm(
        `偵測到本設備目前掛載了 ${mountedComponents.length} 件硬體零組件。\n\n設備序號即將由「${origSn}」變更為「${newSn || '無序號'}」，系統將一併同步更新所有掛載硬體的搭載設備序號。\n\n是否確定變更？`
      );
      if (!confirmSync) return;
    }

    // 廠牌與類型改為可編輯後，四個識別欄位任一變動都要重新對應品項主檔
    const newBrand = (editItem.brand || '').trim();
    const newType = (editItem.type || '').trim();
    const isIdentityChanged = (newModel !== (editItem._origModel || ''))
      || (newSpec !== (editItem._origSpec || ''))
      || (newBrand !== (editItem._origBrand || ''))
      || (newType !== (editItem._origType || ''));
    // 品項主檔怎麼跟著改的（直接更名／改對應到既有或新建的主檔／舊主檔沒人用而刪掉），寫進事件紀錄
    let itemMasterChange = null;
    if (isIdentityChanged) {
      let targetMasterId = null;
      const fromMasterId = editItem.item_master_id || null;
      const findRes = await window.electronAPI.namedQuery('findItemMaster', [
        newSpec,
        newType,
        newBrand,
        newModel
      ]);

      if (findRes.success && findRes.rows?.length > 0) {
        targetMasterId = findRes.rows[0].id;
        itemMasterChange = { action: 'REPOINT_EXISTING', fromMasterId, toMasterId: targetMasterId };
      } else {
        const countRes = await window.electronAPI.namedQuery('countAssetsByMasterId', [editItem.item_master_id]);
        const refCount = (countRes.success && countRes.rows?.[0]) ? parseInt(countRes.rows[0].count, 10) : 99;

        if (refCount <= 1) {
          // 這張主檔只有這一筆資產在用，直接改名不影響別人
          const renameRes = await window.electronAPI.namedQuery('updateItemMasterIdentity', [newSpec, newType, newBrand, newModel, editItem.item_master_id]);
          targetMasterId = editItem.item_master_id;
          itemMasterChange = { action: 'RENAME', fromMasterId, toMasterId: targetMasterId, success: !!renameRes?.success };
        } else {
          // 還有別的資產共用這張主檔，改名會連帶改到它們，因此另建一張
          const createRes = await window.electronAPI.namedQuery('insertItemMaster', [
            newSpec,
            newType,
            newBrand,
            newModel,
            '台',
            '設備'
          ]);
          if (createRes.success && createRes.rows?.length > 0) {
            targetMasterId = createRes.rows[0].id;
          }
          itemMasterChange = { action: 'REPOINT_NEW', fromMasterId, toMasterId: targetMasterId, sharedCount: refCount };
        }
      }

      if (targetMasterId && targetMasterId !== editItem.item_master_id) {
        const repointRes = await window.electronAPI.namedQuery('updateAssetMasterId', [targetMasterId, editItem.id]);
        if (itemMasterChange) itemMasterChange.success = !!repointRes?.success;
        if (editItem.item_master_id) {
          const orphanRes = await window.electronAPI.namedQuery('deleteItemMasterIfOrphan', [editItem.item_master_id]);
          if (itemMasterChange) itemMasterChange.orphanDeleted = !!(orphanRes?.success && (orphanRes.rows || []).length > 0);
        }
      }

      // 廠牌與類型清單也要補上新值，否則下次新增設備時選不到，
      // 又會被迫手動輸入而重新製造出大小寫不一致的重複項
      if (newBrand) await window.electronAPI.namedQuery('insertDeviceBrand', ['設備', newBrand]);
      if (newType) await window.electronAPI.namedQuery('insertDeviceType', ['設備', newType]);
      await window.electronAPI.namedQuery('insertDeviceModel', [newBrand, newModel, '設備']);
    }

    const updatedCustomAttributes = {
      ...(editItem.custom_attributes || {}),
      end_user: editItem.end_user || '',
      contact_person: editItem.contact_person || '',
      contact_phone: editItem.contact_phone || '',
      mounted_hw_sns: uniqueTargetHwSns.join(', ')
    };
    // 有選保固年數的，到期日依進貨日期／安裝日期算好再存
    const warranty = finalizeWarrantyFields(editItem);
    const res = await window.electronAPI.namedQuery('updateAssetDetails', [
        newSn || null, editItem.client, editItem.hostname, editItem.location, warranty.installed_date || null,
        warranty.customer_warranty_expire || null, editItem.system_date || null, warranty.warranty_expire || null,
        editItem.os, editItem.nic, updatedCustomAttributes, editItem.ownership || 'FOR_SALE', editItem.id,
        editItem.remarks || null, editItem.asset_no || null
    ]);
    if (res.success) {
      // 進貨日期與保固年數另外存（updateAssetDetails 的參數 RMA 換貨也在用，不動它）
      const warrantyRes = await window.electronAPI.namedQuery('updateAssetWarrantyInfo', warrantyInfoParams(warranty, editItem.id));
      if (!warrantyRes?.success) {
        alert('進貨日期／保固資訊儲存失敗：' + (warrantyRes?.error || '未知錯誤'));
      }

      // 若序號有變更，連動更新掛載硬體以及相關明細
      if (isSnChanged && origSn) {
        await window.electronAPI.namedQuery('updateMountedHardwareServerSn', [newSn, origSn]);
        await window.electronAPI.namedQuery('updateRepairItemsSn', [newSn, origSn]);
        await window.electronAPI.namedQuery('updateOutboundItemsSn', [newSn, origSn]);
        await window.electronAPI.namedQuery('updateInboundItemsSn', [newSn, origSn]);
      }

      // 處理搭載硬體 SN 的連動綁定與解綁
      const toUnbind = origHwSns.filter(sn => !uniqueTargetHwSns.some(t => t.toLowerCase() === sn.toLowerCase()));
      for (const hwSn of toUnbind) {
        try {
          await window.electronAPI.namedQuery('unbindHardwareServerSn', [hwSn.trim()]);
        } catch (err) {
          console.error(`[unbindHardwareServerSn] 解綁失敗 (${hwSn}):`, err);
        }
      }

      const notFoundHwSns = [];
      if (newSn) {
        for (const hwSn of uniqueTargetHwSns) {
          try {
            const bindRes = await window.electronAPI.namedQuery('bindHardwareToServerSn', [
              newSn, 
              hwSn.trim(),
              editItem.client || null,
              editItem.location || null,
              editItem.ownership || 'FOR_SALE'
            ]);
            if (!bindRes || !bindRes.success || (Array.isArray(bindRes.rows) && bindRes.rows.length === 0)) {
              console.error(`[bindHardwareToServerSn] 綁定失敗或查無對應硬體 (${hwSn} -> ${newSn}):`, bindRes?.error);
              notFoundHwSns.push(hwSn);
            }
          } catch (err) {
            console.error(`[bindHardwareToServerSn] 執行異常 (${hwSn} -> ${newSn}):`, err);
            notFoundHwSns.push(hwSn);
          }
        }
      }

      // 新掛上去的硬體狀態跟著設備：設備已出貨時才掛上的，也要變成已出貨；狀態有變的各記一筆
      if (newSn) {
        const hw = await window.electronAPI.namedQuery('syncMountedHardwareToDevice', [newSn]);
        await logMountedHwStatusSync(newSn, hw?.success ? hw.rows : [], '編輯設備時掛上');
      }

      if (notFoundHwSns.length > 0) {
        alert(`【警告】以下搭載硬體 SN 綁定異常（查無已建立之硬體資料）：\n[${notFoundHwSns.join(', ')}]\n\n系統未自動建立未登記之硬體，請確認硬體庫存資料。`);
      }

      // 序號變更改用共用寫法：三個能改序號的入口（設備編輯、硬體編輯、
      // 進貨單明細更正）敘述一致，並帶上 details.snChanged 供品項履歷分類。
      const auditName = `${editItem.brand || ''} ${editItem.model || ''}`;

      // 搭載硬體的加掛與卸下另外記一筆。先前只把清單塞進 details，
      // 敘述完全沒提，履歷與事件紀錄上都看不出這台機器的組態被動過。
      const addedHwSns = uniqueTargetHwSns.filter(
        (sn) => !origHwSns.some((o) => o.trim().toLowerCase() === sn.trim().toLowerCase())
      );
      await logMountChange(newSn || origSn, auditName, { added: addedHwSns, removed: toUnbind });

      const auditDetails = {
        sn: newSn,
        origSn: origSn,
        isSnChanged,
        syncedHardwareCount: mountedComponents.length,
        mountedHwSns: uniqueTargetHwSns,
        client: editItem.client,
        hostname: editItem.hostname,
        location: editItem.location,
        ownership: editItem.ownership,
        os: editItem.os,
        nic: editItem.nic,
        // 保固資訊沒存成時，只留 updateAssetDetails 一併寫進去的那三個日期，不把沒存成的值記成已存
        ...(warrantyRes?.success ? warranty : {
          installed_date: warranty.installed_date,
          customer_warranty_expire: warranty.customer_warranty_expire,
          warranty_expire: warranty.warranty_expire,
        }),
      };
      // 日期與保固有改才寫進敘述，事件紀錄與履歷上看得出保固年數是誰、何時改的
      const warrantyChanges = warrantyRes?.success ? diffWarrantyFields(editItem._origWarranty, warranty) : [];
      if (warrantyChanges.length > 0) auditDetails.warrantyChanges = warrantyChanges;
      const warrantyText = warrantyChanges.length > 0 ? describeWarrantyChanges(warrantyChanges) : '';

      // 其他每個改到的欄位：變更前取開啟編輯時的原值（_origFields），變更後取實際寫回的值
      const fieldChanges = diffFields(
        editItem._origFields || {},
        deviceEditFields({ ...editItem, brand: newBrand, type: newType, model: newModel, specification: newSpec, custom_attributes: updatedCustomAttributes }),
        DEVICE_EDIT_FIELDS,
      );
      const snChange = isSnChanged ? [{ field: 'sn', label: '序號', from: origSn, to: newSn }] : [];
      // 一份完整的變更清單（欄位 + 序號 + 保固），事件查詢以表格列出變更前／變更後
      const allChanges = [...fieldChanges, ...snChange, ...warrantyChanges];
      if (allChanges.length > 0) auditDetails.changes = allChanges;
      if (itemMasterChange) auditDetails.itemMasterChange = itemMasterChange;
      // 敘述：欄位寫成「欄位：舊 → 新」；保固沿用原本的寫法接在後面
      const changeText = [describeChanges(fieldChanges), warrantyText, describeItemMasterChange(itemMasterChange)]
        .filter(Boolean).join('；');

      if (isSnChanged) {
        await logSnChange('DEVICE', origSn, newSn, auditName,
          `設備編輯；已同步連動 ${mountedComponents.length} 件掛載硬體${changeText ? `；${changeText}` : ''}`, auditDetails);
      } else {
        await logUpdate('DEVICE', newSn || editItem.id, auditName,
          `編輯設備詳細資訊 [${newSn || editItem.id}]${changeText ? `：${changeText}` : ''}`, auditDetails);
      }
      setShowEditModal(false);
      window.dispatchEvent(new CustomEvent('db-update'));
      fetchAssets();
    } else {
      // 明細沒存成，但品項主檔已經先改了（改名或改對應），這部分仍要留紀錄
      if (itemMasterChange) {
        const identityChanges = diffFields(editItem._origFields || {},
          { brand: newBrand, type: newType, model: newModel, specification: newSpec },
          DEVICE_EDIT_FIELDS.filter(f => ['brand', 'type', 'model', 'specification'].includes(f.key)));
        await logFieldChanges('DEVICE', origSn || editItem.id, `${newBrand} ${newModel}`,
          `編輯設備 [${origSn || editItem.id}] 時品項主檔已變更（其餘欄位儲存失敗）；${describeItemMasterChange(itemMasterChange)}`,
          identityChanges, { id: editItem.id, sn: origSn, itemMasterChange, saveError: res.error || '' });
      }
      alert('儲存失敗：' + (res.error || '未知錯誤'));
    }
  };

  const statusPriority = { 'REPAIRING': 1, 'LENT': 2, 'ACTIVE': 3, 'SHIPPED': 4, 'PENDING_SCRAP': 5, 'SCRAPPED': 6 };

  // 排序用的基準日：整次排序共用同一個，避免跨午夜時前後比較不一致
  const sortToday = new Date();

  const sortedItems = items
    .filter(item => {
      if (selectedCardKey) {
        const isTargetRetired = selectedCardKey.endsWith(':::RETIRED');
        const targetKey = isTargetRetired ? selectedCardKey.replace(':::RETIRED', '') : selectedCardKey;
        const itemKey = getItemAggregationKey(item, aggregationMode);
        const itemRetired = isItemRetired(item, retiredKeys);
        if (itemKey !== targetKey || itemRetired !== isTargetRetired) return false;
        if (!matchesDrilldown(item, aggregationMode, selectedSubKey)) return false;
      }
      const searchGroups = parseSearchQuery(searchTerm);
      if (searchGroups.length === 0) return true;
      return matchesSearchQuery(searchGroups, term => {
        let attrs = {};
        try { attrs = typeof item.custom_attributes === 'string' ? JSON.parse(item.custom_attributes) : (item.custom_attributes || {}); } catch { /* 欄位不是合法 JSON 就當作沒有屬性 */ }
        return (item.sn || '').toLowerCase().includes(term) || (item.specification || '').toLowerCase().includes(term) ||
          (item.hostname || '').toLowerCase().includes(term) || (item.brand || '').toLowerCase().includes(term) ||
          (item.model || '').toLowerCase().includes(term) || (item.client || '').toLowerCase().includes(term) ||
          (item.end_user || attrs.end_user || '').toLowerCase().includes(term) ||
          (item.asset_no || '').toLowerCase().includes(term) ||
          (item.location || '').toLowerCase().includes(term);
      });
    })
    .sort((a, b) => {
      // 第一排序：狀態
      const priorityDiff = (statusPriority[a.status] || 99) - (statusPriority[b.status] || 99);
      if (priorityDiff !== 0) return priorityDiff;

      // 第二排序：已過保的排到同狀態的最後面。
      // 基準日在排序開始前取一次，避免同一次排序中前後比較的基準不一致。
      const expiredDiff = (isFullyOutOfWarranty(a, sortToday) ? 1 : 0)
        - (isFullyOutOfWarranty(b, sortToday) ? 1 : 0);
      if (expiredDiff !== 0) return expiredDiff;

      return (b.id || 0) - (a.id || 0);
    });

  const totalPages = Math.ceil(sortedItems.length / itemsPerPage);
  const paginatedItems = sortedItems.slice((currentPage - 1) * itemsPerPage, currentPage * itemsPerPage);

  // 卡片排列以登入身分為範圍存在伺服器端，每個人各自一份
  // 排列依聚合維度分開存放：切到別的維度時卡片整批換掉，共用一份會被清光
  const [layoutMap, setLayoutMap, layoutLoaded] = useCardLayoutByMode('cardLayout:deviceList', aggregationMode, 'device_list_layout_map');
  const [draggingCardKey, setDraggingCardKey] = useState(null);

  const handleSlotDragOver = (e) => { e.preventDefault(); };
  const handleCardDragStart = (e, key) => { setDraggingCardKey(key); e.dataTransfer.setData('text/plain', key); };

  const handleDropOnSlot = (e, targetSlotIdx) => {
    e.preventDefault();
    const key = e.dataTransfer.getData('text/plain');
    const newMap = { ...layoutMap };
    const oldSlotIdx = Object.keys(newMap).find(k => newMap[k] === key);
    if (oldSlotIdx !== undefined) delete newMap[oldSlotIdx];
    if (newMap[targetSlotIdx]) { if (oldSlotIdx !== undefined) newMap[oldSlotIdx] = newMap[targetSlotIdx]; }
    newMap[targetSlotIdx] = key;
    setLayoutMap(newMap);
    setDraggingCardKey(null);
  };


  const toggleRetire = (e, key, isRetiredParam) => {
    e.stopPropagation();
    const isRetired = isRetiredParam !== undefined ? isRetiredParam : retiredKeys.includes(key);
    const msg = isRetired ? `確定要將此卡片從汰舊區復原嗎？` : `確定要將此卡片移至汰舊區嗎？`;
    
    setConfirmModal({
      show: true,
      msg,
      onConfirm: () => {
        const newRetired = computeNewRetiredKeys(key, isRetired, retiredKeys, aggregationMode);
        setRetiredKeys(newRetired);
        localStorage.setItem('device_list_retired_keys', JSON.stringify(newRetired));
        window.dispatchEvent(new CustomEvent('retired-update'));
        setConfirmModal({ show: false, msg: '', onConfirm: null });
      }
    });
  };

  const handleCardClick = (st) => {
    const cardId = st.isRetired ? `${st.key}:::RETIRED` : st.key;
    if (selectedCardKey === cardId) {
      setSelectedCardKey(null);
    } else {
      setSelectedCardKey(cardId);
    }
    setCurrentPage(1);
  };

  const renderStats = () => {
    const { activeStatsMap, retiredStatsMap } = aggregateCards(items, aggregationMode, retiredKeys);
    const activeKeys = Object.keys(activeStatsMap);
    const retiredList = Object.values(retiredStatsMap);

    if (activeKeys.length === 0 && retiredList.length === 0) return null;

    if (brandFilter || searchTerm || selectedCardKey) {
      const searchGroups = parseSearchQuery(searchTerm);
      const filterCard = (st) => {
        if (selectedCardKey) {
          const cardId = st.isRetired ? `${st.key}:::RETIRED` : st.key;
          if (cardId !== selectedCardKey) return false;
        }
        if (brandFilter && st.brand !== brandFilter) return false;
        if (searchGroups.length === 0) return true;
        const target = getCardSearchText(st);
        return matchesSearchQuery(searchGroups, t => target.includes(t));
      };

      const activeMatches = Object.values(activeStatsMap).filter(filterCard);
      const retiredMatches = Object.values(retiredStatsMap).filter(filterCard);

      // 點了卡片：卡片區只列出它底下的子卡片（依類型→廠牌、依廠牌→型號、依型號→規格），
      // 不再同時顯示這張卡片與其他卡片，免得佔版面。返回上一層就回到原本的卡片
      const drill = selectedCardKey ? getAssetDrilldown(aggregationMode) : null;
      const parentStat = [...activeMatches, ...retiredMatches]
        .find((st) => (st.isRetired ? `${st.key}:::RETIRED` : st.key) === selectedCardKey);
      const drillEl = drill && parentStat ? (
        <DrilldownCards
          parentTitle={getDrilldownParentTitle(parentStat, aggregationMode)}
          childLabel={drill.label}
          cards={buildDrilldownCards(
            items.filter((i) => getItemAggregationKey(i, aggregationMode) === parentStat.key
              && isItemRetired(i, retiredKeys) === !!parentStat.isRetired),
            aggregationMode,
          ).map((st) => assetDrillCard(st, { withLab: false }))}
          selectedKey={selectedSubKey}
          onSelect={(key) => { setSelectedSubKey(key); setCurrentPage(1); }}
          onBack={() => { setSelectedCardKey(null); setCurrentPage(1); }}
          unit="台"
        />
      ) : null;

      if (drillEl) {
        return (
          <div style={{ marginBottom: '24px', padding: '16px', backgroundColor: 'var(--bg-surface-subtle)', borderRadius: '16px', border: '1px solid var(--border-color)' }}>
            {drillEl}
          </div>
        );
      }

      return (
        <div style={{ position: 'relative' }}>
          {activeMatches.length > 0 && (
            <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '24px', padding: '16px', backgroundColor: 'var(--bg-surface-subtle)', borderRadius: '16px', border: '1px solid var(--border-color)' }}>
              {activeMatches.map(st => {
                const isSelected = selectedCardKey === st.key;
                return (
                <div 
                  key={st.key}
                  onClick={() => handleCardClick(st)}
                  style={{ 
                    backgroundColor: isSelected ? 'var(--primary-bg, rgba(37, 99, 235, 0.08))' : 'var(--bg-surface)', 
                    padding: '12px 16px', 
                    borderRadius: '12px', 
                    border: isSelected ? '2px solid var(--primary-color)' : '1px solid var(--border-color)', 
                    boxShadow: isSelected ? '0 4px 12px rgba(37, 99, 235, 0.2)' : 'var(--card-shadow)',
                    cursor: 'pointer',
                    minWidth: '220px',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    transition: 'all 0.2s',
                    position: 'relative'
                  }}
                >
                  <button onClick={(e) => toggleRetire(e, st.key, false)} style={{ position: 'absolute', top: '8px', right: '8px', border: 'none', background: 'none', color: 'var(--text-subtle)', cursor: 'pointer', padding: '4px', display: 'flex', alignItems: 'center' }} title="將此卡片移至汰舊區">
                    <Archive size={14} />
                  </button>
                  <div style={{ marginBottom: '8px', borderBottom: '1px solid var(--border-color)', paddingBottom: '6px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div style={{ fontSize: '14px', fontWeight: '900', color: isSelected ? 'var(--primary-color)' : 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' }}>
                        <Cpu size={15} color={isSelected ? 'var(--primary-color)' : 'var(--text-muted)'} /> {getCardTitle(st, aggregationMode)}
                      </div>
                      <span style={{ fontSize: '11px', fontWeight: '800', color: isSelected ? 'var(--primary-color)' : 'var(--text-muted)', backgroundColor: 'var(--bg-surface-subtle)', padding: '2px 6px', borderRadius: '6px', marginRight: '20px' }}>
                        共 {st.total} 台
                      </span>
                    </div>
                    {showsModelSubtitle(aggregationMode) && (
                      <div style={{ color: 'var(--text-muted)', fontSize: '11px', fontWeight: '700', marginTop: '2px', paddingLeft: '21px', whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' }}>
                        {st.type} - {st.model}
                      </div>
                    )}
                    {aggregationMode === 'SPEC' && st.specification && (
                      <div style={{ color: 'var(--text-subtle)', fontSize: '10px', fontWeight: '500', marginTop: '2px', paddingLeft: '21px', whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' }} title={st.specification}>
                        {st.specification}
                      </div>
                    )}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '4px 6px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px' }}><span style={{ color: 'var(--text-muted)' }}>在庫</span><span style={{ color: '#16a34a', fontWeight: '800' }}>{st.active}</span></div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px' }}><span style={{ color: 'var(--text-muted)' }}>出貨</span><span style={{ color: '#3b82f6', fontWeight: '800' }}>{st.shipped}</span></div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px' }}><span style={{ color: 'var(--text-muted)' }}>借出</span><span style={{ color: '#d97706', fontWeight: '800' }}>{st.lent || 0}</span></div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px' }}><span style={{ color: 'var(--text-muted)' }}>維修</span><span style={{ color: '#ef4444', fontWeight: '800' }}>{st.repair}</span></div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px' }}><span style={{ color: 'var(--text-muted)' }}>報廢</span><span style={{ color: 'var(--text-subtle)', fontWeight: '800' }}>{st.scrapped}</span></div>
                  </div>
                </div>
              );
            })}
          </div>
          )}
          {renderRetiredSection(retiredMatches)}
        </div>
      );
    }

    // 1. 自動清理佈局：移除已不存在於 activeKeys 的幽靈 Key
    const cleanedLayoutMap = {};
    Object.entries(layoutMap).forEach(([idx, key]) => {
      if (activeKeys.includes(key)) cleanedLayoutMap[idx] = key;
    });

    // 2. 檢查是否有漏掉的新 Key 需要加入
    const assignedKeys = Object.values(cleanedLayoutMap);
    const missingKeys = activeKeys.filter(k => !assignedKeys.includes(k));
    
    let currentLayoutMap = cleanedLayoutMap;
    if (missingKeys.length > 0 || Object.keys(cleanedLayoutMap).length !== Object.keys(layoutMap).length) {
      const updatedMap = { ...cleanedLayoutMap };
      let currentIdx = 0;
      missingKeys.forEach(key => {
        while (updatedMap[currentIdx]) currentIdx++;
        updatedMap[currentIdx] = key;
      });
      currentLayoutMap = updatedMap;
      // 伺服器上的排列還沒回來前不要回寫，否則會把使用者存好的位置
      // 蓋成這次剛算出來的預設位置
      if (layoutLoaded) setLayoutMap(updatedMap);
    }

    // 3. 根據清理後的佈局計算實際需要的行數
    const maxOccupiedIdx = Object.keys(currentLayoutMap).reduce((max, current) => Math.max(max, parseInt(current)), -1);
    const rows = Math.max(1, Math.ceil((maxOccupiedIdx + 1) / cardColumns) + (draggingCardKey ? 1 : 0));
    const SLOTS_COUNT = rows * cardColumns;
    const slots = Array.from({ length: SLOTS_COUNT });

    return (
      <div ref={cardGridRef} data-card-columns={cardColumns} style={{ display: 'grid', gridTemplateColumns: `repeat(${cardColumns}, minmax(0, 1fr))`, gap: '12px', marginBottom: '24px', padding: '16px', backgroundColor: 'var(--bg-surface-subtle)', borderRadius: '16px', border: '1px solid var(--border-color)' }}>
        {slots.map((_, idx) => {
          const cardKey = currentLayoutMap[idx];
          const st = activeStatsMap[cardKey];
          const isSelected = st && selectedCardKey === st.key;
          return (
            <div key={idx} onDragOver={handleSlotDragOver} onDrop={(e) => handleDropOnSlot(e, idx)} style={{ minHeight: '100px', borderRadius: '12px', border: draggingCardKey ? '1px dashed var(--border-color)' : '1px solid transparent', backgroundColor: draggingCardKey ? 'var(--bg-surface-hover)' : 'transparent', transition: 'all 0.2s' }}>
              {st && (
                <div draggable onDragStart={(e) => handleCardDragStart(e, st.key)} onClick={() => handleCardClick(st)} style={{ backgroundColor: isSelected ? 'var(--primary-bg, rgba(37, 99, 235, 0.08))' : 'var(--bg-surface)', padding: '12px', borderRadius: '12px', border: isSelected ? '2px solid var(--primary-color)' : '1px solid var(--border-color)', boxShadow: isSelected ? '0 4px 12px rgba(37, 99, 235, 0.2)' : 'var(--card-shadow)', cursor: 'pointer', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', opacity: draggingCardKey === st.key ? 0.3 : 1, transform: 'scale(1)', transition: 'transform 0.1s', position: 'relative' }} onMouseEnter={(e) => e.currentTarget.style.transform = 'scale(1.02)'} onMouseLeave={(e) => e.currentTarget.style.transform = 'scale(1)'}>
                  <button onClick={(e) => toggleRetire(e, st.key, false)} style={{ position: 'absolute', top: '8px', right: '8px', border: 'none', background: 'none', color: 'var(--text-subtle)', cursor: 'pointer', padding: '4px', display: 'flex', alignItems: 'center' }} title="將此卡片移至汰舊區">
                    <Archive size={14} />
                  </button>
                  <div style={{ marginBottom: '8px', borderBottom: '1px solid var(--border-color)', paddingBottom: '6px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div style={{ fontSize: '13px', fontWeight: '900', color: isSelected ? 'var(--primary-color)' : 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' }}>
                        <Cpu size={14} color={isSelected ? 'var(--primary-color)' : 'var(--text-muted)'} /> {getCardTitle(st, aggregationMode)}
                      </div>
                      <span style={{ fontSize: '10px', fontWeight: '800', color: isSelected ? 'var(--primary-color)' : 'var(--text-muted)', backgroundColor: 'var(--bg-surface-subtle)', padding: '1px 5px', borderRadius: '4px', marginRight: '18px' }}>
                        共 {st.total} 台
                      </span>
                    </div>
                    {showsModelSubtitle(aggregationMode) && (
                      <div style={{ color: 'var(--text-muted)', fontSize: '11px', fontWeight: '700', marginTop: '2px', paddingLeft: '19px', whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' }}>
                        {st.type} - {st.model}
                      </div>
                    )}
                    {aggregationMode === 'SPEC' && st.specification && (
                      <div style={{ color: 'var(--text-subtle)', fontSize: '10px', fontWeight: '500', marginTop: '2px', paddingLeft: '19px', whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' }} title={st.specification}>
                        {st.specification}
                      </div>
                    )}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '3px 4px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '10px' }}><span style={{ color: 'var(--text-muted)' }}>在庫</span><span style={{ color: '#16a34a', fontWeight: '800' }}>{st.active}</span></div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '10px' }}><span style={{ color: 'var(--text-muted)' }}>出貨</span><span style={{ color: '#3b82f6', fontWeight: '800' }}>{st.shipped}</span></div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '10px' }}><span style={{ color: 'var(--text-muted)' }}>借出</span><span style={{ color: '#d97706', fontWeight: '800' }}>{st.lent || 0}</span></div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '10px' }}><span style={{ color: 'var(--text-muted)' }}>維修</span><span style={{ color: '#ef4444', fontWeight: '800' }}>{st.repair}</span></div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '10px' }}><span style={{ color: 'var(--text-muted)' }}>報廢</span><span style={{ color: 'var(--text-subtle)', fontWeight: '800' }}>{st.scrapped}</span></div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
        {renderRetiredSection(retiredList)}
      </div>
    );
  };

  const renderRetiredSection = (list) => {
    if (list.length === 0) return null;
    return (
      <div style={{ marginTop: '24px', borderTop: '2px dashed var(--border-color)', paddingTop: '24px', marginBottom: '32px', gridColumn: 'span 6' }}>
        <h3 style={{ fontSize: '16px', fontWeight: '900', color: 'var(--text-muted)', marginBottom: '16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Archive size={18} /> 汰舊 / 停用區塊 (Retired Items)
        </h3>
        <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
          {list.map(st => {
            const isSelected = selectedCardKey === `${st.key}:::RETIRED`;
            return (
              <div 
                key={st.key} 
                onClick={() => handleCardClick(st)} 
                style={{ 
                  backgroundColor: isSelected ? 'var(--primary-bg, rgba(37, 99, 235, 0.08))' : 'var(--bg-surface)', 
                  padding: '10px', 
                  borderRadius: '12px', 
                  border: isSelected ? '2px solid var(--primary-color)' : '1px solid var(--border-color)', 
                  cursor: 'pointer', 
                  minWidth: '220px', 
                  opacity: isSelected ? 1 : 0.6, 
                  position: 'relative' 
                }} 
                onMouseEnter={(e) => e.currentTarget.style.opacity = '1'} 
                onMouseLeave={(e) => { if (!isSelected) e.currentTarget.style.opacity = '0.6'; }}
              >
                <button onClick={(e) => toggleRetire(e, st.key, true)} style={{ position: 'absolute', top: '8px', right: '8px', border: 'none', background: 'var(--bg-surface-subtle)', color: 'var(--text-muted)', borderRadius: '4px', padding: '4px', cursor: 'pointer', display: 'flex', alignItems: 'center' }} title="復原此卡片">
                  <RotateCcw size={14} />
                </button>
                <div style={{ marginBottom: '8px', borderBottom: '1px solid var(--border-color)', paddingBottom: '6px' }}>
                  <div style={{ fontSize: '12px', fontWeight: '900', color: isSelected ? 'var(--primary-color)' : 'var(--text-main)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px' }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                      <Cpu size={12} color={isSelected ? 'var(--primary-color)' : 'var(--text-muted)'} /> {getCardTitle(st, aggregationMode)}
                    </span>
                    <span style={{ fontSize: '10px', fontWeight: '800', color: isSelected ? 'var(--primary-color)' : 'var(--text-muted)', backgroundColor: 'var(--bg-surface-subtle)', padding: '1px 5px', borderRadius: '4px', marginRight: '22px' }}>
                      共 {st.total} 台
                    </span>
                  </div>
                  {showsModelSubtitle(aggregationMode) && (
                    <div style={{ color: 'var(--text-muted)', fontSize: '10px', fontWeight: '700', marginTop: '2px', paddingLeft: '16px' }}>
                      {st.type} - {st.model}
                    </div>
                  )}
                  {aggregationMode === 'SPEC' && st.specification && (
                    <div style={{ color: 'var(--text-subtle)', fontSize: '9px', fontWeight: '500', marginTop: '2px', paddingLeft: '16px', whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden' }} title={st.specification}>
                      {st.specification}
                    </div>
                  )}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '3px 6px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '10px' }}><span style={{ color: 'var(--text-muted)' }}>在庫</span><span style={{ color: '#16a34a', fontWeight: '800' }}>{st.active}</span></div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '10px' }}><span style={{ color: 'var(--text-muted)' }}>出貨</span><span style={{ color: '#3b82f6', fontWeight: '800' }}>{st.shipped}</span></div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '10px' }}><span style={{ color: 'var(--text-muted)' }}>借出</span><span style={{ color: '#d97706', fontWeight: '800' }}>{st.lent || 0}</span></div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '10px' }}><span style={{ color: 'var(--text-muted)' }}>維修</span><span style={{ color: '#ef4444', fontWeight: '800' }}>{st.repair}</span></div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '10px' }}><span style={{ color: 'var(--text-muted)' }}>報廢</span><span style={{ color: 'var(--text-subtle)', fontWeight: '800' }}>{st.scrapped}</span></div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const containerStyle = {
    padding: isSplitMode ? '0' : 'var(--content-padding, 16px 20px)',
    backgroundColor: isSplitMode ? 'transparent' : 'var(--bg-app)',
    minHeight: isSplitMode ? 'auto' : '100%'
  };
  const cardStyle = { 
    backgroundColor: 'var(--bg-surface)', 
    borderRadius: 'var(--card-radius, 14px)', 
    padding: 'var(--card-padding, 16px 20px)', 
    boxShadow: 'var(--card-shadow)', 
    border: '1px solid var(--border-color)', 
    color: 'var(--text-main)',
    display: 'flex',
    flexDirection: 'column',
    minHeight: isSplitMode ? 'auto' : 'calc(100vh - var(--topbar-height, 56px) - 40px)'
  };
  const menuButtonStyle = { display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 10px', border: 'none', background: 'none', cursor: 'pointer', fontSize: '12px', fontWeight: '600', color: 'var(--text-muted)', borderRadius: '8px', textAlign: 'left' };
  const editLabelStyle = { display: 'block', fontWeight: 800, fontSize: '13px', marginBottom: '6px', color: 'var(--text-muted)' };
  const editInputStyle = { width: '100%', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--input-border)', backgroundColor: 'var(--input-bg)', color: 'var(--input-text)', outline: 'none', fontSize: '13px' };
  const navBtnStyle = { padding: '6px 14px', borderRadius: '8px', border: '1px solid var(--border-color)', backgroundColor: 'var(--bg-surface)', color: 'var(--text-main)', cursor: 'pointer', fontWeight: '700', fontSize: '12px' };
  const thStyle = { 
    padding: 'var(--table-cell-padding-y, 8px) calc(var(--table-cell-padding-x, 10px) * 0.6)', 
    fontSize: '12px', 
    color: 'var(--table-header-text)', 
    fontWeight: '900',
    position: 'sticky',
    top: 0,
    zIndex: 4,
    backgroundColor: 'var(--table-header-bg)',
    boxShadow: '0 1px 0 var(--border-color)',
    whiteSpace: 'nowrap'
  };
  const tdStyle = { 
    padding: 'var(--table-cell-padding-y, 8px) calc(var(--table-cell-padding-x, 10px) * 0.6)', 
    fontSize: '13px', 
    color: 'var(--text-main)' 
  };

  return (
    <div style={containerStyle}>
      <ColumnVisibilityModal
        isOpen={showColumnModal}
        onClose={() => setShowColumnModal(false)}
        title="設備列表 - 自訂顯示欄位"
        columns={DEVICE_COLUMNS}
        isVisible={isVisible}
        onToggle={toggleColumn}
        onShowAll={showAllColumns}
      />
      <div style={cardStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--page-title-margin, 14px)', flexWrap: 'wrap', gap: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
            <div>
              <h1 style={{ fontSize: 'var(--page-title-size, 1.35rem)', fontWeight: '900', color: 'var(--text-main)', margin: 0 }}>
                {brandFilter ? `${brandFilter} - 設備清單` : '設備列表 (Device List)'}
              </h1>
              <p style={{ color: 'var(--text-muted)', fontSize: '12px', marginTop: '2px', marginBottom: 0 }}>檢視全系統的獨立設備資產狀態、出入庫歷程及硬體搭載情況。</p>
            </div>
            {!isSplitMode && (
              <div style={{ display: 'flex', backgroundColor: 'var(--bg-surface-subtle)', padding: '4px', borderRadius: '10px', border: '1px solid var(--border-color)' }}>
                <button
                  onClick={() => setShowAddModal(true)}
                  style={{
                    padding: '8px 16px',
                    backgroundColor: 'var(--primary-color)',
                    color: '#fff',
                    border: 'none',
                    borderRadius: '8px',
                    cursor: 'pointer',
                    fontWeight: 700,
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    boxShadow: '0 4px 12px rgba(37, 99, 235, 0.3)'
                  }}
                >
                  ➕ 新增設備 (Add Device)
                </button>
              </div>
            )}
            {(brandFilter || searchTerm || selectedCardKey) && (
              <button 
                onClick={() => { setSearchTerm(''); setSelectedCardKey(null); setSearchParams({}); }}
                style={{ padding: '4px 12px', borderRadius: '20px', backgroundColor: 'var(--bg-surface-subtle)', border: '1px solid var(--border-color)', color: 'var(--text-muted)', fontSize: '11px', fontWeight: '700', cursor: 'pointer' }}
              >
                清除所有篩選 ×
              </button>
            )}
          </div>
          <div style={{ display: 'flex', gap: '14px', alignItems: 'center' }}>
            {/* 卡片聚合維度選擇器 */}
            <CardAggregationSelect
              value={aggregationMode}
              onChange={handleAggregationModeChange}
              modes={ASSET_AGGREGATION_MODES}
            />

            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <button
              type="button"
              onClick={() => setShowColumnModal(true)}
              title="自訂這個列表要顯示哪些欄位"
              style={{
                display: 'flex', alignItems: 'center', gap: '6px',
                padding: '9px 14px', borderRadius: '30px',
                border: '1.5px solid var(--border-color)', backgroundColor: 'var(--bg-surface-subtle)',
                color: 'var(--text-main)', fontSize: '13px', fontWeight: 700, cursor: 'pointer',
              }}
            >
              <Columns3 size={15} /> 自訂顯示欄位
              {hiddenCount > 0 && (
                <span style={{ fontSize: '11px', fontWeight: 800, color: '#fff', backgroundColor: 'var(--primary-color)', borderRadius: '10px', padding: '1px 7px' }}>
                  已隱藏 {hiddenCount}
                </span>
              )}
            </button>
            <div style={{ position: 'relative' }}>
              <Search size={18} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-subtle)' }} />
              <input type="text" placeholder={SEARCH_PLACEHOLDER} value={searchTerm} onChange={(e) => {setSearchTerm(e.target.value); setCurrentPage(1);}} style={{ padding: '10px 12px 10px 42px', borderRadius: '30px', border: '1.5px solid var(--input-border)', backgroundColor: 'var(--input-bg)', color: 'var(--input-text)', width: '220px', outline: 'none' }} />
            </div>
            </div>
          </div>
        </div>

        {renderStats()}

        { (brandFilter || searchTerm || selectedCardKey) ? (
          <>
            {loading ? (
              <div style={{ textAlign: 'center', padding: '100px', color: 'var(--text-muted)' }}>載入中...</div>
            ) : (
              paginatedItems.length > 0 ? (
                <>
                  {/* 篩選結果統計。用 sortedItems 而不是 paginatedItems ——
                      要回答的是「這位客戶總共有幾台」，不是這一頁有幾台。 */}
                  <FilterResultSummary
                    items={sortedItems}
                    unit="台"
                    searchTerm={searchTerm}
                    brandFilter={brandFilter}
                    cardLabel={selectedCardKey
                      ? selectedCardKey.replace(':::RETIRED', '').replace(TYPE_KEY_PREFIX, '') + (selectedSubKey ? ` › ${describeDrilldownKey(selectedSubKey, aggregationMode)}` : '')
                      : ''}
                  />
                  <div style={{ marginBottom: '16px', overflowX: 'auto', overflowY: 'auto', maxHeight: 'calc(100vh - 280px)', minHeight: '300px', border: '1px solid var(--border-color)', borderRadius: '10px' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'auto' }}>
                      <thead style={{ position: 'sticky', top: 0, zIndex: 4, backgroundColor: 'var(--table-header-bg)' }}>
                        <tr style={{ borderBottom: '2px solid var(--border-color)', backgroundColor: 'var(--table-header-bg)' }}>
                          <th style={{ ...thStyle, textAlign: 'left', width: '220px' }}>類型 / 廠牌 / 型號 / 規格</th>
                          <th style={{ ...thStyle, textAlign: 'left' , ...hideCol('sn') }}>序號 (SN)</th>
                          <th style={{ ...thStyle, textAlign: 'left' , ...hideCol('project') }}>專案編號/名稱 (Project)</th>
                          <th style={{ ...thStyle, textAlign: 'left' , ...hideCol('hostname') }}>主機名稱</th>
                          <th style={{ ...thStyle, textAlign: 'left' , ...hideCol('components') }}>搭載硬體/耗材</th>
                          <th style={{ ...thStyle, textAlign: 'left' , ...hideCol('client') }}>客戶 / End-user</th>
                          <th style={{ ...thStyle, textAlign: 'left' , ...hideCol('location') }}>位置</th>
                          <th style={{ ...thStyle, textAlign: 'left' , ...hideCol('remarks') }}>備註</th>
                          <th
                            style={{ ...thStyle, textAlign: 'left', ...hideCol('warranty') }}
                            title="I 進貨日／P 安裝日／S 系統日／W 原廠保固到期（進貨日 + 原廠保固年數）／C 客戶保固到期（安裝日 + 客戶保固年數）／1st、2nd 一次、二次延保到期（有填才顯示）。到期日後的（N年）是選的保固年數。圓形標記：綠底保＝保固內、黃底保＝90 天內到期、紅底過＝已過期；未填到期日不顯示標記。"
                          >
                            保固資訊 (I/P/S/W/C)
                          </th>
                          <th style={{ ...thStyle, textAlign: 'left', width: '100px' , ...hideCol('status') }}>狀態</th>
                          <th
                            style={{ ...thStyle, textAlign: 'left', width: '96px', ...hideCol('checklist') }}
                            title="檢查：主要檢查功能勾選、細項填寫內容才算完成。照片：拍照項目拍了幾項；沒有拍照項目時顯示上傳張數。點標籤可開啟出機檢查表。"
                          >
                            出機檢查
                          </th>
                          <th style={{ ...thStyle, textAlign: 'center', width: '80px' }}>功能</th>
                        </tr>
                      </thead>
                      <tbody>
                        {paginatedItems.map(item => {
                          const config = statusConfig[item.status] || statusConfig['ACTIVE'];
                          let attrs = {};
                          try { attrs = typeof item.custom_attributes === 'string' ? JSON.parse(item.custom_attributes) : (item.custom_attributes || {}); } catch { attrs = {}; }
                          
                          return (
                            <tr key={item.id} style={{ borderBottom: '1px solid var(--table-border)', backgroundColor: item.status === 'SCRAPPED' ? 'rgba(239, 68, 68, 0.08)' : 'transparent' }}>
                              <td style={{ ...tdStyle, maxWidth: '220px' }}>
                                <AssetIdentityCell
                                  type={item.type}
                                  brand={item.brand}
                                  model={item.model}
                                  specification={item.specification}
                                  isCompanyAsset={item.ownership === 'COMPANY'}
                                  assetNo={item.asset_no}
                                />
                              </td>
                              <td style={{ ...tdStyle, fontWeight: 800, fontFamily: 'monospace', color: 'var(--primary-color)', whiteSpace: 'nowrap', ...hideCol('sn') }}>
                                {item.sn}
                              </td>
                              <td style={{ ...tdStyle, fontWeight: 700, color: 'var(--text-main)', ...hideCol('project') }}>
                                {(() => {
                                  const pName = attrs.project_name;
                                  if (!pName) return '--';
                                  const proj = projects.find(p => p.project_name === pName);
                                  return (
                                    <div style={{ display: 'flex', flexDirection: 'column' }}>
                                      {proj && proj.project_no && <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 'normal', marginBottom: '2px' }}>{proj.project_no}</span>}
                                      <span>{pName}</span>
                                    </div>
                                  );
                                })()}
                              </td>
                              <td style={{ ...tdStyle, ...hideCol('hostname') }}>{item.hostname || '--'}</td>

                              <td style={{ ...tdStyle, ...hideCol('components') }}>
                                {item.components && item.components.length > 0 ? (
                                  <>
                                    <button 
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setExpandedItems(prev => ({ ...prev, [item.id]: !prev[item.id] }));
                                      }}
                                      style={{ 
                                        fontSize: '10px', 
                                        color: '#818cf8', 
                                        backgroundColor: 'rgba(99, 102, 241, 0.15)', 
                                        border: '1px solid rgba(99, 102, 241, 0.3)', 
                                        borderRadius: '4px', 
                                        padding: '2px 6px', 
                                        cursor: 'pointer', 
                                        display: 'flex', 
                                        alignItems: 'center', 
                                        gap: '4px', 
                                        fontWeight: 'bold', 
                                        outline: 'none' 
                                      }}
                                    >
                                      <Cpu size={10} /> 搭載硬體 ({item.components.length})
                                    </button>
                                    
                                    {/* 一個類型一行，類型（與數量）寫在最前面，與編輯視窗的「已設定」相同 */}
                                    {expandedItems[item.id] && (
                                      <div style={{ marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '3px', paddingLeft: '4px', borderLeft: '2px solid var(--primary-color)' }} data-testid={`device-components-${item.id}`}>
                                        {groupMountedHwByType(
                                          item.components.map((c) => c.sn).filter(Boolean),
                                          // 只有序號、沒有任何建檔資料（廠牌、型號、類型都空）的算未建檔
                                          (sn) => {
                                            const comp = item.components.find((c) => c.sn === sn);
                                            return comp && (comp.brand || comp.model || comp.type) ? comp : null;
                                          }
                                        ).map(({ type, items }) => (
                                          <div key={type} style={{ display: 'flex', alignItems: 'baseline', gap: '6px', fontSize: '10px' }} data-testid={`device-components-${item.id}-${type}`}>
                                            <b style={{ flexShrink: 0, color: type === UNREGISTERED ? '#ef4444' : 'var(--text-main)' }}>
                                              {type} ×{items.length}
                                            </b>
                                            {/* 同類型有好幾個時一個一行、對齊在第一個底下，欄位才不會被撐得很寬 */}
                                            <span style={{ display: 'flex', flexDirection: 'column', gap: '1px', color: 'var(--text-main)', fontWeight: 'normal' }}>
                                              {items.map(({ sn, hw }) => (
                                                <span key={sn}>{hw ? `${[hw.brand, hw.model].filter(Boolean).join(' ')} (${sn})` : sn}</span>
                                              ))}
                                            </span>
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                  </>
                                ) : (
                                  !(item.lab_consumables && item.lab_consumables.length > 0) && (
                                    <span style={{ color: 'var(--text-subtle)', fontSize: '11px' }}>-</span>
                                  )
                                )}
                                {/* 掛載的耗材（在 LAB、記在這台設備上），出貨時一併帶入。
                                    跟搭載硬體一樣：先只顯示件數，點了才展開，一個類型一行 */}
                                {item.lab_consumables && item.lab_consumables.length > 0 && (
                                  <div style={{ marginTop: item.components && item.components.length > 0 ? '4px' : 0 }}>
                                    <button
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setExpandedConsumables(prev => ({ ...prev, [item.id]: !prev[item.id] }));
                                      }}
                                      title="掛載在這台設備上的耗材（LAB），出貨時一併帶入"
                                      style={{
                                        fontSize: '10px',
                                        color: '#7c3aed',
                                        backgroundColor: 'rgba(124, 58, 237, 0.12)',
                                        border: '1px solid rgba(124, 58, 237, 0.3)',
                                        borderRadius: '4px',
                                        padding: '2px 6px',
                                        cursor: 'pointer',
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: '4px',
                                        fontWeight: 'bold',
                                        outline: 'none'
                                      }}
                                    >
                                      <Package size={10} /> 搭載耗材 ({item.lab_consumables.reduce((sum, mc) => sum + (Number(mc.quantity) || 0), 0)})
                                    </button>
                                    {expandedConsumables[item.id] && (
                                      <div style={{ marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '3px', paddingLeft: '4px', borderLeft: '2px solid #7c3aed' }} data-testid={`device-mounted-consumables-${item.id}`}>
                                        {groupMountedConsumablesByType(item.lab_consumables).map(({ type, total, items }) => (
                                          <div key={type} style={{ display: 'flex', alignItems: 'baseline', gap: '6px', fontSize: '10px' }} data-testid={`device-mounted-consumables-${item.id}-${type}`}>
                                            <b style={{ flexShrink: 0, color: 'var(--text-main)', whiteSpace: 'nowrap' }}>
                                              {type} ×{total}
                                            </b>
                                            {/* 同類型有好幾種時一種一行、對齊在第一個底下 */}
                                            <span style={{ display: 'flex', flexDirection: 'column', gap: '1px', color: 'var(--text-main)', fontWeight: 'normal' }}>
                                              {items.map((mc, idx) => (
                                                // 一種耗材一行不折行：名稱被切成好幾行很難看，欄位寬一點沒關係
                                                <span key={idx} style={{ whiteSpace: 'nowrap' }}>{[mc.brand, mc.model].filter(Boolean).join(' ')} ×{mc.quantity}</span>
                                              ))}
                                            </span>
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </td>
                              <td style={{ ...tdStyle, ...hideCol('client') }}>
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontWeight: 700, color: 'var(--text-main)' }}>
                                    <User size={14} color="var(--text-muted)" /> {item.client || '--'}
                                  </div>
                                  {(item.partner_contact || item.partner_phone) && (
                                    <div style={{ fontSize: '11px', color: 'var(--text-muted)', paddingLeft: '18px' }}>
                                      {item.partner_contact} {item.partner_phone}
                                    </div>
                                  )}
                                  {/* End-user 原本自成一欄，移到客戶底下；沒有標籤會跟聯絡人混淆 */}
                                  {(item.end_user || attrs.end_user) && (
                                    <div style={{ fontSize: '11px', paddingLeft: '18px', color: 'var(--text-muted)' }}>
                                      End-user：<span style={{ fontWeight: 700, color: 'var(--text-main)' }}>{item.end_user || attrs.end_user}</span>
                                    </div>
                                  )}
                                </div>
                              </td>
                              <td style={{ ...tdStyle, ...hideCol('location') }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '4px', color: 'var(--text-main)' }}>
                                  <MapPin size={14} color="var(--text-muted)" /> {item.location || '--'}
                                </div>
                              </td>
                              <td style={{ ...tdStyle, maxWidth: '200px', ...hideCol('remarks') }}>
                                <div
                                  style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: 'var(--text-main)' }}
                                  title={item.remarks || ''}
                                >
                                  {item.remarks || '--'}
                                </div>
                              </td>
                               <td style={{ ...tdStyle, fontSize: '10px', whiteSpace: 'nowrap', minWidth: '150px', ...hideCol('warranty') }}>
                                 <WarrantyInfoCell item={item} showSystemDate />
                               </td>

                              <td style={{ ...tdStyle, width: '100px', ...hideCol('status') }}>
                                <span style={{ 
                                  padding: '4px 10px', 
                                  borderRadius: '20px', 
                                  fontSize: '11px', 
                                  fontWeight: '800',
                                  backgroundColor: config.bgColor,
                                  color: config.color,
                                  border: `1px solid ${config.borderColor}`,
                                  whiteSpace: 'nowrap'
                                }}>
                                  {config.label}
                                </span>
                                {item.lent_request_no && (
                                  <div
                                    style={{ fontSize: '10px', color: '#d97706', fontWeight: 700, marginTop: '4px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                                    title={`借用單 ${item.lent_request_no}｜可於借用單列表查詢`}
                                  >
                                    借用單 {item.lent_request_no}
                                  </div>
                                )}
                              </td>
                              {/* 出機檢查：檢查進度（主要檢查功能 + 細項）與照片狀態，點標籤開啟檢查表 */}
                              <td style={{ ...tdStyle, width: '96px', ...hideCol('checklist') }}>
                                {(() => {
                                  const cl = checklistSummary.get(item.id);
                                  if (!cl || (cl.total === 0 && cl.photoTotal === 0 && cl.photoCount === 0 && !cl.macRequired)) {
                                    return <span style={{ fontSize: '11px', color: 'var(--text-subtle)' }}>—</span>;
                                  }
                                  const open = (e) => { e.stopPropagation(); setChecklistDevice(item); };
                                  const badge = (tone) => ({
                                    padding: '1px 8px', borderRadius: '10px', cursor: 'pointer',
                                    fontSize: '10px', fontWeight: 800, whiteSpace: 'nowrap',
                                    border: `1px solid ${tone.border}`, backgroundColor: tone.bg, color: tone.fg,
                                  });
                                  const GREEN = { border: 'rgba(16, 185, 129, 0.4)', bg: 'rgba(16, 185, 129, 0.12)', fg: '#10b981' };
                                  const TEAL = { border: 'rgba(8, 145, 178, 0.4)', bg: 'rgba(8, 145, 178, 0.12)', fg: '#0891b2' };
                                  const AMBER = { border: 'rgba(245, 158, 11, 0.45)', bg: 'rgba(245, 158, 11, 0.12)', fg: '#d97706' };
                                  // 拍照項目：看有沒有拍齊；沒有拍照項目時，有上傳照片就顯示張數
                                  let photo = null;
                                  if (cl.photoTotal > 0) {
                                    const allShot = cl.photoDone >= cl.photoTotal;
                                    photo = {
                                      text: `照片 ${cl.photoDone}/${cl.photoTotal}`,
                                      title: `拍照項目：${cl.photoDone} / ${cl.photoTotal} 項已上傳，共 ${cl.photoCount} 張照片（點擊開啟）`,
                                      tone: allShot ? GREEN : AMBER,
                                    };
                                  } else if (cl.photoCount > 0) {
                                    photo = { text: `照片 ${cl.photoCount} 張`, title: `已上傳 ${cl.photoCount} 張照片（點擊開啟）`, tone: TEAL };
                                  }
                                  return (
                                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '4px' }}>
                                      {cl.total > 0 && (
                                        <button
                                          type="button"
                                          onClick={open}
                                          title={`出機檢查表：${cl.done} / ${cl.total} 項已完成（主要檢查功能勾選、細項填寫內容才算，點擊開啟）`}
                                          style={badge(cl.done >= cl.total ? GREEN : TEAL)}
                                          data-testid={`checklist-badge-${item.id}`}
                                        >
                                          檢查 {cl.done}/{cl.total}
                                        </button>
                                      )}
                                      {photo && (
                                        <button
                                          type="button"
                                          onClick={open}
                                          title={photo.title}
                                          style={badge(photo.tone)}
                                          data-testid={`photo-badge-${item.id}`}
                                        >
                                          {photo.text}
                                        </button>
                                      )}
                                      {/* MAC 表：需要卻還沒填 P1 時用紅底白字明顯提示，填了就是綠色 */}
                                      {cl.macRequired && (cl.macFilled ? (
                                        <button
                                          type="button"
                                          onClick={open}
                                          title="MAC Address Information 已填寫（點擊開啟）"
                                          style={badge(GREEN)}
                                          data-testid={`mac-badge-${item.id}`}
                                        >
                                          MAC 已填
                                        </button>
                                      ) : (
                                        <button
                                          type="button"
                                          onClick={open}
                                          title="這台設備需要 MAC Address Information 表，P1 的 MAC 還沒填（點擊開啟出機檢查表填寫）"
                                          style={{ ...badge({ border: '#dc2626', bg: '#dc2626', fg: '#fff' }), display: 'inline-flex', alignItems: 'center', gap: '3px' }}
                                          data-testid={`mac-badge-${item.id}`}
                                        >
                                          <AlertTriangle size={11} /> MAC 未填
                                        </button>
                                      ))}
                                    </div>
                                  );
                                })()}
                              </td>
                              <td style={{ ...tdStyle, textAlign: 'center', width: '80px', position: 'relative' }}>
                                <button 
                                  className="action-menu-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (activeMenuId === item.id) {
                                      setActiveMenuId(null);
                                      setMenuPosition(null);
                                    } else {
                                      const rect = e.currentTarget.getBoundingClientRect();
                                      // 依按鈕上下實際剩的空間決定往上或往下開，放不下就在選單裡捲動（見 utils/actionMenuPosition.js）
                                      setActiveMenuId(item.id);
                                      setMenuPosition(actionMenuPosition(rect, { preferredHeight: 520 }));
                                    }
                                  }} 
                                  style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}
                                >
                                  <MoreHorizontal size={20} />
                                </button>
                                {activeMenuId === item.id && menuPosition && (
                                  <div 
                                    className="dropdown-action-menu"
                                    style={{ 
                                      position: 'fixed', 
                                      top: menuPosition.isUpward ? 'auto' : `${menuPosition.top}px`,
                                      bottom: menuPosition.isUpward ? `${window.innerHeight - menuPosition.top}px` : 'auto',
                                      right: `${menuPosition.right}px`, 
                                      backgroundColor: 'var(--bg-surface)', 
                                      border: '1px solid var(--border-color)', 
                                      borderRadius: '12px', 
                                      boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.3), 0 8px 10px -6px rgba(0, 0, 0, 0.3)', 
                                      zIndex: 99999, 
                                      padding: '8px', 
                                      minWidth: '180px', 
                                      display: 'flex', 
                                      flexDirection: 'column', 
                                      gap: '4px',
                                      maxHeight: `${menuPosition.maxHeight}px`,
                                      overflowY: 'auto'
                                    }}
                                  >
                                    <button 
                                      onClick={() => {
                                        setActiveMenuId(null);
                                        setMenuPosition(null);
                                        setLedgerItem({ item_master_id: item.item_master_id, sn: item.sn, brand: item.brand, model: item.model, type: item.type, current_stock: 1 });
                                      }} 
                                      style={{ ...menuButtonStyle, color: 'var(--text-main)' }}
                                    >
                                      <History size={14} /> 履歷 (History)
                                    </button>
                                    <div style={{ height: '1px', backgroundColor: 'var(--border-color)', margin: '2px 0' }} />
                                    <button
                                      onClick={() => { setActiveMenuId(null); setMenuPosition(null); setChecklistDevice(item); }}
                                      style={{ ...menuButtonStyle, color: '#0891b2', fontWeight: '700' }}
                                    >
                                      <ClipboardCheck size={14} /> 出機檢查表
                                    </button>
                                    <div style={{ height: '1px', backgroundColor: 'var(--border-color)', margin: '2px 0' }} />
                                    <button onClick={() => { setActiveMenuId(null); setMenuPosition(null); handleEditClick(item); }} style={menuButtonStyle}><Edit2 size={14} /> 編輯詳細資訊</button>
                                    <div style={{ height: '1px', backgroundColor: 'var(--border-color)', margin: '2px 0' }} />
                                    <button 
                                      onClick={() => { 
                                        setActiveMenuId(null); 
                                        setMenuPosition(null); 
                                        setRmaAsset(item); 
                                      }} 
                                      style={{ ...menuButtonStyle, color: '#0ea5e9', fontWeight: '700' }}
                                    >
                                      <RefreshCw size={14} /> 原廠換新 / 更換序號 (RMA)
                                    </button>
                                    <div style={{ height: '1px', backgroundColor: 'var(--border-color)', margin: '2px 0' }} />
                                    {item.ownership === 'COMPANY' ? (
                                      <button 
                                        onClick={() => { setActiveMenuId(null); setMenuPosition(null); handleUpdateOwnership(item.id, item.sn, 'FOR_SALE', '一般銷售'); }} 
                                        style={{ ...menuButtonStyle, color: '#3b82f6', fontWeight: '700' }}
                                      >
                                        <RotateCcw size={14} /> 轉為一般銷售
                                      </button>
                                    ) : (
                                      <button 
                                        onClick={() => { setActiveMenuId(null); setMenuPosition(null); handleUpdateOwnership(item.id, item.sn, 'COMPANY', '公司資產'); }} 
                                        style={{ ...menuButtonStyle, color: '#8b5cf6', fontWeight: '700' }}
                                      >
                                        <Building2 size={14} /> 轉為公司資產
                                      </button>
                                    )}
                                    <div style={{ height: '1px', backgroundColor: 'var(--border-color)', margin: '4px 0' }} />
                                    <button onClick={() => { setActiveMenuId(null); setMenuPosition(null); handleUpdateStatus(item.id, item.sn, 'ACTIVE', '在庫'); }} style={{ ...menuButtonStyle, color: '#10b981' }}><CheckCircle size={14} /> 標記為在庫</button>
                                    <button onClick={() => { setActiveMenuId(null); setMenuPosition(null); handleUpdateStatus(item.id, item.sn, 'SHIPPED', '已出貨'); }} style={{ ...menuButtonStyle, color: '#3b82f6' }}><ShoppingBag size={14} /> 標記為出貨</button>
                                    <button onClick={() => { setActiveMenuId(null); setMenuPosition(null); handleUpdateStatus(item.id, item.sn, 'LENT', '借出/借用'); }} style={{ ...menuButtonStyle, color: '#f59e0b' }}><Send size={14} /> 標記為借出</button>
                                    <button onClick={() => { setActiveMenuId(null); setMenuPosition(null); handleUpdateStatus(item.id, item.sn, 'REPAIRING', '異常維修'); }} style={{ ...menuButtonStyle, color: '#d97706' }}><Wrench size={14} /> 標記為維修</button>
                                    <button onClick={() => { setActiveMenuId(null); setMenuPosition(null); handleUpdateStatus(item.id, item.sn, 'SCRAPPED', '報廢'); }} style={{ ...menuButtonStyle, color: '#ef4444' }}><ShieldAlert size={14} /> 標記為報廢</button>
                                    <div style={{ height: '1px', backgroundColor: 'var(--border-color)', margin: '4px 0' }} />
                                    <button onClick={() => { setActiveMenuId(null); setMenuPosition(null); handleDelete(item.id, item.sn); }} style={{ ...menuButtonStyle, color: '#f43f5e' }}><Trash2 size={14} /> 刪除紀錄</button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginTop: '20px' }}>
                    <PageSizeSelector pageSize={itemsPerPage} onChange={(newSize) => { setItemsPerPage(newSize); setCurrentPage(1); }} />
                    {totalPages > 1 && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <button disabled={currentPage === 1} onClick={() => setCurrentPage(prev => prev - 1)} style={{ ...navBtnStyle, opacity: currentPage === 1 ? 0.5 : 1 }}>上一頁</button>
                        <span style={{ display: 'flex', alignItems: 'center', fontWeight: '800', color: 'var(--text-muted)' }}>第 {currentPage} 頁 / 共 {totalPages} 頁</span>
                        <button disabled={currentPage === totalPages} onClick={() => setCurrentPage(prev => prev + 1)} style={{ ...navBtnStyle, opacity: currentPage === totalPages ? 0.5 : 1 }}>下一頁</button>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div style={{ textAlign: 'center', padding: '100px', color: 'var(--text-muted)', fontSize: '14px' }}>未找到符合條件的設備</div>
              )
            )}
          </>
        ) : (
          <div style={{ textAlign: 'center', padding: '60px 20px', backgroundColor: 'var(--bg-surface-subtle)', borderRadius: '16px', border: '1px dashed var(--border-color)', marginTop: '20px' }}>
            <div style={{ color: 'var(--text-muted)', fontSize: '15px', fontWeight: '500' }}>
              請點擊上方統計卡片，或從左側選單選擇品牌來查看詳細清單
            </div>
            <div style={{ color: 'var(--text-subtle)', fontSize: '12px', marginTop: '8px' }}>
              您也可以在右上角使用搜尋功能直接查找
            </div>
          </div>
        )}

        {/* 單一設備的出機檢查表：套用項目、勾選完成與列印 */}
        <DeviceChecklistModal
          isOpen={!!checklistDevice}
          device={checklistDevice}
          onClose={() => setChecklistDevice(null)}
          onChanged={loadChecklistSummary}
          onAssetUpdated={fetchAssets}
        />

        {/* 設備卡片聚合規則說明（三個列表共用同一份說明） */}
        <CardAggregationLegend unit="設備" mode={aggregationMode} />
      </div>

      {showEditModal && editItem && (
        <div style={{ position: 'fixed', inset: 0, backgroundColor: 'var(--bg-modal-overlay)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, backdropFilter: 'blur(4px)' }}>
          <div style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-color)', color: 'var(--text-main)', width: '60vw', maxWidth: '95vw', padding: '32px', borderRadius: '16px', maxHeight: '90vh', overflowY: 'auto', boxShadow: 'var(--modal-shadow)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '24px' }}>
              <h2 style={{ fontSize: '20px', fontWeight: '900', color: 'var(--text-main)', margin: 0 }}>修改詳細設備資訊</h2>
              <X size={24} style={{ cursor: 'pointer', color: 'var(--text-muted)' }} onClick={() => setShowEditModal(false)} />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '16px' }}>
                <div>
                  <label style={editLabelStyle}>廠牌 (Brand)</label>
                  <select
                    value={editItem.brand || ''}
                    onChange={(e) => setEditItem({ ...editItem, brand: e.target.value })}
                    style={editInputStyle}
                    title="當初輸入錯誤時可在此改正，存檔後會重新對應到正確的品項主檔"
                  >
                    {/* 目前值可能因為當初輸入錯誤而不在主檔清單中，仍要列出來才改得掉 */}
                    {editItem.brand && !brandOptions.some(o => o.name === editItem.brand) && (
                      <option value={editItem.brand}>{editItem.brand}（目前值）</option>
                    )}
                    {brandOptions.map(o => <option key={o.id} value={o.name}>{o.name}</option>)}
                  </select>
                </div>
                <div>
                  <label style={editLabelStyle}>類型 (Type)</label>
                  <select
                    value={editItem.type || ''}
                    onChange={(e) => setEditItem({ ...editItem, type: e.target.value })}
                    style={editInputStyle}
                    title="當初輸入錯誤時可在此改正，存檔後會重新對應到正確的品項主檔"
                  >
                    {/* 目前值可能因為當初輸入錯誤而不在主檔清單中，仍要列出來才改得掉 */}
                    {editItem.type && !typeOptions.some(o => o.name === editItem.type) && (
                      <option value={editItem.type}>{editItem.type}（目前值）</option>
                    )}
                    {typeOptions.map(o => <option key={o.id} value={o.name}>{o.name}</option>)}
                  </select>
                </div>
                <div>
                  <label style={editLabelStyle}>型號 (Model) *</label>
                  <input 
                    type="text" 
                    value={editItem.model || ''} 
                    onChange={(e) => setEditItem({ ...editItem, model: e.target.value })} 
                    style={editInputStyle} 
                    placeholder="請輸入型號"
                  />
                </div>
                <div>
                  <label style={editLabelStyle}>規格 (Specification) <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>(選填)</span></label>
                  <input 
                    type="text" 
                    value={editItem.specification || ''} 
                    onChange={(e) => setEditItem({ ...editItem, specification: e.target.value })} 
                    style={editInputStyle} 
                    title={editItem.specification || ''}
                    placeholder="選填，可輸入硬體核心規格"
                  />
                </div>
              </div>

              <div>
                <label style={editLabelStyle}>資產歸屬 (Ownership)</label>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                    type="button"
                    onClick={() => setEditItem({ ...editItem, ownership: 'FOR_SALE' })}
                    style={{
                      flex: 1,
                      padding: '8px',
                      borderRadius: '6px',
                      border: editItem.ownership !== 'COMPANY' ? '2px solid var(--primary-color)' : '1px solid var(--border-color)',
                      backgroundColor: editItem.ownership !== 'COMPANY' ? 'rgba(37, 99, 235, 0.1)' : 'var(--bg-surface-subtle)',
                      color: editItem.ownership !== 'COMPANY' ? 'var(--primary-color)' : 'var(--text-muted)',
                      fontWeight: '700',
                      fontSize: '12px',
                      cursor: 'pointer'
                    }}
                  >
                    一般銷售 (FOR_SALE)
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditItem({ ...editItem, ownership: 'COMPANY' })}
                    style={{
                      flex: 1,
                      padding: '8px',
                      borderRadius: '6px',
                      border: editItem.ownership === 'COMPANY' ? '2px solid #8b5cf6' : '1px solid var(--border-color)',
                      backgroundColor: editItem.ownership === 'COMPANY' ? 'rgba(139, 92, 246, 0.1)' : 'var(--bg-surface-subtle)',
                      color: editItem.ownership === 'COMPANY' ? '#8b5cf6' : 'var(--text-muted)',
                      fontWeight: '700',
                      fontSize: '12px',
                      cursor: 'pointer'
                    }}
                  >
                    🏢 公司資產 (COMPANY)
                  </button>
                </div>
                {/* 資產編號是公司自己編的財產編號，與出廠序號是兩回事；
                    只有列為公司資產時才適用，改回一般銷售存檔時會一併清掉 */}
                {editItem.ownership === 'COMPANY' && (
                  <div style={{ marginTop: '10px' }}>
                    <label style={editLabelStyle}>資產序號 (Asset No)</label>
                    <input
                      type="text"
                      value={editItem.asset_no || ''}
                      onChange={(e) => setEditItem({ ...editItem, asset_no: e.target.value })}
                      placeholder="公司財產編號，例如 METECH-2026-001"
                      style={editInputStyle}
                    />
                  </div>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(200px, 1fr) 1fr 1fr', gap: '16px' }}>
                <div><label style={editLabelStyle}>序號 / SN</label><input type="text" value={editItem.sn || ''} onChange={(e) => setEditItem({...editItem, sn: e.target.value})} style={editInputStyle} /></div>
                <div style={{ position: 'relative' }}>
                  <label style={editLabelStyle}>專案名稱 (Project)</label>
                  <input 
                    type="text" 
                    value={(editItem.custom_attributes && editItem.custom_attributes.project_name) || ''} 
                    onChange={(e) => {
                      setEditItem({...editItem, custom_attributes: {...editItem.custom_attributes, project_name: e.target.value}});
                    }} 
                    placeholder="輸入關鍵字搜尋專案"
                    style={editInputStyle} 
                    onFocus={() => {
                      if (!editItem.showProjectDropdown) {
                        setEditItem({...editItem, showProjectDropdown: true});
                      }
                    }}
                    onBlur={() => {
                      setTimeout(() => {
                        setEditItem(prev => prev ? {...prev, showProjectDropdown: false} : prev);
                      }, 200);
                    }}
                  />
                  {editItem.showProjectDropdown && (
                    <div style={{
                      position: 'absolute', top: '100%', left: 0, right: 0, 
                      backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-color)', 
                      borderRadius: '8px', marginTop: '4px', maxHeight: '200px', 
                      overflowY: 'auto', zIndex: 10, boxShadow: 'var(--modal-shadow)'
                    }}>
                      {(() => {
                        const searchStr = ((editItem.custom_attributes && editItem.custom_attributes.project_name) || '').toLowerCase();
                        const matches = projects.filter(p => 
                          (p.project_no || '').toLowerCase().includes(searchStr) || 
                          (p.project_name || '').toLowerCase().includes(searchStr)
                        );
                        if (matches.length === 0) return <div style={{ padding: '8px', color: 'var(--text-muted)', fontSize: '0.85rem' }}>無符合專案</div>;
                        return matches.map(p => (
                          <div 
                            key={p.project_no}
                            style={{ padding: '8px', cursor: 'pointer', borderBottom: '1px solid var(--border-color)', fontSize: '0.85rem' }}
                            onMouseDown={() => {
                              setEditItem({...editItem, custom_attributes: {...editItem.custom_attributes, project_name: p.project_name}, showProjectDropdown: false});
                            }}
                          >
                            <div style={{ fontWeight: 'bold', color: 'var(--text-main)' }}>{p.project_no}</div>
                            <div style={{ color: 'var(--text-muted)' }}>{p.project_name}</div>
                          </div>
                        ));
                      })()}
                    </div>
                  )}
                </div>
                <div><label style={editLabelStyle}>主機名稱 (HostName)</label><input type="text" value={editItem.hostname || ''} onChange={(e) => setEditItem({...editItem, hostname: e.target.value})} style={editInputStyle} /></div>
              </div>

              <div style={{ position: 'relative' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                  <label htmlFor="edit-mounted-hw-input" style={{ ...editLabelStyle, marginBottom: 0, display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <Cpu size={14} style={{ color: 'var(--primary-color)' }} />
                    <span>搭載硬體 SN (Mounted Hardware SN)</span>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 'normal' }}>
                      (提供硬體序號，儲存時將自動同步對應此設備之伺服器 SN)
                    </span>
                  </label>
                  {availableHardwares.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowHwDropdown(prev => !prev)}
                      style={{
                        background: 'none',
                        border: 'none',
                        color: 'var(--primary-color)',
                        fontSize: '12px',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontWeight: '600'
                      }}
                    >
                      <Plus size={13} /> {showHwDropdown ? '收起硬體選單' : '從硬體庫存挑選'}
                    </button>
                  )}
                </div>
                {/* 一台常掛十幾件硬體，單行輸入框後面的序號會被截掉，因此用會自動增高的多行欄位 */}
                <AutoGrowTextarea
                  id="edit-mounted-hw-input"
                  value={editItem.mounted_hw_sns || ''} 
                  onChange={(e) => setEditItem({ ...editItem, mounted_hw_sns: e.target.value })} 
                  onFocus={() => {
                    if (availableHardwares.length > 0 && !showHwDropdown) {
                      setShowHwDropdown(true);
                    }
                  }}
                  placeholder="輸入或貼上硬體序號，多筆請用逗號或空格分隔 (例如: NIC-001, MEM-002)" 
                  style={editInputStyle} 
                />

                {/* 下拉搜尋 / 挑選硬體清單 */}
                {showHwDropdown && availableHardwares.length > 0 && (
                  <div style={{
                    position: 'absolute', top: '100%', left: 0, right: 0,
                    backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-color)',
                    borderRadius: '8px', marginTop: '4px', maxHeight: '220px',
                    overflowY: 'auto', zIndex: 20, boxShadow: 'var(--modal-shadow)'
                  }}>
                    <div style={{ padding: '8px 12px', backgroundColor: 'var(--bg-surface-subtle)', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '12px', fontWeight: 'bold' }}>
                      <span>
                        可掛載之硬體資產清單 (點擊加入/移除)
                        {(() => {
                          const term = getActiveSnTerm(editItem.mounted_hw_sns);
                          if (!term) return null;
                          const n = filterMountableHw(availableHardwares, term).length;
                          return (
                            <span style={{ marginLeft: '8px', fontWeight: 400, color: 'var(--text-muted)' }}>
                              — 以「{term}」篩選，{n} / {availableHardwares.length} 筆
                            </span>
                          );
                        })()}
                      </span>
                      <span style={{ cursor: 'pointer', color: 'var(--text-muted)' }} onClick={() => setShowHwDropdown(false)}>關閉 ✕</span>
                    </div>
                    {(() => {
                      // 只看「已經確定的序號」，正在輸入的篩選關鍵字不算已選取
                      const curSns = getCommittedSns(editItem.mounted_hw_sns).map(x => x.toLowerCase());
                      // 依「正在輸入的那一段」即時篩選；序號、廠牌、型號、類型都比對得到
                      const term = getActiveSnTerm(editItem.mounted_hw_sns);
                      const shown = filterMountableHw(availableHardwares, term);
                      if (shown.length === 0) {
                        return (
                          <div style={{ padding: '14px 12px', fontSize: '0.85rem', color: 'var(--text-muted)', textAlign: 'center' }}>
                            沒有符合「{term}」的硬體。清除輸入即可看到全部 {availableHardwares.length} 筆。
                          </div>
                        );
                      }
                      return shown.map(hw => {
                        const isSelected = curSns.includes((hw.sn || '').toLowerCase());
                        const isMountedToOther = hw.server_sn && hw.server_sn.trim() !== (editItem.sn || '').trim();
                        return (
                          <div 
                            key={hw.id || hw.sn}
                            style={{
                              padding: '8px 12px',
                              cursor: 'pointer',
                              borderBottom: '1px solid var(--border-color)',
                              fontSize: '0.85rem',
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              backgroundColor: isSelected ? 'rgba(99, 102, 241, 0.08)' : 'transparent'
                            }}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              // 打了關鍵字再點選時，關鍵字要被換成選到的序號，
                              // 不能當成一筆已輸入的序號留下來
                              setEditItem({
                                ...editItem,
                                mounted_hw_sns: toggleMountedSn(editItem.mounted_hw_sns, hw.sn),
                              });
                            }}
                          >
                            <div>
                              <span style={{ fontWeight: 'bold', color: 'var(--text-main)', marginRight: '8px' }}>
                                {isSelected ? '✅ ' : '+ '} {hw.sn}
                              </span>
                              <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>
                                {hw.brand} {hw.model} {hw.type ? `(${hw.type})` : ''}
                              </span>
                            </div>
                            <div>
                              {isMountedToOther ? (
                                <span style={{ fontSize: '11px', color: '#f59e0b', backgroundColor: 'rgba(245, 158, 11, 0.1)', padding: '2px 6px', borderRadius: '4px' }}>
                                  已綁定: {hw.server_sn}
                                </span>
                              ) : isSelected ? (
                                <span style={{ fontSize: '11px', color: 'var(--primary-color)', fontWeight: 'bold' }}>
                                  已選取
                                </span>
                              ) : (
                                <span style={{ fontSize: '11px', color: '#10b981', backgroundColor: 'rgba(16, 185, 129, 0.1)', padding: '2px 6px', borderRadius: '4px' }}>
                                  在庫可用
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      });
                    })()}
                  </div>
                )}

                {/* 已解析之硬體序號徽章標籤 (Chips) */}
                {(() => {
                  const parsedSns = (editItem.mounted_hw_sns || '')
                    .split(/[,，\s\n]+/)
                    .map(s => s.trim())
                    .filter(Boolean);
                  const uniqueSns = Array.from(new Set(parsedSns));
                  if (uniqueSns.length === 0) return null;

                  const findHw = (sn) => (availableHardwares || []).find(h => (h.sn || '').toLowerCase() === sn.toLowerCase()) ||
                    (editItem._origComponents || []).find(c => (c.sn || '').toLowerCase() === sn.toLowerCase()) ||
                    (editItem._origMountedHwSns || []).find(s => s.toLowerCase() === sn.toLowerCase());
                  // 一個類型一行，類型寫在最前面（見 utils/mountedHwGroups.js）
                  const groups = groupMountedHwByType(uniqueSns, findHw);

                  return (
                    <div style={{ marginTop: '8px' }} data-testid="mounted-hw-groups">
                      <div style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 'bold', marginBottom: '4px' }}>已設定 ({uniqueSns.length}):</div>
                      {groups.map(({ type, items }) => (
                      <div key={type} style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', padding: '3px 0' }} data-testid={`mounted-hw-group-${type}`}>
                        <span style={{ flex: '0 0 130px', fontSize: '11px', fontWeight: 800, color: type === UNREGISTERED ? '#ef4444' : 'var(--text-main)', paddingTop: '3px', wordBreak: 'break-word' }}>
                          {type} <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>×{items.length}</span>
                        </span>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', flex: 1, minWidth: 0 }}>
                      {items.map(({ sn }) => {
                        const matchedHw = findHw(sn);
                        return (
                          <span
                            key={sn}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              backgroundColor: matchedHw ? 'rgba(99, 102, 241, 0.12)' : 'rgba(239, 68, 68, 0.12)',
                              border: matchedHw ? '1px solid rgba(99, 102, 241, 0.25)' : '1px solid rgba(239, 68, 68, 0.4)',
                              color: matchedHw ? 'var(--text-main)' : '#ef4444',
                              borderRadius: '6px',
                              padding: '2px 8px',
                              fontSize: '11px',
                              fontWeight: '600'
                            }}
                          >
                            <Cpu size={11} style={{ color: matchedHw ? '#6366f1' : '#ef4444' }} />
                            <span>{sn}</span>
                            {matchedHw ? (
                              <span style={{ color: 'var(--text-muted)', fontWeight: 'normal', fontSize: '10px' }}>
                                {matchedHw.brand ? `(${matchedHw.brand} ${matchedHw.model || ''})` : ''}
                              </span>
                            ) : (
                              <span style={{ color: '#ef4444', fontWeight: 'bold', fontSize: '10px' }}>
                                (未建檔硬體)
                              </span>
                            )}
                            <X 
                              size={12} 
                              style={{ cursor: 'pointer', color: 'var(--text-muted)', marginLeft: '2px' }}
                              onClick={() => {
                                const remain = uniqueSns.filter(s => s !== sn);
                                setEditItem({ ...editItem, mounted_hw_sns: remain.join(', ') });
                              }}
                            />
                          </span>
                        );
                      })}
                        </div>
                      </div>
                      ))}
                    </div>
                  );
                })()}
              </div>

              {/* 掛載耗材：按下就生效（實際的庫存移動），不必等設備資料按儲存 */}
              {editItem.id && (
                <MountedConsumablesSection
                  device={editItem}
                  onChanged={fetchAssets}
                  labelStyle={editLabelStyle}
                  inputStyle={editInputStyle}
                />
              )}

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '16px' }}>
                <div>
                  <label htmlFor="edit-client-select" style={editLabelStyle}>客戶名稱</label>
                  <select 
                    id="edit-client-select"
                    value={editItem.client || ''} 
                    onChange={(e) => {
                      const newClient = e.target.value;
                      const matches = customers.filter(c => c.name === newClient);
                      const contactPerson = matches.length === 1 ? (matches[0].contact || '') : '';
                      const contactPhone = matches.length === 1 ? (matches[0].phone || '') : '';
                      setEditItem({
                        ...editItem,
                        client: newClient,
                        contact_person: contactPerson,
                        contact_phone: contactPhone
                      });
                    }} 
                    style={editInputStyle}
                  >
                    <option value="">請選擇（不指定客戶）</option>
                    {/* 以前直接打字輸入的客戶名稱（例如 METECH）不在客戶清單裡：
                        沒有這個選項的話下拉會顯示成空白，選「不指定」也不算變更，就清不掉 */}
                    {editItem.client && !customers.some(c => c.name === editItem.client) && (
                      <option value={editItem.client}>{editItem.client}（不在客戶清單）</option>
                    )}
                    {Array.from(new Set(customers.map(c => c.name))).map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                <div>
                  <label style={editLabelStyle}>End-user (最終使用者)</label>
                  <input 
                    type="text" 
                    value={editItem.end_user || ''} 
                    onChange={(e) => setEditItem({
                      ...editItem, 
                      end_user: e.target.value
                    })} 
                    placeholder="輸入 End-user" 
                    style={editInputStyle} 
                  />
                </div>
                <div>
                  <label htmlFor="edit-contact-select" style={editLabelStyle}>聯絡人</label>
                  {(() => {
                    const matches = customers.filter(c => c.name === editItem.client);
                    if (matches.length > 1) {
                      return (
                        <select 
                          id="edit-contact-select"
                          value={editItem.contact_person || ''} 
                          onChange={(e) => {
                            const contactVal = e.target.value;
                            const found = matches.find(m => m.contact === contactVal);
                            setEditItem({
                              ...editItem,
                              contact_person: contactVal,
                              contact_phone: found ? (found.phone || '') : ''
                            });
                          }} 
                          style={editInputStyle}
                        >
                          <option value="">請選擇聯絡人</option>
                          {matches.map((m, idx) => (
                            <option key={idx} value={m.contact || ''}>
                              {m.contact || '無姓名'} ({m.phone || '無電話'})
                            </option>
                          ))}
                        </select>
                      );
                    } else {
                      return (
                        <input 
                          id="edit-contact-select"
                          type="text" 
                          value={editItem.contact_person || ''} 
                          onChange={(e) => setEditItem({ ...editItem, contact_person: e.target.value })}
                          placeholder="聯絡人姓名"
                          style={editInputStyle}
                        />
                      );
                    }
                  })()}
                </div>
                <div><label style={editLabelStyle}>放置位置 (Location)</label><input type="text" value={editItem.location || ''} onChange={(e) => setEditItem({...editItem, location: e.target.value})} style={editInputStyle} /></div>
              </div>
              <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '20px' }}>
                <WarrantyFields
                  value={editItem}
                  onChange={(patch) => setEditItem(prev => ({ ...prev, ...patch }))}
                  labelStyle={editLabelStyle}
                  inputStyle={editInputStyle}
                  showExtended
                />
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px', marginTop: '16px' }}>
                  <label style={editLabelStyle}>
                    系統日期 (System Date)
                    <input type="date" value={editItem.system_date || ''} onChange={(e) => setEditItem({...editItem, system_date: e.target.value})} style={editInputStyle} />
                  </label>
                </div>
              </div>
              <div style={{ marginTop: '16px' }}>
                <label style={editLabelStyle}>備註 (Remarks)</label>
                <textarea
                  value={editItem.remarks || ''}
                  onChange={(e) => setEditItem({ ...editItem, remarks: e.target.value })}
                  placeholder="選填，可記錄此設備的補充說明"
                  rows={3}
                  style={{ ...editInputStyle, resize: 'vertical', minHeight: '72px', fontFamily: 'inherit' }}
                />
              </div>
              <div style={{ display: 'flex', gap: '12px', marginTop: '12px', borderTop: '1px solid var(--border-color)', paddingTop: '24px' }}>
                <button onClick={handleUpdate} style={{ flex: 1, padding: '14px', backgroundColor: 'var(--primary-color)', color: 'white', border: 'none', borderRadius: '10px', fontWeight: 700, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' }}><Save size={18}/> 儲存變更</button>
                <button onClick={() => setShowEditModal(false)} style={{ padding: '14px 24px', backgroundColor: 'var(--bg-surface-subtle)', color: 'var(--text-main)', border: '1px solid var(--border-color)', borderRadius: '10px', cursor: 'pointer' }}>取消</button>
              </div>
            </div>
          </div>
        </div>
      )}
      {confirmModal.show && (
        <div style={{ position: 'fixed', inset: 0, backgroundColor: 'var(--bg-modal-overlay)', backdropFilter: 'blur(4px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 11000, animation: 'fadeIn 0.2s' }}>
          <div style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-color)', color: 'var(--text-main)', width: '320px', padding: '24px', borderRadius: '20px', boxShadow: 'var(--modal-shadow)', textAlign: 'center' }}>
            <div style={{ marginBottom: '20px', fontSize: '15px', fontWeight: '700', color: 'var(--text-main)', lineHeight: '1.5' }}>{confirmModal.msg}</div>
            <div style={{ display: 'flex', gap: '12px' }}>
              <button 
                onClick={() => setConfirmModal({ show: false, msg: '', onConfirm: null })}
                style={{ flex: 1, padding: '10px', backgroundColor: 'var(--bg-surface-subtle)', border: '1px solid var(--border-color)', borderRadius: '30px', color: 'var(--text-muted)', fontWeight: '700', cursor: 'pointer', fontSize: '13px' }}
              >
                取消
              </button>
              <button 
                onClick={confirmModal.onConfirm}
                style={{ flex: 1, padding: '10px', background: 'linear-gradient(135deg, #2563eb, #1d4ed8)', border: 'none', borderRadius: '30px', color: 'white', fontWeight: '700', cursor: 'pointer', fontSize: '13px', boxShadow: '0 4px 6px -1px rgba(37, 99, 235, 0.3)' }}
              >
                確定
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 品項履歷 Modal */}
      <ItemLedgerModal
        isOpen={!!ledgerItem}
        onClose={() => setLedgerItem(null)}
        item={ledgerItem}
      />

      {/* 新增設備彈窗 Modal */}
      <DeviceRegistrationModal
        isOpen={showAddModal}
        onClose={() => setShowAddModal(false)}
        onSuccess={(createdInfo) => {
          fetchAssets();
          if (createdInfo?.sn) {
            setSearchTerm(createdInfo.sn);
          } else if (createdInfo?.brand) {
            setSearchTerm(createdInfo.brand);
          }
          setCurrentPage(1);
        }}
      />

      {/* 原廠換新 RMA Modal */}
      {rmaAsset && (
        <RmaReplacementModal
          isOpen={!!rmaAsset}
          asset={rmaAsset}
          onClose={() => setRmaAsset(null)}
          onSuccess={fetchAssets}
        />
      )}
    </div>
  );
};

export default DeviceList;
