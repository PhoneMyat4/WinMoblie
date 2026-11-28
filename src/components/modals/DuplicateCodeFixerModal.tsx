import React, { useState, useMemo, useEffect } from 'react';
import {
  X,
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  Wand2,
  Barcode,
  Hash,
  Copy,
  Check,
  ShieldCheck,
  ArrowRight,
  Package,
} from 'lucide-react';
import { Product, ShopSettings } from '../../types';
import { StorageService } from '../../utils/storage';
import { generateVariantSku, formatVariantSpecsSummary } from '../../utils/variantUtils';
import { formatCurrency } from '../../utils/formatters';
import { AuditLogger } from '../../utils/auditLogger';

interface DuplicateCodeFixerModalProps {
  products: Product[];
  settings: ShopSettings;
  onClose: () => void;
  onFixed: (updatedProducts: Product[]) => void;
}

interface DraftCodeEdit {
  sku: string;
  barcode: string;
}

interface AppliedChangeRecord {
  productId: string;
  name: string;
  oldSku: string;
  newSku: string;
  oldBarcode: string;
  newBarcode: string;
}

type FilterTab = 'all' | 'sku' | 'barcode';

export const DuplicateCodeFixerModal: React.FC<DuplicateCodeFixerModalProps> = ({
  products,
  settings,
  onClose,
  onFixed,
}) => {
  const [activeTab, setActiveTab] = useState<FilterTab>('all');
  // Per-group keeper selection: key = `sku:${normCode}` or `barcode:${normCode}` -> productId that keeps original code
  const [keepers, setKeepers] = useState<Record<string, string>>({});
  // Proposed / edited codes keyed by productId
  const [draftEdits, setDraftEdits] = useState<Record<string, DraftCodeEdit>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [appliedChanges, setAppliedChanges] = useState<AppliedChangeRecord[] | null>(null);
  const [copiedReport, setCopiedReport] = useState<boolean>(false);

  const scan = useMemo(() => StorageService.scanDuplicateProductCodes(products), [products]);

  // Build collision-free auto-fix suggestions whenever products or keeper selections change
  const buildAutoSuggestions = (
    currentKeepers: Record<string, string>
  ): Record<string, DraftCodeEdit> => {
    const usedSkus = new Set<string>();
    const usedBarcodes = new Set<string>();

    // Reserve all SKUs and Barcodes from non-duplicate products first
    const affectedSet = new Set(scan.affectedProductIds);
    products.forEach(p => {
      if (!p || !p.id || affectedSet.has(p.id)) return;
      const s = String(p.sku || '').trim().toLowerCase();
      if (s && s !== '-') usedSkus.add(s);
      const b = String(p.barcode || '').trim().toLowerCase();
      if (b && b !== '-') usedBarcodes.add(b);
    });

    // Determine which products keep their original SKU and which keep their original Barcode
    const skuKeepProductIds = new Set<string>();
    const barcodeKeepProductIds = new Set<string>();

    scan.skuGroups.forEach(group => {
      const key = `sku:${group.code.toLowerCase()}`;
      const chosenId =
        currentKeepers[key] && group.products.some(p => p.id === currentKeepers[key])
          ? currentKeepers[key]
          : group.products[0]?.id;
      if (chosenId) {
        skuKeepProductIds.add(chosenId);
        usedSkus.add(group.code.toLowerCase());
      }
    });

    scan.barcodeGroups.forEach(group => {
      const key = `barcode:${group.code.toLowerCase()}`;
      const chosenId =
        currentKeepers[key] && group.products.some(p => p.id === currentKeepers[key])
          ? currentKeepers[key]
          : group.products[0]?.id;
      if (chosenId) {
        barcodeKeepProductIds.add(chosenId);
        usedBarcodes.add(group.code.toLowerCase());
      }
    });

    // Also reserve original SKU/Barcode of affected products on the field that is NOT duplicated
    const dupSkuProductIds = new Set(scan.skuGroups.flatMap(g => g.products.map(p => p.id)));
    const dupBarcodeProductIds = new Set(scan.barcodeGroups.flatMap(g => g.products.map(p => p.id)));

    products.forEach(p => {
      if (!p || !affectedSet.has(p.id)) return;
      if (!dupSkuProductIds.has(p.id)) {
        const s = String(p.sku || '').trim().toLowerCase();
        if (s && s !== '-') usedSkus.add(s);
      }
      if (!dupBarcodeProductIds.has(p.id)) {
        const b = String(p.barcode || '').trim().toLowerCase();
        if (b && b !== '-') usedBarcodes.add(b);
      }
    });

    const nextUniqueSku = (p: Product): string => {
      const virtualPool = Array.from(usedSkus).map((s, idx) => ({ id: `used-${idx}`, sku: s } as Product));
      const candidate = StorageService.generateUniqueSku(
        {
          category: p.category,
          subCategory: p.subCategory,
          brand: p.brand,
          model: p.model || p.name,
          name: p.name,
          childCategory: p.childCategory || p.variant,
          variant: p.variant || p.childCategory,
          color: p.color,
          ram: p.ram,
          rom: p.rom,
          storage: p.storage,
        },
        virtualPool
      );
      usedSkus.add(candidate.toLowerCase());
      return candidate;
    };

    const nextUniqueBarcode = (): string => {
      for (let i = 0; i < 100; i++) {
        const candidate = `${Math.floor(100000000000 + Math.random() * 900000000000)}`;
        if (!usedBarcodes.has(candidate.toLowerCase())) {
          usedBarcodes.add(candidate.toLowerCase());
          return candidate;
        }
      }
      const fallback = `${Date.now()}${Math.floor(10 + Math.random() * 90)}`.slice(-12);
      usedBarcodes.add(fallback.toLowerCase());
      return fallback;
    };

    const nextDrafts: Record<string, DraftCodeEdit> = {};
    const productById = new Map(products.map(p => [p.id, p]));

    scan.affectedProductIds.forEach(id => {
      const prod = productById.get(id);
      if (!prod) return;
      const needsNewSku = dupSkuProductIds.has(id) && !skuKeepProductIds.has(id);
      const needsNewBarcode = dupBarcodeProductIds.has(id) && !barcodeKeepProductIds.has(id);

      nextDrafts[id] = {
        sku: needsNewSku ? nextUniqueSku(prod) : String(prod.sku || '').trim(),
        barcode: needsNewBarcode ? nextUniqueBarcode() : String(prod.barcode || '').trim(),
      };
    });

    return nextDrafts;
  };

  useEffect(() => {
    const initialKeepers: Record<string, string> = {};
    scan.skuGroups.forEach(g => {
      const key = `sku:${g.code.toLowerCase()}`;
      initialKeepers[key] = keepers[key] && g.products.some(p => p.id === keepers[key])
        ? keepers[key]
        : g.products[0]?.id;
    });
    scan.barcodeGroups.forEach(g => {
      const key = `barcode:${g.code.toLowerCase()}`;
      initialKeepers[key] = keepers[key] && g.products.some(p => p.id === keepers[key])
        ? keepers[key]
        : g.products[0]?.id;
    });
    setDraftEdits(buildAutoSuggestions(initialKeepers));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scan.affectedProductIds.join(','), scan.skuGroups.length, scan.barcodeGroups.length]);

  const handleSelectKeeper = (groupKey: string, productId: string) => {
    const nextKeepers = { ...keepers, [groupKey]: productId };
    setKeepers(nextKeepers);
    setDraftEdits(buildAutoSuggestions(nextKeepers));
    setErrorMsg(null);
  };

  const handleRegenerateAll = () => {
    setDraftEdits(buildAutoSuggestions(keepers));
    setErrorMsg(null);
  };

  const handleEditDraft = (productId: string, field: 'sku' | 'barcode', value: string) => {
    setErrorMsg(null);
    setDraftEdits(prev => {
      const prod = products.find(p => p.id === productId);
      const current = prev[productId] || {
        sku: String(prod?.sku || '').trim(),
        barcode: String(prod?.barcode || '').trim(),
      };
      return {
        ...prev,
        [productId]: {
          ...current,
          [field]: value,
        },
      };
    });
  };

  const handleRerollSingleField = (productId: string, field: 'sku' | 'barcode') => {
    const prod = products.find(p => p.id === productId);
    if (!prod) return;

    // Build virtual pool reflecting current drafts so reroll avoids colliding with other drafts
    const virtualPool: Product[] = products.map(p => {
      const draft = draftEdits[p.id];
      return draft ? { ...p, sku: draft.sku, barcode: draft.barcode } : p;
    });

    if (field === 'sku') {
      const freshSku = StorageService.generateUniqueSku(
        {
          category: prod.category,
          subCategory: prod.subCategory,
          brand: prod.brand,
          model: prod.model || prod.name,
          name: prod.name,
          childCategory: prod.childCategory || prod.variant,
          variant: prod.variant || prod.childCategory,
          color: prod.color,
          ram: prod.ram,
          rom: prod.rom,
          storage: prod.storage,
        },
        virtualPool
      );
      handleEditDraft(productId, 'sku', freshSku);
    } else {
      const freshBarcode = StorageService.generateUniqueBarcode(virtualPool);
      handleEditDraft(productId, 'barcode', freshBarcode);
    }
  };

  // Live validation across the entire catalog with current draft edits applied
  const liveConflicts = useMemo(() => {
    const skuOwners = new Map<string, string[]>();
    const barcodeOwners = new Map<string, string[]>();

    products.forEach(p => {
      if (!p || !p.id || (p as any).archived) return;
      const draft = draftEdits[p.id];
      const finalSku = String(draft ? draft.sku : p.sku || '').trim().toLowerCase();
      const finalBarcode = String(draft ? draft.barcode : p.barcode || '').trim().toLowerCase();

      if (finalSku && finalSku !== '-') {
        const list = skuOwners.get(finalSku) || [];
        list.push(p.id);
        skuOwners.set(finalSku, list);
      }
      if (finalBarcode && finalBarcode !== '-') {
        const list = barcodeOwners.get(finalBarcode) || [];
        list.push(p.id);
        barcodeOwners.set(finalBarcode, list);
      }
    });

    const conflictingSkuIds = new Set<string>();
    const conflictingBarcodeIds = new Set<string>();
    skuOwners.forEach(ids => {
      if (ids.length > 1) ids.forEach(id => conflictingSkuIds.add(id));
    });
    barcodeOwners.forEach(ids => {
      if (ids.length > 1) ids.forEach(id => conflictingBarcodeIds.add(id));
    });

    return {
      conflictingSkuIds,
      conflictingBarcodeIds,
      hasAnyConflict: conflictingSkuIds.size > 0 || conflictingBarcodeIds.size > 0,
    };
  }, [products, draftEdits]);

  const pendingChangeCount = useMemo(() => {
    let count = 0;
    products.forEach(p => {
      const draft = draftEdits[p.id];
      if (!draft) return;
      if (draft.sku.trim() !== String(p.sku || '').trim() || draft.barcode.trim() !== String(p.barcode || '').trim()) {
        count++;
      }
    });
    return count;
  }, [products, draftEdits]);

  const handleApplyAllFixes = () => {
    setErrorMsg(null);
    if (liveConflicts.hasAnyConflict) {
      setErrorMsg('Some items still have duplicate SKUs or Barcodes highlighted in red. Click "Auto-Generate Fresh Codes" or edit them before applying.');
      return;
    }

    const fixes: Array<{ productId: string; sku: string; barcode: string }> = [];
    const changeLog: AppliedChangeRecord[] = [];

    products.forEach(p => {
      const draft = draftEdits[p.id];
      if (!draft) return;
      const nextSku = draft.sku.trim();
      const nextBarcode = draft.barcode.trim();
      const oldSku = String(p.sku || '').trim();
      const oldBarcode = String(p.barcode || '').trim();
      if (nextSku !== oldSku || nextBarcode !== oldBarcode) {
        fixes.push({ productId: p.id, sku: nextSku, barcode: nextBarcode });
        changeLog.push({
          productId: p.id,
          name: p.name,
          oldSku,
          newSku: nextSku,
          oldBarcode,
          newBarcode: nextBarcode,
        });
      }
    });

    if (fixes.length === 0) {
      return;
    }

    const res = StorageService.applyProductCodeFixes(fixes, true);
    if (!res.success) {
      setErrorMsg(res.error || 'Failed to apply code fixes.');
      return;
    }

    AuditLogger.logInventory(
      'PRODUCT_UPDATED',
      `Fixed duplicate SKUs/Barcodes on ${res.changedCount} inventory item(s)`,
      null,
      { notes: `Repaired ${res.changedCount} items and synced to Firestore` }
    );

    setAppliedChanges(changeLog);
    onFixed(res.updatedProducts);
  };

  const changeReportText = useMemo(() => {
    if (!appliedChanges || appliedChanges.length === 0) return '';
    return appliedChanges
      .map((c, idx) => {
        const lines = [`${idx + 1}. ${c.name}`];
        if (c.oldSku !== c.newSku) lines.push(`   SKU: ${c.oldSku || '-'} -> ${c.newSku}`);
        if (c.oldBarcode !== c.newBarcode) lines.push(`   Barcode: ${c.oldBarcode || '-'} -> ${c.newBarcode}`);
        return lines.join('\n');
      })
      .join('\n------------------------------------\n');
  }, [appliedChanges]);

  const handleCopyReport = () => {
    if (!changeReportText) return;
    navigator.clipboard?.writeText(changeReportText).catch(() => {});
    setCopiedReport(true);
    setTimeout(() => setCopiedReport(false), 2000);
  };

  const showSkuSection = activeTab === 'all' || activeTab === 'sku';
  const showBarcodeSection = activeTab === 'all' || activeTab === 'barcode';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 backdrop-blur-xs p-3 sm:p-4 overflow-y-auto animate-modal-backdrop">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden animate-modal-content">
        {/* Header */}
        <div className="px-6 py-4 bg-gradient-to-r from-slate-900 via-rose-950 to-slate-900 text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
              scan.totalDuplicateProducts > 0
                ? 'bg-rose-500/20 border border-rose-400/40 text-rose-300'
                : 'bg-emerald-500/20 border border-emerald-400/40 text-emerald-300'
            }`}>
              {scan.totalDuplicateProducts > 0 ? <AlertTriangle className="w-5 h-5" /> : <ShieldCheck className="w-5 h-5" />}
            </div>
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-bold truncate">
                Duplicate SKU & Barcode Scanner / Fixer
              </h2>
              <p className="text-xs text-slate-300">
                Keep the original item&apos;s code intact and auto-assign unique SKUs &amp; Barcodes to duplicates (auto-syncs to Cloud)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-white hover:bg-white/10 rounded-xl transition-colors cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Summary Strip & Controls */}
        <div className="px-6 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 flex-wrap text-xs">
            <button
              type="button"
              onClick={() => setActiveTab('all')}
              className={`px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer ${
                activeTab === 'all'
                  ? 'bg-slate-900 text-white shadow-xs'
                  : 'bg-white text-slate-700 border border-slate-300 hover:bg-slate-100'
              }`}
            >
              All Conflicts ({scan.skuGroups.length + scan.barcodeGroups.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('sku')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer ${
                activeTab === 'sku'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'bg-white text-slate-700 border border-slate-300 hover:bg-slate-100'
              }`}
            >
              <Hash className="w-3.5 h-3.5" />
              Duplicate SKUs ({scan.skuGroups.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('barcode')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-bold transition-all cursor-pointer ${
                activeTab === 'barcode'
                  ? 'bg-amber-600 text-white shadow-xs'
                  : 'bg-white text-slate-700 border border-slate-300 hover:bg-slate-100'
              }`}
            >
              <Barcode className="w-3.5 h-3.5" />
              Duplicate Barcodes ({scan.barcodeGroups.length})
            </button>
          </div>

          {scan.totalDuplicateProducts > 0 && (
            <button
              type="button"
              onClick={handleRegenerateAll}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-white hover:bg-indigo-50 text-indigo-700 border border-indigo-200 transition-all cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Auto-Generate Fresh Codes
            </button>
          )}
        </div>

        {/* Main Content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {/* Post-Fix Success Summary */}
          {appliedChanges && appliedChanges.length > 0 && (
            <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-emerald-900 font-bold text-sm">
                  <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
                  <span>
                    Fixed {appliedChanges.length} item{appliedChanges.length === 1 ? '' : 's'} &amp; synced to Cloud!
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleCopyReport}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white hover:bg-emerald-100 text-emerald-800 border border-emerald-300 text-xs font-bold cursor-pointer"
                >
                  {copiedReport ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedReport ? 'Copied Change Report' : 'Copy Change Report (For Label Reprint)'}
                </button>
              </div>
              <textarea
                readOnly
                rows={Math.min(8, appliedChanges.length * 3)}
                value={changeReportText}
                className="w-full rounded-xl border border-emerald-200 bg-white p-3 text-[11px] font-mono text-slate-800 resize-none"
              />
            </div>
          )}

          {errorMsg && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
              <span>{errorMsg}</span>
            </div>
          )}

          {scan.totalDuplicateProducts === 0 ? (
            <div className="py-12 px-6 text-center space-y-3">
              <div className="w-14 h-14 mx-auto rounded-2xl bg-emerald-100 text-emerald-600 flex items-center justify-center">
                <ShieldCheck className="w-8 h-8" />
              </div>
              <h3 className="text-base font-bold text-slate-900">
                All Clear — Zero Duplicate SKUs or Barcodes!
              </h3>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Every item in your inventory ({products.length} products) currently has a unique SKU and unique Barcode.
              </p>
            </div>
          ) : (
            <div className="space-y-6">
              {/* Duplicate SKU Groups */}
              {showSkuSection && scan.skuGroups.length > 0 && (
                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-xs font-bold text-slate-800 uppercase tracking-wider">
                    <Hash className="w-4 h-4 text-indigo-600" />
                    <span>Duplicate SKU Groups ({scan.skuGroups.length})</span>
                  </div>

                  {scan.skuGroups.map(group => {
                    const groupKey = `sku:${group.code.toLowerCase()}`;
                    const keeperId =
                      keepers[groupKey] && group.products.some(p => p.id === keepers[groupKey])
                        ? keepers[groupKey]
                        : group.products[0]?.id;

                    return (
                      <div key={groupKey} className="rounded-xl border border-rose-200 bg-rose-50/30 overflow-hidden">
                        <div className="px-4 py-2.5 bg-rose-50 border-b border-rose-200 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 text-xs">
                            <span className="px-2 py-0.5 rounded bg-rose-600 text-white font-mono font-bold">
                              SKU: {group.code}
                            </span>
                            <span className="font-bold text-rose-900">
                              Shared by {group.products.length} items
                            </span>
                          </div>
                          <span className="text-[11px] text-rose-700 font-medium">
                            Item marked &ldquo;Keep Original&rdquo; retains this SKU; others receive new unique SKUs
                          </span>
                        </div>

                        <div className="divide-y divide-slate-200 bg-white">
                          {group.products.map(prod => {
                            const isKeeper = prod.id === keeperId;
                            const draft = draftEdits[prod.id] || { sku: prod.sku, barcode: prod.barcode };
                            const skuConflict = liveConflicts.conflictingSkuIds.has(prod.id);
                            const barcodeConflict = liveConflicts.conflictingBarcodeIds.has(prod.id);

                            return (
                              <div key={prod.id} className="p-3.5 flex flex-col md:flex-row md:items-center gap-3">
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <Package className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                    <span className="text-xs font-bold text-slate-900 truncate">{prod.name}</span>
                                    {isKeeper ? (
                                      <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                                        Keep Original SKU
                                      </span>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => handleSelectKeeper(groupKey, prod.id)}
                                        className="px-2 py-0.5 rounded bg-slate-100 hover:bg-emerald-50 hover:text-emerald-700 text-slate-600 text-[10px] font-semibold border border-slate-200 cursor-pointer"
                                      >
                                        Keep This One Instead
                                      </button>
                                    )}
                                  </div>
                                  <div className="text-[11px] text-slate-500 mt-0.5 flex flex-wrap items-center gap-2">
                                    <span>{formatVariantSpecsSummary(prod) || prod.brand || 'Standard'}</span>
                                    <span>•</span>
                                    <span>Stock: <strong className="text-slate-700">{prod.stock}</strong></span>
                                    <span>•</span>
                                    <span>Sell: <strong className="text-slate-700">{formatCurrency(prod.sellingPrice, settings.currencySymbol)}</strong></span>
                                  </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 md:w-[430px] shrink-0">
                                  <div>
                                    <div className="flex items-center justify-between mb-0.5">
                                      <label className="text-[10px] font-bold text-slate-600">
                                        {draft.sku !== prod.sku ? (
                                          <span className="text-indigo-700 inline-flex items-center gap-1">
                                            New SKU <ArrowRight className="w-2.5 h-2.5" />
                                          </span>
                                        ) : 'SKU'}
                                      </label>
                                      {!isKeeper && (
                                        <button
                                          type="button"
                                          onClick={() => handleRerollSingleField(prod.id, 'sku')}
                                          className="text-[10px] font-bold text-indigo-600 hover:text-indigo-800 inline-flex items-center gap-0.5 cursor-pointer"
                                        >
                                          <RefreshCw className="w-2.5 h-2.5" /> New
                                        </button>
                                      )}
                                    </div>
                                    <input
                                      type="text"
                                      value={draft.sku}
                                      onChange={e => handleEditDraft(prod.id, 'sku', e.target.value)}
                                      className={`w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono ${
                                        skuConflict
                                          ? 'border-rose-500 bg-rose-50 text-rose-900'
                                          : draft.sku !== prod.sku
                                          ? 'border-indigo-400 bg-indigo-50/40 text-indigo-950 font-semibold'
                                          : 'border-slate-300 bg-white text-slate-800'
                                      }`}
                                    />
                                  </div>

                                  <div>
                                    <div className="flex items-center justify-between mb-0.5">
                                      <label className="text-[10px] font-bold text-slate-600">
                                        {draft.barcode !== prod.barcode ? (
                                          <span className="text-indigo-700 inline-flex items-center gap-1">
                                            New Barcode <ArrowRight className="w-2.5 h-2.5" />
                                          </span>
                                        ) : 'Barcode'}
                                      </label>
                                      <button
                                        type="button"
                                        onClick={() => handleRerollSingleField(prod.id, 'barcode')}
                                        className="text-[10px] font-bold text-indigo-600 hover:text-indigo-800 inline-flex items-center gap-0.5 cursor-pointer"
                                      >
                                        <RefreshCw className="w-2.5 h-2.5" /> New
                                      </button>
                                    </div>
                                    <input
                                      type="text"
                                      value={draft.barcode}
                                      onChange={e => handleEditDraft(prod.id, 'barcode', e.target.value)}
                                      className={`w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono ${
                                        barcodeConflict
                                          ? 'border-rose-500 bg-rose-50 text-rose-900'
                                          : draft.barcode !== prod.barcode
                                          ? 'border-indigo-400 bg-indigo-50/40 text-indigo-950 font-semibold'
                                          : 'border-slate-300 bg-white text-slate-800'
                                      }`}
                                    />
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Duplicate Barcode Groups */}
              {showBarcodeSection && scan.barcodeGroups.length > 0 && (
                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-xs font-bold text-slate-800 uppercase tracking-wider">
                    <Barcode className="w-4 h-4 text-amber-600" />
                    <span>Duplicate Barcode Groups ({scan.barcodeGroups.length})</span>
                  </div>

                  {scan.barcodeGroups.map(group => {
                    const groupKey = `barcode:${group.code.toLowerCase()}`;
                    const keeperId =
                      keepers[groupKey] && group.products.some(p => p.id === keepers[groupKey])
                        ? keepers[groupKey]
                        : group.products[0]?.id;

                    return (
                      <div key={groupKey} className="rounded-xl border border-amber-300 bg-amber-50/30 overflow-hidden">
                        <div className="px-4 py-2.5 bg-amber-50 border-b border-amber-200 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 text-xs">
                            <span className="px-2 py-0.5 rounded bg-amber-600 text-white font-mono font-bold">
                              Barcode: {group.code}
                            </span>
                            <span className="font-bold text-amber-950">
                              Shared by {group.products.length} items
                            </span>
                          </div>
                          <span className="text-[11px] text-amber-800 font-medium">
                            Item marked &ldquo;Keep Original&rdquo; retains this Barcode; others receive new unique Barcodes
                          </span>
                        </div>

                        <div className="divide-y divide-slate-200 bg-white">
                          {group.products.map(prod => {
                            const isKeeper = prod.id === keeperId;
                            const draft = draftEdits[prod.id] || { sku: prod.sku, barcode: prod.barcode };
                            const skuConflict = liveConflicts.conflictingSkuIds.has(prod.id);
                            const barcodeConflict = liveConflicts.conflictingBarcodeIds.has(prod.id);

                            return (
                              <div key={prod.id} className="p-3.5 flex flex-col md:flex-row md:items-center gap-3">
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <Package className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                    <span className="text-xs font-bold text-slate-900 truncate">{prod.name}</span>
                                    {isKeeper ? (
                                      <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                                        Keep Original Barcode
                                      </span>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => handleSelectKeeper(groupKey, prod.id)}
                                        className="px-2 py-0.5 rounded bg-slate-100 hover:bg-emerald-50 hover:text-emerald-700 text-slate-600 text-[10px] font-semibold border border-slate-200 cursor-pointer"
                                      >
                                        Keep This One Instead
                                      </button>
                                    )}
                                  </div>
                                  <div className="text-[11px] text-slate-500 mt-0.5 flex flex-wrap items-center gap-2">
                                    <span>{formatVariantSpecsSummary(prod) || prod.brand || 'Standard'}</span>
                                    <span>•</span>
                                    <span>Stock: <strong className="text-slate-700">{prod.stock}</strong></span>
                                    <span>•</span>
                                    <span>Sell: <strong className="text-slate-700">{formatCurrency(prod.sellingPrice, settings.currencySymbol)}</strong></span>
                                  </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 md:w-[430px] shrink-0">
                                  <div>
                                    <div className="flex items-center justify-between mb-0.5">
                                      <label className="text-[10px] font-bold text-slate-600">
                                        {draft.sku !== prod.sku ? (
                                          <span className="text-indigo-700 inline-flex items-center gap-1">
                                            New SKU <ArrowRight className="w-2.5 h-2.5" />
                                          </span>
                                        ) : 'SKU'}
                                      </label>
                                      <button
                                        type="button"
                                        onClick={() => handleRerollSingleField(prod.id, 'sku')}
                                        className="text-[10px] font-bold text-indigo-600 hover:text-indigo-800 inline-flex items-center gap-0.5 cursor-pointer"
                                      >
                                        <RefreshCw className="w-2.5 h-2.5" /> New
                                      </button>
                                    </div>
                                    <input
                                      type="text"
                                      value={draft.sku}
                                      onChange={e => handleEditDraft(prod.id, 'sku', e.target.value)}
                                      className={`w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono ${
                                        skuConflict
                                          ? 'border-rose-500 bg-rose-50 text-rose-900'
                                          : draft.sku !== prod.sku
                                          ? 'border-indigo-400 bg-indigo-50/40 text-indigo-950 font-semibold'
                                          : 'border-slate-300 bg-white text-slate-800'
                                      }`}
                                    />
                                  </div>

                                  <div>
                                    <div className="flex items-center justify-between mb-0.5">
                                      <label className="text-[10px] font-bold text-slate-600">
                                        {draft.barcode !== prod.barcode ? (
                                          <span className="text-indigo-700 inline-flex items-center gap-1">
                                            New Barcode <ArrowRight className="w-2.5 h-2.5" />
                                          </span>
                                        ) : 'Barcode'}
                                      </label>
                                      {!isKeeper && (
                                        <button
                                          type="button"
                                          onClick={() => handleRerollSingleField(prod.id, 'barcode')}
                                          className="text-[10px] font-bold text-indigo-600 hover:text-indigo-800 inline-flex items-center gap-0.5 cursor-pointer"
                                        >
                                          <RefreshCw className="w-2.5 h-2.5" /> New
                                        </button>
                                      )}
                                    </div>
                                    <input
                                      type="text"
                                      value={draft.barcode}
                                      onChange={e => handleEditDraft(prod.id, 'barcode', e.target.value)}
                                      className={`w-full px-2.5 py-1.5 rounded-lg border text-xs font-mono ${
                                        barcodeConflict
                                          ? 'border-rose-500 bg-rose-50 text-rose-900'
                                          : draft.barcode !== prod.barcode
                                          ? 'border-indigo-400 bg-indigo-50/40 text-indigo-950 font-semibold'
                                          : 'border-slate-300 bg-white text-slate-800'
                                      }`}
                                    />
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="text-xs text-slate-600">
            {scan.totalDuplicateProducts > 0 ? (
              <span>
                Ready to update <strong className="text-slate-900">{pendingChangeCount}</strong> item{pendingChangeCount === 1 ? '' : 's'} with unique SKUs/Barcodes (stock &amp; IMEIs untouched).
              </span>
            ) : (
              <span className="text-emerald-700 font-semibold">
                Catalog verified — no duplicate SKUs or Barcodes remain.
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-bold text-slate-700 hover:bg-slate-200/70 transition-colors cursor-pointer"
            >
              Close
            </button>
            {scan.totalDuplicateProducts > 0 && (
              <button
                type="button"
                onClick={handleApplyAllFixes}
                disabled={pendingChangeCount === 0 || liveConflicts.hasAnyConflict}
                className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-bold transition-all ${
                  pendingChangeCount === 0 || liveConflicts.hasAnyConflict
                    ? 'bg-slate-300 text-slate-500 cursor-not-allowed'
                    : 'bg-indigo-600 hover:bg-indigo-700 text-white shadow-md hover:shadow-lg cursor-pointer'
                }`}
              >
                <Wand2 className="w-4 h-4" />
                <span>Fix All Duplicates ({pendingChangeCount} items) &amp; Sync</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
