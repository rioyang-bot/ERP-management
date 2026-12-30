import React, { useState, useEffect, useContext } from 'react';
import { ClipboardList, Search, Plus, Trash2, Send, Calendar, MapPin, User, UserCheck, Package, Cpu, ChevronRight, AlertCircle, Loader2, Truck, FolderGit2, Sparkles, ListChecks, GripVertical, ArrowUp, ArrowDown } from 'lucide-react';
import { RoleContext } from '../context/RoleContext';
import { useNavigate } from 'react-router-dom';
import { logCreate, logUpdate, logFieldChanges, diffFields, describeChanges } from '../utils/auditLogger';
import DeliveryReceiptPrintModal from '../components/DeliveryReceiptPrintModal';
import { toReceiptItems } from '../utils/deliveryReceiptItems';
import { mountedLabel } from '../utils/mountedConsumables';
import AssetPickerModal from '../components/AssetPickerModal';
import { toLocalYmd } from '../utils/lentReturnDate';
import { sortOutboundItems, moveOutboundItem, categoryRank, diffItemOrder } from '../utils/outboundItemOrder';
import './Outbound.css';

/**
 * 出貨單建檔。
 *
 * 傳入 editingDn 即進入編輯模式：載入該張「已建立 (待出貨)」的單據供修改，
 * 存檔時更新原單而不是新建，也不會動到使用者手上還沒送出的草稿。
 *
 * 出貨日期：新增時每次打開都是今天（仍可手動改）。草稿的其他欄位照樣帶回來，
 * 只有日期不沿用——草稿可能是好幾天前存的。今天一律取本地日期：
 * toISOString() 是世界標準時間，台灣早上 8 點前會變成前一天。
 */
const todayYmd = () => toLocalYmd(new Date());

/* ---------------------------------------------------------------------------
 * 事件紀錄：修改出貨單時記「變更前 → 變更後」
 * ------------------------------------------------------------------------- */

/** 單頭可編輯的欄位 */
const HEADER_FIELDS = [
  { key: 'customer', label: '客戶' },
  { key: 'location', label: '出貨地點' },
  { key: 'shipping_date', label: '出貨日期' },
  { key: 'contact_info', label: '聯絡資訊' },
  { key: 'project_name', label: '專案' },
  { key: 'end_user', label: 'End-user' },
];

/** 明細每一列可改的欄位 */
const LINE_FIELDS = [
  { key: 'qty', label: '數量' },
  { key: 'location', label: '地點' },
];

/** 存檔時會一併改寫到資產上的欄位 */
const ASSET_SIDE_FIELDS = [
  { key: 'client', label: '客戶' },
  { key: 'end_user', label: 'End-user' },
  { key: 'project_name', label: '專案' },
];

/** 明細列的比對鍵：有序號用序號，耗材用品項 */
const lineKey = (l) => (l.sn ? `SN:${String(l.sn).trim()}` : `ITEM:${l.item_id || l.item_master_id}`);
/** 明細列的顯示名稱：品牌 型號 (序號) */
const lineDesc = (l) => `${[l.brand, l.model].filter(Boolean).join(' ') || '品項'}${l.sn ? ` (${l.sn})` : ''}`;

/**
 * 原本的明細 vs 存檔的明細：新增、移除、改了哪些欄位
 * @returns {{ changes: object[], addedItems: object[], removedItems: object[], changedItems: object[] }}
 */
const diffLines = (before, after, fields) => {
  const pick = (l) => ({ model: l.model, brand: l.brand, sn: l.sn || '', ...Object.fromEntries(fields.map(({ key }) => [key, l[key]])) });
  const beforeMap = new Map(before.map((l) => [lineKey(l), l]));
  const afterMap = new Map(after.map((l) => [lineKey(l), l]));
  const added = after.filter((l) => !beforeMap.has(lineKey(l)));
  const removed = before.filter((l) => !afterMap.has(lineKey(l)));
  const changes = [];
  const changedItems = [];
  for (const l of after) {
    const old = beforeMap.get(lineKey(l));
    if (!old) continue;
    const lineChanges = diffFields(old, l, fields).map((c) => ({ ...c, field: `items.${c.field}`, label: `明細 ${lineDesc(l)} ${c.label}`, sn: l.sn || '' }));
    if (lineChanges.length) {
      changes.push(...lineChanges);
      changedItems.push({ ...pick(l), changes: lineChanges });
    }
  }
  if (added.length) changes.push({ field: 'items.added', label: '新增明細', from: '', to: added.map(lineDesc).join('、') });
  if (removed.length) changes.push({ field: 'items.removed', label: '移除明細', from: removed.map(lineDesc).join('、'), to: '' });
  return { changes, addedItems: added.map(pick), removedItems: removed.map(pick), changedItems };
};

