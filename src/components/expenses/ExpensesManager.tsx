import React, { useState, useEffect } from 'react';
import { 
  Receipt, 
  Plus, 
  Search, 
  Calendar, 
  Trash2, 
  TrendingDown, 
  Tag, 
  CheckCircle2, 
  X, 
  FileText, 
  FileDown, 
  SlidersHorizontal, 
  Sparkles,
  Truck,
  Lock,
  TrendingUp,
  ArrowUpRight,
  Banknote,
  Wallet,
  Building,
  ArrowRightLeft,
  AlertTriangle
} from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
  ExpenseRecord,
  ExpenseCategoryItem,
  PaymentMethod,
  ShopSettings,
  StaffUser,
  StaffRole,
  RolePermissions,
} from '../../types';
import { 
  formatCurrency, 
  formatDate, 
  formatDateTime, 
  getExpenseCategoryInfo, 
  getPaymentMethodInfo,
  toMmtDateString
} from '../../utils/formatters';
import { StorageService } from '../../utils/storage';
import { AuditLogger } from '../../utils/auditLogger';
import { calculateRunningCapital } from '../../utils/capitalUtils';
import { checkUserPermission } from '../../utils/permissionUtils';
import { drawExecutiveHeader, drawExecutiveFooter } from '../../utils/pdfLayoutStyles';
import { ExpenseCategoryModal, renderCategoryIcon } from './ExpenseCategoryModal';

interface ExpensesManagerProps {
  expenses: ExpenseRecord[];
  settings: ShopSettings;
  categories?: ExpenseCategoryItem[];
  currentStaffUser?: StaffUser | null;
  rolePermissions?: Record<StaffRole, RolePermissions>;
  onSaveExpense: (expense: ExpenseRecord) => void;
  onDeleteExpense: (id: string) => void;
  onSaveCategory?: (category: ExpenseCategoryItem) => void;
  onDeleteCategory?: (id: string, reassignToId?: string) => void;
  onResetCategories?: () => void;
  onNavigateToDailyProfit?: () => void;
}

