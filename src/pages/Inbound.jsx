import React, { useState, useEffect, useCallback } from 'react';
import { Trash2, Save, FileText, ShoppingBag, Layers, AlertCircle, ArrowDownToLine } from 'lucide-react';
import InboundItemSelectModal from '../components/InboundItemSelectModal';
import { logCreate, logUpdate, getCurrentUser } from '../utils/auditLogger';
import { checkAppendItems } from '../utils/inboundAppend';
import { releaseUploads } from '../utils/uploadRelease';
import { parseSnLines, validateSnBatch } from '../utils/snBatch';
import { MediaImg, MediaFrame } from '../components/MediaView';

/**
 * appendTo：加到既有的待確認進貨單（{ id, order_no, partner_id, existingItems }）。
 * 單號、供應商、發票、日期、附件沿用原單，這裡只填要加的品項；送出只寫明細，
 * 交易第一步先鎖住這張單並確認它仍是待確認，剛被確認進貨就整批退回。
 */
const Inbound = ({ isSplitMode = false, isModalMode = false, onClose = null, appendTo = null }) => {
  const [availableItems, setAvailableItems] = useState([]);
  const [pendingPurchases, setPendingPurchases] = useState([]);
  // 父層每次重繪都會給新的 appendTo 物件；依賴只看是不是加到既有單據
  const appending = !!appendTo;
  const [orderNo, setOrderNo] = useState(appendTo?.order_no || '');
  const [inboundDate, setInboundDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [items, setItems] = useState([{ id: 1, selectedOrderNo: '', itemId: '', pendingMaster: null, purchaseRecordId: '', cat_name: '', orderSource: '', unit: '', sn: '', qty: 1 }]);
  const [invoiceNo, setInvoiceNo] = useState('');
  const [attachments, setAttachments] = useState([]);
  const [previewFile, setPreviewFile] = useState(null);
  const [partnerId, setPartnerId] = useState(appendTo?.partner_id ? String(appendTo.partner_id) : '');
  const [partners, setPartners] = useState([]);
  const [showQuickAdd, setShowQuickAdd] = useState(false);
  // 品項主檔實際上是「廠牌＋類型＋型號＋規格」，因此這裡就照這個結構收。
  // 先前只有一個「品項名稱」，它被寫進規格欄位，廠牌與類型存成空字串、
  // 型號根本沒寫入，建出來的品項在清單上會變成「未知／未分類／未設定型號」。
  const [quickAddData, setQuickAddData] = useState({
    type_cat: '設備', brand: '', type: '', model: '', spec: '',
  });
  // 既有品項的廠牌/類型/型號/規格，供輸入建議使用（避免打錯字又生出新的一張卡）
  const [quickAddOptions, setQuickAddOptions] = useState([]);
  const [activeRowId, setActiveRowId] = useState(null);
  const [showItemSelectModal, setShowItemSelectModal] = useState(false);

  const fetchNextOrderNo = useCallback(async (targetDate) => {
    try {
      const today = (targetDate || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
      const countRes = await window.electronAPI.namedQuery('countInboundOrders', [`IN-${today}-`]);
      const nextNum = countRes.success ? Number(countRes.rows[0].count) : 1;
      const paddedNum = nextNum.toString().padStart(2, '0');
      return `IN-${today}-${paddedNum}`;
    } catch (e) {
      console.error("Fetch next Inbound orderNo error:", e);
      const today = (targetDate || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
      return `IN-${today}-01`;
    }
  }, []);

  const handleDateChange = async (newDate) => {
    setInboundDate(newDate);
    const nextNo = await fetchNextOrderNo(newDate);
    if (nextNo) setOrderNo(nextNo);
  };

  const fetchData = useCallback(async () => {
    try {
      const [itemsRes, partnersRes, purchasesRes] = await Promise.all([
        window.electronAPI.namedQuery('fetchInboundItemMaster'),
        window.electronAPI.namedQuery('fetchSuppliers'),
        window.electronAPI.namedQuery('fetchPendingPurchases')
      ]);

      if (itemsRes.success) {
        setAvailableItems(itemsRes.rows.map(i => ({
          ...i,
          name: [i.brand, i.model, i.specification].filter(Boolean).join(' ') || i.specification || '未命名'
        })));
      }
      if (partnersRes.success) setPartners(partnersRes.rows);
      if (purchasesRes.success) setPendingPurchases(purchasesRes.rows);

      // 加到既有單據時沿用原單號
      if (!appending) {
        const nextNo = await fetchNextOrderNo(inboundDate);
        if (nextNo) setOrderNo(nextNo);
      }
    } catch (err) {
      console.error("Inbound Fetch Error:", err);
    }
  }, [fetchNextOrderNo, inboundDate, appending]);

  useEffect(() => {
    Promise.resolve().then(() => fetchData());
  }, [fetchData]);

  const handleAddItem = () => {
    setItems([...items, { id: Date.now(), selectedOrderNo: '', itemId: '', pendingMaster: null, purchaseRecordId: '', cat_name: '', orderSource: '', unit: '', sn: '', qty: 1 }]);
  };



  const handleRemove = (id) => {
    setItems(items.filter(item => item.id !== id));
  };

  // 批次序號清單：一次貼上多個序號，再展開成每筆一列。
  // 原本是先展開成空白列、再一格一格貼，20 筆就要貼 20 次。
  const [snBatch, setSnBatch] = useState({ show: false, rowId: null, text: '' });

  const openSnBatch = (rowId) => {
    const row = items.find(r => r.id === rowId);
    if (!row || row.qty <= 1 || !(row.cat_name === '設備' || row.cat_name === '硬體')) return;
    setSnBatch({ show: true, rowId, text: '' });
  };

  const applySnBatch = () => {
    const row = items.find(r => r.id === snBatch.rowId);
    if (!row) return;
    const usedSns = items.filter(r => r.id !== row.id && r.sn).map(r => r.sn);
    const result = validateSnBatch(snBatch.text, row.qty, usedSns);
    if (!result.ok) return alert(result.message);

    // 展開成每筆一列，序號依序填入
    const newRows = result.sns.map((sn, i) => ({ ...row, id: Date.now() + i, qty: 1, sn }));
    const idx = items.findIndex(r => r.id === snBatch.rowId);
    const nextItems = [...items];
    nextItems.splice(idx, 1, ...newRows);
    setItems(nextItems);
    setSnBatch({ show: false, rowId: null, text: '' });
  };


  /** 挑選到的品項轉成一列明細 */
  const toItemRow = (item, idx = 0) => ({
    id: Date.now() + idx,
    selectedOrderNo: '',
    purchaseRecordId: '',
    orderSource: '',
    itemId: item.id,
    pendingMaster: null,
    cat_name: item.cat_name || '',
    unit: item.unit || '個',
    sn: '',
    qty: item.quantity || 1
  });

  const handleBatchAddItems = (selectedList) => {
    if (!selectedList || selectedList.length === 0) return;

    // 挑選視窗現在只從明細列打開（表格下方那顆重複的按鈕已移除），
    // 所以勾了好幾筆時，第一筆要填回使用者按的那一列 ——
    // 按的是這一列，結果全部跑到最後面另開新列會很奇怪。
    if (activeRowId) {
      const [first, ...rest] = selectedList;
      // 一次算完再更新：分兩次 setItems 會各自以同一份舊資料為基準，後者蓋掉前者
      setItems((prev) => {
        const filled = prev.map((row) => (row.id === activeRowId ? {
          ...row,
          itemId: first.id,
          pendingMaster: null,
          cat_name: first.cat_name || '',
          unit: first.unit || '個',
          qty: first.quantity || row.qty || 1,
        } : row));
        return [...filled, ...rest.map(toItemRow)];
      });
      setShowItemSelectModal(false);
      setActiveRowId(null);
      return;
    }

    // 若當前只有一筆尚未選取品項、未綁採購單、也沒有待建立品項的空白列，優先取代它
    const isSingleEmpty = items.length === 1
      && !items[0].purchaseRecordId && !items[0].itemId && !items[0].pendingMaster;
    const newRows = selectedList.map(toItemRow);
    setItems(isSingleEmpty ? newRows : [...items, ...newRows]);
  };

  const handleSingleAddItem = (selectedItem, qty = 1) => {
    if (!selectedItem) return;
    if (activeRowId) {
      setItems(items.map(row => row.id === activeRowId ? { 
        ...row, 
        itemId: selectedItem.id,
        pendingMaster: null,
        cat_name: selectedItem.cat_name || '',
        unit: selectedItem.unit || '個',
        qty: qty || row.qty || 1
      } : row));
    } else {
      handleBatchAddItems([{ ...selectedItem, quantity: qty }]);
    }
    setShowItemSelectModal(false);
    setActiveRowId(null);
  };


  const openItemSelectModal = (rowId = null) => {
    setActiveRowId(rowId);
    setShowItemSelectModal(true);
  };

  const handleClearItem = (rowId) => {
    setItems(items.map(row => row.id === rowId ? {
      ...row,
      itemId: '',
      pendingMaster: null,
      cat_name: '',
      unit: '個'
    } : row));
  };

  const handlePurchaseSelect = (rowId, poId) => {
    if (!poId) {
      setItems(items.map(row => row.id === rowId ? { ...row, purchaseRecordId: '', itemId: '', pendingMaster: null, cat_name: '', qty: 1 } : row));
      return;
    }
    const po = pendingPurchases.find(p => p.id.toString() === poId.toString());
    if (!po) return;

    const hasAnyOtherPO = items.some(i => i.id !== rowId && !!i.purchaseRecordId);
    const lockedPartner = !!appendTo?.partner_id;
    if ((hasAnyOtherPO || lockedPartner) && partnerId && partnerId.toString() !== po.partner_id.toString()) {
      alert('此品項所屬的供應商與本進貨單目前綁定的供應商不符。\n(建議將不同供應商的進貨分開建立以免帳務混亂)');
      setItems(items.map(row => row.id === rowId ? { ...row, purchaseRecordId: '', itemId: '', pendingMaster: null, cat_name: '', qty: 1 } : row));
      return;
    }

    if (!lockedPartner && (!hasAnyOtherPO || !partnerId)) {
      setPartnerId(po.partner_id.toString());
    }
    
    let existingItem = availableItems.find(i => 
      (i.specification || '') === (po.specification || '') &&
      (i.brand || '') === (po.brand || '') &&
      (i.model || '') === (po.model || '')
    );
    if (!existingItem) {
      existingItem = availableItems.find(i => i.specification === po.specification);
    }
    
    setItems(items.map(row => row.id === rowId ? {
      ...row,
      purchaseRecordId: poId,
      itemId: existingItem ? existingItem.id : '',
      pendingMaster: null,
      cat_name: po.category_name || (existingItem ? existingItem.cat_name : ''),
      unit: po.unit,
      qty: po.quantity - (po.received_quantity || 0)
    } : row));
  };

  const handleRowChange = (rowId, field, value) => {
    setItems(items.map(row => row.id === rowId ? { ...row, [field]: value } : row));
  };

  const handleFileUpload = async (e) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    
    // We can show loading if we add a loading state, but let's just upload
    try {
      const newAttachments = [...attachments];
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const buffer = await file.arrayBuffer();
        const res = await window.electronAPI.saveFile(file.name, buffer);
        if (res.success) {
          newAttachments.push({ originalName: file.name, fileName: res.fileName, type: file.type });
        } else {
          alert('上傳失敗: ' + res.error);
        }
      }
      setAttachments(newAttachments);
    } catch (err) {
      console.error(err);
      alert('上傳發生錯誤');
    } finally {
      e.target.value = ''; // clear input
    }
  };

  const removeAttachment = (index) => {
    const newAtt = [...attachments];
    const [removed] = newAtt.splice(index, 1);
    setAttachments(newAtt);
    // 還沒存進單據的附件，移除就清掉伺服器上的檔案
    if (removed?.fileName) releaseUploads([removed.fileName]);
  };

  // 開啟視窗或切換類別時，載入該類別既有的廠牌/類型/型號供建議
  useEffect(() => {
    if (!showQuickAdd) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await window.electronAPI.namedQuery('fetchExistingCards', [quickAddData.type_cat]);
        if (!cancelled && res.success) setQuickAddOptions(res.rows || []);
      } catch (e) {
        console.error('讀取既有品項失敗:', e);
      }
    })();
    return () => { cancelled = true; };
  }, [showQuickAdd, quickAddData.type_cat]);

  // 單位不需要使用者填：設備論台、其餘論個，與系統其他建檔的預設一致
  const unitForCategory = (cat) => (cat === '設備' ? '台' : '個');

  const handleQuickAddSave = async () => {
    const brand = quickAddData.brand.trim();
    const type = quickAddData.type.trim();
    const model = quickAddData.model.trim();
    // 與系統其他建檔一致：廠牌／類型／型號缺一不建立，
    // 否則清單上會出現「未知／未分類／未設定型號」的卡片。規格為選填。
    if (!brand) return alert('請輸入廠牌 (Brand)');
    if (!type) return alert('請輸入類型 (Type)');
    if (!model) return alert('請輸入型號 (Model)');

    const spec = quickAddData.spec.trim();
    const cat = quickAddData.type_cat;

    // 從「從品項庫挑選」進來時沒有指定是哪一列（activeRowId 為 null）。
    // 先前是靠「建好主檔後品項庫就多出這筆，使用者再自己挑一次」；
    // 現在不先建檔了，就得直接放到單據上：優先填進空白列，沒有空白列就新增一列。
    const placeOnRow = (patch) => {
      setItems((prev) => {
        const target = activeRowId
          ? prev.find((r) => r.id === activeRowId)
          : prev.find((r) => !r.itemId && !r.pendingMaster && !r.purchaseRecordId);
        if (target) return prev.map((row) => (row.id === target.id ? { ...row, ...patch } : row));
        return [...prev, {
          id: Date.now(), selectedOrderNo: '', itemId: '', pendingMaster: null, purchaseRecordId: '',
          cat_name: '', orderSource: '', unit: '', sn: '', qty: 1, ...patch,
        }];
      });
      setShowQuickAdd(false);
      setShowItemSelectModal(false);
      setActiveRowId(null);
      setQuickAddData({ type_cat: '設備', brand: '', type: '', model: '', spec: '' });
    };

    // 已經有同樣的品項就直接選它，不要再開一筆。
    // 耗材的識別鍵是廠牌＋類型＋型號（備註不算），資料庫也有唯一索引；
    // 設備與硬體的規格有識別意義，因此連規格一起比。
    const dupRes = cat === '耗材'
      ? await window.electronAPI.namedQuery('checkDuplicateConsumable', [brand, type, model])
      : await window.electronAPI.namedQuery('findItemMaster', [spec, type, brand, model]);
    const existing = dupRes.success && dupRes.rows && dupRes.rows[0];
    if (existing) {
      alert(`系統裡已經有這個品項了，直接選用既有的那一筆：\n\n${brand} ${type} ${model}`
        + (existing.specification ? `\n備註／規格：${existing.specification}` : ''));
      placeOnRow({ itemId: existing.id, pendingMaster: null, cat_name: cat, unit: unitForCategory(cat) });
      return;
    }

    // 不在這裡寫進資料庫 —— 先前是按下去就建好主檔，使用者若沒送出進貨單，
    // 那筆品項仍會留在列表上（庫存 0、沒有任何單據用過）。
    // 改成暫存在這一列，送出時才在同一個交易裡建立；放棄送出就什麼都沒發生。
    // 採購單那條路本來就是這樣做的（insertInboundItemMaster + $ref）。
    placeOnRow({
      itemId: '',
      pendingMaster: { brand, type, model, spec, unit: unitForCategory(cat), category: cat },
      cat_name: cat,
      unit: unitForCategory(cat),
    });
  };

  const handleSubmit = async () => {
    // 供應商改為非必填：收到貨時常常還沒確認是哪一家，
    // 先把品項與數量入庫，供應商日後於進貨單列表編輯補填。
    if (items.some(i => !i.itemId && !i.pendingMaster && !i.purchaseRecordId)) return alert('請確認所有明細均已選擇入庫品項');
    
    // 檢查入庫數量是否皆為大於 0 的正整數
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      const parsedQty = parseInt(item.qty, 10);
      if (isNaN(parsedQty) || parsedQty <= 0) {
        return alert(`⚠️ 數量異常：第 ${idx + 1} 列入庫數量必須大於 0！`);
      }
    }

    // 檢查進貨數量是否超過採購單剩餘數量 (Aggregate by PO to prevent duplicate row bypassing)
    const qtyByPO = {};
    for (const item of items) {
      if (item.purchaseRecordId) {
        qtyByPO[item.purchaseRecordId] = (qtyByPO[item.purchaseRecordId] || 0) + (parseInt(item.qty, 10) || 1);
      }
    }
    
    for (const [poId, requestedQty] of Object.entries(qtyByPO)) {
      const po = pendingPurchases.find(p => p.id.toString() === poId.toString());
      if (po) {
        const remaining = po.quantity - (po.received_quantity || 0);
        if (requestedQty > remaining) {
          const specLabel = [po.brand, po.model, po.specification].filter(Boolean).join(' ') || '未命名項目';
          return alert(`⚠️ 數量異常\n\n採購項目 [${specLabel}] 本次總計入庫數量 (${requestedQty}) 超過剩餘可入庫的額度 (${remaining})！\n\n請檢查是否有重複選擇相同的採購單或是數量輸入錯誤。`);
        }
      }
    }

    if (appendTo) {
      const problem = checkAppendItems(items, appendTo.existingItems || [], pendingPurchases);
      if (problem) return alert(problem);
      if (!window.confirm(`確定要把這 ${items.length} 筆品項加入進貨單 [${appendTo.order_no}]？\n\n單據仍是待確認，按「確認進貨」才會入庫。`)) return;
    }

    // 兩段式，與出貨單相同：這裡只建立單據（待確認），不加庫存、不建資產、不動採購單。
    // 到進貨單列表的「已建立 (待確認)」按「確認進貨」才真正入庫
    // （見 utils/inboundEdit.js 的 buildInboundConfirmSteps）。
    if (appendTo || window.confirm('確認建立此進貨單？\n\n建立後會放在進貨單列表的「已建立 (待確認)」，\n到貨核對無誤後按「確認進貨」才會入庫。')) {
      // 整張進貨單的所有寫入集中成一個交易送出。
      // 先前是一筆一筆分別送出，中途任何一筆失敗都會留下半套資料。
      const steps = [];
      if (appendTo) {
        steps.push({
          queryName: 'lockDraftInboundOrder',
          params: [appendTo.id],
          expectRows: 1,
          errorMessage: '這張進貨單已經不是待確認狀態（可能剛被確認進貨），請重新整理後再操作',
        });
      } else {
        steps.push({
          id: 'order',
          queryName: 'insertInboundOrder',
          // 記下建立者，列表才查得出這批貨是誰入的
          params: [orderNo, partnerId || null, invoiceNo, 'DRAFT', JSON.stringify(attachments), inboundDate || null, getCurrentUser().id],
        });
      }
      const orderRef = appendTo ? appendTo.id : { $ref: 'order.rows.0.id' };

      items.forEach((item, idx) => {
        // 品項主檔可能需要即時建立，其 id 以 $ref 供後續步驟取用
        let itemIdRef = item.itemId;
        // 快速新增的品項到這一步才真的建立，與採購那條路一樣用 $ref 串起來。
        // 整批同一個交易：進貨單沒建成功，品項也不會留下來。
        if (!itemIdRef && item.pendingMaster) {
          const pm = item.pendingMaster;
          const newMasterStepId = `newmaster_${idx}`;
          steps.push({
            id: newMasterStepId,
            queryName: 'insertItemMaster',
            params: [pm.spec, pm.type, pm.brand, pm.model, pm.unit, pm.category],
          });
          itemIdRef = { $ref: `${newMasterStepId}.rows.0.id` };
        }
        if (!itemIdRef && item.purchaseRecordId) {
          const po = pendingPurchases.find(p => p.id.toString() === item.purchaseRecordId.toString());
          if (!po) return; // 找不到對應採購項目，略過此列（與原行為一致）
          const fullSpec = [po.brand, po.model, po.specification].filter(Boolean).join(' ') || po.specification || '未命名';
          const masterStepId = `master_${idx}`;
          steps.push({
            id: masterStepId,
            queryName: 'insertInboundItemMaster',
            params: [fullSpec, po.item_type || '', po.brand || '', po.unit || '個', po.category_name],
          });
          itemIdRef = { $ref: `${masterStepId}.rows.0.id` };
        }
        if (!itemIdRef) return; // 無品項可寫入，略過此列

        // 訂單來源先記在明細上，確認進貨建資產時才帶過去
        steps.push({
          queryName: 'insertInboundItems',
          params: [orderRef, itemIdRef, item.sn || null, item.qty, item.purchaseRecordId || null, item.orderSource || null],
        });
      });

      const txRes = await window.electronAPI.runTransaction(steps);
      if (txRes.success && appendTo) {
        const added = items.map(i => {
          const m = availableItems.find(a => a.id?.toString() === i.itemId?.toString());
          const po = pendingPurchases.find(x => x.id.toString() === String(i.purchaseRecordId));
          const name = m?.name || (i.pendingMaster && [i.pendingMaster.brand, i.pendingMaster.model].filter(Boolean).join(' '))
            || (po && [po.brand, po.model].filter(Boolean).join(' ')) || '品項';
          return { name, sn: i.sn || null, qty: Number(i.qty), poNo: i.selectedOrderNo || null };
        });
        logUpdate(
          'INBOUND', appendTo.order_no, appendTo.partner_name || '進貨單',
          `待確認進貨單新增 ${added.length} 筆品項 [${appendTo.order_no}]：`
            + added.map(a => `${a.name}${a.sn ? ` ${a.sn}` : ''} ×${a.qty}`).join('、'),
          { orderNo: appendTo.order_no, draft: true, added }
        );
        alert(`已加入 ${added.length} 筆品項到進貨單 [${appendTo.order_no}]。`);
        if (onClose) onClose();
      } else if (txRes.success) {
        const partner = partners.find(p => p.id.toString() === partnerId.toString());
        logCreate(
          'INBOUND',
          orderNo,
          partner?.name || '進貨單',
          `建立進貨單 [${orderNo}] 供應商: ${partner?.name || '未指定'} 共 ${items.length} 個品項${invoiceNo ? ` (發票號: ${invoiceNo})` : ''}`,
          { orderNo, partnerId, partnerName: partner?.name, invoiceNo, itemsCount: items.length, items: items.map(i => ({ itemId: i.itemId, sn: i.sn, qty: i.qty, poNo: i.selectedOrderNo })) }
        );
        alert(`進貨單 [${orderNo}] 已建立。\n\n請到進貨單列表的「已建立 (待確認)」核對後按「確認進貨」，庫存才會加上。`);
        setItems([{ id: Date.now(), selectedOrderNo: '', itemId: '', pendingMaster: null, purchaseRecordId: '', cat_name: '', orderSource: '', unit: '', sn: '', qty: 1 }]);
        setInvoiceNo('');
        setAttachments([]);
        setOrderNo(''); // Reset to generate new order no
        fetchData();
        if (onClose) onClose();
      } else {
        alert(`${appendTo ? '加入品項' : '建立進貨單'}失敗，所有變更已取消：\n` + (txRes.error || '未知錯誤'));
      }
    }
  };

  const uniqueOrderNos = Array.from(new Set(pendingPurchases.map(p => p.order_no)));

  const handleOrderNoChange = (rowId, orderNo) => {
    const hasAnyOtherPO = items.some(i => i.id !== rowId && !!i.selectedOrderNo);
    if (hasAnyOtherPO && orderNo && partnerId) {
       const poFromOrder = pendingPurchases.find(p => p.order_no === orderNo);
       if (poFromOrder && poFromOrder.partner_id.toString() !== partnerId.toString()) {
          alert('您選擇的採購單的供應商與本進貨單不符！\n(系統考量帳務一致性，進貨單不支援混搭不同供應商。)');
          return;
       }
    }

    setItems(items.map(row => row.id === rowId ? {
      ...row,
      selectedOrderNo: orderNo,
      purchaseRecordId: '',
      itemId: '',
      cat_name: '',
      qty: 1
    } : row));
  };


  const hasPOSelected = items.some(i => !!i.selectedOrderNo || !!i.purchaseRecordId);

  return (
    <div className="card-surface" style={isSplitMode ? { marginBottom: 0 } : {}}>
      {!isModalMode && (
        <div style={{ marginBottom: '24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <h1 style={{ fontSize: '24px', fontWeight: '900', margin: 0, display: 'flex', alignItems: 'center', gap: '10px', color: 'var(--text-main)' }}>
              <ArrowDownToLine size={26} color="var(--primary-color)" /> 進貨入庫 (Stock In Registration)
            </h1>
            {orderNo && (
              <span style={{
                padding: '4px 12px',
                borderRadius: '6px',
                backgroundColor: 'rgba(37, 99, 235, 0.12)',
                color: 'var(--primary-color)',
                fontWeight: 800,
                fontSize: '14px',
                border: '1px solid rgba(37, 99, 235, 0.3)'
              }}>
                單號: {orderNo}
              </span>
            )}
          </div>
          <p style={{ color: 'var(--text-muted)', fontSize: '13px', marginTop: '4px' }}>管理並登記從供應商收到的實體物品與物料，入庫並增加庫存量。</p>
        </div>
      )}
      {pendingPurchases.length > 0 && (
        <div style={alertContainerStyle}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
            <div style={alertBadgeStyle}>{pendingPurchases.length}</div>
            <div>
              <div style={{ fontWeight: 800, color: '#f59e0b', fontSize: '1.1rem' }}>有 {pendingPurchases.length} 筆採購案件待入庫</div>
              <div style={{ fontSize: '0.9rem', color: 'var(--text-muted)', marginTop: '2px' }}>請核對採購單並將品項載入庫存。</div>
            </div>
          </div>
          <FileText size={40} color="#f59e0b" style={{ opacity: 0.3 }} />
        </div>
      )}
      {appendTo ? (
        <div data-testid="inbound-append-target" style={{ marginBottom: '20px', padding: '12px 16px', borderRadius: '10px', backgroundColor: 'var(--primary-bg)', color: 'var(--text-main)', fontSize: '0.9rem', fontWeight: 600 }}>
          加入到待確認進貨單 <strong>{appendTo.order_no}</strong>
          {appendTo.partner_name ? `（供應商：${appendTo.partner_name}）` : ''}
          ；單號、供應商、發票與附件沿用原單，下方只填要新增的品項。
        </div>
      ) : (
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '20px', marginBottom: '32px', paddingBottom: '32px', borderBottom: '1px solid var(--border-color)' }}>
        <div>
          <label style={labelStyle}>
            進貨單號 (Stock In No.) <span style={{ fontSize: '11px', color: 'var(--primary-color)', fontWeight: 600 }}>[系統自動編號 · 鎖定]</span>
          </label>
          <input
            disabled
            value={orderNo || '計算中...'}
            style={{
              ...inputStyle,
              backgroundColor: 'var(--bg-surface-subtle)',
              color: 'var(--text-muted)',
              fontWeight: 700,
              cursor: 'not-allowed'
            }}
            title="進貨單號依日期由系統自動編排產生，無法手動修改"
          />
        </div>
        <div>
          <label style={labelStyle}>供應商名稱 {hasPOSelected ? '(自動帶入)' : '(可留空)'}</label>
          {hasPOSelected ? (
            <input disabled value={partners.find(p => p.id.toString() === partnerId?.toString())?.name || '請於下方選擇採購單'} style={{ ...inputStyle, backgroundColor: 'var(--bg-surface-subtle)', color: 'var(--text-muted)' }} />
          ) : (
            <select value={partnerId || ''} onChange={(e) => setPartnerId(e.target.value)} style={{ ...inputStyle, backgroundColor: 'var(--input-bg)', color: 'var(--input-text)' }}>
              <option value="">-- 尚未確認，日後補填 --</option>
              {partners.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          )}
        </div>

        <div><label style={labelStyle}>發票號碼 (Invoice No.)</label><input type="text" value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} style={inputStyle} placeholder="請輸入紙本發票號碼" /></div>
        <div>
          <label style={labelStyle}>進貨/到貨日期</label>
          <input
            type="date"
            value={inboundDate}
            onChange={(e) => handleDateChange(e.target.value)}
            style={inputStyle}
          />
        </div>
      </div>
      )}

      <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: '20px' }}>
        <thead>
          <tr style={{ backgroundColor: 'var(--table-header-bg)', textAlign: 'left' }}>
            {/* 對應採購單號不常用，縮小；其餘欄位固定寬度，剩下的空間都給入庫設備項目 */}
            <th style={{ ...thStyle, width: '120px' }}>對應採購單號</th>
            <th style={{ ...thStyle, minWidth: '300px' }}>入庫設備項目</th>
            <th style={{ ...thStyle, width: '72px' }}>類別</th>
            <th style={{ ...thStyle, width: '160px' }}>序號(SN)</th>
            <th style={{ ...thStyle, width: '130px' }}>訂單來源</th>
            <th style={{ ...thStyle, width: '84px' }}>數量</th>
            <th style={{ ...thStyle, width: '52px', textAlign: 'center' }}>移除</th>
          </tr>
        </thead>
        <tbody>
          {items.map(row => (
            <tr key={row.id} style={{ borderBottom: '1px solid var(--table-border)' }}>
              <td style={tdStyle}>
                <select
                  value={row.selectedOrderNo || ''}
                  onChange={(e) => handleOrderNoChange(row.id, e.target.value)}
                  aria-label="對應採購單號"
                  title={row.selectedOrderNo || '非採購單入庫'}
                  style={{ ...inputStyle, padding: '8px 6px', fontSize: '12px', backgroundColor: row.selectedOrderNo ? 'var(--primary-bg)' : 'var(--input-bg)', color: 'var(--input-text)' }}
                >
                  <option value="">非採購單</option>
                  {uniqueOrderNos.map(orderNo => <option key={orderNo} value={orderNo}>{orderNo}</option>)}
                </select>
              </td>
              <td style={tdStyle}>
                {row.selectedOrderNo ? (
                  <select value={row.purchaseRecordId} onChange={(e) => handlePurchaseSelect(row.id, e.target.value)} style={{ ...inputStyle, backgroundColor: row.purchaseRecordId ? 'rgba(16, 185, 129, 0.15)' : 'var(--input-bg)', color: 'var(--input-text)' }}>
                    <option value="">-- 請選擇採購品項 --</option>
                    {pendingPurchases.filter(p => p.order_no === row.selectedOrderNo).map(p => <option key={p.id} value={p.id}>{[p.brand, p.model, p.specification].filter(Boolean).join(' ')} (未入庫 {p.quantity - (p.received_quantity || 0)})</option>)}
                  </select>
                ) : (() => {
                  // 快速新增的品項還沒寫進資料庫，查不到 id；用列上暫存的資料顯示，
                  // 否則使用者會看到一片空白，以為剛剛新增的東西不見了。
                  const selected = availableItems.find(i => i.id?.toString() === row.itemId?.toString())
                    || (row.pendingMaster && { ...row.pendingMaster, isPending: true });
                  return selected ? (
                    <div style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '6px 12px',
                      borderRadius: '8px',
                      backgroundColor: 'rgba(37, 99, 235, 0.08)',
                      border: '1px solid rgba(37, 99, 235, 0.3)',
                      gap: '8px'
                    }}>
                      {(() => {
                        // 類型、廠牌、型號、規格四項都要看得到，才能確認打得對不對。
                        // 快速新增的暫存品項把規格存在 spec，資料庫的品項叫 specification。
                        const spec = (selected.specification ?? selected.spec ?? '').trim();
                        const fullName = [selected.type, selected.brand, selected.model, spec].filter(Boolean).join(' / ');
                        return (
                          <div style={{ flex: 1, minWidth: 0 }} title={fullName} data-testid={`inbound-item-${row.id}`}>
                            {/* 第一行：類型＋廠牌＋型號 */}
                            <div style={{ fontWeight: 800, fontSize: '13px', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                              {selected.type && (
                                <span style={{ flexShrink: 0, fontSize: '10px', fontWeight: 800, padding: '1px 6px', borderRadius: '4px', backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-color)', color: 'var(--text-muted)' }}>
                                  {selected.type}
                                </span>
                              )}
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {[selected.brand, selected.model].filter(Boolean).join(' ') || '（未填廠牌／型號）'}
                              </span>
                            </div>
                            {/* 第二行：規格，沒填也要明講，不要留白讓人以為漏看 */}
                            <div style={{ fontSize: '11px', marginTop: '2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: spec ? 'var(--text-muted)' : 'var(--text-subtle)', fontStyle: spec ? 'normal' : 'italic' }}>
                              {spec || '未填規格'}
                            </div>
                            {/* 第三行：狀態標籤，另起一行，不會擠掉上面的資料 */}
                            {(selected.isPending || selected.current_stock !== undefined) && (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '3px', flexWrap: 'wrap' }}>
                                {/* 標明這筆還沒建進資料庫，避免與既有品項混淆 */}
                                {selected.isPending && (
                                  <span style={{ fontSize: '10px', fontWeight: 800, padding: '1px 6px', borderRadius: '10px', backgroundColor: 'rgba(217, 119, 6, 0.15)', color: '#d97706' }}>
                                    送出後才建立
                                  </span>
                                )}
                                {selected.current_stock !== undefined && (
                                  <span style={{ fontSize: '10px', color: 'var(--text-muted)', fontWeight: 600 }}>
                                    (目前庫存: {selected.current_stock} {selected.unit || '個'})
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                        <button
                          type="button"
                          onClick={() => openItemSelectModal(row.id)}
                          style={{
                            padding: '4px 8px',
                            borderRadius: '6px',
                            border: '1px solid var(--border-color)',
                            backgroundColor: 'var(--bg-surface)',
                            color: 'var(--primary-color)',
                            fontSize: '11px',
                            fontWeight: 700,
                            cursor: 'pointer'
                          }}
                          title="重新選擇品項"
                          data-testid={`change-item-btn-${row.id}`}
                        >
                          更換
                        </button>
                        <button
                          type="button"
                          onClick={() => handleClearItem(row.id)}
                          style={{
                            padding: '4px 6px',
                            borderRadius: '6px',
                            border: 'none',
                            backgroundColor: 'transparent',
                            color: '#ef4444',
                            fontSize: '14px',
                            fontWeight: 700,
                            cursor: 'pointer'
                          }}
                          title="清除品項"
                          data-testid={`clear-item-btn-${row.id}`}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => openItemSelectModal(row.id)}
                      style={{
                        width: '100%',
                        padding: '10px 14px',
                        borderRadius: '8px',
                        border: '1.5px dashed var(--primary-color)',
                        backgroundColor: 'rgba(37, 99, 235, 0.04)',
                        color: 'var(--primary-color)',
                        fontSize: '13px',
                        fontWeight: 700,
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '8px',
                        transition: 'all 0.15s ease'
                      }}
                      data-testid={`open-item-select-btn-${row.id}`}
                    >
                      🔍 點擊選取庫存品項...
                    </button>
                  );
                })()}
              </td>
              <td style={tdStyle}>
                {row.cat_name ? <span style={{ whiteSpace: 'nowrap', display: 'inline-block', padding: '4px 10px', backgroundColor: 'var(--bg-surface-subtle)', borderRadius: '6px', fontSize: '0.8rem', color: 'var(--text-main)', border: '1px solid var(--border-color)', fontWeight: 600 }}>{row.cat_name}</span> : <span style={{ color: 'var(--text-subtle)', fontSize: '0.8rem' }}>--</span>}
              </td>
              <td style={tdStyle}>{(row.cat_name === '設備' || row.cat_name === '硬體') ? <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}><input placeholder="SN / 序號" value={row.sn} onChange={(e) => handleRowChange(row.id, 'sn', e.target.value)} style={{ ...inputStyle, border: '1px solid var(--input-border)' }} />{row.qty > 1 && <button onClick={() => openSnBatch(row.id)} title="批次序號清單（每行一個序號）" style={expandButtonStyle}><Layers size={16} /></button>}</div> : <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>耗材無需序號</span>}</td>
              <td style={tdStyle}>{row.cat_name === '硬體'
                ? <input
                    placeholder="例如：PO-2026-001"
                    value={row.orderSource || ''}
                    onChange={(e) => handleRowChange(row.id, 'orderSource', e.target.value)}
                    style={{ ...inputStyle, width: '150px' }}
                    title="硬體的訂單來源，與硬體建檔頁的同一個欄位"
                  />
                : <span style={{ color: 'var(--text-subtle)', fontSize: '0.85rem' }}>—</span>}</td>
              <td style={tdStyle}><input type="number" value={row.qty} onChange={(e) => handleRowChange(row.id,'qty', parseInt(e.target.value)||0)} style={{ ...inputStyle, width: '80px' }} /></td>
              <td style={{ ...tdStyle, textAlign: 'center' }}><button onClick={() => handleRemove(row.id)} style={deleteButtonStyle}><Trash2 size={20} /></button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{ padding: '14px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', backgroundColor: 'var(--bg-surface-subtle)', borderTop: '1px solid var(--border-color)', flexWrap: 'wrap', gap: '12px', marginTop: '12px', borderRadius: '10px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <button  
            type="button" 
            onClick={handleAddItem} 
            style={{ 
              display: 'flex', alignItems: 'center', gap: '6px', padding: '9px 16px', 
              backgroundColor: 'var(--bg-surface)', color: 'var(--text-main)', border: '1px solid var(--border-color)', borderRadius: '8px', cursor: 'pointer', fontWeight: 700, fontSize: '13px' 
            }}
            data-testid="add-empty-inbound-row-btn"
          >
            ➕ 增加空白品項明細
          </button>
        </div>
      </div>
      {!appendTo && (
      <div style={{ marginBottom: '32px' }}>
        <label style={labelStyle}>相關附件 (報價單、進貨單影本等)</label>
        <div style={{ padding: '16px', border: '2px dashed var(--border-color)', borderRadius: '12px', backgroundColor: 'var(--bg-surface-subtle)', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
            {attachments.map((att, index) => (
              <div key={index} style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 12px', backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-color)', borderRadius: '8px', boxShadow: 'var(--card-shadow)' }}>
                {att.type?.startsWith('image/') ? (
                   <MediaImg fileName={att.fileName} alt={att.originalName} style={{ width: '40px', height: '40px', objectFit: 'cover', borderRadius: '4px', cursor: 'pointer' }} onClick={() => setPreviewFile(att)} />
                ) : (
                   <div style={{ width: '40px', height: '40px', backgroundColor: 'var(--bg-surface-subtle)', display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: '4px', cursor: 'pointer' }} onClick={() => setPreviewFile(att)}>
                      <FileText size={20} color="var(--text-muted)" />
                   </div>
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-main)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '150px' }} title={att.originalName}>{att.originalName}</div>
                </div>
                <button onClick={() => removeAttachment(index)} style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', padding: '4px', display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: '4px' }}>
                  <Trash2 size={16} />
                </button>
              </div>
            ))}
          </div>
          <div>
            <label style={{ display: 'inline-block', padding: '8px 16px', backgroundColor: 'var(--bg-surface)', color: 'var(--text-main)', border: '1px solid var(--border-color)', borderRadius: '8px', fontSize: '0.9rem', fontWeight: 600, cursor: 'pointer' }}>
              + 新增附件
              <input type="file" multiple style={{ display: 'none' }} onChange={handleFileUpload} />
            </label>
          </div>
        </div>
      </div>

      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '16px', borderTop: '1px solid var(--border-color)', paddingTop: '32px' }}>
        <button onClick={handleSubmit} style={submitButtonStyle}><ShoppingBag size={20} /> {appendTo ? '加入進貨單' : '建立進貨單'}</button>
      </div>
      {/* 批次序號清單 */}
      {snBatch.show && (() => {
        const row = items.find(r => r.id === snBatch.rowId);
        if (!row) return null;
        const sns = parseSnLines(snBatch.text);
        const usedSns = items.filter(r => r.id !== row.id && r.sn).map(r => r.sn);
        const check = validateSnBatch(snBatch.text, row.qty, usedSns);
        return (
          <div style={modalOverlayStyle}>
            <div className="card-surface" style={{ width: '520px', maxWidth: '95vw', padding: '28px', backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-color)', borderRadius: '16px' }}>
              <h2 style={{ margin: 0, fontSize: '1.2rem', fontWeight: 800, color: 'var(--text-main)' }}>批次序號清單</h2>
              <p style={{ margin: '6px 0 16px', fontSize: '13px', color: 'var(--text-muted)', lineHeight: 1.7 }}>
                每行貼上一個序號。套用後會展開成 <b style={{ color: 'var(--text-main)' }}>{row.qty}</b> 筆獨立明細，序號依序填入。
              </p>

              <textarea
                autoFocus
                value={snBatch.text}
                onChange={(e) => setSnBatch(prev => ({ ...prev, text: e.target.value }))}
                placeholder={'一行一個序號，例如：\nSN0001\nSN0002\nSN0003'}
                style={{ ...inputStyle, width: '100%', minHeight: '200px', fontFamily: 'monospace', resize: 'vertical', boxSizing: 'border-box' }}
              />

              <div style={{
                marginTop: '10px', padding: '10px 12px', borderRadius: '8px', fontSize: '13px', lineHeight: 1.6,
                backgroundColor: check.ok ? 'rgba(22, 163, 74, 0.10)' : 'rgba(239, 68, 68, 0.08)',
                border: check.ok ? '1px solid rgba(22, 163, 74, 0.35)' : '1px solid rgba(239, 68, 68, 0.30)',
                color: 'var(--text-main)',
              }}>
                目前 <b>{sns.length}</b> 行 / 需要 <b>{row.qty}</b> 筆
                {check.ok ? ' ✓ 可以套用' : (snBatch.text.trim() ? ` ${check.message}` : '')}
              </div>

              <div style={{ display: 'flex', gap: '12px', marginTop: '20px' }}>
                <button
                  type="button"
                  onClick={() => setSnBatch({ show: false, rowId: null, text: '' })}
                  style={{ flex: 1, padding: '12px', borderRadius: '8px', border: '1px solid var(--border-color)', backgroundColor: 'var(--bg-surface-subtle)', color: 'var(--text-main)', fontWeight: 700, cursor: 'pointer' }}
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={applySnBatch}
                  disabled={!check.ok}
                  style={{
                    flex: 1, padding: '12px', borderRadius: '8px', border: 'none', fontWeight: 700,
                    backgroundColor: check.ok ? 'var(--primary-color)' : 'var(--bg-surface-subtle)',
                    color: check.ok ? '#fff' : 'var(--text-subtle)',
                    cursor: check.ok ? 'pointer' : 'not-allowed',
                  }}
                >
                  套用並展開
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {showQuickAdd && (
        <div style={modalOverlayStyle}>
          <div className="card-surface" style={{ width: '420px', padding: '32px', backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-color)', color: 'var(--text-main)', borderRadius: '16px' }}>
            <h2 style={{ marginBottom: '6px', fontSize: '1.2rem', fontWeight: 800 }}>快速建檔品項範本</h2>
            <p style={{ margin: '0 0 20px 0', fontSize: '12px', color: 'var(--text-muted)', lineHeight: 1.7 }}>
              品項主檔是以「廠牌＋類型＋型號＋規格」識別的，四者相同才算同一個品項。
              輸入時會提示該類別既有的值，沿用既有的就不會多生出一張卡片。
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div>
                <label style={labelStyle}>類別</label>
                <div style={{ display: 'flex', gap: '16px', marginTop: '8px' }}>
                  {['設備', '硬體', '耗材'].map((cat) => (
                    <label key={cat} style={radioLabelStyle}>
                      <input
                        type="radio"
                        checked={quickAddData.type_cat === cat}
                        onChange={() => setQuickAddData({ ...quickAddData, type_cat: cat })}
                      /> {cat}
                    </label>
                  ))}
                </div>
              </div>

              <div>
                <label style={labelStyle}>廠牌 (Brand) *</label>
                <input
                  type="text"
                  list="quickadd-brands"
                  value={quickAddData.brand}
                  onChange={(e) => setQuickAddData({ ...quickAddData, brand: e.target.value })}
                  placeholder="例如：SUPERMICRO"
                  style={inputStyle}
                />
                <datalist id="quickadd-brands">
                  {[...new Set(quickAddOptions.map((o) => o.brand).filter(Boolean))].map((b) => (
                    <option key={b} value={b} />
                  ))}
                </datalist>
              </div>

              <div>
                <label style={labelStyle}>類型 (Type) *</label>
                <input
                  type="text"
                  list="quickadd-types"
                  value={quickAddData.type}
                  onChange={(e) => setQuickAddData({ ...quickAddData, type: e.target.value })}
                  placeholder="例如：SERVER"
                  style={inputStyle}
                />
                <datalist id="quickadd-types">
                  {[...new Set(quickAddOptions.map((o) => o.type).filter(Boolean))].map((t) => (
                    <option key={t} value={t} />
                  ))}
                </datalist>
              </div>

              <div>
                <label style={labelStyle}>型號 (Model) *</label>
                <input
                  type="text"
                  list="quickadd-models"
                  value={quickAddData.model}
                  onChange={(e) => setQuickAddData({ ...quickAddData, model: e.target.value })}
                  placeholder="例如：SYS-1029P"
                  style={inputStyle}
                />
                <datalist id="quickadd-models">
                  {/* 已選廠牌時只提示該廠牌的型號，清單才不會又臭又長 */}
                  {[...new Set(quickAddOptions
                    .filter((o) => !quickAddData.brand.trim()
                      || (o.brand || '').trim().toUpperCase() === quickAddData.brand.trim().toUpperCase())
                    .map((o) => o.model).filter(Boolean))].map((m) => (
                      <option key={m} value={m} />
                    ))}
                </datalist>
              </div>

              <div>
                <label style={labelStyle}>規格 (Spec)<span style={{ fontWeight: 400, color: 'var(--text-muted)' }}>（選填）</span></label>
                <input
                  type="text"
                  list="quickadd-specs"
                  value={quickAddData.spec}
                  onChange={(e) => setQuickAddData({ ...quickAddData, spec: e.target.value })}
                  placeholder="例如：26C / 256G DDR5"
                  style={inputStyle}
                />
                <datalist id="quickadd-specs">
                  {[...new Set(quickAddOptions.map((o) => o.specification).filter(Boolean))].map((sp) => (
                    <option key={sp} value={sp} />
                  ))}
                </datalist>
              </div>

            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '12px', marginTop: '32px' }}>
              <button onClick={() => setShowQuickAdd(false)} style={modalCancelButtonStyle}>取消</button>
              <button onClick={handleQuickAddSave} style={modalSaveButtonStyle}>儲存並帶入單據</button>
            </div>
          </div>
        </div>
      )}
      {previewFile && (
        <div style={modalOverlayStyle} onClick={() => setPreviewFile(null)}>
          <div style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-color)', color: 'var(--text-main)', padding: '16px', borderRadius: '12px', maxWidth: '90vw', maxHeight: '90vh', display: 'flex', flexDirection: 'column' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <h3 style={{ margin: 0, color: 'var(--text-main)' }}>預覽附件：{previewFile.originalName}</h3>
              <button onClick={() => setPreviewFile(null)} style={{ background: 'none', border: 'none', fontSize: '24px', cursor: 'pointer', color: 'var(--text-muted)' }}>&times;</button>
            </div>
            <div style={{ flex: 1, overflow: 'auto', display: 'flex', justifyContent: 'center' }}>
              {previewFile.type?.startsWith('image/') ? (
                <MediaImg fileName={previewFile.fileName} alt={previewFile.originalName} style={{ maxWidth: '100%', maxHeight: '70vh', objectFit: 'contain' }} />
              ) : previewFile.type === 'application/pdf' ? (
                <MediaFrame fileName={previewFile.fileName} style={{ width: '80vw', height: '70vh', border: 'none' }} title={previewFile.originalName} />
              ) : (
                <div style={{ padding: '40px', color: 'var(--text-muted)' }}>此檔案類型不支援預覽，請下載後檢視。</div>
              )}
            </div>
          </div>
        </div>
      )}
      {/* 專屬品項庫選取 Modal */}
      <InboundItemSelectModal
        isOpen={showItemSelectModal}
        onClose={() => {
          setShowItemSelectModal(false);
          setActiveRowId(null);
        }}
        items={availableItems}
        onSelect={(item) => handleSingleAddItem(item, item.quantity || 1)}
        onBatchAdd={handleBatchAddItems}
        onSingleAdd={handleSingleAddItem}
        onItemDeleted={(deletedId) => {
          setAvailableItems((prev) => prev.filter((i) => i.id !== deletedId));
        }}
        onOpenQuickAdd={() => {
          setShowQuickAdd(true);
        }}
      />
    </div>
  );
};

const labelStyle = { display: 'block', fontSize: '0.85rem', fontWeight: 700, color: 'var(--text-muted)', marginBottom: '8px' };
const inputStyle = { width: '100%', padding: '12px', borderRadius: '8px', border: '1px solid var(--input-border)', backgroundColor: 'var(--input-bg)', color: 'var(--input-text)', fontSize: '0.95rem', outline: 'none', boxSizing: 'border-box' };
const thStyle = { padding: '15px 12px', borderBottom: '2px solid var(--border-color)', fontWeight: 800, color: 'var(--table-header-text)', backgroundColor: 'var(--table-header-bg)', fontSize: '0.85rem' };
const tdStyle = { padding: '12px', borderBottom: '1px solid var(--table-border)', color: 'var(--text-main)' };
const alertContainerStyle = { backgroundColor: 'rgba(245, 158, 11, 0.1)', borderLeft: '6px solid #f59e0b', padding: '16px 24px', marginBottom: '32px', borderRadius: '12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' };
const alertBadgeStyle = { backgroundColor: '#f59e0b', color: '#fff', borderRadius: '50%', width: '36px', height: '36px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 900, fontSize: '1.1rem' };
const expandButtonStyle = { padding: '8px', backgroundColor: 'var(--primary-bg)', border: '1px solid rgba(59, 130, 246, 0.3)', borderRadius: '8px', cursor: 'pointer', color: 'var(--primary-color)', display: 'flex' };
const deleteButtonStyle = { padding: '8px', color: '#ef4444', background: 'none', border: 'none', cursor: 'pointer', opacity: 0.8 };
const submitButtonStyle = { padding: '14px 40px', backgroundColor: 'var(--primary-color)', color: 'white', border: 'none', borderRadius: '12px', cursor: 'pointer', fontWeight: 800, display: 'flex', alignItems: 'center', gap: '10px', boxShadow: '0 4px 15px rgba(26,115,232,0.3)' };
const modalOverlayStyle = { position: 'fixed', inset: 0, backgroundColor: 'var(--bg-modal-overlay)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1050, backdropFilter: 'blur(5px)' };
const modalCancelButtonStyle = { padding: '10px 20px', background: 'var(--bg-surface-subtle)', color: 'var(--text-main)', border: '1px solid var(--border-color)', borderRadius: '8px', cursor: 'pointer', fontWeight: 600 };
const modalSaveButtonStyle = { padding: '10px 20px', background: 'var(--primary-color)', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: 700 };
const radioLabelStyle = { display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '0.9rem', color: 'var(--text-main)' };

export default Inbound;
