import React, { useState, useMemo, useEffect } from 'react';
import {
  RotateCcw,
  X,
  MessageSquare,
  DollarSign,
  Package,
  Check,
  AlertCircle,
  Smartphone,
  Banknote,
  Wallet,
  ArrowRightLeft,
  CheckCircle2,
  AlertTriangle,
  ShieldAlert,
} from 'lucide-react';
import { Sale, SaleItem, ShopSettings } from '../../types';
import { formatCurrency, getPaymentMethodInfo } from '../../utils/formatters';
import { StorageService } from '../../utils/storage';
import { calculateRunningCapital } from '../../utils/capitalUtils';

const DEFECTIVE_REASONS = new Set(['Defective/Faulty', 'Damaged in Box']);

interface RefundModalProps {
  sale: Sale | null;
  settings: ShopSettings;
  isOpen: boolean;
  onClose: () => void;
  onProcessRefund: (params: {
    saleId: string;
    itemsToRefund: {
      lineIndex?: number;
      productId: string;
      name: string;
      quantity: number;
      unitPrice: number;
      finalPrice: number;
      refundAmount: number;
      imei?: string;
      imei2?: string;
    }[];
    reason: string;
    refundFundingSource: 'cash_drawer' | 'digital_cash_pool';
    refundMethod: string;
    digitalChannel?: string;
    restockItems: boolean;
    quarantineDefectiveItems?: boolean;
    totalRefundAmount: number;
    staffName: string;
    notes?: string;
  }) => Promise<{ success: boolean; error?: string } | void> | { success: boolean; error?: string } | void;
}

