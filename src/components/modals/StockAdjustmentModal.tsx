import React, { useState, useEffect } from 'react';
import { 
  X, 
  Sliders, 
  Plus, 
  Minus, 
  Equal, 
  AlertTriangle, 
  CheckCircle2, 
  User, 
  Smartphone,
  MapPin,
  Info
} from 'lucide-react';
import { Product, StockAdjustment, StaffUser } from '../../types';
import { StorageService } from '../../utils/storage';
import { getBranchSellableInfo } from '../../utils/damageManager';
import { isPhoneCategory } from '../../data/categoryTaxonomy';

interface StockAdjustmentModalProps {
  product: Product;
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (adjustment: StockAdjustment) => void;
  staffUsers?: StaffUser[];
  currentStaffUser?: StaffUser;
}

export const StockAdjustmentModal: React.FC<StockAdjustmentModalProps> = ({
  product,
  isOpen,
  onClose,
  onConfirm,
  staffUsers = [],
  currentStaffUser,
}) => {
  const activeLocId = StorageService.getActiveLocationId();
  const activeLocName = StorageService.getActiveLocation()?.name || 'Main Store';
  const branchInfo = getBranchSellableInfo(product, activeLocId);
  const branchCurrentStock = branchInfo.sellableStock;

  const [adjustmentType, setAdjustmentType] = useState<'add' | 'reduce' | 'set_exact'>('reduce');
  const [quantityInput, setQuantityInput] = useState<number>(1);
  const [exactCountInput, setExactCountInput] = useState<number>(branchCurrentStock);
  const [reason, setReason] = useState<StockAdjustment['reason']>('correction');
  const [reasonNotes, setReasonNotes] = useState<string>('');
  const [performedBy, setPerformedBy] = useState<string>(
    currentStaffUser?.name || StorageService.getSettings()?.currentStaffName || 'Authorized Staff'
  );
  const [selectedImeisToRemove, setSelectedImeisToRemove] = useState<string[]>([]);
  const [newImeisToAdd, setNewImeisToAdd] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      const latestBranchInfo = getBranchSellableInfo(product, StorageService.getActiveLocationId());
      const defaultType = latestBranchInfo.sellableStock > 0 ? 'reduce' : 'add';
      setAdjustmentType(defaultType);
      setQuantityInput(1);
      setExactCountInput(latestBranchInfo.sellableStock);
      setReason(defaultType === 'add' ? 'restock' : 'correction');
      setReasonNotes('');
      setPerformedBy(
        currentStaffUser?.name || StorageService.getSettings()?.currentStaffName || 'Authorized Staff'
      );
      setSelectedImeisToRemove([]);
      setNewImeisToAdd('');
      setErrorMsg(null);
    }
  }, [isOpen, product.id, currentStaffUser?.name]);

  if (!isOpen) return null;

  // Calculate projected new branch stock
  let projectedStock = branchCurrentStock;
  let quantityChange = 0;

  if (adjustmentType === 'add') {
    quantityChange = Math.max(1, quantityInput);
    projectedStock = branchCurrentStock + quantityChange;
  } else if (adjustmentType === 'reduce') {
    quantityChange = -Math.max(1, quantityInput);
    projectedStock = Math.max(0, branchCurrentStock + quantityChange);
  } else {
    projectedStock = Math.max(0, exactCountInput);
    quantityChange = projectedStock - branchCurrentStock;
  }

  const hasPairs = Boolean(product.imeiPairs && product.imeiPairs.length > 0);
  const hasList = Boolean(product.imeiList && product.imeiList.length > 0);
  const isSerialized = hasPairs || hasList || isPhoneCategory(product.category);
  const availableImeis = branchInfo.sellableImeis;

  const handleToggleImeiSelection = (imei: string) => {
    setSelectedImeisToRemove(prev => {
      const updated = prev.includes(imei) ? prev.filter(i => i !== imei) : [...prev, imei];
      if (adjustmentType === 'reduce' && updated.length > 0) {
        setQuantityInput(updated.length);
      } else if (adjustmentType === 'set_exact') {
        setExactCountInput(Math.max(0, branchCurrentStock - updated.length));
      }
      return updated;
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (quantityChange === 0) {
      setErrorMsg('No stock quantity change detected.');
      return;
    }

    if (quantityChange < 0 && Math.abs(quantityChange) > branchCurrentStock) {
      setErrorMsg(`Cannot deduct ${Math.abs(quantityChange)} unit(s): only ${branchCurrentStock} sellable unit(s) available at ${activeLocName}.`);
      return;
    }

    if (projectedStock < 0) {
      setErrorMsg('Stock quantity cannot be negative.');
      return;
    }

    let affectedImeis: string[] | undefined = undefined;

    if (isSerialized) {
      if (quantityChange < 0 && availableImeis.length > 0) {
        const neededCount = Math.abs(quantityChange);
        if (selectedImeisToRemove.length !== neededCount) {
          setErrorMsg(
            `Please select the exact ${neededCount} IMEI(s) being deducted (${selectedImeisToRemove.length} selected).`
          );
          return;
        }
        affectedImeis = selectedImeisToRemove;
      } else if (quantityChange > 0) {
        const parsed = newImeisToAdd
          .split(/[\n,;\s]+/)
          .map(s => s.trim())
          .filter(Boolean);

        if (parsed.length > 0) {
          if (new Set(parsed).size !== parsed.length) {
            setErrorMsg('Duplicate IMEI detected within your input list.');
            return;
          }
          if (parsed.length !== quantityChange) {
            setErrorMsg(
              `Entered ${parsed.length} IMEI(s), but adjustment adds ${quantityChange} unit(s). Please match the exact quantity.`
            );
            return;
          }

          // Check global IMEI uniqueness across entire catalog
          const existingAllImeis = new Set<string>();
          StorageService.getProducts().forEach(p => {
            (p.imeiList || []).forEach(im => {
              if (im) existingAllImeis.add(String(im).trim());
            });
            (p.imeiPairs || []).forEach(pr => {
              if (pr.imei1) existingAllImeis.add(String(pr.imei1).trim());
              if (pr.imei2) existingAllImeis.add(String(pr.imei2).trim());
            });
            (p.quarantinedImeis || []).forEach(im => {
              if (im) existingAllImeis.add(String(im).trim());
            });
          });
          const collisions = parsed.filter(im => existingAllImeis.has(im));
          if (collisions.length > 0) {
            setErrorMsg(
              `Duplicate IMEI(s) already registered in inventory: ${collisions.slice(0, 3).join(', ')}`
            );
            return;
          }
          affectedImeis = parsed;
        } else if (hasPairs || hasList) {
          setErrorMsg(
            `Please enter the ${quantityChange} IMEI number(s) for the serialized unit(s) being added.`
          );
          return;
        }
      }
    }

    const newAdjustment: StockAdjustment = {
      id: `adj-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      productId: product.id,
      productName: product.name,
      type: adjustmentType,
      quantityChange,
      previousStock: branchCurrentStock,
      newStock: projectedStock,
      reason,
      reasonNotes: reasonNotes.trim() || undefined,
      timestamp: new Date().toISOString(),
      adjustedBy: performedBy,
      imeiList: affectedImeis,
      locationId: activeLocId,
      locationName: activeLocName,
    };

    onConfirm(newAdjustment);
    onClose();
  };

  const showRemoveImeis = isSerialized && quantityChange < 0 && availableImeis.length > 0;
  const showAddImeis = isSerialized && quantityChange > 0;

  return (
    <div 
      id="stock-adjustment-modal-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 backdrop-blur-md p-4 overflow-y-auto animate-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white rounded-3xl shadow-2xl max-w-lg w-full overflow-hidden border border-slate-300/90 flex flex-col animate-modal-content max-h-[92vh] ring-1 ring-slate-900/10">
        {/* Header with ambient subtle glow */}
        <div className="px-6 py-4.5 bg-gradient-to-r from-rose-50/80 via-indigo-50/40 to-slate-50 border-b border-slate-200 flex items-center justify-between relative overflow-hidden">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-rose-600 text-white flex items-center justify-center shadow-md shadow-rose-300">
              <Sliders className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-slate-900 text-base">Adjust Branch Stock Level</h3>
              <div className="flex items-center gap-1.5 flex-wrap">
                <p className="text-xs text-slate-500 line-clamp-1">{product.brand} - {product.name}</p>
                <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded text-[10px] font-bold bg-indigo-100 text-indigo-800 border border-indigo-200">
                  <MapPin className="w-2.5 h-2.5" /> {activeLocName}
                </span>
                {(product.childCategory || product.variant) && (
                  <span className="px-1.5 py-0.2 rounded text-[10px] font-bold bg-purple-100 text-purple-700 border border-purple-200">
                    Variant: {product.childCategory || product.variant}
                  </span>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-700 hover:bg-white rounded-xl transition-colors cursor-pointer border border-transparent hover:border-slate-200"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Form Body */}
        <form onSubmit={handleSubmit} className="p-6 overflow-y-auto space-y-5 text-slate-800 text-xs sm:text-sm">
          {errorMsg && (
            <div className="p-3 bg-rose-50 border border-rose-300 rounded-xl flex items-center gap-2 text-rose-800 text-xs font-semibold">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Current Stock vs New Stock Preview Card */}
          <div className="p-4.5 bg-gradient-to-br from-slate-50 via-indigo-50/30 to-purple-50/20 rounded-2xl border border-slate-300/90 shadow-xs flex items-center justify-between">
            <div>
              <span className="text-xs text-slate-500 font-semibold">Branch Sellable Stock</span>
              <div className="text-2xl font-black text-slate-900 mt-0.5">
                {branchCurrentStock} <span className="text-xs font-semibold text-slate-500">units</span>
              </div>
              {product.stock !== branchCurrentStock && (
                <span className="text-[10px] text-slate-400 font-medium block">
                  All-Branch Total: {product.stock}
                </span>
              )}
            </div>

            <div className="flex flex-col items-center justify-center px-4">
              <span className={`text-xs font-black px-2.5 py-1 rounded-full border shadow-2xs ${
                quantityChange > 0 
                  ? 'bg-emerald-100 text-emerald-800 border-emerald-300' 
                  : quantityChange < 0 
                  ? 'bg-rose-100 text-rose-800 border-rose-300' 
                  : 'bg-slate-200 text-slate-700 border-slate-300'
              }`}>
                {quantityChange > 0 ? `+${quantityChange}` : quantityChange < 0 ? `${quantityChange}` : '0'} units
              </span>
              <span className="text-[10px] text-slate-500 mt-1 font-mono font-semibold">Transition</span>
            </div>

            <div className="text-right">
              <span className="text-xs text-slate-500 font-semibold">Projected Branch Stock</span>
              <div className={`text-2xl font-black mt-0.5 ${
                (product.minStockAlert > 0 ? projectedStock <= product.minStockAlert : projectedStock <= 0) ? 'text-amber-600' : 'text-indigo-600'
              }`}>
                {projectedStock} <span className="text-xs font-semibold text-slate-500">units</span>
              </div>
            </div>
          </div>

          {/* Adjustment Mode Selector */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1.5">Adjustment Action</label>
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => {
                  setAdjustmentType('reduce');
                  setSelectedImeisToRemove([]);
                  if (reason === 'restock') setReason('correction');
                }}
                className={`py-2.5 px-3 rounded-xl border-2 flex flex-col items-center justify-center gap-1 transition-all cursor-pointer font-bold text-xs ${
                  adjustmentType === 'reduce'
                    ? 'bg-rose-50 border-rose-500 text-rose-800 shadow-sm ring-4 ring-rose-100'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50 hover:border-slate-400'
                }`}
              >
                <div className="flex items-center gap-1">
                  <Minus className="w-3.5 h-3.5" />
                  <span>Deduct Units</span>
                </div>
                <span className="text-[10px] font-medium text-slate-500">Damage / Sample / Shrinkage</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setAdjustmentType('add');
                  setSelectedImeisToRemove([]);
                  if (reason === 'damaged' || reason === 'sample' || reason === 'return_supplier') setReason('restock');
                }}
                className={`py-2.5 px-3 rounded-xl border-2 flex flex-col items-center justify-center gap-1 transition-all cursor-pointer font-bold text-xs ${
                  adjustmentType === 'add'
                    ? 'bg-emerald-50 border-emerald-500 text-emerald-800 shadow-sm ring-4 ring-emerald-100'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50 hover:border-slate-400'
                }`}
              >
                <div className="flex items-center gap-1">
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Units</span>
                </div>
                <span className="text-[10px] font-medium text-slate-500">Restock / Bonus / Found</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setAdjustmentType('set_exact');
                  setExactCountInput(branchCurrentStock);
                  setSelectedImeisToRemove([]);
                  setReason('correction');
                }}
                className={`py-2.5 px-3 rounded-xl border-2 flex flex-col items-center justify-center gap-1 transition-all cursor-pointer font-bold text-xs ${
                  adjustmentType === 'set_exact'
                    ? 'bg-indigo-50 border-indigo-500 text-indigo-800 shadow-sm ring-4 ring-indigo-100'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50 hover:border-slate-400'
                }`}
              >
                <div className="flex items-center gap-1">
                  <Equal className="w-3.5 h-3.5" />
                  <span>Set Exact Count</span>
                </div>
                <span className="text-[10px] font-medium text-slate-500">Audit Recount Reset</span>
              </button>
            </div>
          </div>

          {/* Quantity Input Field */}
          {adjustmentType !== 'set_exact' ? (
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                {adjustmentType === 'add' ? 'Quantity to Add (+)' : 'Quantity to Deduct (-)'}
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min="1"
                  max={adjustmentType === 'reduce' ? Math.max(1, branchCurrentStock) : 9999}
                  value={quantityInput}
                  onChange={(e) => setQuantityInput(Math.max(1, parseInt(e.target.value) || 1))}
                  className="flex-1 px-3 py-2.5 bg-slate-50/90 hover:bg-white focus:bg-white border-2 border-slate-200 focus:border-indigo-600 focus:ring-4 focus:ring-indigo-100 rounded-xl font-bold text-slate-900 focus:outline-hidden text-sm"
                  required
                />
                <div className="flex items-center gap-1">
                  {[1, 2, 5, 10].map(qty => (
                    <button
                      key={qty}
                      type="button"
                      onClick={() => setQuantityInput(qty)}
                      className="px-2.5 py-2 bg-slate-100 hover:bg-slate-200 border border-slate-300/80 text-slate-700 font-bold rounded-lg text-xs cursor-pointer shadow-2xs"
                    >
                      {qty}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                New Exact Branch Stock On Hand ({activeLocName})
              </label>
              <input
                type="number"
                min="0"
                value={exactCountInput}
                onChange={(e) => setExactCountInput(Math.max(0, parseInt(e.target.value) || 0))}
                className="w-full px-3 py-2.5 bg-slate-50/90 hover:bg-white focus:bg-white border-2 border-slate-200 focus:border-indigo-600 focus:ring-4 focus:ring-indigo-100 rounded-xl font-bold text-slate-900 focus:outline-hidden text-sm"
                required
              />
            </div>
          )}

          {/* Reason Selection */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">Adjustment Reason</label>
            <select
              value={reason}
              onChange={(e) => setReason(e.target.value as StockAdjustment['reason'])}
              className="w-full px-3 py-2.5 bg-slate-50/90 hover:bg-white focus:bg-white border-2 border-slate-200 focus:border-indigo-600 focus:ring-4 focus:ring-indigo-100 rounded-xl font-medium text-slate-900 focus:outline-hidden text-xs sm:text-sm cursor-pointer"
            >
              {adjustmentType === 'reduce' ? (
                <>
                  <option value="correction">Inventory Recount / Shrinkage Discrepancy</option>
                  <option value="sample">Showroom / Store Display Demo Sample</option>
                  <option value="damaged">Damaged / Cracked / Defect Write-off</option>
                  <option value="return_supplier">Returned to Supplier (RMA / Defect)</option>
                  <option value="physical_audit">Physical Stocktake Variance</option>
                  <option value="other">Other Operational Deduction</option>
                </>
              ) : adjustmentType === 'add' ? (
                <>
                  <option value="restock">Manual Restock / Supplementary Replenishment</option>
                  <option value="correction">Inventory Recount / Found Stock</option>
                  <option value="physical_audit">Physical Stocktake Surplus</option>
                  <option value="other">Other Inflow Adjustment</option>
                </>
              ) : (
                <>
                  <option value="correction">Inventory Data Correction / Recount</option>
                  <option value="physical_audit">Full Physical Audit Reconciliation</option>
                  <option value="other">Other Exact Stock Set</option>
                </>
              )}
            </select>
            {adjustmentType === 'reduce' && (reason === 'damaged' || reason === 'return_supplier') && (
              <p className="mt-1.5 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-2.5 py-1.5 flex items-center gap-1.5">
                <Info className="w-3.5 h-3.5 shrink-0 text-amber-600" />
                <span>Tip: For damaged/RMA devices needing warranty claims, B-Stock split, or expense tracking, use <strong>Damage &amp; Quarantine</strong>.</span>
              </p>
            )}
          </div>

          {/* Serialized Device / IMEI Handler */}
          {(showRemoveImeis || showAddImeis) && (
            <div className="p-3 bg-amber-50/60 border border-amber-200/80 rounded-2xl space-y-2">
              <div className="flex items-center justify-between gap-1.5 text-amber-900 font-bold text-xs">
                <span className="flex items-center gap-1.5">
                  <Smartphone className="w-4 h-4 text-amber-600" />
                  <span>Serialized IMEI Device Management</span>
                </span>
                {showRemoveImeis && (
                  <span className="text-[10px] font-mono bg-amber-100 px-2 py-0.5 rounded-md">
                    Select {Math.abs(quantityChange)} IMEI(s)
                  </span>
                )}
              </div>

              {showRemoveImeis ? (
                <div>
                  <p className="text-[11px] text-slate-600 mb-2">
                    Select the exact {Math.abs(quantityChange)} active IMEI(s) at <strong>{activeLocName}</strong> to remove:
                  </p>
                  <div className="max-h-32 overflow-y-auto space-y-1 pr-1">
                    {availableImeis.map(imei => (
                      <label 
                        key={imei}
                        className={`flex items-center gap-2 p-1.5 rounded-lg border text-xs cursor-pointer transition-colors ${
                          selectedImeisToRemove.includes(imei)
                            ? 'bg-rose-50 border-rose-300 text-rose-900 font-bold'
                            : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={selectedImeisToRemove.includes(imei)}
                          onChange={() => handleToggleImeiSelection(imei)}
                          className="rounded text-rose-600 focus:ring-rose-500"
                        />
                        <span className="font-mono text-xs">{imei}</span>
                      </label>
                    ))}
                  </div>
                  <p className={`text-[10px] font-medium mt-1 ${
                    selectedImeisToRemove.length === Math.abs(quantityChange) ? 'text-emerald-700' : 'text-rose-700'
                  }`}>
                    {selectedImeisToRemove.length} / {Math.abs(quantityChange)} IMEI(s) tagged for deduction
                  </p>
                </div>
              ) : showAddImeis ? (
                <div>
                  <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                    New IMEI Numbers for +{quantityChange} unit(s) (comma or newline separated):
                  </label>
                  <textarea
                    value={newImeisToAdd}
                    onChange={(e) => setNewImeisToAdd(e.target.value)}
                    rows={2}
                    placeholder="358291048291046, 358291048291047..."
                    className="w-full p-2 bg-white border border-amber-200 rounded-xl font-mono text-xs text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-amber-500"
                  />
                </div>
              ) : null}
            </div>
          )}

          {/* Notes / Reason Details */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Detailed Reason / Reference Notes
            </label>
            <div className="relative">
              <textarea
                value={reasonNotes}
                onChange={(e) => setReasonNotes(e.target.value)}
                rows={2}
                placeholder="e.g. Recount correction after bin check, found extra unit..."
                className="w-full p-2.5 bg-slate-50/90 hover:bg-white focus:bg-white border-2 border-slate-200 focus:border-indigo-600 focus:ring-4 focus:ring-indigo-100 rounded-xl text-xs sm:text-sm text-slate-900 focus:outline-hidden transition-all shadow-inner font-medium"
              />
            </div>
          </div>

          {/* Performed By Staff Selector */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1 flex items-center gap-1">
              <User className="w-3.5 h-3.5 text-slate-400" />
              <span>Authorized Staff Member</span>
            </label>
            {staffUsers.length > 0 ? (
              <select
                value={performedBy}
                onChange={(e) => setPerformedBy(e.target.value)}
                className="w-full px-3 py-2.5 bg-slate-50/90 hover:bg-white focus:bg-white border-2 border-slate-200 focus:border-indigo-600 focus:ring-4 focus:ring-indigo-100 rounded-xl font-semibold text-slate-900 focus:outline-hidden text-xs sm:text-sm cursor-pointer shadow-inner transition-all"
              >
                {staffUsers.map(st => (
                  <option key={st.id} value={st.name}>
                    {st.name} ({st.role})
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={performedBy}
                onChange={(e) => setPerformedBy(e.target.value)}
                className="w-full px-3 py-2.5 bg-slate-50/90 hover:bg-white focus:bg-white border-2 border-slate-200 focus:border-indigo-600 focus:ring-4 focus:ring-indigo-100 rounded-xl font-semibold text-slate-900 text-xs sm:text-sm shadow-inner transition-all"
                required
              />
            )}
          </div>

          {/* Footer Actions */}
          <div className="flex items-center justify-end gap-2.5 pt-4 border-t border-slate-200">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 rounded-xl font-bold text-xs transition-colors cursor-pointer shadow-2xs"
            >
              Cancel
            </button>
            <button
              type="submit"
              className={`px-5 py-2.5 text-white rounded-xl font-black text-xs shadow-md hover:shadow-lg hover:-translate-y-0.5 active:translate-y-0 transition-all cursor-pointer flex items-center gap-1.5 ${
                adjustmentType === 'add'
                  ? 'bg-emerald-600 hover:bg-emerald-700 shadow-emerald-200'
                  : 'bg-rose-600 hover:bg-rose-700 shadow-rose-200'
              }`}
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>Confirm Stock Adjustment</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
