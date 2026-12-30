import React, { useState, useEffect, useContext } from 'react';
import {
  FileText, Search, Plus, Trash2, Send, Calendar, MapPin, User,
  Package, Cpu, ChevronRight, AlertCircle, Loader2, X, Tag, ClipboardList
} from 'lucide-react';
import { RoleContext } from '../context/RoleContext';
import { logCreate, logUpdate, diffFields, describeChanges } from '../utils/auditLogger';
import { mountedLabel } from '../utils/mountedConsumables';
import '../pages/Outbound.css';

/* ---------------------------------------------------------------------------
 * 事件紀錄：修改借用單時記「變更前 → 變更後」
 * ------------------------------------------------------------------------- */

/** 單頭可編輯的欄位 */
const HEADER_FIELDS = [
  { key: 'customer', label: '借貸對象' },
  { key: 'location', label: '借用地點' },
  { key: 'shipping_date', label: '借出日期' },
  { key: 'contact_info', label: '聯絡資訊' },
  { key: 'expected_return_date', label: '預計歸還日' },
  { key: 'project_name', label: '專案' },
];

/** 明細每一列可改的欄位 */
const LINE_FIELDS = [
  { key: 'qty', label: '數量' },
  { key: 'location', label: '地點' },
  { key: 'purpose', label: '用途' },
];

/** 日期只取 YYYY-MM-DD（與載入編輯畫面時的處理一致） */
const ymd = (v) => (v ? String(v).split('T')[0] : '');

/** 明細列的比對鍵：有序號用序號，耗材用品項 */
const lineKey = (l) => (l.sn ? `SN:${String(l.sn).trim()}` : `ITEM:${l.item_id || l.item_master_id}`);
/** 明細列的顯示名稱：品牌 型號 (序號) */
const lineDesc = (l) => `${[l.brand, l.model].filter(Boolean).join(' ') || '品項'}${l.sn ? ` (${l.sn})` : ''}`;

/** 原本的明細 vs 存檔的明細：新增、移除、改了哪些欄位 */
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

/**
 * 借用單建檔／編輯
 *
 * 傳入 editingDn 即進入編輯模式：載入該單的內容供修改，存檔時更新原單而不是新建。
 * 只有「待借出」的單可以編輯 —— 已出庫的內容改了會與實際庫存不符，
 * 這點在資料庫的 UPDATE 條件裡也擋了一層，畫面漏擋也不會改到。
 */
/**
 * @param {object} [repairLink] 維修代用機：從維修單開的借用單。帶入客戶與聯絡資訊、
 *        建單時連回維修單（outbound_requests.repair_id），不讀也不寫草稿
 *        { repairId, repairNo, customer, contactInfo }
 */
