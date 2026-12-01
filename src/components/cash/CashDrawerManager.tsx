import React, { useState, useEffect, useMemo } from 'react';
import {
  Landmark,
  DollarSign,
  ArrowDownRight,
  ArrowUpRight,
  Clock,
  CheckCircle2,
  AlertTriangle,
  FileDown,
  Plus,
  Minus,
  Lock,
  Unlock,
  History,
  MapPin,
  User,
  X,
} from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { CashDrawerRecord, ShopSettings, StaffUser, StaffRole, RolePermissions } from '../../types';
import { formatCurrency, formatDateTime, formatDate, toMmtDateString } from '../../utils/formatters';
import { StorageService } from '../../utils/storage';
import { AuditLogger } from '../../utils/auditLogger';
import { checkUserPermission } from '../../utils/permissionUtils';
import { drawExecutiveHeader, drawExecutiveFooter } from '../../utils/pdfLayoutStyles';

interface CashDrawerManagerProps {
  cashDrawer: CashDrawerRecord;
  settings: ShopSettings;
  currentStaffUser?: StaffUser | null;
  rolePermissions?: Record<StaffRole, RolePermissions>;
  drawerError?: string | null;
  onOpenCashInOut: (type: 'in' | 'out') => void;
  onCloseShift: (actualCounted: number, notes: string) => { success?: boolean; error?: string } | void;
  onOpenNewShift?: (openingFloat: number) => { success: boolean; error?: string };
}