export const RefundModal: React.FC<RefundModalProps> = ({
  sale,
  settings,
  isOpen,
  onClose,
  onProcessRefund,
}) => {
  const [returnQuantities, setReturnQuantities] = useState<Record<string, number>>({});
  const [reason, setReason] = useState<string>('Defective/Faulty');
  const [customReasonNote, setCustomReasonNote] = useState<string>('');
  const [refundFundingSource, setRefundFundingSource] = useState<'cash_drawer' | 'digital_cash_pool'>('cash_drawer');
  const [digitalChannel, setDigitalChannel] = useState<string>('kpay');
  const [restockItems, setRestockItems] = useState<boolean>(false);
  const [quarantineDefectiveItems, setQuarantineDefectiveItems] = useState<boolean>(true);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [refreshTrigger, setRefreshTrigger] = useState<number>(0);
  const [transferNotice, setTransferNotice] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  // Reset all state cleanly whenever modal opens or switches to a different sale
  useEffect(() => {
    if (isOpen && sale) {
      const initial: Record<string, number> = {};
      (sale.items || []).forEach((item, index) => {
        initial[`${item.productId}_${item.imei || ''}_${index}`] = 0;
      });
      setReturnQuantities(initial);
      setReason('Defective/Faulty');
      setCustomReasonNote('');
      // Defective default: do NOT restock broken unit back into sellable POS stock; route to Damage Quarantine
      setRestockItems(false);
      setQuarantineDefectiveItems(true);

      const origMethod = (sale.paymentMethod || 'cash').toLowerCase();
      const isCash = origMethod === 'cash' || origMethod === 'credit' || origMethod === 'split';
      setRefundFundingSource(isCash ? 'cash_drawer' : 'digital_cash_pool');
      setDigitalChannel(!isCash ? origMethod : 'kpay');
      setTransferNotice(null);
      setFormError(null);
      setIsSubmitting(false);
    }
  }, [isOpen, sale?.id]);

  // Compute live capital & liquid balances
  const liveCapital = useMemo(() => {
    if (!isOpen) return null;
    const prods = StorageService.getProducts();
    const drawer = StorageService.getCashDrawer();
    const credits = StorageService.getCreditSales();
    const exps = StorageService.getExpenses();
    const sls = StorageService.getSales();
    const pur = StorageService.getPurchases();
    return calculateRunningCapital(prods, drawer, credits, exps, sls, undefined, pur);
  }, [isOpen, refreshTrigger]);

  const liveDrawerCash = liveCapital?.cashInDrawer || 0;
  const liveDigitalPool = liveCapital?.digitalBankBalances || 0;

  // Map each sale item with returnable calculation (accounting for item & invoice-wide order discounts)
  const itemsWithReturnable = useMemo(() => {
    if (!sale) return [];
    const getRawLineNet = (item: SaleItem) => {
      if (!item || item.isFoc) return 0;
      const q = Math.max(1, item.quantity || 1);
      const gross = Math.round((item.unitPrice || 0) * q);
      const disc = Math.max(0, Math.round(item.discount || 0));
      const netAfterDisc = Math.max(0, gross - disc);
      return item.finalPrice !== undefined
        ? Math.min(Math.max(0, Math.round(item.finalPrice)), netAfterDisc)
        : netAfterDisc;
    };

    const sumOfLineNets = sale.items.reduce((sum, item) => sum + getRawLineNet(item), 0);
    const invoiceCap = Math.max(0, Math.round(sale.grandTotal || 0));

    return sale.items.map((item, index) => {
      const key = `${item.productId}_${item.imei || ''}_${index}`;
      const returnable = Math.max(0, item.quantity - (item.refundedQuantity || 0));
      const currentQty = returnQuantities[key] || 0;

      const rawNet = getRawLineNet(item);
      const effectiveLineNet =
        sumOfLineNets > 0 && invoiceCap < sumOfLineNets
          ? Math.round((rawNet * invoiceCap) / sumOfLineNets)
          : rawNet;
      const unitFinalPrice = item.quantity > 0 ? effectiveLineNet / item.quantity : item.unitPrice;
      const refundAmount = Math.round(currentQty * unitFinalPrice);

      return {
        key,
        item,
        index,
        sold: item.quantity,
        returnable,
        currentQty,
        unitFinalPrice,
        refundAmount,
      };
    });
  }, [sale, returnQuantities]);

  const totalRefundAmount = useMemo(() => {
    return itemsWithReturnable.reduce((sum, i) => sum + i.refundAmount, 0);
  }, [itemsWithReturnable]);

  const totalReturnQty = useMemo(() => {
    return itemsWithReturnable.reduce((sum, i) => sum + i.currentQty, 0);
  }, [itemsWithReturnable]);

  // Credit Sale Refund Split Preview (matches R7 in executeAtomicRefundTransaction)
  const creditSplit = useMemo(() => {
    if (!sale) return { isCreditSale: false, cashBack: totalRefundAmount, debtCancel: 0, totalPaidAvailable: 0 };
    const isCreditSale = Boolean(
      sale.paymentMethod === 'credit' ||
      sale.isCreditSale ||
      sale.creditSaleId ||
      sale.paymentDetails?.creditSaleId
    );
    if (!isCreditSale) {
      return { isCreditSale: false, cashBack: totalRefundAmount, debtCancel: 0, totalPaidAvailable: totalRefundAmount };
    }
    const creditSales = StorageService.getCreditSales();
    const linkedCredit = creditSales.find(
      cs =>
        (sale.creditSaleId && cs.id === sale.creditSaleId) ||
        (sale.paymentDetails?.creditSaleId && cs.id === sale.paymentDetails.creditSaleId) ||
        cs.saleId === sale.id
    );
    const priorCashRefunded = (sale.refundHistory || []).reduce(
      (acc, r) => acc + (r.cashPayoutAmount !== undefined ? r.cashPayoutAmount : 0),
      0
    );
    const totalPaidAvailable = Math.max(
      0,
      Math.round(Number(linkedCredit?.totalPaid ?? sale.amountPaid ?? sale.paymentDetails?.downPayment ?? 0)) -
        priorCashRefunded
    );
    const cashBack = Math.min(totalRefundAmount, totalPaidAvailable);
    const debtCancel = Math.max(0, totalRefundAmount - cashBack);
    return { isCreditSale: true, cashBack, debtCancel, totalPaidAvailable };
  }, [sale, totalRefundAmount]);

  if (!isOpen || !sale) return null;

  // Liquidity guards use actual cashBack (never unpaid AR debt cancellation)
  const effectiveCashOut = creditSplit.cashBack;
  const isDigital = refundFundingSource === 'digital_cash_pool';
  const hasDigitalDeficit = isDigital && effectiveCashOut > 0 && effectiveCashOut > liveDigitalPool;
  const digitalDeficit = hasDigitalDeficit ? effectiveCashOut - liveDigitalPool : 0;
  const hasDrawerDeficit = !isDigital && effectiveCashOut > 0 && effectiveCashOut > liveDrawerCash;
  const drawerDeficit = hasDrawerDeficit ? effectiveCashOut - liveDrawerCash : 0;
  const hasFundingDeficit = hasDigitalDeficit || hasDrawerDeficit;

  const handleReasonChange = (nextReason: string) => {
    setReason(nextReason);
    setFormError(null);
    if (DEFECTIVE_REASONS.has(nextReason)) {
      // Prevent human mistake: defective/damaged items default to Quarantine, NOT sellable stock
      setRestockItems(false);
      setQuarantineDefectiveItems(true);
    } else {
      setRestockItems(true);
      setQuarantineDefectiveItems(false);
    }
  };

  const handleQuickTransferFromDrawer = (amountNeeded: number) => {
    setFormError(null);
    if (amountNeeded > liveDrawerCash) {
      setFormError(
        `Counter Cash Drawer only has ${formatCurrency(liveDrawerCash, settings.currencySymbol)}, which is not enough to transfer ${formatCurrency(amountNeeded, settings.currencySymbol)}.`
      );
      return;
    }
    try {
      StorageService.recordCapitalCashTransfer({
        from: 'cash_drawer',
        to: 'digital_cash_pool',
        amount: amountNeeded,
        digitalChannel,
        reasonNotes: `Automated transfer for customer refund #${sale.invoiceNumber}`,
        performedBy: settings.currentStaffName || 'Store Cashier',
      });
      setTransferNotice(
        `Transferred ${formatCurrency(amountNeeded, settings.currencySymbol)} from Cash Drawer to Digital Cash Pool successfully!`
      );
      setRefreshTrigger(prev => prev + 1);
      setTimeout(() => setTransferNotice(null), 4500);
    } catch (err: any) {
      setFormError(err?.message || 'Transfer failed.');
    }
  };

  const handleQuantityChange = (key: string, value: number, max: number) => {
    const clamped = Math.max(0, Math.min(max, isNaN(value) ? 0 : value));
    setFormError(null);
    setReturnQuantities(prev => ({
      ...prev,
      [key]: clamped,
    }));
  };

  const handleSetAllMax = () => {
    const updated: Record<string, number> = {};
    itemsWithReturnable.forEach(i => {
      updated[i.key] = i.returnable;
    });
    setFormError(null);
    setReturnQuantities(updated);
  };

  const handleSetAllZero = () => {
    const updated: Record<string, number> = {};
    itemsWithReturnable.forEach(i => {
      updated[i.key] = 0;
    });
    setFormError(null);
    setReturnQuantities(updated);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (totalReturnQty <= 0) {
      setFormError('Please enter a return quantity greater than 0 for at least one item.');
      return;
    }

    if (reason === 'Other' && !customReasonNote.trim()) {
      setFormError('Please specify the custom refund reason.');
      return;
    }

    if (hasDrawerDeficit) {
      setFormError(
        `Insufficient Counter Cash Drawer balance (${formatCurrency(liveDrawerCash, settings.currencySymbol)} available vs. ${formatCurrency(effectiveCashOut, settings.currencySymbol)} payout). Switch to Digital Cash Pool or add drawer float first.`
      );
      return;
    }

    if (hasDigitalDeficit) {
      setFormError(
        `Insufficient Digital Cash Pool balance (${formatCurrency(liveDigitalPool, settings.currencySymbol)} available vs. ${formatCurrency(effectiveCashOut, settings.currencySymbol)} payout). Transfer from Drawer or switch to Counter Cash.`
      );
      return;
    }

    const itemsToRefund = itemsWithReturnable
      .filter(i => i.currentQty > 0)
      .map(i => ({
        lineIndex: i.index,
        productId: i.item.productId,
        name: i.item.name,
        quantity: i.currentQty,
        unitPrice: i.item.unitPrice,
        finalPrice: Math.round(i.unitFinalPrice * i.item.quantity),
        refundAmount: i.refundAmount,
        imei: i.item.imei,
        imei2: i.item.imei2,
      }));

    setIsSubmitting(true);

    try {
      const channelLabel =
        refundFundingSource === 'cash_drawer'
          ? 'Cash (from Counter Drawer)'
          : getPaymentMethodInfo(digitalChannel as any).label;

      const res = await onProcessRefund({
        saleId: sale.id,
        itemsToRefund,
        reason: reason === 'Other' && customReasonNote.trim() ? customReasonNote.trim() : reason,
        refundFundingSource,
        refundMethod: channelLabel,
        digitalChannel: refundFundingSource === 'digital_cash_pool' ? digitalChannel : undefined,
        restockItems,
        quarantineDefectiveItems: !restockItems && quarantineDefectiveItems,
        totalRefundAmount,
        staffName: settings.currentStaffName || 'Admin',
        notes: customReasonNote.trim() || undefined,
      });

      if (res && res.success === false) {
        setFormError(res.error || 'Refund failed due to a validation conflict.');
        return;
      }

      onClose();
    } catch (err: any) {
      setFormError(err?.message || 'Unexpected error while processing refund.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      id="refund-modal-overlay"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-3 sm:p-4 overflow-y-auto animate-modal-backdrop"
    >
      <div
        id="refund-modal-card"
        className="bg-white rounded-2xl sm:rounded-3xl shadow-2xl w-full max-w-lg overflow-hidden border border-slate-300 flex flex-col my-auto text-slate-900 animate-modal-content max-h-[94vh]"
      >
        {/* Header */}
        <div className="bg-[#0B1528] text-white px-5 py-4 flex items-center justify-between select-none shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <RotateCcw className="w-5 h-5 text-slate-100 shrink-0" />
            <h2 className="text-base sm:text-lg font-black tracking-tight truncate">
              Return / Refund — {sale.invoiceNumber}
            </h2>
          </div>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="Close"
            className="text-slate-300 hover:text-white p-1 rounded-lg hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-50"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body Form */}
        <form onSubmit={handleSubmit} className="p-4 sm:p-6 space-y-4 sm:space-y-5 overflow-y-auto">
          {/* Inline Validation / Cloud Error Banner */}
          {formError && (
            <div className="p-3 bg-rose-50 border border-rose-300 rounded-xl text-rose-900 text-xs font-semibold flex items-start gap-2 animate-in fade-in">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span className="flex-1">{formError}</span>
              <button
                type="button"
                onClick={() => setFormError(null)}
                className="text-rose-500 hover:text-rose-800 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Quick Item Selection Bar */}
          <div className="flex items-center justify-between text-xs text-slate-500 pb-1">
            <span className="font-semibold">Select return quantities for individual items:</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleSetAllMax}
                className="text-[11px] font-bold text-indigo-600 hover:text-indigo-800 hover:underline cursor-pointer"
              >
                Select All Max
              </button>
              <span>•</span>
              <button
                type="button"
                onClick={handleSetAllZero}
                className="text-[11px] font-bold text-slate-500 hover:text-slate-700 hover:underline cursor-pointer"
              >
                Clear
              </button>
            </div>
          </div>

          {/* Items Table */}
          <div className="rounded-xl overflow-hidden border border-[#0B1528]/20 shadow-2xs">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-[#0B1528] text-white text-xs font-black select-none">
                  <th className="py-2.5 px-3.5 sm:px-4 font-bold">Item</th>
                  <th className="py-2.5 px-2 text-center font-bold w-14">Sold</th>
                  <th className="py-2.5 px-2 text-center font-bold w-20">Returnable</th>
                  <th className="py-2.5 px-3 sm:px-4 text-right font-bold w-28">Return Qty</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-xs sm:text-sm bg-white">
                {itemsWithReturnable.map(({ key, item, sold, returnable, currentQty, refundAmount }) => {
                  const isFullyReturned = returnable === 0;

                  return (
                    <tr
                      key={key}
                      className={`transition-colors ${
                        currentQty > 0
                          ? 'bg-blue-50/60'
                          : isFullyReturned
                            ? 'bg-slate-50 opacity-60'
                            : 'hover:bg-slate-50/80'
                      }`}
                    >
                      <td className="py-3 px-3.5 sm:px-4 align-middle">
                        <div className="font-bold text-slate-900 leading-tight">{item.name}</div>
                        {item.imei && (
                          <div className="text-[10px] text-slate-500 font-mono flex items-center gap-1 mt-0.5">
                            <Smartphone className="w-3 h-3 text-slate-400" />
                            <span>IMEI: {item.imei}</span>
                          </div>
                        )}
                        {currentQty > 0 && (
                          <div className="text-[11px] font-semibold text-blue-700 mt-0.5">
                            Refund: {formatCurrency(refundAmount, settings.currencySymbol)}
                          </div>
                        )}
                      </td>

                      <td className="py-3 px-2 text-center align-middle font-medium text-slate-700">
                        {sold}
                      </td>

                      <td className="py-3 px-2 text-center align-middle font-medium text-slate-700">
                        <span
                          className={`px-2 py-0.5 rounded-md font-bold ${
                            returnable > 0 ? 'bg-slate-100 text-slate-800' : 'bg-rose-50 text-rose-600'
                          }`}
                        >
                          {returnable}
                        </span>
                      </td>

                      <td className="py-3 px-3 sm:px-4 text-right align-middle">
                        {isFullyReturned ? (
                          <span className="text-[11px] font-bold text-slate-400 italic">
                            Fully Refunded
                          </span>
                        ) : (
                          <div className="flex items-center justify-end gap-1.5">
                            <input
                              type="number"
                              min="0"
                              max={returnable}
                              value={currentQty === 0 ? '' : currentQty}
                              placeholder="0"
                              onChange={e =>
                                handleQuantityChange(key, parseInt(e.target.value, 10), returnable)
                              }
                              className="w-16 sm:w-20 px-2.5 py-1.5 text-center font-bold text-slate-900 bg-white border border-slate-300 rounded-lg shadow-2xs focus:outline-none focus:ring-2 focus:ring-[#0B1528] focus:border-[#0B1528] text-xs sm:text-sm"
                            />
                            {returnable > 1 && (
                              <button
                                type="button"
                                onClick={() => handleQuantityChange(key, returnable, returnable)}
                                className="text-[10px] font-black px-1.5 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-600 cursor-pointer"
                                title="Set to max returnable"
                              >
                                Max
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Credit Sale Refund Split Preview */}
          {creditSplit.isCreditSale && totalRefundAmount > 0 && (
            <div className="p-3 bg-indigo-50 border border-indigo-200 rounded-xl text-xs space-y-1.5">
              <div className="font-black text-indigo-950 flex items-center justify-between">
                <span>Credit Sale Refund Breakdown (AR Reconciliation)</span>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800">
                  Paid So Far: {formatCurrency(creditSplit.totalPaidAvailable, settings.currencySymbol)}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 pt-1 text-[11px]">
                <div className="bg-white p-2 rounded-lg border border-indigo-100">
                  <span className="text-slate-500 block">AR Debt Cancelled:</span>
                  <strong className="font-mono text-indigo-800 font-black">
                    {formatCurrency(creditSplit.debtCancel, settings.currencySymbol)}
                  </strong>
                </div>
                <div className="bg-white p-2 rounded-lg border border-indigo-100">
                  <span className="text-slate-500 block">Cash / Digital Payout:</span>
                  <strong className="font-mono text-emerald-700 font-black">
                    {formatCurrency(creditSplit.cashBack, settings.currencySymbol)}
                  </strong>
                </div>
              </div>
              {creditSplit.cashBack === 0 && (
                <p className="text-[10px] text-indigo-800">
                  ✓ Customer has 0 refundable cash paid; entire refund reduces their unpaid credit balance (no cash leaves the register).
                </p>
              )}
            </div>
          )}

          {/* Form Row: Reason & Refund Payout Funding Source */}
          <div className="space-y-3 pt-1">
            {/* Reason Dropdown */}
            <div>
              <label className="flex items-center gap-1.5 text-xs font-bold text-slate-700 mb-1.5">
                <MessageSquare className="w-3.5 h-3.5 text-slate-600" />
                <span>Return Reason *</span>
              </label>
              <div className="relative">
                <select
                  value={reason}
                  onChange={e => handleReasonChange(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs font-semibold text-slate-800 shadow-2xs focus:outline-none focus:ring-2 focus:ring-[#0B1528] focus:border-[#0B1528] cursor-pointer appearance-none pr-8"
                >
                  <option value="Defective/Faulty">Defective/Faulty</option>
                  <option value="Customer Changed Mind">Customer Changed Mind</option>
                  <option value="Wrong Item Sold">Wrong Item Sold</option>
                  <option value="Warranty Claim / Exchange">Warranty Claim / Exchange</option>
                  <option value="Overcharged / Price Correction">Overcharged / Price Correction</option>
                  <option value="Damaged in Box">Damaged in Box</option>
                  <option value="Other">Other</option>
                </select>
                <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-2.5 text-slate-500">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth="2"
                      d="M19 9l-7 7-7-7"
                    ></path>
                  </svg>
                </div>
              </div>

              {reason === 'Other' && (
                <input
                  type="text"
                  placeholder="Specify custom reason..."
                  value={customReasonNote}
                  onChange={e => setCustomReasonNote(e.target.value)}
                  className="mt-2 w-full px-3 py-1.5 bg-slate-50 border border-slate-300 rounded-lg text-xs font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0B1528]"
                  autoFocus
                />
              )}
            </div>

            {/* Refund Payout Funding Source (Only applicable if cashBack > 0 or non-credit) */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
                  <DollarSign className="w-3.5 h-3.5 text-slate-700" />
                  <span>Refund Payout Source (ငွေအမ်းပေးမည့် အရင်းအမြစ်) *</span>
                </label>
                <span className="text-[10px] text-slate-500 font-medium">
                  Orig Paid: <strong className="uppercase">{sale.paymentMethod || 'cash'}</strong>
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {/* Option 1: Daily Counter Drawer Cash */}
                <button
                  type="button"
                  onClick={() => {
                    setRefundFundingSource('cash_drawer');
                    setFormError(null);
                  }}
                  className={`p-3 rounded-2xl border text-left transition-all cursor-pointer flex flex-col justify-between ${
                    refundFundingSource === 'cash_drawer'
                      ? 'border-amber-500 bg-amber-50/70 ring-2 ring-amber-400/30'
                      : 'border-slate-200 bg-white hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <div
                      className={`p-1.5 rounded-xl shrink-0 ${
                        refundFundingSource === 'cash_drawer'
                          ? 'bg-amber-500 text-white'
                          : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      <Banknote className="w-4 h-4" />
                    </div>
                    <div>
                      <p className="font-extrabold text-xs text-slate-900">Daily Counter Cash</p>
                      <p className="text-[10px] text-slate-500">Daily shift cash drawer</p>
                    </div>
                  </div>
                  <div className="mt-2 pt-2 border-t border-slate-200/60 flex items-center justify-between text-[11px]">
                    <span className="text-slate-500">Drawer Avail:</span>
                    <strong className="font-mono text-slate-900 font-bold">
                      {formatCurrency(liveDrawerCash, settings.currencySymbol)}
                    </strong>
                  </div>
                </button>

                {/* Option 2: Digital Cash Pool */}
                <button
                  type="button"
                  onClick={() => {
                    setRefundFundingSource('digital_cash_pool');
                    setFormError(null);
                  }}
                  className={`p-3 rounded-2xl border text-left transition-all cursor-pointer flex flex-col justify-between ${
                    refundFundingSource === 'digital_cash_pool'
                      ? 'border-indigo-600 bg-indigo-50/70 ring-2 ring-indigo-500/30'
                      : 'border-slate-200 bg-white hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <div
                      className={`p-1.5 rounded-xl shrink-0 ${
                        refundFundingSource === 'digital_cash_pool'
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      <Wallet className="w-4 h-4" />
                    </div>
                    <div>
                      <p className="font-extrabold text-xs text-slate-900">Digital Cash Pool</p>
                      <p className="text-[10px] text-slate-500">KPay / Wave / Banks</p>
                    </div>
                  </div>
                  <div className="mt-2 pt-2 border-t border-slate-200/60 flex items-center justify-between text-[11px]">
                    <span className="text-slate-500">Pool Avail:</span>
                    <strong className="font-mono text-slate-900 font-bold">
                      {formatCurrency(liveDigitalPool, settings.currencySymbol)}
                    </strong>
                  </div>
                </button>
              </div>

              {/* Dynamic Detail & Channel Controls */}
              {refundFundingSource === 'cash_drawer' ? (
                <div className="mt-2 space-y-2">
                  <div className="p-2.5 bg-amber-50/80 border border-amber-200 rounded-xl text-[11px] text-amber-900 space-y-1">
                    <div className="flex items-center gap-1.5 font-bold">
                      <CheckCircle2 className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                      <span>Reduces Daily Counter Cash Drawer:</span>
                    </div>
                    <p className="text-[10px] text-amber-800 leading-snug pl-5">
                      Cash payout of{' '}
                      <strong className="font-mono text-amber-950 font-bold">
                        {formatCurrency(effectiveCashOut, settings.currencySymbol)}
                      </strong>{' '}
                      will be deducted from today&apos;s counter drawer.
                    </p>
                  </div>

                  {hasDrawerDeficit && (
                    <div className="p-2.5 bg-rose-50 border-2 border-rose-300 rounded-xl text-rose-900 space-y-2 animate-in fade-in">
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                        <div className="text-xs leading-tight">
                          <p className="font-bold text-rose-950">
                            Insufficient Physical Cash Drawer Balance
                          </p>
                          <p className="text-[10px] text-rose-800 mt-0.5">
                            Drawer has{' '}
                            <strong className="font-mono font-bold">
                              {formatCurrency(liveDrawerCash, settings.currencySymbol)}
                            </strong>
                            , short by{' '}
                            <strong className="font-mono font-bold text-rose-700">
                              {formatCurrency(drawerDeficit, settings.currencySymbol)}
                            </strong>
                            .
                          </p>
                        </div>
                      </div>
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => setRefundFundingSource('digital_cash_pool')}
                          className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-[10px] rounded-lg cursor-pointer"
                        >
                          Switch to Digital Cash Pool
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="mt-2 p-3 bg-indigo-50/70 border border-indigo-200 rounded-2xl space-y-2 text-[11px] text-indigo-900">
                  <div className="flex items-center justify-between">
                    <label className="font-bold text-xs text-indigo-950 flex items-center gap-1.5">
                      <Smartphone className="w-3.5 h-3.5 text-indigo-600" />
                      <span>Select Digital Refund Channel:</span>
                    </label>
                    <span className="text-[10px] font-bold text-indigo-700 bg-white px-2 py-0.5 rounded border border-indigo-200">
                      Drawer NOT reduced
                    </span>
                  </div>

                  <select
                    value={digitalChannel}
                    onChange={e => setDigitalChannel(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-indigo-200 rounded-xl text-xs font-semibold text-slate-800 shadow-2xs focus:outline-none focus:ring-2 focus:ring-indigo-500 cursor-pointer"
                  >
                    <option value="kpay">KBZPay (KPay)</option>
                    <option value="wave">WavePay</option>
                    <option value="kbz">KBZ Bank (iBanking)</option>
                    <option value="aya">AYA Bank (AYA Pay / Banking)</option>
                    <option value="cb">CB Bank (CB Pay / Banking)</option>
                    <option value="yoma">Yoma Bank (Next)</option>
                    <option value="other">Other Digital / Card Account</option>
                  </select>

                  <p className="text-[10px] text-indigo-800 leading-snug">
                    ✓ Sourced from{' '}
                    <strong>
                      Digital Cash Pool ({getPaymentMethodInfo(digitalChannel as any).label})
                    </strong>
                    . Payout:{' '}
                    <strong className="font-mono text-indigo-950 font-bold">
                      {formatCurrency(effectiveCashOut, settings.currencySymbol)}
                    </strong>
                    .
                  </p>

                  {transferNotice && (
                    <div className="p-2 bg-emerald-100 border border-emerald-300 rounded-xl text-emerald-900 text-[11px] font-semibold flex items-center gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                      <span>{transferNotice}</span>
                    </div>
                  )}

                  {hasDigitalDeficit && (
                    <div className="p-2.5 bg-rose-50 border-2 border-rose-300 rounded-xl text-rose-900 space-y-2 animate-in fade-in">
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                        <div className="text-xs leading-tight">
                          <p className="font-bold text-rose-950">
                            Insufficient Digital Cash Pool Balance
                          </p>
                          <p className="text-[10px] text-rose-800 mt-0.5">
                            Pool has{' '}
                            <strong className="font-mono font-bold">
                              {formatCurrency(liveDigitalPool, settings.currencySymbol)}
                            </strong>
                            , short by{' '}
                            <strong className="font-mono font-bold text-rose-700">
                              {formatCurrency(digitalDeficit, settings.currencySymbol)}
                            </strong>
                            .
                          </p>
                        </div>
                      </div>

                      <div className="pt-1.5 border-t border-rose-200 flex flex-wrap items-center justify-between gap-1.5">
                        <span className="text-[10px] text-slate-600">
                          Drawer has:{' '}
                          <strong>{formatCurrency(liveDrawerCash, settings.currencySymbol)}</strong>
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleQuickTransferFromDrawer(digitalDeficit)}
                            className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white font-bold text-[10px] rounded-lg shadow-xs flex items-center gap-1 transition-all cursor-pointer"
                          >
                            <ArrowRightLeft className="w-3 h-3" />
                            <span>
                              Transfer {formatCurrency(digitalDeficit, settings.currencySymbol)} from
                              Drawer
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setRefundFundingSource('cash_drawer')}
                            className="px-2 py-1 bg-white hover:bg-slate-100 text-slate-700 font-bold text-[10px] rounded-lg border border-slate-300 transition-all cursor-pointer"
                          >
                            Switch to Drawer
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Inventory Handling Controls (Restock vs Auto-Quarantine Defective) */}
          <div className="space-y-2.5 pt-2 border-t border-slate-100 select-none">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900">
                  <Package className="w-3.5 h-3.5 text-slate-700" />
                  <span>Restock to Sellable POS Inventory</span>
                </div>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Return goods &amp; IMEIs directly to sellable stock (only for good/unopened items).
                </p>
              </div>

              <label className="relative inline-flex items-center cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  checked={restockItems}
                  onChange={e => {
                    const checked = e.target.checked;
                    setRestockItems(checked);
                    if (checked) setQuarantineDefectiveItems(false);
                  }}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-slate-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-[#2563EB]"></div>
              </label>
            </div>

            {!restockItems && (
              <div className="flex items-center justify-between gap-3 p-3 bg-amber-50/80 border border-amber-200 rounded-xl">
                <div>
                  <div className="flex items-center gap-1.5 text-xs font-bold text-amber-950">
                    <ShieldAlert className="w-3.5 h-3.5 text-amber-600" />
                    <span>Route Returned Units to Damage Quarantine</span>
                  </div>
                  <p className="text-[11px] text-amber-800 mt-0.5">
                    Creates a Phase 1 Quarantine log &amp; locks defective IMEIs from POS checkout until Manager RMA/Write-Off review.
                  </p>
                </div>

                <label className="relative inline-flex items-center cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={quarantineDefectiveItems}
                    onChange={e => setQuarantineDefectiveItems(e.target.checked)}
                    className="sr-only peer"
                  />
                  <div className="w-11 h-6 bg-slate-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-amber-600"></div>
                </label>
              </div>
            )}

            {restockItems && DEFECTIVE_REASONS.has(reason) && (
              <div className="p-2.5 bg-amber-50 border border-amber-300 rounded-xl text-[11px] text-amber-900 flex items-center gap-2 font-semibold">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                <span>
                  Caution: Reason is &ldquo;{reason}&rdquo;, yet Restock to Sellable POS is ON. Turn OFF to route into Damage Quarantine instead.
                </span>
              </div>
            )}
          </div>

          {/* Horizontal Divider */}
          <div className="border-t border-slate-200 my-2"></div>

          {/* Refund Total Row */}
          <div className="flex items-center justify-between py-1">
            <span className="text-base sm:text-lg font-black text-[#0B1528]">Refund total</span>
            <span className="text-xl sm:text-2xl font-black text-[#0B1528] tracking-tight">
              {formatCurrency(totalRefundAmount, settings.currencySymbol)}
            </span>
          </div>

          {/* Action Buttons */}
          <div className="pt-2 flex items-center gap-3">
            <button
              type="submit"
              disabled={totalReturnQty === 0 || isSubmitting || hasFundingDeficit}
              className={`flex-1 flex items-center justify-center gap-2 px-5 py-3 rounded-xl font-black text-xs sm:text-sm text-white transition-all shadow-md cursor-pointer ${
                totalReturnQty === 0 || isSubmitting || hasFundingDeficit
                  ? 'bg-slate-400 cursor-not-allowed opacity-70'
                  : 'bg-[#0B1528] hover:bg-[#152542] active:scale-[0.99]'
              }`}
            >
              <Check className="w-4 h-4 font-black" />
              <span>{isSubmitting ? 'Processing...' : 'Process Refund'}</span>
            </button>

            <button
              type="button"
              disabled={isSubmitting}
              onClick={onClose}
              className="flex items-center justify-center gap-1.5 px-5 py-3 rounded-xl font-bold text-xs sm:text-sm bg-slate-600 hover:bg-slate-700 text-white transition-colors cursor-pointer disabled:opacity-50"
            >
              <X className="w-4 h-4" />
              <span>Cancel</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