const LendOrderRegistrationModal = ({ isOpen, onClose, onSuccess, editingDn = null, repairLink = null }) => {
  const isEditing = !!editingDn;
  // 從維修單開的（代用機）：與一般新建的草稿互不干擾
  const isRepairLoaner = !isEditing && !!repairLink;
  const { authUser } = useContext(RoleContext) || {};

  // --- 單據標頭狀態 ---
  const [header, setHeader] = useState(() => {
    if (repairLink && !editingDn) {
      return {
        customer: repairLink.customer || '',
        customerId: '',
        contact_info: repairLink.contactInfo || '',
        location: '',
        date: new Date().toISOString().split('T')[0],
        expected_return_date: '',
        project_name: '',
        purpose: '維修代用機'
      };
    }
    const saved = localStorage.getItem('lend_draft_header');
    return saved ? JSON.parse(saved) : {
      customer: '',
      customerId: '',
      contact_info: '',
      location: '',
      date: new Date().toISOString().split('T')[0],
      expected_return_date: '',
      project_name: '',
      purpose: '運作測試'
    };
  });

  // --- 搜尋與列表狀態 ---
  const [deviceSnInput, setDeviceSnInput] = useState('');
  const [hwSnInput, setHwSnInput] = useState('');
  const [isSearching, setIsSearching] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // 自動補全相關狀態
  const [activeAssets, setActiveAssets] = useState([]);
  const [showDeviceDropdown, setShowDeviceDropdown] = useState(false);
  const [showHwDropdown, setShowHwDropdown] = useState(false);
  const [outboundItems, setOutboundItems] = useState(() => {
    if (repairLink && !editingDn) return [];
    const saved = localStorage.getItem('lend_draft_items');
    return saved ? JSON.parse(saved) : [];
  });
  const [customers, setCustomers] = useState([]);
  const [projects, setProjects] = useState([]);
  const [consumables, setConsumables] = useState([]);

  // 耗材篩選
  const [csmSearchTerm, setCsmSearchTerm] = useState('');
  const [csmFilterBrand, setCsmFilterBrand] = useState('');
  const [csmFilterType, setCsmFilterType] = useState('');
  const [csmFilterModel, setCsmFilterModel] = useState('');
  const [lendNo, setLendNo] = useState('');
  // 編輯模式：載入時的原始明細，存檔時比對出新增、移除與改過的列（事件紀錄用）
  const [originalItems, setOriginalItems] = useState([]);

  // 取得下一個借用單號 (比照出貨單 DN-YYYYMMDD-01 規則)
  const fetchNextLendNo = async (targetDate) => {
    try {
      const dStr = (targetDate || new Date().toISOString().split('T')[0]).replace(/-/g, '');
      const prefix = `DN-${dStr}-`;
      const countRes = await window.electronAPI.namedQuery('countOutboundRequests', [prefix]);
      if (countRes.success && countRes.rows.length > 0) {
        const nextNum = (parseInt(countRes.rows[0].count) || 1).toString().padStart(2, '0');
        return `DN-${dStr}-${nextNum}`;
      }
    } catch (e) {
      console.error('Failed to fetch next lend no:', e);
    }
    const dStr = (targetDate || new Date().toISOString().split('T')[0]).replace(/-/g, '');
    return `DN-${dStr}-01`;
  };

  const handleDateChange = async (newDate) => {
    setHeader(prev => ({ ...prev, date: newDate }));
    const nextNo = await fetchNextLendNo(newDate);
    if (nextNo) setLendNo(nextNo);
  };

  // --- 持久化同步 ---
  // 草稿只服務「新建」：編輯既有單據時寫進草稿，會在下次新建時把別人的單帶出來；
  // 維修代用機也不寫，免得一般新建時帶出維修單的客戶
  useEffect(() => {
    if (isOpen && !isEditing && !isRepairLoaner) {
      localStorage.setItem('lend_draft_header', JSON.stringify(header));
    }
  }, [header, isOpen, isEditing, isRepairLoaner]);

  useEffect(() => {
    if (isOpen && !isEditing && !isRepairLoaner) {
      localStorage.setItem('lend_draft_items', JSON.stringify(outboundItems));
    }
  }, [outboundItems, isOpen, isEditing, isRepairLoaner]);

  // 進入編輯模式時載入該單的內容
  useEffect(() => {
    if (!isOpen || !isEditing) return;
    let cancelled = false;
    (async () => {
      setHeader({
        customer: editingDn.customer || '',
        customerId: '',
        contact_info: editingDn.contact_info || '',
        location: editingDn.location || '',
        date: editingDn.shipping_date ? String(editingDn.shipping_date).split('T')[0] : new Date().toISOString().split('T')[0],
        expected_return_date: editingDn.expected_return_date ? String(editingDn.expected_return_date).split('T')[0] : '',
        project_name: editingDn.project_name || '',
        purpose: '運作測試',
      });
      setLendNo(editingDn.request_no || '');

      const res = await window.electronAPI.namedQuery('fetchDNItems', [editingDn.id]);
      if (cancelled || !res.success) return;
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
        purpose: r.purpose || '運作測試',
        isSerialized: !!r.sn,
        components: [],
        asset_id: r.asset_id,
        mountedConsumables: [],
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, isEditing, editingDn?.id]);

  // --- 初始化資料 ---
  useEffect(() => {
    if (!isOpen) return;

    const initData = async () => {
      if (window.electronAPI && window.electronAPI.namedQuery) {
        window.electronAPI.namedQuery('migrateOutboundItemPurpose').catch(() => {});
      }

      const initialDate = header.date || new Date().toISOString().split('T')[0];
      fetchNextLendNo(initialDate).then(no => {
        if (no) setLendNo(no);
      });

      const custRes = await window.electronAPI.namedQuery('fetchCustomers');
      if (custRes.success) {
        setCustomers(custRes.rows || []);
        // 維修代用機：地點帶入客戶主檔的地址（跟手動選客戶時一樣）
        if (repairLink && !editingDn) {
          const matched = (custRes.rows || []).find((c) => c.name === repairLink.customer);
          if (matched?.address) setHeader((prev) => (prev.location ? prev : { ...prev, location: matched.address }));
        }
      }

      const csmRes = await window.electronAPI.namedQuery('fetchConsumablesList');
      if (csmRes.success) setConsumables(csmRes.rows || []);

      const assetRes = await window.electronAPI.namedQuery('searchActiveAssetSNs');
      if (assetRes.success) setActiveAssets(assetRes.rows || []);

      const projRes = await window.electronAPI.namedQuery('fetchActiveProjects');
      if (projRes.success) setProjects(projRes.rows || []);
    };
    initData();
  }, [isOpen]);

  if (!isOpen) return null;

  // --- 專案選擇邏輯 ---
  const handleProjectSelect = async (e) => {
    const selectedProject = e.target.value;
    setHeader(prev => ({ ...prev, project_name: selectedProject }));

    if (selectedProject) {
      try {
        const res = await window.electronAPI.namedQuery('fetchAssetsByProject', [selectedProject]);
        if (res.success && res.rows.length > 0) {
          const newItems = res.rows.map(item => ({
            ...item,
            tempId: Date.now() + Math.random(),
            qty: 1,
            isSerialized: true,
            location: header.location,
            purpose: header.purpose || '運作測試',
            components: item.components || [],
            asset_id: item.id,
            mountedConsumables: item.mounted_consumables || []
          }));

          setOutboundItems(prev => {
            const existingSns = new Set(prev.map(i => i.sn));
            const filteredNewItems = newItems.filter(i => !existingSns.has(i.sn));

            if (filteredNewItems.length > 0) {
              alert(`已從專案 [${selectedProject}] 自動帶入 ${filteredNewItems.length} 項資產。`);
              return [...prev, ...filteredNewItems];
            } else if (res.rows.length > 0) {
              alert(`專案 [${selectedProject}] 的所有在庫資產已在借用清單中。`);
            }
            return prev;
          });
        } else if (res.success && res.rows.length === 0) {
          alert(`專案 [${selectedProject}] 目前沒有任何在庫 (ACTIVE) 的資產。`);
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

        const isDevice = item.category_name === '設備';
        const categoryMatch = (type === 'device' && isDevice) || (type === 'hw' && !isDevice);

        if (!categoryMatch) {
            alert(type === 'device' ? '此項目屬於「硬體」，請改用下方的硬體搜尋列！' : '此項目屬於「設備」，請改用上方的設備搜尋列！');
            return false;
        }

        if (outboundItems.some(i => i.sn === item.sn)) {
          alert(`序號 [${item.sn}] 已在借用清單中`);
          if (type === 'device') setDeviceSnInput(''); else setHwSnInput('');
          return false;
        }

        const newItem = {
          ...item,
          tempId: Date.now() + Math.random(),
          qty: 1,
          isSerialized: true,
          location: item.location || header.location,
          purpose: header.purpose || '運作測試',
          components: item.components || [],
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

    const suggestions = type === 'device' ? getDeviceSuggestions() : getHwSuggestions();

    const exactSnMatch = activeAssets.find(a =>
      ((type === 'device' && a.category_name === '設備') || (type === 'hw' && a.category_name !== '設備' && a.category_name !== '耗材')) &&
      a.sn.toLowerCase() === inputVal.toLowerCase()
    );

    if (exactSnMatch) {
      await addAssetBySn(exactSnMatch.sn, type);
      return;
    }

    if (suggestions.length === 1) {
      await addAssetBySn(suggestions[0].sn, type);
      return;
    }

    if (suggestions.length > 1) {
      if (type === 'device') setShowDeviceDropdown(true);
      else setShowHwDropdown(true);
      return;
    }

    await addAssetBySn(inputVal, type);
  };

  // --- 耗材快選邏輯 ---
  const addConsumable = (csm) => {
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
        purpose: header.purpose || '運作測試',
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

  const updatePurpose = (tempId, newPurpose) => {
    setOutboundItems(prev => prev.map(i =>
      i.tempId === tempId ? { ...i, purpose: newPurpose } : i
    ));
  };

  const handleClearDraft = () => {
    if (!window.confirm('確定要清空當前借用單的填寫內容嗎？')) return;
    setOutboundItems([]);
    setHeader({
      customer: '',
      customerId: '',
      contact_info: '',
      location: '',
      date: new Date().toISOString().split('T')[0],
      expected_return_date: '',
      project_name: '',
      purpose: '運作測試'
    });
    localStorage.removeItem('lend_draft_items');
    localStorage.removeItem('lend_draft_header');
  };

  const handleSubmit = async () => {
    if (!header.customer) return alert('請選擇借貸對象 (客戶)');
    if (outboundItems.length === 0) return alert('借用清單中無任何品項');

    setIsSubmitting(true);
    try {
      // 編輯模式沿用原單號；新建才產生新的 D/N 單號 (DN-YYYYMMDD-XX)
      let dnNumber = editingDn?.request_no || '';
      if (!isEditing) {
        const dateStr = header.date.replace(/-/g, '');
        const prefix = `DN-${dateStr}-`;
        const countRes = await window.electronAPI.namedQuery('countOutboundRequests', [prefix]);
        const nextNum = (parseInt(countRes.rows[0].count) || 1).toString().padStart(2, '0');
        dnNumber = `DN-${dateStr}-${nextNum}`;
      }

      // 2~3. 借用單標頭與明細放在同一個交易裡，與出貨單的建立方式一致。
      //      先前是分開送出，明細寫入失敗只會跳警告，結果留下一張沒有品項的借用單。
      // 編輯：更新單頭並整批換掉明細；新建：建立單頭後寫入明細。
      // 兩者都在同一個交易中，不會出現「舊明細刪了、新的沒寫進去」。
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
                header.expected_return_date || null,
                header.project_name || null,
                editingDn.id,
              ],
              // 0 筆代表該單已不是「待借出」（例如別人剛按了確認借出）
              expectRows: 1,
              errorMessage: '這張借用單已不是「待借出」狀態，無法修改。請重新整理後再確認。',
            },
            {
              queryName: 'deleteOutboundItemsByRequest',
              params: [editingDn.id],
            },
          ]
        : [{
            id: 'request',
            queryName: 'insertOutboundRequest',
            params: [
              dnNumber,
              header.customer,
              header.location,
              header.date,
              authUser?.id || null,
              header.contact_info,
              'LEND',
              header.expected_return_date || null
            ],
            expectRows: 1,
            errorMessage: '建立借用單標頭失敗',
          }];

      // 明細的單頭 id：編輯用既有的，新建則取用上一步產生的
      const requestIdRef = isEditing ? editingDn.id : { $ref: 'request.rows.0.id' };

      // 維修代用機：連回維修單（同一個交易，連不上就整張不建）
      if (isRepairLoaner) {
        steps.push({
          queryName: 'linkLendToRepair',
          params: [requestIdRef, repairLink.repairId],
          expectRows: 1,
          errorMessage: `無法連回維修單 [${repairLink.repairNo}]`,
        });
      }

      for (const item of outboundItems) {
        const itemPurpose = item.purpose || header.purpose || '運作測試';
        steps.push({
          queryName: 'insertLendOutboundItem',
          params: [
            requestIdRef,
            item.item_id || item.item_master_id,
            item.sn || null,
            item.qty,
            item.location || header.location,
            itemPurpose
          ],
        });

        if (item.components && item.components.length > 0) {
          for (const comp of item.components) {
            steps.push({
              queryName: 'insertLendOutboundItem',
              params: [
                requestIdRef,
                comp.item_master_id,
                comp.sn,
                1,
                item.location || header.location,
                itemPurpose
              ],
            });
          }
        }

        // 掛在設備上的耗材：隨設備借出，確認借出時從 LAB 扣（lab_asset_id 記著是哪一台）
        for (const mc of item.mountedConsumables || []) {
          steps.push({
            queryName: 'insertLendOutboundLabItem',
            params: [requestIdRef, mc.item_master_id, mc.quantity, item.location || header.location, itemPurpose, item.asset_id],
          });
        }
      }

      const txRes = await window.electronAPI.runTransaction(steps);
      if (!txRes.success) {
        throw new Error((txRes.error || `${isEditing ? '修改' : '建立'}借用單失敗。`) + '\n所有變更已全部退回，原本的內容維持不變。');
      }

      const logSummary = `${isEditing ? '修改' : '建立'}借用單 [${dnNumber}] 對象: ${header.customer} 共 ${outboundItems.length} 個品項 (預計歸還日: ${header.expected_return_date || '未指定'})`
        + (isRepairLoaner ? `，維修單 [${repairLink.repairNo}] 代用機` : '');
      const logMeta = { dnNumber, repairNo: isRepairLoaner ? repairLink.repairNo : undefined, customer: header.customer, location: header.location, request_type: 'LEND', expected_return_date: header.expected_return_date, itemsCount: outboundItems.length, items: outboundItems.map(i => ({ model: i.model, brand: i.brand, sn: i.sn, qty: i.qty, purpose: i.purpose || header.purpose || '運作測試' })) };
      if (isEditing) {
        // 修改既有的單是 UPDATE；變更前一律取原單（editingDn 與載入時的明細），不是畫面上改過的內容
        const headerChanges = diffFields(
          {
            customer: editingDn.customer,
            location: editingDn.location,
            shipping_date: ymd(editingDn.shipping_date),
            contact_info: editingDn.contact_info,
            expected_return_date: ymd(editingDn.expected_return_date),
            project_name: editingDn.project_name,
          },
          {
            customer: header.customer,
            location: header.location,
            shipping_date: header.date,
            contact_info: header.contact_info,
            expected_return_date: header.expected_return_date,
            project_name: header.project_name,
          },
          HEADER_FIELDS
        );
        const lineDiff = diffLines(
          originalItems,
          outboundItems.map((i) => ({ ...i, location: i.location || header.location, purpose: i.purpose || header.purpose || '運作測試' })),
          LINE_FIELDS
        );
        const changes = [...headerChanges, ...lineDiff.changes];
        logUpdate(
          'LENT',
          dnNumber,
          header.customer || '借用單',
          logSummary + (changes.length ? `：${describeChanges(changes)}` : '：無欄位變更'),
          { ...logMeta, dnId: editingDn.id, changes, addedItems: lineDiff.addedItems, removedItems: lineDiff.removedItems, changedItems: lineDiff.changedItems }
        );
      } else {
        logCreate('LENT', dnNumber, header.customer || '借用單', logSummary, logMeta);
      }

      // 單頭 id 由交易的第一步產生
      const requestId = isEditing ? editingDn.id : txRes.results?.request?.rows?.[0]?.id;

      const createdDnInfo = {
        id: requestId,
        request_no: dnNumber,
        customer: header.customer,
        location: header.location,
        contact_info: header.contact_info,
        shipping_date: header.date,
        expected_return_date: header.expected_return_date,
        status: 'PENDING',
        request_type: 'LEND',
        repair_no: isRepairLoaner ? repairLink.repairNo : null,
        creator_name: authUser?.full_name || 'Admin'
      };
      const createdItemsSnapshot = outboundItems.map(i => ({
        ...i,
        purpose: i.purpose || header.purpose || '運作測試'
      }));

      alert(`借用單 [${dnNumber}] 已成功${isEditing ? '修改' : '建立'}！\n已為您自動載入「借貨申請單」預覽，您可直接列印或下載 PDF。`);

      // 清除暫存（維修代用機沒有用草稿，不動一般新建的草稿）
      setOutboundItems([]);
      setHeader({
        customer: '',
        customerId: '',
        contact_info: '',
        location: '',
        date: new Date().toISOString().split('T')[0],
        expected_return_date: '',
        project_name: '',
        purpose: '運作測試'
      });
      if (!isRepairLoaner) {
        localStorage.removeItem('lend_draft_items');
        localStorage.removeItem('lend_draft_header');
      }

      if (onSuccess) {
        onSuccess(createdDnInfo, createdItemsSnapshot);
      }
    } catch (err) {
      console.error('Submit lend note error:', err);
      alert(`${isEditing ? '修改' : '建立'}借用單失敗：` + err.message);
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
    <div className="modal-overlay" style={{ zIndex: 9990 }} onClick={onClose}>
      <div
        className="modal-content"
        style={{
          width: '95vw',
          maxWidth: '1400px',
          maxHeight: '92vh',
          display: 'flex',
          flexDirection: 'column',
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-color)',
          color: 'var(--text-main)',
          padding: '0',
          borderRadius: '16px',
          overflow: 'hidden'
        }}
        onClick={e => e.stopPropagation()}
      >
        {/* 標題欄 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '16px 24px', borderBottom: '1px solid var(--border-color)', backgroundColor: 'var(--bg-surface-subtle)' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <h2 style={{ fontSize: '20px', fontWeight: '900', margin: 0, display: 'flex', alignItems: 'center', gap: '10px', color: 'var(--text-main)' }}>
                <FileText size={24} color="#f59e0b" /> {isEditing ? '修改借用單 (Edit Lend Note)' : '借用單建檔 (Lend Note Registration)'}
              </h2>
              {lendNo && (
                <span style={{
                  padding: '4px 10px',
                  borderRadius: '6px',
                  backgroundColor: 'rgba(245, 158, 11, 0.15)',
                  color: '#f59e0b',
                  fontWeight: 800,
                  fontSize: '13px',
                  border: '1px solid rgba(245, 158, 11, 0.3)'
                }}>
                  單號: {lendNo}
                </span>
              )}
            </div>
            <p style={{ color: 'var(--text-muted)', fontSize: '13px', marginTop: '4px', marginBottom: 0 }}>
              建立借用申請單，支援設備序號自動導出與耗材選取，建立後可直接產生並列印借貨申請單。
            </p>
            {isRepairLoaner && (
              <div data-testid="lend-repair-loaner-banner" style={{ marginTop: '8px', display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '4px 10px', borderRadius: '6px', backgroundColor: 'rgba(8, 145, 178, 0.12)', color: '#0891b2', fontSize: '12px', fontWeight: 800 }}>
                🔧 維修單 [{repairLink.repairNo}] 的代用機：客戶設備送修期間暫借，修好送回時收回（保固資訊不轉移）
              </div>
            )}
          </div>
          <button
            onClick={onClose}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', padding: '6px' }}
          >
            <X size={22} />
          </button>
        </div>

        {/* 內容區塊 */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '20px 24px' }}>
          <div className="dn-content-layout">
            {/* 左側：單據標頭與選取區 */}
            <div className="dn-left-panel">
              {/* 標頭資訊卡 */}
              <div className="dn-card">
                <div className="dn-card-header">
                  <User size={18} /> <span>借用單基本資訊</span>
                </div>
                <div className="dn-form-grid">
                  {/* 借用單號 (鎖定唯讀) */}
                  <div className="dn-field">
                    <label>
                      借用單號 (Lend No.) <span style={{ fontSize: '11px', color: '#f59e0b', fontWeight: 600 }}>[系統自動編號 · 鎖定]</span>
                    </label>
                    <div className="input-with-icon">
                      <ClipboardList size={16} />
                      <input
                        type="text"
                        readOnly
                        value={lendNo || '計算中...'}
                        style={{
                          backgroundColor: 'var(--bg-surface-subtle)',
                          color: 'var(--text-muted)',
                          fontWeight: 700,
                          cursor: 'not-allowed'
                        }}
                        title="借用單號依日期由系統自動編排產生，無法手動修改"
                      />
                    </div>
                  </div>

                  <div className="dn-field">
                    <label>借貸對象 (客戶) *</label>
                    <div className="select-wrapper">
                      <select
                        value={header.customerId || customers.find(c => c.name === header.customer)?.id || ''}
                        onChange={e => {
                          const selectedId = e.target.value;
                          const customerData = customers.find(c => c.id.toString() === selectedId);
                          if (customerData) {
                            const contactStr = `${customerData.contact || ''} ${customerData.phone || ''}`.trim();
                            setHeader(prev => ({
                              ...prev,
                              customerId: selectedId,
                              customer: customerData.name,
                              contact_info: contactStr,
                              location: customerData.address || prev.location || ''
                            }));
                          } else {
                            setHeader(prev => ({
                              ...prev,
                              customerId: '',
                              customer: '',
                              contact_info: '',
                              location: ''
                            }));
                          }
                        }}
                      >
                        <option value="">請選擇客戶/經銷商...</option>
                        {customers.map(c => (
                          <option key={c.id} value={c.id}>
                            {c.name} {c.contact ? `(${c.contact})` : ''} {c.address ? ` - ${c.address}` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="dn-field">
                    <label>借出日期</label>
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
                    <label>預計歸還日</label>
                    <div className="input-with-icon">
                      <Calendar size={16} />
                      <input
                        type="date"
                        value={header.expected_return_date || ''}
                        onChange={e => setHeader(prev => ({ ...prev, expected_return_date: e.target.value }))}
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
                    <label>借用專案 (自動帶入資產)</label>
                    <div className="select-wrapper">
                      <select
                        value={header.project_name || ''}
                        onChange={handleProjectSelect}
                      >
                        <option value="">無 (不指定)</option>
                        {projects.map(p => (
                          <option key={p.project_no} value={p.project_name}>
                            {p.project_name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="dn-field">
                    <label>借出地點 / 備註</label>
                    <div className="input-with-icon">
                      <MapPin size={16} />
                      <input
                        type="text"
                        placeholder="借出地點 / 備註"
                        value={header.location}
                        onChange={e => setHeader(prev => ({ ...prev, location: e.target.value }))}
                      />
                    </div>
                  </div>

                  <div className="dn-field">
                    <label>借用用途 (預設用途)</label>
                    <div className="input-with-icon">
                      <Tag size={16} />
                      <input
                        type="text"
                        placeholder="預設用途 (如: 運作測試、客戶借測、POC驗證...)"
                        value={header.purpose ?? '運作測試'}
                        onChange={e => setHeader(prev => ({ ...prev, purpose: e.target.value }))}
                      />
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

              {/* 耗材庫存挑選區 */}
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

                <div className="consumables-scroll-box" style={{ maxHeight: '180px' }}>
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

            {/* 右側：借用清單與提交區 */}
            <div className="dn-right-panel">
              <div className="dn-card dn-items-card">
                <div className="dn-card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <FileText size={18} /> <span>已排定借出品項 ({outboundItems.length})</span>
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

                <div className="dn-items-container" style={{ minHeight: '360px', maxHeight: '480px' }}>
                  {outboundItems.length === 0 ? (
                    <div className="empty-outbound-hint">
                      <AlertCircle size={32} />
                      <p>目前尚未加入任何借用品項</p>
                      <span>請從左側掃描/輸入設備與硬體序號，或點選耗材加入。</span>
                    </div>
                  ) : (
                    outboundItems.map((item, idx) => (
                      <div key={item.tempId || idx} className="outbound-item-row">
                        <div className="item-row-left">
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

                        {/* 掛載耗材：掛多少借出多少，單上不能改；要調整請到設備上卸載 */}
                        {item.mountedConsumables && item.mountedConsumables.length > 0 && (
                          <div className="item-components-box" data-testid={`mounted-consumables-${item.sn}`}>
                            <div className="components-title">
                              掛載耗材 ({item.mountedConsumables.length})：隨設備借出，從 LAB 扣除；數量依設備上的掛載，要調整請到設備上卸載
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
                            className="item-purpose-input"
                            placeholder="用途 (如: 運作測試)"
                            value={item.purpose ?? ''}
                            onChange={e => updatePurpose(item.tempId, e.target.value)}
                            title="借用用途 (將對應借貨申請單之用途欄位)"
                          />

                          <input
                            type="text"
                            className="item-loc-input"
                            placeholder="借出地點"
                            value={item.location || ''}
                            onChange={e => updateLocation(item.tempId, e.target.value)}
                          />

                          <button className="btn-del-item" onClick={() => removeItem(item.tempId)}>
                            <Trash2 size={16} />
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>

                <div className="dn-card-footer" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '16px', borderTop: '1px solid var(--border-color)' }}>
                  <button
                    onClick={handleClearDraft}
                    style={{ padding: '8px 16px', borderRadius: '8px', border: '1px solid var(--border-color)', backgroundColor: 'var(--bg-surface-subtle)', color: 'var(--text-muted)', fontSize: '0.85rem', cursor: 'pointer', fontWeight: 600 }}
                  >
                    清除重填
                  </button>

                  <button
                    className="btn-submit-dn"
                    onClick={handleSubmit}
                    disabled={isSubmitting || outboundItems.length === 0}
                    style={{ padding: '10px 24px', borderRadius: '10px', backgroundColor: '#f59e0b', color: '#fff', border: 'none', fontWeight: 800, fontSize: '0.95rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '8px', boxShadow: '0 4px 12px rgba(245, 158, 11, 0.3)' }}
                  >
                    {isSubmitting ? <Loader2 className="spinner" size={18} /> : <Send size={18} />}
                    {isEditing ? '儲存修改' : '建立借用單'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default LendOrderRegistrationModal;