export const ExpensesManager: React.FC<ExpensesManagerProps> = ({
  expenses,
  settings,
  categories: propCategories,
  currentStaffUser,
  rolePermissions,
  onSaveExpense,
  onDeleteExpense,
  onSaveCategory: propOnSaveCategory,
  onDeleteCategory: propOnDeleteCategory,
  onResetCategories: propOnResetCategories,
  onNavigateToDailyProfit,
}) => {
  // Local state for categories (synced with storage)
  const [categories, setCategories] = useState<ExpenseCategoryItem[]>(() => 
    propCategories || StorageService.getExpenseCategories()
  );
  const [dataTick, setDataTick] = useState<number>(0);

  useEffect(() => {
    const onDataUpdate = () => setDataTick(t => t + 1);
    window.addEventListener('mobileshop_data_updated', onDataUpdate);
    return () => window.removeEventListener('mobileshop_data_updated', onDataUpdate);
  }, []);

  const canRecordExpenses = checkUserPermission(currentStaffUser, 'canRecordExpenses', rolePermissions);
  const canDeleteRecords = Boolean(
    checkUserPermission(currentStaffUser, 'canDeleteRecords', rolePermissions) ||
      currentStaffUser?.role === 'Owner' ||
      currentStaffUser?.role === 'Manager'
  );

  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [fundingFilter, setFundingFilter] = useState<'all' | 'cash_drawer' | 'revenue_cash'>('all');
  const [dateRangeFilter, setDateRangeFilter] = useState<'today' | 'week' | 'month' | 'all'>('all');
  const [isNewExpenseModalOpen, setIsNewExpenseModalOpen] = useState(false);
  const [isCategoryModalOpen, setIsCategoryModalOpen] = useState(false);
  const [viewingVoucher, setViewingVoucher] = useState<ExpenseRecord | null>(null);

  // Form State - 2 Categories: 'cash_drawer' (deducts from daily sales) or 'revenue_cash' (deducts from remaining cash)
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<string>(categories[0]?.id || 'utilities_electricity');
  const [amount, setAmount] = useState<number>(0);
  const [fundingSource, setFundingSource] = useState<'cash_drawer' | 'revenue_cash'>('cash_drawer');
  const [revenueChannel, setRevenueChannel] = useState<PaymentMethod | 'cash'>('kpay');
  const [paidTo, setPaidTo] = useState('');
  const [paymentRef, setPaymentRef] = useState('');
  const [notes, setNotes] = useState('');
  const [expenseDate, setExpenseDate] = useState(() => toMmtDateString());
  const [transferNotice, setTransferNotice] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [expenseBanner, setExpenseBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [pendingDeleteExpense, setPendingDeleteExpense] = useState<ExpenseRecord | null>(null);

  const liveDrawer = React.useMemo(() => {
    void dataTick;
    return StorageService.getCashDrawer();
  }, [dataTick, transferNotice, expenses]);

  // Live Capital Calculation for Digital Pool deficit checks
  const liveCapital = React.useMemo(() => {
    void dataTick;
    const prods = StorageService.getProducts();
    const drawer = StorageService.getCashDrawer();
    const credits = StorageService.getCreditSales();
    const exps = StorageService.getExpenses();
    const sls = StorageService.getSales();
    const pur = StorageService.getPurchases();
    return calculateRunningCapital(prods, drawer, credits, exps, sls, undefined, pur);
  }, [dataTick, transferNotice, expenses]);

  const availableDigital = liveCapital.digitalBankBalances || 0;
  const availableDrawer = Math.max(0, liveDrawer.expectedInDrawer ?? liveCapital.cashInDrawer ?? 0);
  const isDrawerClosed = liveDrawer.status === 'closed';
  const isDigitalExpense = fundingSource === 'revenue_cash';
  const hasDigitalDeficit = isDigitalExpense && (amount || 0) > availableDigital;
  const digitalDeficit = hasDigitalDeficit ? (amount || 0) - availableDigital : 0;

  const handleQuickTransferFromDrawer = (amountToTransfer: number) => {
    setFormError(null);
    if (isDrawerClosed) {
      setFormError('Cash drawer shift is closed. Open a new shift before transferring cash.');
      return;
    }
    try {
      StorageService.recordCapitalCashTransfer({
        from: 'cash_drawer',
        to: 'digital_cash_pool',
        amount: amountToTransfer,
        digitalChannel: revenueChannel,
        reasonNotes: `Automated transfer for expense: ${title.trim() || 'Shop Expense'}`,
        performedBy: currentStaffUser?.name || settings.currentStaffName || 'Store Staff'
      });
      setTransferNotice(`Transferred ${formatCurrency(amountToTransfer, settings.currencySymbol)} from Cash Drawer to Digital Cash Pool successfully!`);
      setTimeout(() => setTransferNotice(null), 4000);
    } catch (err: any) {
      setFormError(err?.message || 'Transfer failed');
    }
  };

  // Sync propCategories if passed
  React.useEffect(() => {
    if (propCategories) {
      setCategories(propCategories);
    }
  }, [propCategories]);

  // Handler for category operations
  const handleSaveCategory = (cat: ExpenseCategoryItem) => {
    if (propOnSaveCategory) {
      propOnSaveCategory(cat);
    } else {
      StorageService.saveExpenseCategory(cat);
      setCategories(StorageService.getExpenseCategories());
    }
  };

  const handleDeleteCategory = (id: string, reassignToId?: string) => {
    if (reassignToId) {
      // Reassign vouchers before deleting
      const currentExpenses = StorageService.getExpenses();
      const updated = currentExpenses.map(e => e.category === id ? { ...e, category: reassignToId } : e);
      StorageService.saveExpenses(updated);
    }

    if (propOnDeleteCategory) {
      propOnDeleteCategory(id, reassignToId);
    } else {
      StorageService.deleteExpenseCategory(id);
      setCategories(StorageService.getExpenseCategories());
    }
  };

  const handleResetCategories = () => {
    if (propOnResetCategories) {
      propOnResetCategories();
    } else {
      StorageService.resetExpenseCategories();
      setCategories(StorageService.getExpenseCategories());
    }
  };

  // Date and funding filtering logic (evaluated in Myanmar Standard Time)
  const now = new Date();
  const todayStr = toMmtDateString(now);

  const filteredExpenses = expenses.filter((e) => {
    const matchesSearch = 
      e.voucherNumber.toLowerCase().includes(searchQuery.toLowerCase()) ||
      e.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (e.paidTo && e.paidTo.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (e.notes && e.notes.toLowerCase().includes(searchQuery.toLowerCase()));

    const matchesCategory = categoryFilter === 'all' || e.category === categoryFilter;

    const isCashDrawerExp = !e.isInventoryAssetLoss && (e.fundingSource === 'cash_drawer' || (e.fundingSource !== 'revenue_cash' && e.deductFromCashDrawer));
    const isRevenueCashExp = !e.isInventoryAssetLoss && (e.fundingSource === 'revenue_cash' || (!e.deductFromCashDrawer && e.paymentMethod !== 'cash'));

    const matchesFunding = 
      fundingFilter === 'all' ||
      (fundingFilter === 'cash_drawer' && isCashDrawerExp) ||
      (fundingFilter === 'revenue_cash' && isRevenueCashExp);

    let matchesDate = true;
    const expDateMmt = toMmtDateString(e.date);
    if (dateRangeFilter === 'today') {
      matchesDate = expDateMmt === todayStr;
    } else if (dateRangeFilter === 'week') {
      const expDate = new Date(e.date);
      const diffDays = (now.getTime() - expDate.getTime()) / (1000 * 3600 * 24);
      matchesDate = diffDays <= 7;
    } else if (dateRangeFilter === 'month') {
      matchesDate = expDateMmt.slice(0, 7) === todayStr.slice(0, 7);
    }

    return matchesSearch && matchesCategory && matchesFunding && matchesDate;
  });

  const totalExpenseSum = filteredExpenses.reduce((acc, e) => acc + e.amount, 0);
  const todayExpenseSum = expenses.filter(e => toMmtDateString(e.date) === todayStr).reduce((acc, e) => acc + e.amount, 0);

  const cashDrawerExpenseSum = filteredExpenses
    .filter(e => !e.isInventoryAssetLoss && (e.fundingSource === 'cash_drawer' || (e.fundingSource !== 'revenue_cash' && e.deductFromCashDrawer)))
    .reduce((acc, e) => acc + e.amount, 0);

  const revenueCashExpenseSum = filteredExpenses
    .filter(e => !e.isInventoryAssetLoss && (e.fundingSource === 'revenue_cash' || (!e.deductFromCashDrawer && e.paymentMethod !== 'cash')))
    .reduce((acc, e) => acc + e.amount, 0);

  // Category sum aggregation
  const categoryTotals: Record<string, number> = {};
  expenses.forEach(e => {
    categoryTotals[e.category] = (categoryTotals[e.category] || 0) + e.amount;
  });
  const topCategoryKey = Object.entries(categoryTotals).sort((a, b) => b[1] - a[1])[0]?.[0] || categories[0]?.id || 'other_general';
  const topCategoryInfo = getExpenseCategoryInfo(topCategoryKey, categories);

  const handleCreateExpense = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!canRecordExpenses) {
      setFormError('Your role does not have permission to record shop expenses.');
      return;
    }

    if (!title.trim() || amount <= 0) {
      setFormError('Please enter a valid expense title and an amount greater than 0.');
      return;
    }

    const isCashDrawer = fundingSource === 'cash_drawer';
    if (isCashDrawer) {
      const latestDrawer = StorageService.getCashDrawer();
      if (latestDrawer.status === 'closed') {
        setFormError('Cash drawer shift is closed. Open a new shift in Cash Drawer Manager or select Digital Cash Pool.');
        return;
      }
      const drawerBalance = Math.max(0, latestDrawer.expectedInDrawer || 0);
      if (amount > drawerBalance) {
        setFormError(
          `Cash Drawer has ${formatCurrency(drawerBalance, settings.currencySymbol)}, which is less than this expense (${formatCurrency(amount, settings.currencySymbol)}). Use Digital Cash Pool or record Cash In float first.`
        );
        return;
      }
    }

    const effectivePaymentMethod: PaymentMethod = isCashDrawer ? 'cash' : (revenueChannel as PaymentMethod);
    const activeLocId = StorageService.getActiveLocationId();
    const activeLocName = StorageService.getLocations().find(l => l.id === activeLocId)?.name || 'Main Store';
    const voucherNum = `${settings.expensePrefix || 'EXP-'}${Date.now().toString().slice(-6)}`;

    const mmtToday = toMmtDateString();
    const resolvedIsoDate =
      !expenseDate || expenseDate === mmtToday
        ? new Date().toISOString()
        : new Date(`${expenseDate}T12:00:00+06:30`).toISOString();

    const newExpense: ExpenseRecord = {
      id: `exp-${Date.now()}`,
      voucherNumber: voucherNum,
      date: resolvedIsoDate,
      title: title.trim(),
      category,
      amount: Math.round(amount),
      paymentMethod: effectivePaymentMethod,
      fundingSource,
      revenueCashChannel: isCashDrawer ? undefined : revenueChannel,
      paidTo: paidTo.trim() || undefined,
      paymentRef: paymentRef.trim() || undefined,
      recordedBy: currentStaffUser?.name || settings.currentStaffName || 'Staff',
      recordedById: currentStaffUser?.id || settings.currentStaffId,
      locationId: activeLocId,
      locationName: activeLocName,
      deductFromCashDrawer: isCashDrawer,
      notes: notes.trim() || undefined,
    };

    onSaveExpense(newExpense);
    AuditLogger.log({
      actionType: 'EXPENSE_RECORDED',
      category: 'expenses',
      severity: 'info',
      summary: `Recorded expense voucher #${voucherNum} (${newExpense.title}) for ${newExpense.amount.toLocaleString()} Ks via ${isCashDrawer ? 'Cash Drawer' : `Digital Pool (${revenueChannel.toUpperCase()})`}`,
      details: {
        targetId: newExpense.id,
        targetName: newExpense.title,
        amount: newExpense.amount,
        paymentMethod: effectivePaymentMethod,
        notes: newExpense.notes,
      },
      staffUser: currentStaffUser || null,
    });
    setIsNewExpenseModalOpen(false);
    setFormError(null);
    setExpenseBanner({
      type: 'success',
      text: `Expense voucher #${voucherNum} (${formatCurrency(newExpense.amount, settings.currencySymbol)}) recorded successfully.`,
    });

    // Reset Form
    setTitle('');
    setAmount(0);
    setFundingSource('cash_drawer');
    setRevenueChannel('kpay');
    setPaidTo('');
    setPaymentRef('');
    setNotes('');
    setExpenseDate(toMmtDateString());
  };

  const handleConfirmDeleteExpense = () => {
    if (!pendingDeleteExpense) return;
    if (!canDeleteRecords) {
      setExpenseBanner({ type: 'error', text: 'Permission denied: Manager or Owner authorization required to delete vouchers.' });
      setPendingDeleteExpense(null);
      return;
    }
    const target = pendingDeleteExpense;
    onDeleteExpense(target.id);
    AuditLogger.log({
      actionType: 'EXPENSE_DELETED',
      category: 'expenses',
      severity: 'warning',
      summary: `Deleted expense voucher #${target.voucherNumber} (${target.title}) — ${target.amount.toLocaleString()} Ks`,
      details: {
        targetId: target.id,
        targetName: target.title,
        amount: target.amount,
      },
      staffUser: currentStaffUser || null,
    });
    setPendingDeleteExpense(null);
    setExpenseBanner({
      type: 'success',
      text: `Deleted expense voucher #${target.voucherNumber}${
        target.fundingSource === 'cash_drawer' ? ' and reconciled active Cash Drawer if applicable.' : '.'
      }`,
    });
  };

  const handleExportVoucherPdf = (voucher: ExpenseRecord) => {
    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const catInfo = getExpenseCategoryInfo(voucher.category, categories);
    drawExecutiveHeader(
      doc,
      settings,
      'EXPENSE PAYMENT VOUCHER',
      `Voucher #${voucher.voucherNumber} • ${formatDateTime(voucher.date)}`,
      voucher.fundingSource === 'revenue_cash' ? 'DIGITAL POOL' : 'CASH DRAWER',
      voucher.fundingSource === 'revenue_cash' ? [79, 70, 229] : [217, 119, 6]
    );

    autoTable(doc, {
      startY: 48,
      head: [['Voucher Field', 'Details']],
      body: [
        ['Voucher Number', `#${voucher.voucherNumber}`],
        ['Date & Time', formatDateTime(voucher.date)],
        ['Particulars / Title', voucher.title],
        ['Category', catInfo.label],
        ['Paid To (Vendor / Payee)', voucher.paidTo || 'N/A'],
        [
          'Funding Source',
          voucher.fundingSource === 'revenue_cash'
            ? 'Digital Cash Pool (Remaining Reserves)'
            : 'Cash Drawer (Physical Counter Register)',
        ],
        ['Method / Channel', (voucher.revenueCashChannel || getPaymentMethodInfo(voucher.paymentMethod).label).toUpperCase()],
        ['Transaction Reference', voucher.paymentRef || '—'],
        ['Authorized / Recorded By', voucher.recordedBy || 'Staff'],
        ['Branch / Location', voucher.locationName || 'Main Store'],
        ['Notes', voucher.notes || '—'],
        ['TOTAL DISBURSED', formatCurrency(voucher.amount, settings.currencySymbol)],
      ],
      theme: 'grid',
      headStyles: { fillColor: [15, 23, 42], textColor: 255, fontSize: 9, fontStyle: 'bold' },
      bodyStyles: { fontSize: 9 },
      columnStyles: { 0: { fontStyle: 'bold', cellWidth: 60 } },
      margin: { left: 14, right: 14, bottom: 24 },
    });

    drawExecutiveFooter(doc, settings, `Expense Voucher #${voucher.voucherNumber}`);
    doc.save(`expense_voucher_${voucher.voucherNumber}.pdf`);
  };

  return (
    <div id="expenses-manager-screen" className="max-w-7xl mx-auto p-4 sm:p-6 lg:p-8 space-y-6">
      
      {/* Inline Action Banner */}
      {expenseBanner && (
        <div
          className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 text-xs font-semibold ${
            expenseBanner.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-rose-50 border-rose-200 text-rose-900'
          }`}
        >
          <div className="flex items-center gap-2">
            {expenseBanner.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            )}
            <span>{expenseBanner.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setExpenseBanner(null)}
            className="p-1 rounded-lg hover:bg-black/5 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      
      {/* Financial Module Navigation Switcher */}
      {onNavigateToDailyProfit && (
        <div className="bg-white p-3 rounded-2xl border border-slate-200 shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-900 text-white flex items-center gap-1.5">
              <Receipt className="w-3.5 h-3.5" />
              <span>Shop Expenses</span>
            </span>
            <button
              type="button"
              onClick={onNavigateToDailyProfit}
              className="px-3 py-1.5 rounded-xl text-xs font-bold text-slate-600 hover:text-indigo-600 hover:bg-indigo-50 border border-transparent hover:border-indigo-100 transition-all flex items-center gap-1.5 cursor-pointer"
            >
              <TrendingUp className="w-3.5 h-3.5 text-indigo-600" />
              <span>Daily Gross Profit & P&L</span>
              <ArrowUpRight className="w-3 h-3 text-slate-400" />
            </button>
          </div>
          <div className="text-xs text-slate-500 flex items-center gap-1.5">
            <span>Analyze real-time COGS & gross margins:</span>
            <button
              type="button"
              onClick={onNavigateToDailyProfit}
              className="font-bold text-indigo-600 hover:text-indigo-800 underline transition-colors cursor-pointer"
            >
              View Daily Gross Profit →
            </button>
          </div>
        </div>
      )}

      {/* Top Metrics Banner */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs">
          <div className="flex items-center justify-between text-slate-500 text-xs font-semibold mb-1">
            <span>Filtered Expenses Total</span>
            <TrendingDown className="w-4 h-4 text-rose-600" />
          </div>
          <p className="text-2xl font-black text-rose-600">
            {formatCurrency(totalExpenseSum, settings.currencySymbol)}
          </p>
          <p className="text-[11px] text-slate-500 mt-1">{filteredExpenses.length} Vouchers in view</p>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-amber-200/80 bg-amber-50/30 shadow-2xs">
          <div className="flex items-center justify-between text-amber-700 text-xs font-semibold mb-1">
            <span className="flex items-center gap-1.5">
              <Banknote className="w-3.5 h-3.5" />
              <span>Cash Drawer Outflows</span>
            </span>
            <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-100 text-amber-800">Live Register</span>
          </div>
          <p className="text-2xl font-black text-slate-900">
            {formatCurrency(cashDrawerExpenseSum, settings.currencySymbol)}
          </p>
          <p className="text-[11px] text-amber-700 font-medium mt-1">Deducted directly from daily sale revenue</p>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-indigo-200/80 bg-indigo-50/30 shadow-2xs">
          <div className="flex items-center justify-between text-indigo-700 text-xs font-semibold mb-1">
            <span className="flex items-center gap-1.5">
              <Wallet className="w-3.5 h-3.5" />
              <span>Revenue Cash Outflows</span>
            </span>
            <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-indigo-100 text-indigo-800">Reserves</span>
          </div>
          <p className="text-2xl font-black text-indigo-950">
            {formatCurrency(revenueCashExpenseSum, settings.currencySymbol)}
          </p>
          <p className="text-[11px] text-indigo-700 font-medium mt-1">Deducted from store remaining cash pool</p>
        </div>

        <div className="bg-gradient-to-br from-rose-900 to-rose-950 text-white p-4 rounded-2xl shadow-md flex items-center justify-between">
          <div className="min-w-0 pr-2">
            <p className="text-xs text-rose-200 font-bold uppercase">Expense Actions</p>
            <h3 className="text-xs font-medium text-rose-100 mt-1 truncate">
              Record vouchers by fund source
            </h3>
            <p className="text-[11px] text-rose-300 mt-0.5 font-bold">
              {categories.length} Categories Active
            </p>
          </div>
          <div className="flex flex-col gap-2 shrink-0">
            <button
              type="button"
              disabled={!canRecordExpenses}
              onClick={() => {
                setFormError(null);
                setIsNewExpenseModalOpen(true);
              }}
              className="px-3.5 py-2 bg-white hover:bg-rose-50 disabled:opacity-50 disabled:cursor-not-allowed text-rose-900 text-xs font-bold rounded-xl shadow-xs transition-all cursor-pointer flex items-center justify-center gap-1.5"
              title={!canRecordExpenses ? 'Restricted: Requires Record Expenses permission' : 'Record a new expense voucher'}
            >
              {canRecordExpenses ? <Plus className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
              <span>Record Expense</span>
            </button>
            <button
              type="button"
              onClick={() => setIsCategoryModalOpen(true)}
              className="px-3 py-1 bg-rose-800/80 hover:bg-rose-800 text-rose-100 text-[11px] font-semibold rounded-lg transition-all cursor-pointer flex items-center justify-center gap-1 border border-rose-700/60"
            >
              <SlidersHorizontal className="w-3 h-3" />
              <span>Custom Categories</span>
            </button>
          </div>
        </div>

      </div>

      {/* Filter and Search Bar */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs">
        
        <div className="relative flex-1 w-full sm:max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search Voucher #, Title, Paid to, Notes..."
            className="w-full pl-9 pr-4 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-900 focus:bg-white focus:outline-hidden focus:ring-2 focus:ring-rose-500"
          />
        </div>

        <div className="flex items-center flex-wrap gap-2 w-full sm:w-auto">
          {/* Funding Source Filter (Cash Drawer vs Revenue Cash) */}
          <div className="flex bg-slate-100 p-1 rounded-xl">
            <button
              type="button"
              onClick={() => setFundingFilter('all')}
              className={`px-2.5 py-1 text-xs font-bold rounded-lg transition-colors cursor-pointer ${
                fundingFilter === 'all'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              All Funds
            </button>
            <button
              type="button"
              onClick={() => setFundingFilter('cash_drawer')}
              className={`px-2.5 py-1 text-xs font-bold rounded-lg transition-colors cursor-pointer flex items-center gap-1 ${
                fundingFilter === 'cash_drawer'
                  ? 'bg-amber-500 text-white shadow-xs'
                  : 'text-amber-800 hover:text-amber-950'
              }`}
            >
              <Banknote className="w-3 h-3" />
              <span>Cash Drawer (Physical)</span>
            </button>
            <button
              type="button"
              onClick={() => setFundingFilter('revenue_cash')}
              className={`px-2.5 py-1 text-xs font-bold rounded-lg transition-colors cursor-pointer flex items-center gap-1 ${
                fundingFilter === 'revenue_cash'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-indigo-700 hover:text-indigo-900'
              }`}
            >
              <Wallet className="w-3 h-3" />
              <span>Digital Cash Pool</span>
            </button>
          </div>

          {/* Customizable Category Filter Dropdown */}
          <div className="flex items-center gap-1.5">
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-800 font-semibold focus:outline-hidden max-w-[180px]"
            >
              <option value="all">All Categories ({categories.length})</option>
              {categories.map(c => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => setIsCategoryModalOpen(true)}
              className="p-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl transition-colors cursor-pointer"
              title="Customize Expense Categories"
            >
              <Tag className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex bg-slate-100 p-1 rounded-xl">
            {(['all', 'today', 'week', 'month'] as const).map((range) => (
              <button
                key={range}
                type="button"
                onClick={() => setDateRangeFilter(range)}
                className={`px-3 py-1 text-xs font-semibold rounded-lg capitalize transition-colors cursor-pointer ${
                  dateRangeFilter === range
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                {range}
              </button>
            ))}
          </div>
        </div>

      </div>

      {/* Expenses Table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-2xs overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex justify-between items-center bg-slate-50">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-bold text-slate-900">Expense Vouchers Ledger</h3>
            <button
              type="button"
              onClick={() => setIsCategoryModalOpen(true)}
              className="inline-flex items-center gap-1 text-[11px] text-rose-600 hover:text-rose-700 font-semibold px-2 py-0.5 rounded-md hover:bg-rose-50 cursor-pointer"
            >
              <Tag className="w-3 h-3" />
              <span>{categories.length} Categories</span>
            </button>
          </div>
          <span className="text-xs text-slate-500 font-mono">{filteredExpenses.length} Records</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50/50 border-b border-slate-200 text-slate-500 uppercase tracking-wider">
                <th className="py-3 px-4">Voucher #</th>
                <th className="py-3 px-4">Date</th>
                <th className="py-3 px-4">Expense Title</th>
                <th className="py-3 px-4">Category</th>
                <th className="py-3 px-4">Payment & Paid To</th>
                <th className="py-3 px-4">Recorded By</th>
                <th className="py-3 px-4 text-right">Amount</th>
                <th className="py-3 px-4 text-center">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredExpenses.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400">
                    <Receipt className="w-8 h-8 mx-auto mb-2 opacity-30" />
                    <p className="font-semibold">No expense records found.</p>
                  </td>
                </tr>
              ) : (
                filteredExpenses.map((exp) => {
                  const catInfo = getExpenseCategoryInfo(exp.category, categories);
                  const payInfo = getPaymentMethodInfo(exp.paymentMethod);

                  return (
                    <tr key={exp.id} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-3 px-4 font-mono font-bold text-slate-900">
                        <div className="flex items-center gap-1.5">
                          <span>{exp.voucherNumber}</span>
                          {(exp.isAutoGenerated || exp.purchaseId || exp.sourceType === 'purchase_delivery') && (
                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-bold bg-teal-100 text-teal-800 border border-teal-200" title="Auto-synced delivery fee from Purchase Order">
                              <Truck className="w-2.5 h-2.5" />
                              <span>PO Delivery</span>
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="py-3 px-4 text-slate-600 font-mono">
                        {formatDate(exp.date)}
                      </td>

                      <td className="py-3 px-4">
                        <p className="font-bold text-slate-900">{exp.title}</p>
                        {exp.notes && (
                          <p className="text-[10px] text-slate-500 truncate max-w-xs">{exp.notes}</p>
                        )}
                      </td>

                      <td className="py-3 px-4">
                        <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[10px] font-bold border ${catInfo.badgeClass}`}>
                          {renderCategoryIcon(catInfo.icon, 'w-3 h-3')}
                          <span>{catInfo.label}</span>
                        </span>
                      </td>

                      <td className="py-3 px-4">
                        <div className="space-y-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {exp.isInventoryAssetLoss ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-rose-50 text-rose-700 border border-rose-200">
                                <AlertTriangle className="w-2.5 h-2.5 text-rose-500" />
                                <span>Inventory Asset Write-Off</span>
                              </span>
                            ) : exp.fundingSource === 'revenue_cash' ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200">
                                <Wallet className="w-2.5 h-2.5 text-indigo-500" />
                                <span>Digital Pool</span>
                                <span className="text-indigo-300">•</span>
                                <span className="uppercase">{exp.revenueCashChannel || payInfo.label}</span>
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                                <Banknote className="w-2.5 h-2.5 text-amber-600" />
                                <span>Cash Drawer</span>
                              </span>
                            )}
                          </div>
                          {exp.paidTo && (
                            <span className="text-[10px] text-slate-500 block truncate max-w-[150px]">To: {exp.paidTo}</span>
                          )}
                        </div>
                      </td>

                      <td className="py-3 px-4 text-slate-600">
                        <p className="font-semibold text-slate-900">{exp.recordedBy}</p>
                        {exp.isInventoryAssetLoss ? (
                          <span className="inline-block text-[9px] text-rose-700 font-bold bg-rose-50 px-1.5 py-0.5 rounded mt-0.5">
                            Non-Cash Stock Loss
                          </span>
                        ) : exp.fundingSource === 'revenue_cash' ? (
                          <span className="inline-block text-[9px] text-indigo-600 font-bold bg-indigo-50 px-1.5 py-0.5 rounded mt-0.5">
                            - Digital Pool (Remaining Cash)
                          </span>
                        ) : (
                          <span className="inline-block text-[9px] text-amber-800 font-bold bg-amber-50 px-1.5 py-0.5 rounded mt-0.5">
                            - Daily Sales Cash
                          </span>
                        )}
                      </td>

                      <td className="py-3 px-4 text-right font-black font-mono text-rose-600">
                        {formatCurrency(exp.amount, settings.currencySymbol)}
                      </td>

                      <td className="py-3 px-4 text-center">
                        <div className="flex items-center justify-center gap-1">
                          <button
                            type="button"
                            onClick={() => setViewingVoucher(exp)}
                            className="p-1.5 text-slate-600 hover:bg-slate-100 rounded-md cursor-pointer"
                            title="View Voucher"
                          >
                            <FileText className="w-3.5 h-3.5" />
                          </button>
                          {canDeleteRecords && (
                            <button
                              type="button"
                              onClick={() => setPendingDeleteExpense(exp)}
                              className="p-1.5 text-rose-500 hover:bg-rose-50 rounded-md cursor-pointer"
                              title="Delete Voucher"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* New Expense Modal */}
      {isNewExpenseModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 overflow-y-auto animate-modal-backdrop">
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full overflow-hidden border border-slate-200 animate-modal-content">
            
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-rose-100 text-rose-700 flex items-center justify-center">
                  <Receipt className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900">Record Shop Expense Voucher</h3>
                  <p className="text-xs text-slate-500">Track operating expenses, rent, and utility disbursements</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsNewExpenseModalOpen(false)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateExpense} className="p-6 space-y-4 text-xs">
              {formError && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-800 font-semibold flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{formError}</span>
                </div>
              )}
              
              <div>
                <label className="block font-bold text-slate-700 mb-1">Expense Title / Description *</label>
                <input
                  type="text"
                  placeholder="e.g. Generator Fuel & Electricity Monthly Bill"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl font-semibold"
                  required
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="font-bold text-slate-700">Category *</label>
                    <button
                      type="button"
                      onClick={() => setIsCategoryModalOpen(true)}
                      className="text-[10px] text-rose-600 hover:text-rose-700 font-bold flex items-center gap-0.5"
                    >
                      <Sparkles className="w-2.5 h-2.5" />
                      <span>+ Customize</span>
                    </button>
                  </div>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl font-semibold"
                  >
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">Amount ({settings.currencySymbol}) *</label>
                  <input
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="any"
                    value={amount === 0 ? '' : amount}
                    onFocus={(e) => e.target.select()}
                    onClick={(e) => e.currentTarget.select()}
                    onKeyDown={(e) => {
                      if (['e', 'E', '+', '-'].includes(e.key)) {
                        e.preventDefault();
                      }
                    }}
                    onChange={(e) => {
                      const val = e.target.value;
                      setAmount(val === '' ? 0 : Math.max(0, parseFloat(val) || 0));
                    }}
                    placeholder="e.g. 50000"
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl font-black text-rose-600 text-sm"
                    required
                  />
                </div>
              </div>

              {/* 2-Category Payment Funding Source Selector */}
              <div className="space-y-2 pt-1 border-t border-slate-200">
                <label className="block font-bold text-slate-700 text-xs uppercase tracking-wider">
                  Payment Source (Where will the money come from?) *
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {/* Category 1: Cash Drawer */}
                  <button
                    type="button"
                    onClick={() => setFundingSource('cash_drawer')}
                    className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between ${
                      fundingSource === 'cash_drawer'
                        ? 'bg-amber-50/80 border-amber-500 ring-2 ring-amber-500/20 shadow-xs'
                        : 'bg-white border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1.5">
                      <div className="flex items-center gap-2">
                        <div className={`p-1.5 rounded-lg ${fundingSource === 'cash_drawer' ? 'bg-amber-500 text-white' : 'bg-slate-100 text-slate-600'}`}>
                          <Banknote className="w-4 h-4" />
                        </div>
                        <span className="font-bold text-sm text-slate-900">Cash Drawer (Physical Cash)</span>
                      </div>
                      {fundingSource === 'cash_drawer' && (
                        <span className="w-2.5 h-2.5 rounded-full bg-amber-500" />
                      )}
                    </div>
                    <p className="text-[11px] text-slate-600 leading-snug">
                      Deducts from <strong className="text-amber-800">Daily Sales Revenue</strong> and counter register drawer.
                    </p>
                  </button>

                  {/* Category 2: Digital Cash Pool */}
                  <button
                    type="button"
                    onClick={() => setFundingSource('revenue_cash')}
                    className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between ${
                      fundingSource === 'revenue_cash'
                        ? 'bg-indigo-50/80 border-indigo-500 ring-2 ring-indigo-500/20 shadow-xs'
                        : 'bg-white border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1.5">
                      <div className="flex items-center gap-2">
                        <div className={`p-1.5 rounded-lg ${fundingSource === 'revenue_cash' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600'}`}>
                          <Wallet className="w-4 h-4" />
                        </div>
                        <span className="font-bold text-sm text-slate-900">Digital Cash Pool (Remaining Cash)</span>
                      </div>
                      {fundingSource === 'revenue_cash' && (
                        <span className="w-2.5 h-2.5 rounded-full bg-indigo-600" />
                      )}
                    </div>
                    <p className="text-[11px] text-slate-600 leading-snug">
                      Deducts from <strong className="text-indigo-800">Total Remaining Cash</strong> (KPay/Wave/Banks). Counter register drawer is NOT touched.
                    </p>
                  </button>
                </div>
              </div>

              {/* Sub-channel picker if Digital Cash Pool is chosen */}
              {fundingSource === 'revenue_cash' && (
                <div className="p-3.5 bg-indigo-50/60 border border-indigo-200 rounded-xl space-y-2.5">
                  <div className="flex items-center justify-between">
                    <label className="block font-bold text-indigo-950 text-xs">
                      Choose Digital Channel (KPay, Wave, Banks) *
                    </label>
                    <span className="text-[10px] text-indigo-700 bg-white px-2 py-0.5 rounded border border-indigo-200 font-extrabold uppercase">
                      Pool Avail: {formatCurrency(availableDigital, settings.currencySymbol)}
                    </span>
                  </div>
                  <select
                    value={revenueChannel}
                    onChange={(e) => setRevenueChannel(e.target.value as any)}
                    className="w-full px-3 py-2 bg-white border border-indigo-300 rounded-xl font-bold text-slate-800 text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-hidden"
                  >
                    <option value="kpay">KBZPay (KPay)</option>
                    <option value="wave">WavePay</option>
                    <option value="kbz">KBZ Bank</option>
                    <option value="aya">AYA Bank</option>
                    <option value="cb">CB Bank</option>
                    <option value="yoma">Yoma Bank</option>
                    <option value="cash">Main Reserve Cash (Safe / Back-office cash)</option>
                  </select>

                  {/* Transfer Success Notice */}
                  {transferNotice && (
                    <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-800 text-[11px] font-medium flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      <span>{transferNotice}</span>
                    </div>
                  )}

                  {/* Insufficient Digital Balance Warning with Quick Transfer */}
                  {hasDigitalDeficit && (
                    <div className="p-3 bg-amber-50 border-2 border-amber-300 rounded-2xl space-y-2 animate-in fade-in">
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                        <div className="text-xs">
                          <p className="font-extrabold text-amber-900">
                            ⚠️ Insufficient Digital Cash Pool
                          </p>
                          <p className="text-[11px] text-amber-800 leading-snug">
                            Digital Cash Pool has <strong className="text-amber-950 font-mono">{formatCurrency(availableDigital, settings.currencySymbol)}</strong>, but expense amount is <strong className="text-amber-950 font-mono">{formatCurrency(amount || 0, settings.currencySymbol)}</strong> (Short by <strong className="text-rose-700 font-mono">{formatCurrency(digitalDeficit, settings.currencySymbol)}</strong>).
                          </p>
                        </div>
                      </div>

                      <div className="pt-1.5 border-t border-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <span className="text-[11px] text-amber-800">
                          Cash Drawer: <strong>{formatCurrency(availableDrawer, settings.currencySymbol)}</strong>
                        </span>
                        <button
                          type="button"
                          onClick={() => handleQuickTransferFromDrawer(digitalDeficit)}
                          className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 active:bg-amber-800 text-white font-bold text-xs rounded-xl shadow-xs flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                        >
                          <ArrowRightLeft className="w-3.5 h-3.5" />
                          <span>Transfer {formatCurrency(digitalDeficit, settings.currencySymbol)} from Cash Drawer</span>
                        </button>
                      </div>
                    </div>
                  )}

                  <p className="text-[11px] text-indigo-700">
                    ✓ This voucher deducts strictly from your accumulated remaining cash reserves via <strong className="font-bold uppercase">{revenueChannel}</strong>.
                  </p>
                </div>
              )}

              {fundingSource === 'cash_drawer' && (
                <div className={`p-3 rounded-xl border flex items-start gap-2.5 text-xs ${
                  isDrawerClosed
                    ? 'bg-rose-50 border-rose-200 text-rose-900'
                    : 'bg-amber-50/80 border-amber-200 text-amber-900'
                }`}>
                  {isDrawerClosed ? (
                    <Lock className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  )}
                  <div>
                    <p className="font-bold">
                      {isDrawerClosed
                        ? 'Cash Drawer Shift is Closed'
                        : `Deducts directly from Today's Live Cash Drawer (Avail: ${formatCurrency(availableDrawer, settings.currencySymbol)})`}
                    </p>
                    <p className={`text-[11px] mt-0.5 ${isDrawerClosed ? 'text-rose-700' : 'text-amber-700'}`}>
                      {isDrawerClosed
                        ? 'Open a new cash drawer shift first or choose Digital Cash Pool to record this expense.'
                        : 'Will deduct from daily sales revenue and generate an immediate register cash-out transaction.'}
                    </p>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Date</label>
                  <input
                    type="date"
                    value={expenseDate}
                    onChange={(e) => setExpenseDate(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl font-semibold"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Paid To (Vendor/Person)</label>
                  <input
                    type="text"
                    placeholder="e.g. Landlord, TrueNet, Corner Tea"
                    value={paidTo}
                    onChange={(e) => setPaidTo(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl"
                  />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Transaction Ref # (Optional)</label>
                <input
                  type="text"
                  placeholder="e.g. KP-99210 or Cheque #1042"
                  value={paymentRef}
                  onChange={(e) => setPaymentRef(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl font-mono"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Notes</label>
                <textarea
                  rows={2}
                  placeholder="Additional remarks..."
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl"
                />
              </div>

              <div className="pt-3 border-t border-slate-200 flex justify-between items-center">
                <button
                  type="button"
                  onClick={() => setIsNewExpenseModalOpen(false)}
                  className="px-4 py-2 text-slate-600 font-semibold cursor-pointer"
                >
                  Cancel
                </button>

                <button
                  type="submit"
                  className="px-6 py-2.5 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl shadow-xs cursor-pointer flex items-center gap-2"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  Save Expense Voucher
                </button>
              </div>

            </form>
          </div>
        </div>
      )}

      {/* Voucher Detail / Print Modal */}
      {viewingVoucher && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 overflow-y-auto animate-modal-backdrop">
          <div className="bg-white rounded-2xl shadow-2xl max-w-sm w-full overflow-hidden border border-slate-200 animate-modal-content">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
              <h3 className="text-sm font-bold text-slate-900">Expense Voucher</h3>
              <button
                type="button"
                onClick={() => setViewingVoucher(null)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-4 text-xs font-mono">
              <div className="text-center border-b border-dashed border-slate-300 pb-3">
                <h4 className="font-black text-slate-900 text-sm">{settings.shopName}</h4>
                <p className="text-[10px] text-slate-500">PAYMENT VOUCHER</p>
                <p className="font-bold text-slate-800 mt-1">#{viewingVoucher.voucherNumber}</p>
                <p className="text-slate-500 text-[10px]">{formatDateTime(viewingVoucher.date)}</p>
              </div>

              <div className="space-y-1.5 py-1">
                <div className="flex justify-between">
                  <span className="text-slate-500">Particulars:</span>
                  <span className="font-bold text-slate-900 text-right">{viewingVoucher.title}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Category:</span>
                  <span className="font-bold">
                    {getExpenseCategoryInfo(viewingVoucher.category, categories).label}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Paid To:</span>
                  <span className="font-bold">{viewingVoucher.paidTo || 'N/A'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Fund Source:</span>
                  <span className="font-bold text-slate-900">
                    {viewingVoucher.fundingSource === 'revenue_cash' ? 'Digital Cash Pool (Remaining Cash)' : 'Cash Drawer (Physical Cash)'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Method/Channel:</span>
                  <span className="font-bold uppercase">{viewingVoucher.revenueCashChannel || getPaymentMethodInfo(viewingVoucher.paymentMethod).label}</span>
                </div>
                {viewingVoucher.paymentRef && (
                  <div className="flex justify-between">
                    <span className="text-slate-500">Ref:</span>
                    <span>{viewingVoucher.paymentRef}</span>
                  </div>
                )}
                {(viewingVoucher.purchaseOrderNumber || viewingVoucher.purchaseId) && (
                  <div className="flex justify-between text-teal-800 bg-teal-50 p-1.5 rounded-md border border-teal-200">
                    <span className="font-semibold flex items-center gap-1">
                      <Truck className="w-3 h-3 text-teal-700" />
                      PO Source:
                    </span>
                    <span className="font-bold">
                      PO #{viewingVoucher.purchaseOrderNumber || viewingVoucher.purchaseId}
                    </span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-slate-500">Authorized By:</span>
                  <span>{viewingVoucher.recordedBy}</span>
                </div>
              </div>

              <div className="pt-3 border-t border-dashed border-slate-300 flex justify-between text-base font-black text-rose-700">
                <span>TOTAL AMOUNT:</span>
                <span>{formatCurrency(viewingVoucher.amount, settings.currencySymbol)}</span>
              </div>

              <div className="pt-4 flex justify-between">
                <button
                  type="button"
                  onClick={() => handleExportVoucherPdf(viewingVoucher)}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-lg cursor-pointer flex items-center gap-1.5"
                >
                  <FileDown className="w-4 h-4" /> Download Voucher PDF
                </button>
                <button
                  type="button"
                  onClick={() => setViewingVoucher(null)}
                  className="px-5 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-lg cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Delete Expense Confirmation Modal */}
      {pendingDeleteExpense && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-modal-backdrop">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full overflow-hidden border border-slate-200 animate-modal-content">
            <div className="px-6 py-4 border-b border-slate-200 bg-rose-50 flex items-center justify-between">
              <div className="flex items-center gap-2 text-rose-900">
                <AlertTriangle className="w-5 h-5 text-rose-600" />
                <h3 className="text-sm font-black">Delete Expense Voucher?</h3>
              </div>
              <button
                type="button"
                onClick={() => setPendingDeleteExpense(null)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 space-y-3 text-xs text-slate-700">
              <p>
                Are you sure you want to delete voucher{' '}
                <strong className="font-mono text-slate-900">#{pendingDeleteExpense.voucherNumber}</strong> (
                <strong>{pendingDeleteExpense.title}</strong> —{' '}
                <strong className="text-rose-700">
                  {formatCurrency(pendingDeleteExpense.amount, settings.currencySymbol)}
                </strong>
                )?
              </p>
              {pendingDeleteExpense.fundingSource !== 'revenue_cash' && (
                <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-xl text-amber-900 text-[11px]">
                  If this voucher was deducted from today&apos;s open Cash Drawer shift, deleting it will automatically post a reversal inflow back into the active register.
                </div>
              )}
              <div className="pt-3 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPendingDeleteExpense(null)}
                  className="px-4 py-2 text-slate-600 font-semibold hover:bg-slate-100 rounded-xl cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmDeleteExpense}
                  className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl shadow-xs cursor-pointer"
                >
                  Confirm Delete
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Expense Category Customization Modal */}
      <ExpenseCategoryModal
        isOpen={isCategoryModalOpen}
        onClose={() => setIsCategoryModalOpen(false)}
        categories={categories}
        expenses={expenses}
        currencySymbol={settings.currencySymbol}
        onSaveCategory={handleSaveCategory}
        onDeleteCategory={handleDeleteCategory}
        onResetCategories={handleResetCategories}
        onCategoryCreated={(newCat) => {
          setCategory(newCat.id);
        }}
      />

    </div>
  );
};