const Outbound =({ isSplitMode = false, isModalMode = false, onClose = null, editingDn = null }) => {
  const { authUser } = useContext(RoleContext) || {};
  const navigate = useNavigate();
  const isEditing = !!editingDn;
  
  // --- 單據標頭狀態 (從 localStorage 初始化) ---
  const [header, setHeader] = useState(() => {
    if (editingDn) {
      return {
        customer: editingDn.customer || '',
        contact_info: editingDn.contact_info || '',
        location: editingDn.location || '',
        date: toLocalYmd(editingDn.shipping_date) || todayYmd(),
        project_name: editingDn.project_name || '',
        end_user: editingDn.end_user || ''
      };
    }
    const saved = localStorage.getItem('dn_draft_header');
    // 草稿的日期不沿用：一律從今天開始
    return saved ? { ...JSON.parse(saved), date: todayYmd() } : {
      customer: '',
      contact_info: '',
      location: '',
      date: todayYmd(),
      project_name: '',
      end_user: ''
    };
  });

  // --- 搜尋與列表狀態 (從 localStorage 初始化) ---
  const [outboundItems, setOutboundItems] = useState(() => {
    if (editingDn) return [];
    const saved = localStorage.getItem('dn_draft_items');
    return saved ? JSON.parse(saved) : [];
  });

  const [deviceSnInput, setDeviceSnInput] = useState('');
  const [hwSnInput, setHwSnInput] = useState('');
  const [isSearching, setIsSearching] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [dnNo, setDnNo] = useState(editingDn?.request_no || '');
  // 編輯模式：載入時的原始明細，存檔時比對出新增、移除與改過的列（事件紀錄用）
  const [originalItems, setOriginalItems] = useState([]);
  // 拖曳調整順序：正在拖的品項、目前停在哪一個品項上
  const [dragId, setDragId] = useState(null);
  const [dragOverId, setDragOverId] = useState(null);

  // 下拉選單資料
  const [customers, setCustomers] = useState([]);
  const [consumables, setConsumables] = useState([]);
  const [projects, setProjects] = useState([]);
  const [activeAssets, setActiveAssets] = useState([]);
  // 這位客戶用過的 End-user，輸入時給建議
  const [endUserOptions, setEndUserOptions] = useState([]);

  // 快顯與列印
  const [showDeviceDropdown, setShowDeviceDropdown] = useState(false);
  // 從清單勾選多台：'device' | 'hw' | null
  const [pickerKind, setPickerKind] = useState(null);
  const [showHwDropdown, setShowHwDropdown] = useState(false);
  const [deliveryReceiptModal, setDeliveryReceiptModal] = useState({ show: false, dn: null, items: [] });
  
  const [csmSearchTerm, setCsmSearchTerm] = useState('');
  const [csmFilterBrand, setCsmFilterBrand] = useState('');
  const [csmFilterType, setCsmFilterType] = useState('');
  const [csmFilterModel, setCsmFilterModel] = useState('');

  // 取得下一個 D/N 單號預覽
  const fetchNextDnNo = async (targetDate) => {
    try {
      const dateStr = (targetDate || todayYmd()).replace(/-/g, '');
      const prefix = `DN-${dateStr}-`;
      const countRes = await window.electronAPI.namedQuery('countOutboundRequests', [prefix]);
      const nextNum = (parseInt(countRes?.rows?.[0]?.count, 10) || 1).toString().padStart(2, '0');
      return `DN-${dateStr}-${nextNum}`;
    } catch (e) {
      console.error('Fetch next DN no error:', e);
      return '';
    }
  };

  // 當日期變更時重新預覽單號
  const handleDateChange = (newDate) => {
    setHeader(prev => ({ ...prev, date: newDate }));
    if (isEditing) return; // 編輯時沿用原單號，不重新預覽
    fetchNextDnNo(newDate).then(no => {
      if (no) setDnNo(no);
    });
  };

  // 儲存草稿
  useEffect(() => {
    // 編輯既有單據時不寫草稿，否則會蓋掉使用者手上還沒送出的新單
    if (isEditing) return;
    localStorage.setItem('dn_draft_header', JSON.stringify(header));
  }, [header, isEditing]);

  useEffect(() => {
    if (isEditing) return;
    localStorage.setItem('dn_draft_items', JSON.stringify(outboundItems));
  }, [outboundItems, isEditing]);

  // 選了客戶就讀它用過的 End-user
  useEffect(() => {
    const customer = (header.customer || '').trim();
    if (!customer) return;
    let cancelled = false;
    window.electronAPI.namedQuery('fetchCustomerEndUsers', [customer]).then((res) => {
      if (!cancelled) setEndUserOptions(res?.success ? (res.rows || []).map((r) => r.end_user) : []);
    }).catch(() => { /* 只是建議清單，讀不到就不顯示 */ });
    return () => { cancelled = true; };
  }, [header.customer]);

  // --- 初始化資料 ---
  useEffect(() => {
    const initData = async () => {
      // 確保出貨單 project_name 欄位遷移存在
      try { await window.electronAPI.namedQuery('migrateOutboundProjectName'); } catch { /* 欄位已存在就略過，這是相容舊資料庫用的 */ }

      if (!isEditing) {
        const initialDate = header.date || todayYmd();
        fetchNextDnNo(initialDate).then(no => {
          if (no) setDnNo(no);
        });
      }

      // 獲取客戶清單
      const custRes = await window.electronAPI.namedQuery('fetchCustomers');
      if (custRes.success) setCustomers(custRes.rows || []);

      // 獲取耗材清單
      const csmRes = await window.electronAPI.namedQuery('fetchConsumablesList');
      if (csmRes.success) setConsumables(csmRes.rows || []);

      // 獲取所有啟用中的資產以便提供即時搜尋選項
      const assetRes = await window.electronAPI.namedQuery('searchActiveAssetSNs');
      if (assetRes.success) setActiveAssets(assetRes.rows || []);

      // 獲取進行中的專案
      const projRes = await window.electronAPI.namedQuery('fetchActiveProjects');
      if (projRes.success) setProjects(projRes.rows || []);
    };
    initData();
  }, []);

  // --- 編輯模式：載入該張單據目前的明細 ---
  useEffect(() => {
    if (!isEditing) return;
    let cancelled = false;
    (async () => {
      const res = await window.electronAPI.namedQuery('fetchDNItems', [editingDn.id]);
      if (cancelled || !res.success) return;
      // 原本掛在設備底下的硬體在明細裡本來就是獨立一列，這裡照樣攤平呈現，
      // 存檔時寫回去的列數與內容才會與原單一致。
      // 掛載的耗材不照存檔時的數量，而是重新抓設備上目前掛的：掛多少出多少，
      // 要調整只能到設備上卸載，再回來編輯存檔。
      const mapped = (res.rows || []).filter((r) => !r.lab_asset_id).map((r, i) => ({
        tempId: `edit-${r.id || i}`,
        item_id: r.item_id,
        item_master_id: r.item_id,
        brand: r.brand,
        model: r.model,
        specification: r.specification,
        type: r.type,
        category_name: r.category_name,
        sn: r.sn || '',
        qty: r.quantity || 1,
        location: r.location || '',
        isSerialized: !!r.sn,
        components: [],
        asset_id: r.asset_id,
        // 搭在哪台設備上：交貨簽收單只列設備本身，搭載的不另列
        mounted_on_sn: r.mounted_on_sn || null,
        mountedConsumables: []
      }));
      const withMounted = await Promise.all(mapped.map(async (it) => {
        if (it.category_name !== '設備' || !it.asset_id) return it;
        const m = await window.electronAPI.namedQuery('fetchMountedConsumables', [it.asset_id]);
        return { ...it, mountedConsumables: m.success ? (m.rows || []) : [] };
      }));
      if (cancelled) return;
      setOriginalItems(mapped.map((it) => ({ ...it })));
      setOutboundItems(withMounted);
    })();
    return () => { cancelled = true; };
  }, [isEditing, editingDn?.id]);

  // --- 專案變更邏輯（支援下拉現有專案或直接鍵入新專案） ---
  const handleProjectChange = async (val) => {
    setHeader(prev => ({ ...prev, project_name: val }));
    
    const trimmed = (val || '').trim();
    if (!trimmed) return;

    // 若完全符合既有專案，嘗試自動帶入已配置之在庫設備
    const matchedProject = projects.find(p => p.project_name.trim().toLowerCase() === trimmed.toLowerCase());
    if (matchedProject) {
      try {
        const res = await window.electronAPI.namedQuery('fetchAssetsByProject', [matchedProject.project_name]);
        if (res.success && res.rows.length > 0) {
          const newItems = res.rows.map(item => ({
            ...item,
            tempId: Date.now() + Math.random(),
            qty: 1,
            isSerialized: true,
            location: header.location,
            components: item.components || [],
            asset_id: item.id,
            mountedConsumables: item.mounted_consumables || []
          }));
          
          setOutboundItems(prev => {
            const existingSns = new Set(prev.map(i => i.sn));
            const filteredNewItems = newItems.filter(i => !existingSns.has(i.sn));
            
            if (filteredNewItems.length > 0) {
              alert(`已從專案 [${matchedProject.project_name}] 自動帶入 ${filteredNewItems.length} 項預先配置資產。`);
              return [...prev, ...filteredNewItems];
            }
            return prev;
          });
        }
      } catch (err) {
        console.error('Fetch project assets error:', err);
      }
    }
  };

  // --- 依序號直接加入資產 ---
  const addAssetBySn = async (sn, type) => {
    if (!sn || !sn.trim()) return false;
    const cleanSn = sn.trim();

    setIsSearching(true);
    try {
      const res = await window.electronAPI.namedQuery('fetchAssetDetailBySN', [cleanSn]);
      if (res.success && res.rows.length > 0) {
        const item = res.rows[0];
        
        // 分類驗證
        const isDevice = item.category_name === '設備';
        const categoryMatch = (type === 'device' && isDevice) || (type === 'hw' && !isDevice);
        
        if (!categoryMatch) {
            alert(type === 'device' ? '此項目屬於「硬體」，請改用下方的硬體搜尋列！' : '此項目屬於「設備」，請改用上方的設備搜尋列！');
            return false;
        }

        // 狀態驗證：嚴格禁止非 ACTIVE 狀態資產（例如已出貨 SHIPPED、借出中 LENT 等）加入出貨單，避免重複出貨
        if (item.status !== 'ACTIVE') {
          const statusMap = {
            'SHIPPED': '已出貨 (SHIPPED)',
            'LENT': '借出中 (LENT)',
            'REPAIRING': '維修中 (REPAIRING)',
            'SCRAPPED': '已報廢 (SCRAPPED)',
            'PENDING': '出庫鎖定中 (PENDING)'
          };
          const statusDesc = statusMap[item.status] || item.status;
          alert(`⚠️ 無法加入出貨清單！\n\n【${item.brand} ${item.model}】序號 [${item.sn}] 目前狀態為「${statusDesc}」，非在庫可用狀態。\n系統已嚴格限制加入，以避免重複出貨！`);
          if (type === 'device') setDeviceSnInput(''); else setHwSnInput('');
          return false;
        }

        // 檢查是否已在清單中
        if (outboundItems.some(i => i.sn === item.sn)) {
          alert(`序號 [${item.sn}] 已在出貨清單中`);
          if (type === 'device') setDeviceSnInput(''); else setHwSnInput('');
          return false;
        }

        // 建立主品項
        const newItem = {
          ...item,
          tempId: Date.now() + Math.random(),
          qty: 1,
          isSerialized: true,
          location: item.location || header.location,
          components: item.components || [], // 搭載的硬體
          // 掛在這台設備上的耗材：掛多少出多少，單上不能改
          asset_id: item.id,
          mountedConsumables: item.mounted_consumables || []
        };

        setOutboundItems(prev => [...prev, newItem]);
        if (type === 'device') {
          setDeviceSnInput('');
          setShowDeviceDropdown(false);
        } else {
          setHwSnInput('');
          setShowHwDropdown(false);
        }
        return true;
      } else {
        alert(`找不到序號為 [${cleanSn}] 的資產`);
        return false;
      }
    } catch (err) {
      console.error('Search error:', err);
      alert('查詢資產時發生非預期錯誤');
      return false;
    } finally {
      setIsSearching(false);
    }
  };

  // --- 序號/規格模糊搜尋提交邏輯 ---
  const handleSnSearch = async (e, type) => {
    if (e) e.preventDefault();
    const inputVal = (type === 'device' ? deviceSnInput : hwSnInput).trim();
    if (!inputVal) return;

    // 取得當前輸入過濾後的建議清單
    const suggestions = type === 'device' ? getDeviceSuggestions() : getHwSuggestions();

    // 1. 若完全符合某一筆資產序號，優先直接加入
    const exactSnMatch = activeAssets.find(a => 
      ((type === 'device' && a.category_name === '設備') || (type === 'hw' && a.category_name !== '設備' && a.category_name !== '耗材')) &&
      a.sn.toLowerCase() === inputVal.toLowerCase()
    );

    if (exactSnMatch) {
      await addAssetBySn(exactSnMatch.sn, type);
      return;
    }

    // 2. 若當前搜尋建議剛好只有 1 筆，直接選中加入
    if (suggestions.length === 1) {
      await addAssetBySn(suggestions[0].sn, type);
      return;
    }

    // 3. 若有多筆建議，展開下拉選單供點選
    if (suggestions.length > 1) {
      if (type === 'device') setShowDeviceDropdown(true);
      else setShowHwDropdown(true);
      return;
    }

    // 4. 若快取中未命中，仍向後端以序號嘗試精確查詢 (支援直接刷條碼未及時快取的情況)
    await addAssetBySn(inputVal, type);
  };

  // --- 耗材快選邏輯 ---
  const addConsumable = (csm) => {
    // 檢查是否已在清單中
    const existIdx = outboundItems.findIndex(i => i.item_id === csm.item_id && !i.isSerialized);
    if (existIdx >= 0) {
      const newItems = [...outboundItems];
      newItems[existIdx].qty += 1;
      setOutboundItems(newItems);
    } else {
      setOutboundItems(prev => [...prev, {
        ...csm,
        tempId: Date.now(),
        qty: 1,
        isSerialized: false,
        location: header.location,
        sn: ''
      }]);
    }
  };

  const removeItem = (tempId) => {
    setOutboundItems(prev => prev.filter(i => i.tempId !== tempId));
  };

  const updateQty = (tempId, newQty) => {
    setOutboundItems(prev => prev.map(i => 
      i.tempId === tempId ? { ...i, qty: Math.max(1, newQty) } : i
    ));
  };

  const updateLocation = (tempId, newLoc) => {
    setOutboundItems(prev => prev.map(i => 
      i.tempId === tempId ? { ...i, location: newLoc } : i
    ));
  };

  const handleSubmit = async () => {
    if (!header.customer) return alert('請選擇客戶');
    if (outboundItems.length === 0) return alert('清單中無任何項目');

    setIsSubmitting(true);
    try {
      // 1. 編輯沿用原單號；新建才產生 D/N 單號 (DN-YYYYMMDD-XX)
      const dateStr = header.date.replace(/-/g, '');
      let dnNumber = editingDn?.request_no || '';
      if (!isEditing) {
        const prefix = `DN-${dateStr}-`;
        const countRes = await window.electronAPI.namedQuery('countOutboundRequests', [prefix]);
        const nextNum = (parseInt(countRes?.rows?.[0]?.count, 10) || 1).toString().padStart(2, '0');
        dnNumber = `DN-${dateStr}-${nextNum}`;
      }

      // 2. 專案自動立案處理 (若有填寫專案且不存在於專案表中)
      const cleanProject = (header.project_name || '').trim();
      if (cleanProject) {
        try {
          const checkProjRes = await window.electronAPI.namedQuery('checkProjectExistsByName', [cleanProject]);
          if (checkProjRes.success && checkProjRes.rows.length === 0) {
            const prjPrefix = `PRJ-${dateStr}-`;
            const countPrjRes = await window.electronAPI.namedQuery('countProjectsByPrefix', [prjPrefix]);
            const nextPrjNum = ((parseInt(countPrjRes?.rows?.[0]?.count, 10) || 0) + 1).toString().padStart(2, '0');
            const projectNo = `${prjPrefix}${nextPrjNum}`;
            
            await window.electronAPI.namedQuery('createProject', [
              projectNo,
              header.customer,
              header.contact_info || '',
              cleanProject,
              header.date,
              null,
              '出貨時自動建立專案',
              'IN_PROGRESS'
            ]);

            logCreate(
              'PROJECT',
              projectNo,
              cleanProject,
              `出貨時自動建立專案 [${projectNo}] ${cleanProject} (客戶: ${header.customer})`,
              { projectNo, name: cleanProject, customer: header.customer }
            );

            // 刷新本地進行中專案清單
            const updatedProjs = await window.electronAPI.namedQuery('fetchActiveProjects');
            if (updatedProjs.success) setProjects(updatedProjs.rows || []);
          }
        } catch (projErr) {
          console.error('Auto-create project error:', projErr);
        }
      }

      // 3+4. 出貨單標頭、明細與資產專案屬性回寫，全部併為單一交易。
      // 先前是逐筆送出：明細失敗時只會跳出「出貨單已建立，但明細寫入異常，
      // 請檢查出貨單明細」的提示，留下一張明細不全的出貨單。
      // 編輯：更新單頭並整批換掉明細；新建：建立單頭後寫入明細。
      // 兩者都在同一個交易裡，不會出現「舊明細刪了、新的沒寫進去」。
      const steps = isEditing
        ? [
            {
              id: 'request',
              queryName: 'updateOutboundRequestHeader',
              params: [
                header.customer,
                header.location,
                header.date,
                header.contact_info,
                editingDn.expected_return_date || null,
                cleanProject || null,
                editingDn.id,
              ],
              // 0 筆代表這張單已不是「已建立 (待出貨)」，例如別人剛按了確認出貨
              expectRows: 1,
              errorMessage: '這張出貨單已不是「已建立 (待出貨)」狀態，無法修改。請重新整理後再確認。',
            },
            {
              queryName: 'deleteOutboundItemsByRequest',
              params: [editingDn.id],
            },
          ]
        : [{
            id: 'request',
            queryName: 'insertOutboundRequestWithProject',
            params: [
              dnNumber,
              header.customer,
              header.location,
              header.date,
              authUser?.id || null,
              header.contact_info,
              'SALE',
              null,
              cleanProject || null,
            ],
            expectRows: 1,
            errorMessage: '建立出貨單標頭失敗',
          }];
      // 明細的單頭 id：編輯用既有的，新建則取用上一步產生的
      const requestIdRef = isEditing ? editingDn.id : { $ref: 'request.rows.0.id' };

      // End-user：單頭記一份；有填才寫進單上的設備／硬體（含搭載的硬體），沒填不動資產上原本的
      const endUser = (header.end_user || '').trim();
      steps.push({ queryName: 'updateOutboundRequestEndUser', params: [endUser, requestIdRef] });
      const endUserSns = [];

      // 明細照畫面上的順序寫入（設備、硬體、耗材），出貨單與簽收單才會同一個順序
      for (const item of sortOutboundItems(outboundItems)) {
        steps.push({
          queryName: 'insertOutboundItem',
          params: [requestIdRef, item.item_id || item.item_master_id, item.sn, item.qty, item.location || header.location],
        });

        if (endUser && item.sn) {
          steps.push({ queryName: 'updateAssetEndUserBySn', params: [endUser, item.sn] });
          steps.push({ queryName: 'updateMountedHardwareEndUser', params: [endUser, item.sn] });
          endUserSns.push(item.sn, ...(item.components || []).map((c) => c.sn).filter(Boolean));
        }

        // 自動回寫主資產的專案屬性與客戶
        if (cleanProject && item.sn) {
          steps.push({ queryName: 'updateAssetProjectAndClientBySn', params: [cleanProject, header.customer, item.sn] });
          steps.push({ queryName: 'updateMountedHardwareProjectAndClient', params: [cleanProject, header.customer, item.sn] });
        }

        // 搭載的硬體一併寫入明細並回寫專案屬性
        if (item.components && item.components.length > 0) {
          for (const comp of item.components) {
            steps.push({
              queryName: 'insertOutboundItem',
              params: [requestIdRef, comp.item_master_id, comp.sn, 1, item.location || header.location],
            });
            if (cleanProject && comp.sn) {
              steps.push({ queryName: 'updateAssetProjectAndClientBySn', params: [cleanProject, header.customer, comp.sn] });
            }
          }
        }

        // 掛在設備上的耗材：隨設備出貨，確認出貨時從 LAB 扣（lab_asset_id 記著是哪一台）
        for (const mc of item.mountedConsumables || []) {
          steps.push({
            queryName: 'insertOutboundLabItem',
            params: [requestIdRef, mc.item_master_id, mc.quantity, item.location || header.location, item.asset_id],
          });
        }
      }

      // 資產上會被改寫的客戶、End-user、專案：寫入前先讀回目前的值，事件紀錄才有「變更前」
      const directSns = new Set(outboundItems.map((i) => String(i.sn || '').trim()).filter(Boolean));
      const compSns = new Set(outboundItems.flatMap((i) => (i.components || []).map((c) => String(c.sn || '').trim())).filter(Boolean));
      let assetsBefore = [];
      if ((endUser || cleanProject) && (directSns.size || compSns.size)) {
        try {
          const snapRes = await window.electronAPI.namedQuery('fetchAssetSideFieldsForOutbound', [[...new Set([...directSns, ...compSns])]]);
          if (snapRes?.success) assetsBefore = snapRes.rows || [];
        } catch (snapErr) {
          console.error('Fetch asset snapshot error:', snapErr);
        }
      }

      const txRes = await window.electronAPI.runTransaction(steps);

      if (txRes.success) {
        const requestId = isEditing ? editingDn.id : txRes.results.request.rows[0].id;

        // 每台被改寫的資產各記一筆「欄位：舊 → 新」，打開那台資產的履歷才看得到
        const seenAssets = new Set();
        for (const row of assetsBefore) {
          const key = row.id ?? row.sn;
          if (seenAssets.has(key)) continue;
          seenAssets.add(key);
          const sn = String(row.sn || '').trim();
          const serverSn = String(row.server_sn || '').trim();
          // 與上面交易裡的寫入條件一致：單上的序號、搭載在它們底下的硬體、明細裡的搭載硬體
          const isDirect = directSns.has(sn);
          const isMounted = !!serverSn && directSns.has(serverSn);
          const isComp = compSns.has(sn);
          const after = { ...row };
          if (endUser && (isDirect || isMounted)) after.end_user = endUser;
          if (cleanProject && (isDirect || isMounted || isComp)) {
            after.project_name = cleanProject;
            after.client = header.customer || row.client;
          }
          const assetChanges = diffFields(row, after, ASSET_SIDE_FIELDS);
          logFieldChanges(
            row.category_name === '硬體' ? 'HARDWARE' : 'DEVICE',
            sn || `資產#${row.id}`,
            sn || `資產#${row.id}`,
            `出貨單 [${dnNumber}] ${isEditing ? '修改' : '建立'}時回寫資產 [${sn || row.id}]`,
            assetChanges,
            { dnNumber, requestId, sn, serverSn: serverSn || undefined, sideEffect: 'OUTBOUND' }
          );
        }

        const logMeta = { dnNumber, customer: header.customer, project_name: cleanProject, end_user: endUser || null, endUserSns: [...new Set(endUserSns)], location: header.location, request_type: 'SALE', itemsCount: outboundItems.length, items: outboundItems.map(i => ({ model: i.model, brand: i.brand, sn: i.sn, qty: i.qty })) };
        if (isEditing) {
          // 變更前一律取原單（editingDn 與載入時的明細），不是畫面上改過的內容
          const headerChanges = diffFields(
            {
              customer: editingDn.customer,
              location: editingDn.location,
              shipping_date: toLocalYmd(editingDn.shipping_date),
              contact_info: editingDn.contact_info,
              project_name: editingDn.project_name,
              end_user: editingDn.end_user,
            },
            {
              customer: header.customer,
              location: header.location,
              shipping_date: header.date,
              contact_info: header.contact_info,
              project_name: cleanProject,
              end_user: endUser,
            },
            HEADER_FIELDS
          );
          const lineDiff = diffLines(
            originalItems,
            outboundItems.map((i) => ({ ...i, location: i.location || header.location })),
            LINE_FIELDS
          );
          const orderChange = diffItemOrder(originalItems, outboundItems, lineDesc);
          const changes = [...headerChanges, ...lineDiff.changes, ...(orderChange ? [orderChange] : [])];
          logUpdate(
            'OUTBOUND',
            requestId,
            dnNumber,
            `修改待出貨單據 [${dnNumber}] 對象: ${header.customer}${endUser ? ` (End-user: ${endUser})` : ''}${cleanProject ? ` (專案: ${cleanProject})` : ''} 共 ${outboundItems.length} 個品項`
              + (changes.length ? `：${describeChanges(changes)}` : '：無欄位變更'),
            { ...logMeta, changes, addedItems: lineDiff.addedItems, removedItems: lineDiff.removedItems, changedItems: lineDiff.changedItems }
          );
        } else {
          logCreate(
            'OUTBOUND',
            dnNumber,
            header.customer || '出貨單',
            `建立出貨申請單 [${dnNumber}] 對象: ${header.customer}${endUser ? ` (End-user: ${endUser})` : ''}${cleanProject ? ` (專案: ${cleanProject})` : ''} 共 ${outboundItems.length} 個品項 (一般銷貨)`,
            logMeta
          );
        }

        const dnData = {
          id: requestId,
          request_no: dnNumber,
          customer: header.customer,
          contact_info: header.contact_info,
          location: header.location,
          shipping_date: header.date,
          project_name: cleanProject,
          end_user: endUser || null,
          creator_name: authUser?.full_name
        };
        // 畫面上的清單數量欄是 qty，簽收單讀的是 quantity。
        // 不轉的話剛建立時每一列都會顯示成 1。
        const currentItems = toReceiptItems(sortOutboundItems(outboundItems));

        // 清除清單與快取（編輯既有單據時草稿不屬於這張單，不能動）
        if (!isEditing) {
          setOutboundItems([]);
          setHeader({
            customer: '',
            contact_info: '',
            location: '',
            date: todayYmd(),
            project_name: '',
            end_user: ''
          });
          localStorage.removeItem('dn_draft_items');
          localStorage.removeItem('dn_draft_header');
        }

        setDeliveryReceiptModal({ show: true, dn: dnData, items: currentItems });
      } else {
        alert(`${isEditing ? '修改' : '建立'}出貨單失敗，所有變更已取消：\n` + (txRes.error || '未知錯誤'));
      }
    } catch (err) {
      console.error('Submit error:', err);
      alert('發生非預期錯誤');
    } finally {
      setIsSubmitting(false);
    }
  };

  // 多欄位多關鍵字模糊比對輔助函式
  const matchAssetFuzzy = (asset, queryStr) => {
    if (!queryStr || !queryStr.trim()) return false;
    const tokens = queryStr.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const combined = [
      asset.sn || '',
      asset.brand || '',
      asset.model || '',
      asset.type || '',
      asset.specification || '',
      asset.location || ''
    ].join(' ').toLowerCase();

    return tokens.every(token => combined.includes(token));
  };

  // 畫面上的順序：設備固定在最上面，其次硬體，最後耗材；同類別內可以調整
  const orderedItems = sortOutboundItems(outboundItems);
  const draggedIdx = orderedItems.findIndex((i) => i.tempId === dragId);
  const sameCategory = (a, b) => !!a && !!b && categoryRank(a) === categoryRank(b);
  const moveItem = (tempId, targetTempId) => setOutboundItems((prev) => moveOutboundItem(prev, tempId, targetTempId));
  const endDrag = () => { setDragId(null); setDragOverId(null); };

  /** 已在出貨單上的序號（含隨設備一起出的搭載硬體），勾選視窗裡不能再選 */
  const sheetSns = new Set(outboundItems.flatMap((i) => [i.sn, ...(i.components || []).map((c) => c.sn)])
    .filter(Boolean).map((sn) => sn.toLowerCase()));

  const handlePickerConfirm = async (sns) => {
    const kind = pickerKind;
    setPickerKind(null);
    // 逐台走既有的加入流程：會再確認是否在庫，並帶出搭載硬體與掛載的耗材
    for (const sn of sns) {
      await addAssetBySn(sn, kind);
    }
  };

  // 取得建議清單 (支援序號、廠牌、型號、類型、規格、存放位置多維度模糊搜尋)
  const getDeviceSuggestions = () => {
    if (!deviceSnInput.trim()) return [];
    return activeAssets
      .filter(a => a.category_name === '設備' && matchAssetFuzzy(a, deviceSnInput))
      .slice(0, 10);
  };

  const getHwSuggestions = () => {
    if (!hwSnInput.trim()) return [];
    return activeAssets
      .filter(a => a.category_name !== '設備' && a.category_name !== '耗材' && matchAssetFuzzy(a, hwSnInput))
      .slice(0, 10);
  };

  // 耗材篩選邏輯
  const csmBrands = [...new Set(consumables.map(c => c.brand).filter(Boolean))];
  const csmTypes = [...new Set(consumables.filter(c => !csmFilterBrand || c.brand === csmFilterBrand).map(c => c.type).filter(Boolean))];
  const csmModels = [...new Set(consumables.filter(c => (!csmFilterBrand || c.brand === csmFilterBrand) && (!csmFilterType || c.type === csmFilterType)).map(c => c.model).filter(Boolean))];

  const hasCsmFilter = Boolean(csmFilterBrand || csmFilterType || csmFilterModel || csmSearchTerm.trim());

  const filteredConsumables = hasCsmFilter ? consumables.filter(c => {
    if (csmFilterBrand && c.brand !== csmFilterBrand) return false;
    if (csmFilterType && c.type !== csmFilterType) return false;
    if (csmFilterModel && c.model !== csmFilterModel) return false;
    if (csmSearchTerm) {
      const term = csmSearchTerm.toLowerCase();
      return (c.brand || '').toLowerCase().includes(term) ||
             (c.model || '').toLowerCase().includes(term) ||
             (c.type || '').toLowerCase().includes(term) ||
             (c.specification || '').toLowerCase().includes(term);
    }
    return true;
  }) : [];

  return (
    <div className="outbound-page-container" style={isSplitMode ? { padding: 0, minHeight: 'auto', backgroundColor: 'transparent' } : {}}>
      {/* 頂部標題 */}
      {!isModalMode && (
        <div className="outbound-page-header">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <h1 style={{ fontSize: '24px', fontWeight: '900', margin: 0, display: 'flex', alignItems: 'center', gap: '10px', color: 'var(--text-main)' }}>
                <Truck size={26} color="var(--primary-color)" /> 出貨單建檔 (Delivery Note Registration)
              </h1>
              {dnNo && (
                <span style={{
                  padding: '4px 12px',
                  borderRadius: '6px',
                  backgroundColor: 'rgba(37, 99, 235, 0.12)',
                  color: 'var(--primary-color)',
                  fontWeight: 800,
                  fontSize: '14px',
                  border: '1px solid rgba(37, 99, 235, 0.3)'
                }}>
                  單號: {dnNo}
                </span>
              )}
            </div>
            <p style={{ color: 'var(--text-muted)', fontSize: '13px', marginTop: '4px', marginBottom: 0 }}>建立新的出貨申請單（一般銷貨），支援設備序號自動導出與耗材選取。</p>
          </div>
          {!isSplitMode && (
            <div style={{ display: 'flex', backgroundColor: 'var(--bg-surface-subtle)', padding: '4px', borderRadius: '10px' }}>
              <button style={{ padding: '6px 14px', backgroundColor: 'var(--bg-surface)', color: 'var(--primary-color)', border: 'none', borderRadius: '6px', fontSize: '13px', fontWeight: '800', boxShadow: 'var(--card-shadow)', cursor: 'default' }}>
                📝 建檔
              </button>
              <button onClick={() => navigate('/outbound-split')} style={{ padding: '6px 14px', backgroundColor: 'transparent', color: 'var(--text-muted)', border: 'none', borderRadius: '6px', fontSize: '13px', fontWeight: '700', cursor: 'pointer', transition: 'all 0.2s' }}>
                ◫ 雙開
              </button>
              <button onClick={() => navigate('/dn-list')} style={{ padding: '6px 14px', backgroundColor: 'transparent', color: 'var(--text-muted)', border: 'none', borderRadius: '6px', fontSize: '13px', fontWeight: '700', cursor: 'pointer', transition: 'all 0.2s' }}>
                📋 清單
              </button>
            </div>
          )}
        </div>
      )}

      <div className="dn-content-layout">
        {/* 左側：單據標頭與選取區 */}
        <div className="dn-left-panel">
          {/* 標頭資訊卡 */}
          <div className="dn-card">
            <div className="dn-card-header">
              <User size={18} /> <span>單據基本資訊</span>
            </div>
            <div className="dn-form-grid">
              {/* 出貨單號 (鎖定唯讀) */}
              <div className="dn-field">
                <label>
                  出貨單號 (D/N No.) <span style={{ fontSize: '11px', color: 'var(--primary-color)', fontWeight: 600 }}>[系統自動編號 · 鎖定]</span>
                </label>
                <div className="input-with-icon">
                  <ClipboardList size={16} />
                  <input 
                    type="text" 
                    readOnly 
                    value={dnNo || '計算中...'} 
                    style={{
                      backgroundColor: 'var(--bg-surface-subtle)',
                      color: 'var(--text-muted)',
                      fontWeight: 700,
                      cursor: 'not-allowed'
                    }}
                    title="出貨單號依日期由系統自動編排產生，無法手動修改"
                  />
                </div>
              </div>

              <div className="dn-field">
                <label>出貨對象 (客戶) *</label>
                <div className="select-wrapper">
                  <select 
                    value={header.customerId || customers.find(c => c.name === header.customer)?.id || ''} 
                    onChange={e => {
                      const selectedId = e.target.value;
                      const customerData = customers.find(c => c.id.toString() === selectedId);
                      if (customerData) {
                        const contactStr = `${customerData.contact || ''} ${customerData.phone || ''}`.trim();
                        setHeader({
                          ...header, 
                          customerId: selectedId,
                          customer: customerData.name,
                          contact_info: contactStr,
                          location: customerData.address || header.location || ''
                        });
                      } else {
                        setHeader({
                          ...header, 
                          customerId: '',
                          customer: '',
                          contact_info: '',
                          location: ''
                        });
                      }
                    }}
                  >
                    <option value="">請選擇客戶...</option>
                    {customers.map(c => (
                      <option key={c.id} value={c.id}>
                        {c.name} {c.contact ? `(${c.contact})` : ''} {c.address ? ` - ${c.address}` : ''}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="dn-field">
                <label>出貨日期</label>
                <div className="input-with-icon">
                  <Calendar size={16} />
                  <input 
                    type="date" 
                    value={header.date} 
                    onChange={e => handleDateChange(e.target.value)}
                  />
                </div>
              </div>
              <div className="dn-field">
                <label>聯絡資訊 (自動帶出)</label>
                <div className="input-with-icon">
                  <User size={16} />
                  <input 
                    type="text" 
                    placeholder="系統自動帶出..."
                    value={header.contact_info} 
                    readOnly
                    style={{ backgroundColor: 'var(--bg-surface-subtle)', color: 'var(--text-muted)', cursor: 'not-allowed' }}
                  />
                </div>
              </div>

              <div className="dn-field">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                  <label style={{ margin: 0 }}>出貨專案</label>
                  {header.project_name && header.project_name.trim() && !projects.some(p => p.project_name.trim().toLowerCase() === header.project_name.trim().toLowerCase()) && (
                    <span style={{ fontSize: '11px', color: '#10b981', fontWeight: '800', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                      <Sparkles size={12} /> 新專案 (出貨自動立案與綁定)
                    </span>
                  )}
                </div>
                <div className="input-with-icon">
                  <FolderGit2 size={16} />
                  <input 
                    type="text" 
                    list="outbound-project-list"
                    placeholder="選擇既有專案或直接輸入新專案名稱..."
                    value={header.project_name || ''} 
                    onChange={e => handleProjectChange(e.target.value)}
                  />
                  <datalist id="outbound-project-list">
                    {projects.map(p => (
                      <option key={p.project_no} value={p.project_name}>
                        {p.project_name} ({p.project_no})
                      </option>
                    ))}
                  </datalist>
                </div>
              </div>

              <div className="dn-field">
                <label>出貨地點 / 備註</label>
                <div className="input-with-icon">
                  <MapPin size={16} />
                  <input 
                    type="text" 
                    placeholder="出貨地點 / 備註"
                    value={header.location}
                    onChange={e => setHeader({...header, location: e.target.value})}
                  />
                </div>
              </div>

              {/* End-user：有加入設備／硬體時，建單會一併寫入那些資產的 End-user */}
              <div className="dn-field full-width">
                <label htmlFor="outbound-end-user">End-user <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 600 }}>（寫入單上設備／硬體的 End-user）</span></label>
                <div className="input-with-icon">
                  <UserCheck size={16} />
                  <input
                    id="outbound-end-user"
                    type="text"
                    list="outbound-end-user-list"
                    placeholder="最終使用者（可與客戶不同）..."
                    value={header.end_user || ''}
                    onChange={e => setHeader({ ...header, end_user: e.target.value })}
                  />
                  <datalist id="outbound-end-user-list">
                    {endUserOptions.map((eu) => <option key={eu} value={eu} />)}
                  </datalist>
                </div>
              </div>
            </div>
          </div>
          {/* 資產序號搜尋 */}
          <div className="dn-card sn-card">
            <div className="dn-card-header">
              <Cpu size={18} /> <span>資產序號匯入 (S/N Scan)</span>
            </div>
            
            <form className="sn-search-box device-box" style={{ marginBottom: '12px', position: 'relative' }} onSubmit={(e) => handleSnSearch(e, 'device')}>
              <input 
                type="text" 
                placeholder="輸入設備序號、廠牌、型號或規格搜尋 (可點選直接加入)..."
                value={deviceSnInput}
                onChange={e => {
                  setDeviceSnInput(e.target.value);
                  setShowDeviceDropdown(true);
                }}
                onFocus={() => setShowDeviceDropdown(true)}
                onBlur={() => setTimeout(() => setShowDeviceDropdown(false), 250)}
              />
              <button type="submit" disabled={isSearching} title="按 Enter 或點擊直接加入">
                {isSearching ? <Loader2 className="spinner" size={14} /> : <Search size={14} />}
                加入設備
              </button>
              <button type="button" className="pick-list-btn" onClick={() => setPickerKind('device')} title="列出所有在庫設備，勾選多台一次加入">
                <ListChecks size={14} /> 從清單選取
              </button>
              
              {showDeviceDropdown && (
                <div className="autocomplete-dropdown">
                  <div className="ac-dropdown-header">
                    <span>{deviceSnInput.trim() ? `相符在庫設備 (${getDeviceSuggestions().length}) · 點擊直接加入` : `在庫設備清單 (前 ${getDeviceSuggestions().length} 筆) · 點擊直接加入或輸入關鍵字`}</span>
                  </div>
                  {getDeviceSuggestions().length === 0 ? (
                    <div className="empty-hint" style={{ padding: '16px', fontSize: '13px', textAlign: 'center', color: 'var(--text-muted)' }}>
                      無符合「{deviceSnInput}」的在庫設備
                    </div>
                  ) : (
                    getDeviceSuggestions().map(suggestion => (
                      <div 
                        key={suggestion.sn} 
                        className="autocomplete-item"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          addAssetBySn(suggestion.sn, 'device');
                        }}
                      >
                        <div className="ac-header">
                          <span className="ac-badge ac-badge-device">{suggestion.type || '設備'}</span>
                          <span className="ac-title">{suggestion.brand} {suggestion.model}</span>
                          <span className="ac-add-hint"><Plus size={12} /> 加入</span>
                        </div>
                        {suggestion.specification && (
                          <div className="ac-spec">{suggestion.specification}</div>
                        )}
                        <div className="ac-meta">
                          <span className="ac-sn">S/N: <strong>{suggestion.sn}</strong></span>
                          {suggestion.location && <span className="ac-loc">📍 {suggestion.location}</span>}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </form>

            <form className="sn-search-box hw-box" style={{ position: 'relative' }} onSubmit={(e) => handleSnSearch(e, 'hw')}>
              <input 
                type="text" 
                placeholder="輸入硬體序號、廠牌、類型或規格搜尋 (可點選直接加入)..."
                value={hwSnInput}
                onChange={e => {
                  setHwSnInput(e.target.value);
                  setShowHwDropdown(true);
                }}
                onFocus={() => setShowHwDropdown(true)}
                onBlur={() => setTimeout(() => setShowHwDropdown(false), 250)}
              />
              <button type="submit" disabled={isSearching} title="按 Enter 或點擊直接加入">
                {isSearching ? <Loader2 className="spinner" size={14} /> : <Search size={14} />}
                加入硬體
              </button>
              <button type="button" className="pick-list-btn" onClick={() => setPickerKind('hw')} title="列出所有在庫硬體，勾選多件一次加入">
                <ListChecks size={14} /> 從清單選取
              </button>

              {showHwDropdown && (
                <div className="autocomplete-dropdown">
                  <div className="ac-dropdown-header">
                    <span>{hwSnInput.trim() ? `相符在庫硬體 (${getHwSuggestions().length}) · 點擊直接加入` : `在庫硬體清單 (前 ${getHwSuggestions().length} 筆) · 點擊直接加入或輸入關鍵字`}</span>
                  </div>
                  {getHwSuggestions().length === 0 ? (
                    <div className="empty-hint" style={{ padding: '16px', fontSize: '13px', textAlign: 'center', color: 'var(--text-muted)' }}>
                      無符合「{hwSnInput}」的在庫硬體
                    </div>
                  ) : (
                    getHwSuggestions().map(suggestion => (
                      <div 
                        key={suggestion.sn} 
                        className="autocomplete-item"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          addAssetBySn(suggestion.sn, 'hw');
                        }}
                      >
                        <div className="ac-header">
                          <span className="ac-badge ac-badge-hw">{suggestion.type || '硬體'}</span>
                          <span className="ac-title">{suggestion.brand} {suggestion.model}</span>
                          <span className="ac-add-hint"><Plus size={12} /> 加入</span>
                        </div>
                        {suggestion.specification && (
                          <div className="ac-spec">{suggestion.specification}</div>
                        )}
                        <div className="ac-meta">
                          <span className="ac-sn">S/N: <strong>{suggestion.sn}</strong></span>
                          {suggestion.location && <span className="ac-loc">📍 {suggestion.location}</span>}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </form>
          </div>

          {/* 耗材庫存快選 */}
          <div className="dn-card">
            <div className="dn-card-header">
              <Package size={18} /> <span>耗材庫存快選 (Consumables)</span>
            </div>
            
            {/* 耗材篩選列 */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '8px', padding: '0 18px 12px' }}>
              <select 
                value={csmFilterBrand} 
                onChange={e => { setCsmFilterBrand(e.target.value); setCsmFilterType(''); setCsmFilterModel(''); }}
                style={{ padding: '7px 10px', fontSize: '12px', borderRadius: '6px', border: '1px solid var(--border-color)', backgroundColor: 'var(--bg-surface)', color: 'var(--text-main)', outline: 'none' }}
              >
                <option value="">廠牌 (未選擇)</option>
                {csmBrands.map(b => <option key={b} value={b}>{b}</option>)}
              </select>

              <select 
                value={csmFilterType} 
                onChange={e => { setCsmFilterType(e.target.value); setCsmFilterModel(''); }}
                style={{ padding: '7px 10px', fontSize: '12px', borderRadius: '6px', border: '1px solid var(--border-color)', backgroundColor: 'var(--bg-surface)', color: 'var(--text-main)', outline: 'none' }}
              >
                <option value="">類型 (未選擇)</option>
                {csmTypes.map(t => <option key={t} value={t}>{t}</option>)}
              </select>

              <select 
                value={csmFilterModel} 
                onChange={e => setCsmFilterModel(e.target.value)}
                style={{ padding: '7px 10px', fontSize: '12px', borderRadius: '6px', border: '1px solid var(--border-color)', backgroundColor: 'var(--bg-surface)', color: 'var(--text-main)', outline: 'none' }}
              >
                <option value="">型號 (未選擇)</option>
                {csmModels.map(m => <option key={m} value={m}>{m}</option>)}
              </select>

              <input 
                type="text" 
                placeholder="搜尋耗材..." 
                value={csmSearchTerm}
                onChange={e => setCsmSearchTerm(e.target.value)}
                style={{ padding: '7px 10px', fontSize: '12px', borderRadius: '6px', border: '1px solid var(--border-color)', backgroundColor: 'var(--bg-surface)', color: 'var(--text-main)', outline: 'none' }}
              />
            </div>

            <div className="consumables-scroll-box">
              {!hasCsmFilter ? (
                <div className="empty-hint" style={{ padding: '24px 0', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '6px' }}>
                  <Package size={28} style={{ opacity: 0.35, color: 'var(--text-muted)' }} />
                  <div style={{ fontWeight: 600 }}>請先選擇廠牌 / 類型 / 型號，或輸入關鍵字搜尋耗材</div>
                  <div style={{ fontSize: '12px', opacity: 0.7 }}>選取條件後將自動顯示對應的耗材庫存卡片供快速點選</div>
                </div>
              ) : filteredConsumables.length === 0 ? (
                <div className="empty-hint">無符合篩選條件之耗材</div>
              ) : (
                <div className="consumables-grid">
                  {filteredConsumables.map(csm => (
                    <div key={csm.item_id} className="csm-btn" onClick={() => addConsumable(csm)}>
                      <div className="csm-btn-header">
                        <span className="csm-brand">{csm.brand}</span>
                        <span className="csm-stock">存: {csm.stock_qty}</span>
                      </div>
                      <div className="csm-model">{csm.model}</div>
                      <div className="csm-spec">{csm.specification}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 右側：出貨清單與提交區 */}
        <div className="dn-right-panel">
          <div className="dn-card dn-items-card">
            <div className="dn-card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <ClipboardList size={18} /> <span>已排定出貨品項 ({outboundItems.length})</span>
              </div>
              {outboundItems.length > 0 && (
                <button 
                  onClick={() => setOutboundItems([])}
                  style={{ border: 'none', background: 'none', color: '#ef4444', fontSize: '12px', cursor: 'pointer', fontWeight: 600 }}
                >
                  清空品項
                </button>
              )}
            </div>

            <div className="dn-items-container">
              {outboundItems.length === 0 ? (
                <div className="empty-outbound-hint">
                  <AlertCircle size={32} />
                  <p>目前尚未加入任何出貨品項</p>
                  <span>請從左側掃描/輸入設備與硬體序號，或點選耗材加入。</span>
                </div>
              ) : (
                orderedItems.map((item, idx) => {
                  const name = lineDesc(item);
                  const prevItem = sameCategory(orderedItems[idx - 1], item) ? orderedItems[idx - 1] : null;
                  const nextItem = sameCategory(orderedItems[idx + 1], item) ? orderedItems[idx + 1] : null;
                  const canDrop = dragId !== null && dragId !== item.tempId && sameCategory(orderedItems[draggedIdx], item);
                  const dropClass = canDrop && dragOverId === item.tempId ? (draggedIdx < idx ? ' drop-after' : ' drop-before') : '';
                  return (
                  <div
                    key={item.tempId || idx}
                    className={`outbound-item-row${dragId === item.tempId ? ' dragging' : ''}${dropClass}`}
                    onDragOver={(e) => { if (canDrop) { e.preventDefault(); setDragOverId(item.tempId); } }}
                    onDrop={(e) => { if (canDrop) { e.preventDefault(); moveItem(dragId, item.tempId); endDrag(); } }}
                  >
                    <div className="item-row-left">
                      {(prevItem || nextItem) && (
                        // 只有把手可以拖，數量、地點欄位才能照常選取文字
                        <span
                          className="item-drag-handle"
                          draggable
                          title="拖曳調整順序（同類別內）"
                          data-testid={`drag-${item.tempId}`}
                          onDragStart={(e) => {
                            e.dataTransfer.effectAllowed = 'move';
                            e.dataTransfer.setData('text/plain', String(item.tempId));
                            e.dataTransfer.setDragImage?.(e.currentTarget.closest('.outbound-item-row'), 16, 16);
                            setDragId(item.tempId);
                          }}
                          onDragEnd={endDrag}
                        >
                          <GripVertical size={16} />
                        </span>
                      )}
                      <span className={`cat-pill cat-${item.category_name === '設備' ? 'device' : (item.category_name === '硬體' ? 'hw' : 'csm')}`}>
                        {item.category_name || '耗材'}
                      </span>
                      <div className="item-main-info">
                        <div className="item-title">{item.brand} {item.model}</div>
                        <div className="item-subtitle">{item.specification}</div>
                        {item.sn && (
                          <div className="item-sn">S/N: <strong>{item.sn}</strong></div>
                        )}
                      </div>
                    </div>

                    {/* 搭載硬體展開 */}
                    {item.components && item.components.length > 0 && (
                      <div className="item-components-box">
                        <div className="components-title">搭載硬體 ({item.components.length}):</div>
                        <div className="components-list">
                          {item.components.map((comp, cIdx) => (
                            <div key={cIdx} className="comp-badge">
                              <span>{comp.type} - {comp.brand} {comp.model}</span>
                              <strong>{comp.sn}</strong>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* 掛載耗材：掛多少出貨多少，單上不能改；要調整請到設備上卸載 */}
                    {item.mountedConsumables && item.mountedConsumables.length > 0 && (
                      <div className="item-components-box" data-testid={`mounted-consumables-${item.sn}`}>
                        <div className="components-title">
                          掛載耗材 ({item.mountedConsumables.length})：隨設備出貨，從 LAB 扣除；數量依設備上的掛載，要調整請到設備上卸載
                        </div>
                        <div className="components-list">
                          {item.mountedConsumables.map((mc) => (
                            <div key={mc.item_master_id} className="comp-badge" title="掛在設備上的耗材，單上不能修改">
                              <span>🔒 {mountedLabel(mc)}</span>
                              <strong>× {mc.quantity}{mc.unit ? ` ${mc.unit}` : ''}</strong>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="item-row-right">
                      {(prevItem || nextItem) && (
                        <div className="item-move-btns">
                          <button type="button" title="上移" aria-label={`上移 ${name}`} disabled={!prevItem} onClick={() => moveItem(item.tempId, prevItem.tempId)}><ArrowUp size={14} /></button>
                          <button type="button" title="下移" aria-label={`下移 ${name}`} disabled={!nextItem} onClick={() => moveItem(item.tempId, nextItem.tempId)}><ArrowDown size={14} /></button>
                        </div>
                      )}
                      {item.isSerialized ? (
                        <span className="qty-tag">1 台/件</span>
                      ) : (
                        <div className="qty-control">
                          <button onClick={() => updateQty(item.tempId, item.qty - 1)}>-</button>
                          <input 
                            type="number" 
                            value={item.qty} 
                            onChange={e => updateQty(item.tempId, parseInt(e.target.value) || 1)}
                          />
                          <button onClick={() => updateQty(item.tempId, item.qty + 1)}>+</button>
                        </div>
                      )}

                      <input 
                        type="text" 
                        className="item-loc-input"
                        placeholder="出貨地點"
                        value={item.location || ''}
                        onChange={e => updateLocation(item.tempId, e.target.value)}
                      />

                      <button className="btn-del-item" onClick={() => removeItem(item.tempId)}>
                        <Trash2 size={16} />
                      </button>
                    </div>
                  </div>
                  );
                })
              )}
            </div>

            <div className="dn-card-footer">
              <button 
                className="btn-submit-dn" 
                onClick={handleSubmit} 
                disabled={isSubmitting || outboundItems.length === 0}
              >
                <Send size={18} /> {isEditing ? '儲存修改' : '送出並建立出貨單 (D/N)'}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 從清單勾選多台設備／硬體 */}
      <AssetPickerModal
        isOpen={!!pickerKind}
        kind={pickerKind || 'device'}
        assets={activeAssets}
        excludedSns={sheetSns}
        onClose={() => setPickerKind(null)}
        onConfirm={handlePickerConfirm}
      />

      {/* 交貨簽收單列印/預覽 Modal */}
      {deliveryReceiptModal.show && deliveryReceiptModal.dn && (
        <DeliveryReceiptPrintModal
          isOpen={deliveryReceiptModal.show}
          onClose={() => {
            setDeliveryReceiptModal({ show: false, dn: null, items: [] });
            if (onClose) {
              onClose();
            } else if (!isSplitMode) {
              navigate('/dn-list');
            }
          }}
          dnData={deliveryReceiptModal.dn}
          items={deliveryReceiptModal.items}
        />
      )}
    </div>
  );
};

export default Outbound;