export const CashDrawerManager: React.FC<CashDrawerManagerProps> = ({
  cashDrawer,
  settings,
  currentStaffUser,
  rolePermissions,
  drawerError,
  onOpenCashInOut,
  onCloseShift,
  onOpenNewShift,
}) => {
  const [activeView, setActiveView] = useState<'current' | 'history'>('current');
  const [shiftHistory, setShiftHistory] = useState<CashDrawerRecord[]>(() => StorageService.getCashDrawerShifts());
  const [isClosingModalOpen, setIsClosingModalOpen] = useState<boolean>(false);
  const [isOpenShiftModalOpen, setIsOpenShiftModalOpen] = useState<boolean>(false);
  const [actualCashCountedText, setActualCashCountedText] = useState<string>(String(Math.round(cashDrawer.expectedInDrawer || 0)));
  const [closingNotes, setClosingNotes] = useState<string>('');
  const [openingFloatText, setOpeningFloatText] = useState<string>(
    String(Math.round(cashDrawer.actualCounted ?? cashDrawer.expectedInDrawer ?? 0))
  );
  const [localBanner, setLocalBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const canManageCashDrawer = checkUserPermission(currentStaffUser, 'canManageCashDrawer', rolePermissions);
  const isClosed = cashDrawer.status === 'closed';

  const openingFloat = cashDrawer.openingBalance ?? cashDrawer.openingFloat ?? 0;
  const inManualTotal = (cashDrawer.cashInManual || []).reduce((s, i) => s + i.amount, 0);
  const outManualTotal = (cashDrawer.cashOutManual || []).reduce((s, i) => s + i.amount, 0);
  const totalCashIn = cashDrawer.totalCashIn ?? ((cashDrawer.cashSales || 0) + inManualTotal);
  const totalCashOut = cashDrawer.totalCashOut ?? outManualTotal;
  const expectedInDrawer = cashDrawer.expectedInDrawer ?? (openingFloat + totalCashIn - totalCashOut);

  const parsedActualCash = actualCashCountedText.trim() === '' ? NaN : Number(actualCashCountedText);
  const actualCashCounted = Number.isFinite(parsedActualCash) && parsedActualCash >= 0 ? Math.round(parsedActualCash) : 0;
  const parsedOpeningFloat = openingFloatText.trim() === '' ? NaN : Number(openingFloatText);
  const openingFloatInput = Number.isFinite(parsedOpeningFloat) && parsedOpeningFloat >= 0 ? Math.round(parsedOpeningFloat) : 0;

  // Keep reconciliation counted default synced with live drawer expected total
  useEffect(() => {
    setActualCashCountedText(String(Math.round(expectedInDrawer || 0)));
    setOpeningFloatText(String(Math.round(cashDrawer.actualCounted ?? expectedInDrawer ?? 0)));
  }, [expectedInDrawer, cashDrawer.id, cashDrawer.actualCounted]);

  // Refresh shift history when storage updates
  useEffect(() => {
    const refreshHistory = () => {
      setShiftHistory(StorageService.getCashDrawerShifts());
    };
    window.addEventListener('mobileshop_data_updated', refreshHistory);
    return () => window.removeEventListener('mobileshop_data_updated', refreshHistory);
  }, []);

  const discrepancy = Number((actualCashCounted - expectedInDrawer).toFixed(2));

  // Build unified transaction list
  const transactions = useMemo(() => {
    if (Array.isArray(cashDrawer.transactions) && cashDrawer.transactions.length > 0) {
      return [...cashDrawer.transactions].sort(
        (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      );
    }
    return [
      ...(cashDrawer.cashInManual || []).map((t, idx) => ({
        id: `in-${idx}`,
        timestamp: t.time,
        type: 'in',
        entryType: t.entryType || 'manual',
        description: t.reason,
        amount: t.amount,
        cashierId: t.cashierId,
      })),
      ...(cashDrawer.cashOutManual || []).map((t, idx) => ({
        id: `out-${idx}`,
        timestamp: t.time,
        type: 'out',
        entryType: t.entryType || 'manual',
        description: t.reason,
        amount: t.amount,
        cashierId: t.cashierId,
      })),
    ].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  }, [cashDrawer]);

  const breakdown = useMemo(() => {
    const hasManualArrays =
      (cashDrawer.cashInManual && cashDrawer.cashInManual.length > 0) ||
      (cashDrawer.cashOutManual && cashDrawer.cashOutManual.length > 0);

    if (hasManualArrays) {
      const creditCollections = (cashDrawer.cashInManual || [])
        .filter(i => i.entryType === 'credit_repayment')
        .reduce((s, i) => s + i.amount, 0);
      const manualIn = (cashDrawer.cashInManual || [])
        .filter(i => i.entryType !== 'credit_repayment')
        .reduce((s, i) => s + i.amount, 0);
      const refundOut = (cashDrawer.cashOutManual || [])
        .filter(o => o.entryType === 'refund')
        .reduce((s, o) => s + o.amount, 0);
      const expenseAndManualOut = (cashDrawer.cashOutManual || [])
        .filter(o => o.entryType !== 'refund')
        .reduce((s, o) => s + o.amount, 0);

      return {
        posCashSales: cashDrawer.cashSales || 0,
        creditCollections,
        manualIn,
        refundOut,
        expenseAndManualOut,
      };
    }

    const txs = cashDrawer.transactions || [];
    const creditCollections = txs
      .filter(tx => tx.type === 'credit_repayment' || (tx.type === 'in' && tx.entryType === 'credit_repayment'))
      .reduce((s, tx) => s + (tx.amount || 0), 0);
    const manualIn = txs
      .filter(tx => tx.type === 'in' && tx.entryType !== 'credit_repayment' && tx.entryType !== 'sale')
      .reduce((s, tx) => s + (tx.amount || 0), 0);
    const refundOut = txs
      .filter(tx => (tx.type === 'out' || tx.type === 'refund_cash') && (tx.entryType === 'refund' || tx.type === 'refund_cash'))
      .reduce((s, tx) => s + (tx.amount || 0), 0);
    const expenseAndManualOut = txs
      .filter(tx => (tx.type === 'out' || tx.type === 'expense_cash') && tx.entryType !== 'refund')
      .reduce((s, tx) => s + (tx.amount || 0), 0);

    return {
      posCashSales: cashDrawer.cashSales || 0,
      creditCollections,
      manualIn,
      refundOut,
      expenseAndManualOut,
    };
  }, [cashDrawer]);

  const exportShiftZReportPdf = (shift: CashDrawerRecord) => {
    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const shiftOpening = shift.openingBalance ?? shift.openingFloat ?? 0;
    const shiftTxs = (
      Array.isArray(shift.transactions) && shift.transactions.length > 0
        ? shift.transactions
        : [
            ...(shift.cashInManual || []).map((t, idx) => ({
              id: `in-${idx}`,
              timestamp: t.time,
              type: 'in' as const,
              entryType: t.entryType || ('manual' as const),
              description: t.reason,
              amount: t.amount,
              cashierId: t.cashierId,
            })),
            ...(shift.cashOutManual || []).map((t, idx) => ({
              id: `out-${idx}`,
              timestamp: t.time,
              type: 'out' as const,
              entryType: t.entryType || ('manual' as const),
              description: t.reason,
              amount: t.amount,
              cashierId: t.cashierId,
            })),
          ]
    ).slice().sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );
    const shiftInManualFromTxs = shiftTxs
      .filter(tx => tx.type === 'in' || tx.type === 'credit_repayment')
      .reduce((s, tx) => s + (tx.amount || 0), 0);
    const shiftOutManualFromTxs = shiftTxs
      .filter(tx => tx.type === 'out' || tx.type === 'expense_cash' || tx.type === 'refund_cash')
      .reduce((s, tx) => s + (tx.amount || 0), 0);
    const shiftInManual = (shift.cashInManual && shift.cashInManual.length > 0)
      ? shift.cashInManual.reduce((s, i) => s + i.amount, 0)
      : shiftInManualFromTxs;
    const shiftOutManual = (shift.cashOutManual && shift.cashOutManual.length > 0)
      ? shift.cashOutManual.reduce((s, o) => s + o.amount, 0)
      : shiftOutManualFromTxs;
    const shiftCashIn = shift.totalCashIn ?? ((shift.cashSales || 0) + shiftInManual);
    const shiftCashOut = shift.totalCashOut ?? shiftOutManual;
    const shiftExpected = shift.expectedInDrawer ?? (shiftOpening + shiftCashIn - shiftCashOut);

    drawExecutiveHeader(
      doc,
      settings,
      `Cash Drawer Shift Z-Report #${shift.id}`,
      `Branch: ${shift.locationName || 'Main Store'} | Opened: ${formatDateTime(shift.openedAt || shift.date)}${shift.closedAt ? ` | Closed: ${formatDateTime(shift.closedAt)}` : ''}`,
      (shift.status || 'open').toUpperCase(),
      shift.status === 'closed' ? [15, 23, 42] : [16, 185, 129]
    );

    autoTable(doc, {
      startY: 48,
      head: [['Reconciliation Summary Item', 'Details / Value']],
      body: [
        ['Shift Status & Operator', `${(shift.status || 'open').toUpperCase()} — Opened by ${shift.openedBy || 'Staff'}${shift.closedBy ? ` | Closed by ${shift.closedBy}` : ''}`],
        ['Opening Cash Float', formatCurrency(shiftOpening, settings.currencySymbol)],
        ['POS Cash Sales Inflow', `+${formatCurrency(shift.cashSales || 0, settings.currencySymbol)}`],
        ['Manual Float / Credit Debt Collections In', `+${formatCurrency(shiftInManual, settings.currencySymbol)}`],
        ['Cash Payouts / Refunds / Expenses Out', `-${formatCurrency(shiftCashOut, settings.currencySymbol)}`],
        ['System Expected Cash in Drawer', formatCurrency(shiftExpected, settings.currencySymbol)],
        ...(shift.status === 'closed'
          ? [
              ['Physical Cash Counted', formatCurrency(shift.actualCounted ?? shiftExpected, settings.currencySymbol)],
              ['Variance (Over / Short)', formatCurrency(shift.variance ?? 0, settings.currencySymbol)],
              ['Handover / Closing Notes', shift.closingNotes || '—'],
            ]
          : []),
      ],
      theme: 'grid',
      headStyles: { fillColor: [15, 23, 42], textColor: 255, fontSize: 8.5, fontStyle: 'bold' },
      bodyStyles: { fontSize: 8.5, textColor: [30, 41, 59] },
      columnStyles: { 0: { fontStyle: 'bold', cellWidth: 75 } },
      margin: { left: 14, right: 14 },
    });

    const finalY = (doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable?.finalY || 110;
    autoTable(doc, {
      startY: finalY + 8,
      head: [['Time', 'Category', 'Description', 'Inflow (+)', 'Outflow (-)']],
      body:
        shiftTxs.length === 0
          ? [['—', '—', 'No transactions recorded in this shift', '—', '—']]
          : shiftTxs.map(tx => {
              const isIn = tx.type === 'in' || tx.type === 'sale_cash' || tx.type === 'credit_repayment';
              return [
                formatDateTime(tx.timestamp),
                (tx.entryType || tx.type || 'manual').replace('_', ' ').toUpperCase(),
                tx.description,
                isIn ? `+${formatCurrency(tx.amount, settings.currencySymbol)}` : '—',
                !isIn ? `-${formatCurrency(tx.amount, settings.currencySymbol)}` : '—',
              ];
            }),
      theme: 'striped',
      headStyles: { fillColor: [51, 65, 85], textColor: 255, fontSize: 8, fontStyle: 'bold' },
      bodyStyles: { fontSize: 7.5 },
      margin: { left: 14, right: 14, bottom: 20 },
    });

    drawExecutiveFooter(doc, settings, `Shift Z-Report • #${shift.id}`);
    doc.save(`cash_drawer_zreport_${shift.id}_${shift.date || toMmtDateString()}.pdf`);
  };

  const handleConfirmCloseShift = (e: React.FormEvent) => {
    e.preventDefault();
    if (isClosed) {
      setLocalBanner({ type: 'error', text: 'This cash drawer shift is already closed.' });
      setIsClosingModalOpen(false);
      return;
    }
    if (actualCashCountedText.trim() === '' || !Number.isFinite(parsedActualCash) || parsedActualCash < 0) {
      setLocalBanner({ type: 'error', text: 'Please enter a valid Physical Cash Counted amount (0 or greater).' });
      return;
    }
    const res = onCloseShift(actualCashCounted, closingNotes);
    if (res && res.success === false) {
      setLocalBanner({ type: 'error', text: res.error || 'Failed to close shift.' });
      return;
    }
    AuditLogger.log({
      actionType: 'CASH_SHIFT_CLOSED',
      category: 'cash_drawer',
      severity: discrepancy === 0 ? 'info' : 'warning',
      summary: `Closed cash drawer shift #${cashDrawer.id} — Expected: ${expectedInDrawer.toLocaleString()} Ks, Counted: ${actualCashCounted.toLocaleString()} Ks (Variance: ${discrepancy >= 0 ? `+${discrepancy.toLocaleString()}` : discrepancy.toLocaleString()} Ks)`,
      details: {
        targetId: String(cashDrawer.id),
        previousValue: expectedInDrawer,
        newValue: actualCashCounted,
        amount: discrepancy,
        notes: closingNotes || undefined,
      },
      staffUser: currentStaffUser || null,
    });
    setIsClosingModalOpen(false);
    setClosingNotes('');
    setLocalBanner({ type: 'success', text: 'Cash drawer shift reconciled and closed. You can now open a new shift when ready.' });
  };

  const handleConfirmOpenNewShift = (e: React.FormEvent) => {
    e.preventDefault();
    if (!onOpenNewShift) return;
    if (openingFloatText.trim() === '' || !Number.isFinite(parsedOpeningFloat) || parsedOpeningFloat < 0) {
      setLocalBanner({ type: 'error', text: 'Please enter a valid Starting Cash Float (0 or greater).' });
      return;
    }
    const res = onOpenNewShift(openingFloatInput);
    if (!res.success) {
      setLocalBanner({ type: 'error', text: res.error || 'Unable to open new shift.' });
      return;
    }
    AuditLogger.log({
      actionType: 'CASH_SHIFT_OPENED',
      category: 'cash_drawer',
      severity: 'info',
      summary: `Opened new cash drawer shift with opening float of ${openingFloatInput.toLocaleString()} Ks`,
      details: {
        amount: openingFloatInput,
      },
      staffUser: currentStaffUser || null,
    });
    setIsOpenShiftModalOpen(false);
    setLocalBanner({
      type: 'success',
      text: `New cash drawer shift opened with float ${formatCurrency(openingFloatInput, settings.currencySymbol)}.`,
    });
  };

  const getEntryBadgeStyle = (entryType?: string, isIn?: boolean) => {
    if (entryType === 'credit_repayment') return 'bg-purple-100 text-purple-800 border border-purple-200';
    if (entryType === 'sale') return 'bg-emerald-100 text-emerald-800';
    if (entryType === 'refund') return 'bg-amber-100 text-amber-800';
    if (entryType === 'expense') return 'bg-rose-100 text-rose-800';
    return isIn ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800';
  };

  return (
    <div id="cash-drawer-screen" className="max-w-7xl mx-auto p-4 sm:p-6 lg:p-8 space-y-6">
      {/* Shift Status & Branch Context Bar */}
      <div className="bg-white px-5 py-4 rounded-2xl border border-slate-200 shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${
            isClosed ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'
          }`}>
            {isClosed ? <Lock className="w-5 h-5" /> : <Landmark className="w-5 h-5" />}
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-base font-black text-slate-900">Register & Cash Drawer Control</h2>
              <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider ${
                isClosed ? 'bg-rose-100 text-rose-800 border border-rose-200' : 'bg-emerald-100 text-emerald-800 border border-emerald-200'
              }`}>
                {isClosed ? 'Shift Closed' : 'Shift Open'}
              </span>
            </div>
            <div className="flex items-center gap-3 text-xs text-slate-500 mt-0.5 flex-wrap">
              <span className="inline-flex items-center gap-1 font-medium text-slate-700">
                <MapPin className="w-3.5 h-3.5 text-indigo-500" />
                {cashDrawer.locationName || 'Main Store'}
              </span>
              <span className="inline-flex items-center gap-1">
                <User className="w-3.5 h-3.5 text-slate-400" />
                Opened by <strong>{cashDrawer.openedBy || 'Cashier'}</strong>
              </span>
              {cashDrawer.closedBy && (
                <span>
                  • Closed by <strong>{cashDrawer.closedBy}</strong> ({formatDateTime(cashDrawer.closedAt || '')})
                </span>
              )}
            </div>
          </div>
        </div>

        {/* View Toggle: Current Shift vs Shift History */}
        <div className="flex bg-slate-100 p-1 rounded-xl shrink-0">
          <button
            type="button"
            onClick={() => setActiveView('current')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
              activeView === 'current' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Current Shift
          </button>
          <button
            type="button"
            onClick={() => setActiveView('history')}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
              activeView === 'history' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>Shift History ({shiftHistory.length})</span>
          </button>
        </div>
      </div>

      {/* Inline Feedback / Error Banners */}
      {(drawerError || localBanner) && (
        <div
          className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 text-xs ${
            drawerError || localBanner?.type === 'error'
              ? 'bg-rose-50 border-rose-200 text-rose-900'
              : 'bg-emerald-50 border-emerald-200 text-emerald-900'
          }`}
        >
          <div className="flex items-center gap-2 font-semibold">
            {drawerError || localBanner?.type === 'error' ? (
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            )}
            <span>{drawerError || localBanner?.text}</span>
          </div>
          {localBanner && (
            <button
              type="button"
              onClick={() => setLocalBanner(null)}
              className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      )}

      {/* Closed Shift Callout Banner */}
      {isClosed && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="flex items-start gap-2.5 text-amber-900">
            <Lock className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold">Shift #{cashDrawer.id} is closed & locked.</p>
              <p className="text-amber-800 mt-0.5">
                Manual cash vouchers and reconciliation are disabled until a new shift is opened. Physical Counted: <strong>{formatCurrency(cashDrawer.actualCounted ?? expectedInDrawer, settings.currencySymbol)}</strong> (Variance: <strong>{formatCurrency(cashDrawer.variance ?? 0, settings.currencySymbol)}</strong>).
              </p>
            </div>
          </div>
          {onOpenNewShift && canManageCashDrawer && (
            <button
              type="button"
              onClick={() => {
                setOpeningFloatText(String(Math.round(cashDrawer.actualCounted ?? expectedInDrawer ?? 0)));
                setIsOpenShiftModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl shadow-xs shrink-0 cursor-pointer"
            >
              <Unlock className="w-4 h-4" />
              <span>Open New Shift</span>
            </button>
          )}
        </div>
      )}

      {activeView === 'current' ? (
        <>
          {/* Top Banner KPI Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs">
              <div className="flex items-center justify-between text-slate-500 text-xs font-semibold mb-1">
                <span>Shift Opening Float</span>
                <Clock className="w-4 h-4 text-slate-500" />
              </div>
              <p className="text-2xl font-black text-slate-900">
                {formatCurrency(openingFloat, settings.currencySymbol)}
              </p>
              <p className="text-[11px] text-slate-500 mt-1">
                Started {formatDateTime(cashDrawer.openedAt || cashDrawer.date)}
              </p>
            </div>

            <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs">
              <div className="flex items-center justify-between text-slate-500 text-xs font-semibold mb-1">
                <span>Total Cash In (Sales & Inflow)</span>
                <ArrowDownRight className="w-4 h-4 text-emerald-600" />
              </div>
              <p className="text-2xl font-black text-emerald-700">
                +{formatCurrency(totalCashIn, settings.currencySymbol)}
              </p>
              <p className="text-[11px] text-emerald-600 mt-1 font-semibold">
                POS + Credit Collections + Float In
              </p>
            </div>

            <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs">
              <div className="flex items-center justify-between text-slate-500 text-xs font-semibold mb-1">
                <span>Total Cash Out (Expenses)</span>
                <ArrowUpRight className="w-4 h-4 text-rose-600" />
              </div>
              <p className="text-2xl font-black text-rose-700">
                -{formatCurrency(totalCashOut, settings.currencySymbol)}
              </p>
              <p className="text-[11px] text-rose-600 mt-1 font-medium">
                Vouchers, Payouts & Refunds
              </p>
            </div>

            <div className="bg-slate-900 text-white p-4 rounded-2xl shadow-md flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between text-slate-400 text-xs font-semibold mb-1">
                  <span>Expected Cash in Drawer</span>
                  <DollarSign className="w-4 h-4 text-emerald-400" />
                </div>
                <p className="text-2xl font-black text-emerald-400">
                  {formatCurrency(expectedInDrawer, settings.currencySymbol)}
                </p>
              </div>
              <div className="flex items-center justify-between mt-2">
                <span className="text-[10px] uppercase font-bold text-slate-300">
                  Status: {(cashDrawer.status || 'open').toUpperCase()}
                </span>
                {isClosed && typeof cashDrawer.variance === 'number' && (
                  <span className={`text-[10px] font-mono font-bold ${
                    cashDrawer.variance === 0 ? 'text-emerald-300' : 'text-amber-300'
                  }`}>
                    Var: {formatCurrency(cashDrawer.variance, settings.currencySymbol)}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Shift Cash Breakdown Strip */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
            <div className="bg-white px-4 py-3 rounded-xl border border-slate-200 flex items-center justify-between">
              <span className="text-slate-500 font-semibold">POS Cash Sales</span>
              <span className="font-mono font-bold text-emerald-700">
                {formatCurrency(breakdown.posCashSales, settings.currencySymbol)}
              </span>
            </div>
            <div className="bg-white px-4 py-3 rounded-xl border border-slate-200 flex items-center justify-between">
              <span className="text-slate-500 font-semibold">Credit Collections</span>
              <span className="font-mono font-bold text-purple-700">
                {formatCurrency(breakdown.creditCollections, settings.currencySymbol)}
              </span>
            </div>
            <div className="bg-white px-4 py-3 rounded-xl border border-slate-200 flex items-center justify-between">
              <span className="text-slate-500 font-semibold">Manual Deposits In</span>
              <span className="font-mono font-bold text-slate-900">
                {formatCurrency(breakdown.manualIn, settings.currencySymbol)}
              </span>
            </div>
            <div className="bg-white px-4 py-3 rounded-xl border border-slate-200 flex items-center justify-between">
              <span className="text-slate-500 font-semibold">Expenses & Refunds Out</span>
              <span className="font-mono font-bold text-rose-700">
                {formatCurrency(breakdown.expenseAndManualOut + breakdown.refundOut, settings.currencySymbol)}
              </span>
            </div>
          </div>

          {/* Action Bar */}
          <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                disabled={isClosed || !canManageCashDrawer}
                onClick={() => onOpenCashInOut('in')}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 disabled:cursor-not-allowed text-white text-xs font-bold rounded-xl shadow-xs transition-colors cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                + Record Cash In
              </button>

              <button
                type="button"
                disabled={isClosed || !canManageCashDrawer}
                onClick={() => onOpenCashInOut('out')}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-45 disabled:cursor-not-allowed text-white text-xs font-bold rounded-xl shadow-xs transition-colors cursor-pointer"
              >
                <Minus className="w-4 h-4" />
                - Record Cash Out (Expense)
              </button>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => exportShiftZReportPdf(cashDrawer)}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-800 text-xs font-bold rounded-xl transition-colors cursor-pointer"
              >
                <FileDown className="w-4 h-4" />
                Export Shift Z-Report PDF
              </button>

              {isClosed ? (
                onOpenNewShift && canManageCashDrawer && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpeningFloatText(String(Math.round(cashDrawer.actualCounted ?? expectedInDrawer ?? 0)));
                      setIsOpenShiftModalOpen(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-xs transition-colors cursor-pointer"
                  >
                    <Unlock className="w-4 h-4" />
                    Open New Shift
                  </button>
                )
              ) : (
                <button
                  type="button"
                  disabled={!canManageCashDrawer}
                  onClick={() => {
                    setActualCashCountedText(String(Math.round(expectedInDrawer || 0)));
                    setIsClosingModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-slate-900 hover:bg-slate-800 disabled:opacity-45 disabled:cursor-not-allowed text-white text-xs font-bold rounded-xl shadow-xs transition-colors cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  Shift Reconciliation / Close Shift
                </button>
              )}
            </div>
          </div>

          {/* Cash Transactions Ledger */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xs overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex justify-between items-center bg-slate-50">
              <h3 className="text-sm font-bold text-slate-900">Current Register Shift Log ({transactions.length})</h3>
              <span className="text-xs text-slate-500 font-mono">Shift ID: #{cashDrawer.id}</span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50/50 border-b border-slate-200 text-slate-500 uppercase tracking-wider">
                    <th className="py-3 px-4">Time & Stamp</th>
                    <th className="py-3 px-4">Transaction Type</th>
                    <th className="py-3 px-4">Description / Reference</th>
                    <th className="py-3 px-4 text-right">Inflow (+)</th>
                    <th className="py-3 px-4 text-right">Outflow (-)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {transactions.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-12 text-center text-slate-400">
                        <Landmark className="w-8 h-8 mx-auto mb-2 opacity-30" />
                        <p className="font-semibold">No cash drawer transactions recorded in this shift yet.</p>
                      </td>
                    </tr>
                  ) : (
                    transactions.map((tx) => {
                      const isIn = tx.type === 'in' || tx.type === 'sale_cash' || tx.type === 'repair_cash' || tx.type === 'credit_repayment';
                      const entryLabel = (tx.entryType || tx.type || 'manual').replace(/_/g, ' ');

                      return (
                        <tr key={tx.id} className="hover:bg-slate-50/80 transition-colors">
                          <td className="py-3 px-4 font-mono text-slate-500 whitespace-nowrap">
                            {formatDateTime(tx.timestamp)}
                          </td>

                          <td className="py-3 px-4">
                            <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${getEntryBadgeStyle(tx.entryType, isIn)}`}>
                              {entryLabel}
                            </span>
                          </td>

                          <td className="py-3 px-4 font-medium text-slate-900">
                            {tx.description}
                          </td>

                          <td className="py-3 px-4 text-right font-bold text-emerald-700 font-mono">
                            {isIn ? `+${formatCurrency(tx.amount, settings.currencySymbol)}` : '—'}
                          </td>

                          <td className="py-3 px-4 text-right font-bold text-rose-700 font-mono">
                            {!isIn ? `-${formatCurrency(tx.amount, settings.currencySymbol)}` : '—'}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      ) : (
        /* Shift History Viewer */
        <div className="bg-white rounded-2xl border border-slate-200 shadow-2xs overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex justify-between items-center bg-slate-50">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Archived & Active Register Shifts</h3>
              <p className="text-[11px] text-slate-500">Audit Z-Report reconciliations, opening floats, and variances across shifts</p>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50/50 border-b border-slate-200 text-slate-500 uppercase tracking-wider text-[10px]">
                  <th className="py-3 px-4">Shift / Date</th>
                  <th className="py-3 px-4">Branch & Operators</th>
                  <th className="py-3 px-4 text-right">Opening Float</th>
                  <th className="py-3 px-4 text-right">Expected Cash</th>
                  <th className="py-3 px-4 text-right">Actual Counted</th>
                  <th className="py-3 px-4 text-right">Variance</th>
                  <th className="py-3 px-4 text-center">Status</th>
                  <th className="py-3 px-4 text-center">Z-Report</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {shiftHistory.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-12 text-center text-slate-400">
                      <History className="w-8 h-8 mx-auto mb-2 opacity-30" />
                      <p className="font-semibold">No closed or historical shifts archived yet.</p>
                    </td>
                  </tr>
                ) : (
                  shiftHistory.map((shift) => {
                    const varianceVal = shift.variance ?? 0;
                    return (
                      <tr key={shift.id} className="hover:bg-slate-50/80 transition-colors">
                        <td className="py-3 px-4">
                          <p className="font-mono font-bold text-slate-900">#{shift.id}</p>
                          <p className="text-[10px] text-slate-500">{formatDateTime(shift.openedAt || shift.date)}</p>
                        </td>
                        <td className="py-3 px-4">
                          <p className="font-semibold text-slate-800">{shift.locationName || 'Main Store'}</p>
                          <p className="text-[10px] text-slate-500">
                            Open: {shift.openedBy || 'Staff'}{shift.closedBy ? ` • Close: ${shift.closedBy}` : ''}
                          </p>
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-slate-700">
                          {formatCurrency(shift.openingBalance ?? shift.openingFloat ?? 0, settings.currencySymbol)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-bold text-slate-900">
                          {formatCurrency(shift.expectedInDrawer || 0, settings.currencySymbol)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-bold text-indigo-700">
                          {shift.actualCounted !== undefined
                            ? formatCurrency(shift.actualCounted, settings.currencySymbol)
                            : '—'}
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-bold">
                          {shift.status === 'closed' ? (
                            <span className={varianceVal === 0 ? 'text-emerald-700' : varianceVal > 0 ? 'text-blue-700' : 'text-rose-600'}>
                              {varianceVal > 0 ? `+${formatCurrency(varianceVal, settings.currencySymbol)}` : formatCurrency(varianceVal, settings.currencySymbol)}
                            </span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-center">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                            shift.status === 'closed' ? 'bg-slate-200 text-slate-700' : 'bg-emerald-100 text-emerald-800'
                          }`}>
                            {shift.status}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-center">
                          <button
                            type="button"
                            onClick={() => exportShiftZReportPdf(shift)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded-lg font-bold text-[11px] cursor-pointer"
                          >
                            <FileDown className="w-3.5 h-3.5" />
                            PDF
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Shift Close / Z-Report Reconciliation Modal */}
      {isClosingModalOpen && !isClosed && (
        <div id="close-shift-modal-overlay" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-modal-backdrop">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full overflow-hidden border border-slate-200 animate-modal-content">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
              <h3 className="text-base font-bold text-slate-900">Close Shift & Cash Reconciliation</h3>
              <button type="button" onClick={() => setIsClosingModalOpen(false)} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleConfirmCloseShift} className="p-6 space-y-4 text-xs">
              <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 space-y-1">
                <div className="flex justify-between">
                  <span className="text-slate-600">System Expected Cash:</span>
                  <span className="font-bold font-mono text-slate-900">
                    {formatCurrency(expectedInDrawer, settings.currencySymbol)}
                  </span>
                </div>
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1">
                  Physical Cash Counted in Drawer ({settings.currencySymbol}) *
                </label>
                <input
                  type="number"
                  min="0"
                  step="1"
                  required
                  placeholder="0"
                  value={actualCashCountedText}
                  onFocus={(e) => e.target.select()}
                  onClick={(e) => e.currentTarget.select()}
                  onChange={(e) => setActualCashCountedText(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-lg font-bold text-slate-900 font-mono"
                />
              </div>

              {/* Discrepancy indicator */}
              <div className={`p-3 rounded-xl border ${
                discrepancy === 0
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : discrepancy > 0
                  ? 'bg-blue-50 border-blue-200 text-blue-800'
                  : 'bg-rose-50 border-rose-200 text-rose-800'
              }`}>
                <div className="flex justify-between items-center font-bold">
                  <span>Reconciliation Status:</span>
                  <span>
                    {discrepancy === 0 ? '✓ Balanced (No Shortage)' : discrepancy > 0 ? `+${formatCurrency(discrepancy, settings.currencySymbol)} Cash Overage` : `${formatCurrency(discrepancy, settings.currencySymbol)} Shortage`}
                  </span>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Shift Handover Notes</label>
                <textarea
                  rows={2}
                  placeholder="e.g. Handed over opening float to evening cashier..."
                  value={closingNotes}
                  onChange={(e) => setClosingNotes(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg text-xs"
                />
              </div>

              <div className="pt-3 border-t border-slate-200 flex justify-between items-center">
                <button
                  type="button"
                  onClick={() => setIsClosingModalOpen(false)}
                  className="px-4 py-2 text-slate-600 font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-xl shadow-xs cursor-pointer"
                >
                  Confirm & Finalize Shift
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Open New Shift Modal */}
      {isOpenShiftModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-modal-backdrop">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full overflow-hidden border border-slate-200 animate-modal-content">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
              <div className="flex items-center gap-2">
                <Unlock className="w-4 h-4 text-emerald-600" />
                <h3 className="text-base font-bold text-slate-900">Open New Register Shift</h3>
              </div>
              <button type="button" onClick={() => setIsOpenShiftModalOpen(false)} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleConfirmOpenNewShift} className="p-6 space-y-4 text-xs">
              <p className="text-slate-600 leading-relaxed">
                Start a fresh cash drawer shift for <strong>{cashDrawer.locationName || 'Main Store'}</strong>. Previous shift balances are archived cleanly in Shift History.
              </p>

              <div>
                <label className="block font-bold text-slate-700 mb-1">
                  Starting Cash Float ({settings.currencySymbol}) *
                </label>
                <input
                  type="number"
                  min="0"
                  step="1"
                  required
                  placeholder="0"
                  value={openingFloatText}
                  onFocus={(e) => e.target.select()}
                  onClick={(e) => e.currentTarget.select()}
                  onChange={(e) => setOpeningFloatText(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-lg font-black text-emerald-700 font-mono"
                />
                <p className="text-[11px] text-slate-400 mt-1">
                  Defaulted to previous shift closing counted cash ({formatCurrency(cashDrawer.actualCounted ?? expectedInDrawer, settings.currencySymbol)}).
                </p>
              </div>

              <div className="pt-3 border-t border-slate-200 flex justify-between items-center">
                <button
                  type="button"
                  onClick={() => setIsOpenShiftModalOpen(false)}
                  className="px-4 py-2 text-slate-600 font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl shadow-xs cursor-pointer"
                >
                  <Unlock className="w-4 h-4" />
                  <span>Open Shift Now</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
