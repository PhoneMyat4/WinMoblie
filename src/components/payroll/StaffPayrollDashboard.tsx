import React, { useState, useMemo, useEffect } from 'react';
import { StaffUser, ProductCategory, StaffRole, RolePermissions, ShopSettings, ExpenseRecord, ExpenseFundingSource, PaymentMethod } from '../../types';
import { 
  Settings, 
  Plus, 
  Save, 
  X, 
  Calendar, 
  CheckCircle2, 
  AlertCircle, 
  Users, 
  Trash2,
  Award,
  Lock,
  Unlock,
  Eye,
  Info,
  FileText
} from 'lucide-react';
import { getEffectiveUserPermissions } from '../../utils/permissionUtils';
import { exportReportToPdf } from '../../utils/pdfExportUtils';
import { formatCurrency, toMmtDateString } from '../../utils/formatters';
import { AuditLogger } from '../../utils/auditLogger';
import { StorageService } from '../../utils/storage';

const PRODUCT_CATEGORIES: { id: ProductCategory; label: string }[] = [
  { id: 'brand_new_phones', label: 'Brand New Phones' },
  { id: 'pre_owned_phones', label: 'Pre-Owned Phones' },
  { id: 'accessories_gadgets', label: 'Accessories & Gadgets' },
  { id: 'sim_cards', label: 'SIM Cards & Topup' },
  { id: 'cookware', label: 'Cookware' }
];

interface CategoryKpi {
  isSelected: boolean;
  incentiveRate: number;
}

interface KpiSettings {
  [categoryId: string]: CategoryKpi;
}

type MonthlyKpiSettings = Record<string, KpiSettings>; // key is YYYY-MM

interface PayrollRecord {
  id: string;
  staffId: string;
  period: string; // YYYY-MM
  basicSalary: number;
  attendanceBonus: number;
  fineLate: number;
  fineAbsent: number;
  savingsDeduction: number;
  reviewFeedback: string;
  kpiAchieved: {
    [categoryId: string]: boolean;
  };
  isPaid: boolean;
  paidAt?: string;
  paidBy?: string;
  linkedExpenseId?: string;
  fundingSource?: ExpenseFundingSource;
  paymentMethod?: PaymentMethod;
}

interface StaffPayrollDashboardProps {
  staffUsers?: StaffUser[];
  currentStaffUser?: StaffUser;
  rolePermissions?: Record<StaffRole, RolePermissions>;
  settings?: ShopSettings;
}

type PendingPayrollAction =
  | { type: 'delete'; record: PayrollRecord }
  | { type: 'mark_paid'; record: PayrollRecord; netSalary: number }
  | { type: 'reopen_paid'; record: PayrollRecord }
  | null;

const getCurrentMmtMonth = (): string => toMmtDateString(new Date()).slice(0, 7);

const getNextAvailablePeriod = (existingPeriods: string[]): string => {
  const used = new Set(existingPeriods);
  const currentMonthStr = getCurrentMmtMonth();
  const [yrStr, moStr] = currentMonthStr.split('-');
  const baseYear = Number(yrStr) || new Date().getFullYear();
  const baseMonthIdx = (Number(moStr) || (new Date().getMonth() + 1)) - 1;
  for (let offset = 0; offset < 24; offset++) {
    const candidate = new Date(baseYear, baseMonthIdx - offset, 1);
    const period = `${candidate.getFullYear()}-${String(candidate.getMonth() + 1).padStart(2, '0')}`;
    if (!used.has(period)) return period;
  }
  return currentMonthStr;
};

export function StaffPayrollDashboard({ 
  staffUsers = [],
  currentStaffUser,
  rolePermissions,
  settings
}: StaffPayrollDashboardProps) {
  const [selectedStaffId, setSelectedStaffId] = useState<string>(staffUsers[0]?.id || '');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [payrollBanner, setPayrollBanner] = useState<{ type: 'error' | 'success'; message: string } | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingPayrollAction>(null);
  const [postExpenseOnPay, setPostExpenseOnPay] = useState<boolean>(true);
  const [payoutFundingSource, setPayoutFundingSource] = useState<ExpenseFundingSource>('revenue_cash');
  const [payoutMethod, setPayoutMethod] = useState<PaymentMethod>('cash');
  
  // Keep selectedStaffId valid whenever staffUsers list changes
  useEffect(() => {
    if (staffUsers.length === 0) {
      setSelectedStaffId('');
      return;
    }
    if (!selectedStaffId || !staffUsers.some(s => s.id === selectedStaffId)) {
      setSelectedStaffId(staffUsers[0].id);
    }
  }, [staffUsers, selectedStaffId]);

  // JSON State Object for KPI Settings keyed by month
  const [allKpiSettings, setAllKpiSettings] = useState<MonthlyKpiSettings>({});
  
  // Local state for modal before saving
  const [kpiModalMonth, setKpiModalMonth] = useState<string>(() => getCurrentMmtMonth());
  const [draftKpiSettings, setDraftKpiSettings] = useState<KpiSettings>({});
  
  // Array of payroll records with persistent storage (no mock/demo seeding)
  const [payrollRecords, setPayrollRecords] = useState<PayrollRecord[]>(() => {
    try {
      const stored = localStorage.getItem('staff_payroll_records');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (e) {
      console.error(e);
    }
    return [];
  });

  // Calculate user permissions
  const effectivePerms = useMemo(() => {
    return getEffectiveUserPermissions(currentStaffUser, rolePermissions);
  }, [currentStaffUser, rolePermissions]);

  const isOwner = currentStaffUser?.role === 'Owner';
  const canManagePayroll = Boolean(isOwner || effectivePerms.canManagePayroll);
  const canManageKpi = Boolean(isOwner || effectivePerms.canManageKpiSettings);
  const currencySymbol = settings?.currencySymbol || 'Ks';

  const selectedStaff = useMemo(
    () => staffUsers.find(s => s.id === selectedStaffId) || null,
    [staffUsers, selectedStaffId]
  );

  // Save payroll records to localStorage
  useEffect(() => {
    try {
      localStorage.setItem('staff_payroll_records', JSON.stringify(payrollRecords));
    } catch (e) {
      console.error(e);
    }
  }, [payrollRecords]);

  // Load KPI settings from localStorage on mount & keep synced on backup/reset events
  useEffect(() => {
    const loadFromStorage = () => {
      try {
        const storedKpi = localStorage.getItem('staff_monthly_kpi_settings');
        if (storedKpi) {
          setAllKpiSettings(JSON.parse(storedKpi));
        }
        const storedPay = localStorage.getItem('staff_payroll_records');
        if (storedPay) {
          const parsed = JSON.parse(storedPay);
          if (Array.isArray(parsed)) setPayrollRecords(parsed);
        }
      } catch (e) {
        console.error(e);
      }
    };
    loadFromStorage();
    const onGlobalUpdate = (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail;
      if (detail?.key === 'ALL_IMPORTED' || detail?.key === 'ALL_RESET') {
        loadFromStorage();
      }
    };
    window.addEventListener('mobileshop_data_updated', onGlobalUpdate);
    return () => window.removeEventListener('mobileshop_data_updated', onGlobalUpdate);
  }, []);

  const showBanner = (type: 'error' | 'success', message: string) => {
    setPayrollBanner({ type, message });
    if (type === 'success') {
      setTimeout(() => {
        setPayrollBanner(prev => (prev?.message === message ? null : prev));
      }, 3500);
    }
  };

  const openModal = () => {
    const defaultMonth = getCurrentMmtMonth();
    setKpiModalMonth(defaultMonth);
    setDraftKpiSettings(allKpiSettings[defaultMonth] || {});
    setIsModalOpen(true);
  };

  const handleModalMonthChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newMonth = e.target.value;
    setKpiModalMonth(newMonth);
    setDraftKpiSettings(allKpiSettings[newMonth] || {});
  };

  const handleSaveKpiSettings = () => {
    if (!canManageKpi) {
      showBanner('error', 'Permission Denied: Your account lacks "Configure Monthly Category KPIs" permission.');
      return;
    }
    const sanitizedDraft: KpiSettings = {};
    Object.entries(draftKpiSettings).forEach(([catId, cfg]) => {
      sanitizedDraft[catId] = {
        isSelected: Boolean(cfg.isSelected),
        incentiveRate: Math.max(0, Math.round(Number(cfg.incentiveRate) || 0)),
      };
    });

    const updatedSettings = { ...allKpiSettings, [kpiModalMonth]: sanitizedDraft };
    setAllKpiSettings(updatedSettings);
    try {
      localStorage.setItem('staff_monthly_kpi_settings', JSON.stringify(updatedSettings));
    } catch (e) {
      console.error(e);
    }

    AuditLogger.log({
      actionType: 'SETTINGS_UPDATED',
      category: 'staff_roles',
      severity: 'info',
      summary: `Updated monthly KPI incentive configuration for ${kpiModalMonth}`,
      staffUser: currentStaffUser || null,
      details: { notes: `Target Month: ${kpiModalMonth}` },
    });

    setIsModalOpen(false);
    showBanner('success', `Saved KPI incentive configuration for ${kpiModalMonth}.`);
  };

  const toggleCategory = (categoryId: string) => {
    if (!canManageKpi) return;
    setDraftKpiSettings(prev => {
      const existing = prev[categoryId] || { isSelected: false, incentiveRate: 0 };
      return {
        ...prev,
        [categoryId]: {
          ...existing,
          isSelected: !existing.isSelected
        }
      };
    });
  };

  const updateIncentiveRate = (categoryId: string, rate: number) => {
    if (!canManageKpi) return;
    const safeRate = Math.max(0, Math.round(Number(rate) || 0));
    setDraftKpiSettings(prev => {
      const existing = prev[categoryId] || { isSelected: false, incentiveRate: 0 };
      return {
        ...prev,
        [categoryId]: {
          ...existing,
          incentiveRate: safeRate
        }
      };
    });
  };

  const computeRecordTotals = (record: PayrollRecord) => {
    const monthKpi = allKpiSettings[record.period] || {};
    let kpiEarnings = 0;
    Object.keys(monthKpi).forEach(catId => {
      if (monthKpi[catId]?.isSelected && record.kpiAchieved?.[catId]) {
        kpiEarnings += Math.max(0, Number(monthKpi[catId].incentiveRate) || 0);
      }
    });
    const grossEarnings =
      Math.max(0, Number(record.basicSalary) || 0) +
      Math.max(0, Number(record.attendanceBonus) || 0) +
      kpiEarnings;
    const totalDeductions =
      Math.max(0, Number(record.fineLate) || 0) +
      Math.max(0, Number(record.fineAbsent) || 0) +
      Math.max(0, Number(record.savingsDeduction) || 0);
    const totalSalary = Math.max(0, grossEarnings - totalDeductions);
    return { kpiEarnings, grossEarnings, totalDeductions, totalSalary };
  };

  const addPayrollRow = () => {
    if (!canManagePayroll) {
      showBanner('error', 'Permission Denied: Your role lacks "Process Staff Payroll & Disburse Pay" permission.');
      return;
    }
    if (!selectedStaffId) {
      showBanner('error', 'Please select or create a staff account before adding a monthly payslip.');
      return;
    }
    const existingPeriods = payrollRecords
      .filter(r => r.staffId === selectedStaffId)
      .map(r => r.period);
    const nextPeriod = getNextAvailablePeriod(existingPeriods);
    if (existingPeriods.includes(nextPeriod)) {
      showBanner('error', `A payslip for ${nextPeriod} already exists for this staff member.`);
      return;
    }

    const newRecord: PayrollRecord = {
      id: `pay-${Date.now()}`,
      staffId: selectedStaffId,
      period: nextPeriod,
      basicSalary: 300000,
      attendanceBonus: 0,
      fineLate: 0,
      fineAbsent: 0,
      savingsDeduction: 0,
      reviewFeedback: '',
      kpiAchieved: {},
      isPaid: false
    };
    setPayrollRecords([newRecord, ...payrollRecords]);
    showBanner('success', `Created draft payslip for ${nextPeriod}.`);
  };

  const requestDeletePayrollRow = (record: PayrollRecord) => {
    if (!canManagePayroll) {
      showBanner('error', 'Permission Denied: Deleting salary statements requires "Process Staff Payroll & Disburse Pay" permission.');
      return;
    }
    if (record.isPaid) {
      showBanner('error', `Cannot delete posted payslip (${record.period}): Paid payroll records are locked for audit integrity.`);
      return;
    }
    setPendingAction({ type: 'delete', record });
  };

  const updateRecord = (id: string, field: keyof PayrollRecord, value: string | number | boolean) => {
    if (!canManagePayroll) return;
    const target = payrollRecords.find(r => r.id === id);
    if (!target) return;
    if (target.isPaid) {
      showBanner('error', `Payslip ${target.period} is locked (Paid). Only the Store Owner can reopen it to Draft.`);
      return;
    }

    if (field === 'period') {
      const nextPeriod = String(value);
      const duplicate = payrollRecords.some(
        r => r.id !== id && r.staffId === target.staffId && r.period === nextPeriod
      );
      if (duplicate) {
        showBanner('error', `Duplicate Period: A payslip for ${nextPeriod} already exists for this staff member.`);
        return;
      }
    }

    const numericFields: (keyof PayrollRecord)[] = [
      'basicSalary',
      'attendanceBonus',
      'fineLate',
      'fineAbsent',
      'savingsDeduction',
    ];
    const sanitizedValue = numericFields.includes(field)
      ? Math.max(0, Math.round(Number(value) || 0))
      : value;

    setPayrollRecords(prev => prev.map(r => (r.id === id ? { ...r, [field]: sanitizedValue } : r)));
  };

  const toggleKpiAchieved = (id: string, catId: string, isAchieved: boolean) => {
    if (!canManagePayroll) return;
    const target = payrollRecords.find(r => r.id === id);
    if (!target || target.isPaid) return;
    setPayrollRecords(prev => prev.map(r => {
      if (r.id === id) {
        return { ...r, kpiAchieved: { ...r.kpiAchieved, [catId]: isAchieved } };
      }
      return r;
    }));
  };

  const handleConfirmPendingAction = () => {
    if (!pendingAction) return;
    const action = pendingAction;
    setPendingAction(null);

    if (action.type === 'delete') {
      if (action.record.isPaid) {
        showBanner('error', 'Paid payslips cannot be deleted.');
        return;
      }
      setPayrollRecords(prev => prev.filter(r => r.id !== action.record.id));
      AuditLogger.log({
        actionType: 'SETTINGS_UPDATED',
        category: 'staff_roles',
        severity: 'warning',
        summary: `Deleted draft payslip (${action.record.period}) for ${selectedStaff?.name || action.record.staffId}`,
        staffUser: currentStaffUser || null,
        details: { targetId: action.record.id },
      });
      showBanner('success', `Deleted draft payslip for ${action.record.period}.`);
      return;
    }

    if (action.type === 'mark_paid') {
      const nowIso = new Date().toISOString();
      const actor = currentStaffUser?.name || settings?.currentStaffName || 'Owner';
      let linkedExpenseId: string | undefined = undefined;
      const effectiveMethod: PaymentMethod = payoutFundingSource === 'cash_drawer' ? 'cash' : payoutMethod;

      if (postExpenseOnPay && action.netSalary > 0) {
        const expId = `exp-payroll-${action.record.id}-${Date.now()}`;
        const activeLocId = StorageService.getActiveLocationId();
        const activeLocName = StorageService.getLocations().find(l => l.id === activeLocId)?.name || 'Main Store';
        const voucherNo = `PAY-${action.record.period.replace('-', '')}-${String(Date.now()).slice(-4)}`;
        const staffName = selectedStaff?.name || action.record.staffId;
        const expenseRecord: ExpenseRecord = {
          id: expId,
          voucherNumber: voucherNo,
          date: toMmtDateString(new Date()),
          title: `Staff Salary (${action.record.period}): ${staffName}`,
          category: 'staff_salary',
          amount: Math.round(action.netSalary),
          paymentMethod: effectiveMethod,
          paidTo: staffName,
          recordedBy: actor,
          recordedById: currentStaffUser?.id,
          deductFromCashDrawer: payoutFundingSource === 'cash_drawer',
          fundingSource: payoutFundingSource,
          revenueCashChannel: payoutFundingSource === 'revenue_cash' ? effectiveMethod : undefined,
          locationId: activeLocId,
          locationName: activeLocName,
          notes: `Auto-posted from Staff Payroll (${action.record.period}). Basic: ${action.record.basicSalary.toLocaleString()}, Bonus: ${action.record.attendanceBonus.toLocaleString()}`,
          isAutoGenerated: true,
          sourceType: 'manual',
        };
        StorageService.saveExpense(expenseRecord, true);
        linkedExpenseId = expId;
      }

      setPayrollRecords(prev =>
        prev.map(r =>
          r.id === action.record.id
            ? {
                ...r,
                isPaid: true,
                paidAt: nowIso,
                paidBy: actor,
                linkedExpenseId,
                fundingSource: linkedExpenseId ? payoutFundingSource : undefined,
                paymentMethod: linkedExpenseId ? effectiveMethod : undefined,
              }
            : r
        )
      );
      AuditLogger.log({
        actionType: 'SETTINGS_UPDATED',
        category: 'staff_roles',
        severity: 'info',
        summary: `Confirmed & locked paid payslip (${action.record.period}) for ${selectedStaff?.name || action.record.staffId} — Net: ${formatCurrency(action.netSalary, currencySymbol)}${linkedExpenseId ? ` (Posted to Expenses via ${payoutFundingSource === 'cash_drawer' ? 'Cash Drawer' : 'Revenue Cash'})` : ''}`,
        staffUser: currentStaffUser || null,
        details: { targetId: action.record.id, amount: action.netSalary },
      });
      showBanner(
        'success',
        linkedExpenseId
          ? `Payslip ${action.record.period} marked Paid & posted to Operating Expenses (${payoutFundingSource === 'cash_drawer' ? 'Cash Drawer' : 'Revenue Cash'}).`
          : `Payslip ${action.record.period} marked as Paid and locked.`
      );
      return;
    }

    if (action.type === 'reopen_paid') {
      if (!isOwner) {
        showBanner('error', 'Only the Store Owner can unlock a Paid payslip back to Draft.');
        return;
      }
      let reversedExpense = false;
      if (action.record.linkedExpenseId) {
        const delRes = StorageService.deleteExpense(action.record.linkedExpenseId, true);
        reversedExpense = delRes.success;
      }
      setPayrollRecords(prev =>
        prev.map(r =>
          r.id === action.record.id
            ? {
                ...r,
                isPaid: false,
                paidAt: undefined,
                paidBy: undefined,
                linkedExpenseId: undefined,
                fundingSource: undefined,
                paymentMethod: undefined,
              }
            : r
        )
      );
      AuditLogger.log({
        actionType: 'SETTINGS_UPDATED',
        category: 'staff_roles',
        severity: 'warning',
        summary: `Owner unlocked paid payslip (${action.record.period}) back to Draft for ${selectedStaff?.name || action.record.staffId}${reversedExpense ? ' (Reversed linked expense voucher)' : ''}`,
        staffUser: currentStaffUser || null,
        details: { targetId: action.record.id },
      });
      showBanner(
        'success',
        reversedExpense
          ? `Reopened payslip ${action.record.period} to Draft and reversed its linked Operating Expense voucher.`
          : `Reopened payslip ${action.record.period} to Draft.`
      );
    }
  };

  const handleExportPayslipPdf = (record: PayrollRecord) => {
    const staffName = selectedStaff?.name || record.staffId;
    const staffRole = selectedStaff?.role || 'Staff';
    const { kpiEarnings, grossEarnings, totalDeductions, totalSalary } = computeRecordTotals(record);
    const monthKpi = allKpiSettings[record.period] || {};

    const rows: (string | number)[][] = [
      ['Basic Salary', 'Earning', formatCurrency(record.basicSalary, currencySymbol)],
      ['Attendance Bonus', 'Earning', formatCurrency(record.attendanceBonus, currencySymbol)],
    ];

    PRODUCT_CATEGORIES.forEach(cat => {
      if (monthKpi[cat.id]?.isSelected) {
        const achieved = Boolean(record.kpiAchieved?.[cat.id]);
        const rate = achieved ? (monthKpi[cat.id].incentiveRate || 0) : 0;
        rows.push([
          `KPI Incentive: ${cat.label} (${achieved ? 'Met Target' : 'Not Met'})`,
          'KPI Bonus',
          formatCurrency(rate, currencySymbol),
        ]);
      }
    });

    rows.push(
      ['Late Arrival Fine', 'Deduction', `-${formatCurrency(record.fineLate, currencySymbol)}`],
      ['Absent Fine', 'Deduction', `-${formatCurrency(record.fineAbsent, currencySymbol)}`],
      ['Savings Deduction', 'Deduction', `-${formatCurrency(record.savingsDeduction, currencySymbol)}`],
      ['NET TAKE-HOME SALARY', record.isPaid ? 'PAID (LOCKED)' : 'DRAFT', formatCurrency(totalSalary, currencySymbol)]
    );

    exportReportToPdf({
      title: `Official Staff Payslip — ${record.period}`,
      subtitle: `Employee: ${staffName} (${staffRole.replace('_', ' ')}) • Feedback: ${record.reviewFeedback || 'N/A'}`,
      timeframeLabel: record.period,
      filename: `Payslip_${staffName.replace(/\s+/g, '_')}_${record.period}.pdf`,
      headers: ['Payroll Line Item', 'Category', `Amount (${currencySymbol})`],
      rows,
      settings,
      summaryMetrics: [
        { label: 'Gross Earnings', value: formatCurrency(grossEarnings, currencySymbol) },
        { label: 'KPI Incentives', value: formatCurrency(kpiEarnings, currencySymbol) },
        { label: 'Total Deductions', value: formatCurrency(totalDeductions, currencySymbol) },
        { label: 'Net Take-Home Pay', value: formatCurrency(totalSalary, currencySymbol) },
      ],
      orientation: 'portrait',
    });
  };

  // Filter records by selected staff
  const staffRecords = useMemo(() => {
    return payrollRecords
      .filter(r => r.staffId === selectedStaffId)
      .sort((a, b) => b.period.localeCompare(a.period));
  }, [payrollRecords, selectedStaffId]);

  // Determine active dynamic columns across displayed records
  const activeKpiCategories = useMemo(() => {
    const activeIds = new Set<string>();
    
    // Check if any displayed record has a KPI setting enabled
    staffRecords.forEach(record => {
      const monthSettings = allKpiSettings[record.period] || {};
      Object.entries(monthSettings).forEach(([catId, cat]) => {
        if (cat.isSelected) activeIds.add(catId);
      });
    });
    
    return PRODUCT_CATEGORIES.filter(cat => activeIds.has(cat.id));
  }, [allKpiSettings, staffRecords]);

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6 animate-in fade-in duration-300">
      {/* Header & Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white p-5 rounded-2xl shadow-sm border border-slate-200">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h1 className="text-xl font-black text-slate-900 flex items-center gap-2">
              <Users className="w-6 h-6 text-indigo-600" />
              Staff Payroll & KPI Dashboard
            </h1>
            {canManagePayroll ? (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                <Award className="w-3.5 h-3.5 text-emerald-600" />
                Full Payroll & KPI Scope
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-800 border border-amber-200">
                <Eye className="w-3.5 h-3.5 text-amber-600" />
                View-Only Scope
              </span>
            )}
          </div>
          <p className="text-sm text-slate-500 mt-1">Manage basic salary, track attendance, lock paid payslips, and configure monthly category incentives.</p>
        </div>
        
        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex items-center gap-2">
            <label className="text-sm font-bold text-slate-700">Staff:</label>
            <select
              value={selectedStaffId}
              onChange={(e) => setSelectedStaffId(e.target.value)}
              disabled={staffUsers.length === 0}
              className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-indigo-500"
            >
              {staffUsers.length === 0 ? (
                <option value="">No Staff Accounts</option>
              ) : (
                staffUsers.map(staff => (
                  <option key={staff.id} value={staff.id}>{staff.name} ({staff.role.replace('_', ' ')})</option>
                ))
              )}
            </select>
          </div>
          
          <button
            type="button"
            onClick={openModal}
            className={`flex items-center gap-2 px-4 py-2 text-white rounded-xl text-sm font-bold transition-colors shadow-sm cursor-pointer ${
              canManageKpi 
                ? 'bg-indigo-600 hover:bg-indigo-700' 
                : 'bg-slate-700 hover:bg-slate-800'
            }`}
            title={canManageKpi ? 'Configure Monthly KPI Targets & Rates' : 'Review KPI Settings (View Only)'}
          >
            {canManageKpi ? <Settings className="w-4 h-4" /> : <Lock className="w-4 h-4 text-amber-300" />}
            KPI Settings
          </button>
        </div>
      </div>

      {/* Inline Notification Banner */}
      {payrollBanner && (
        <div
          className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 text-xs font-bold animate-in fade-in ${
            payrollBanner.type === 'error'
              ? 'bg-rose-50 border-rose-200 text-rose-800'
              : 'bg-emerald-50 border-emerald-200 text-emerald-800'
          }`}
        >
          <div className="flex items-center gap-2">
            {payrollBanner.type === 'error' ? (
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            )}
            <span>{payrollBanner.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setPayrollBanner(null)}
            className="opacity-70 hover:opacity-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {!canManagePayroll && (
        <div className="p-3.5 bg-amber-50/90 border border-amber-200 rounded-2xl flex items-center justify-between gap-3 text-xs text-amber-900 font-medium">
          <div className="flex items-center gap-2">
            <Info className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              <strong>View-Only Permission:</strong> You are authorized to review staff payroll statements, attendance, and KPI bonuses. Modifying salary numbers or finalizing payouts requires <strong>Process Staff Payroll & Disburse Pay</strong> in the Permission & Functional Scope matrix.
            </span>
          </div>
        </div>
      )}

      <div className="flex items-center justify-between">
        <h3 className="font-bold text-slate-900 text-lg">Monthly Payroll Records</h3>
        {canManagePayroll ? (
          <button
            type="button"
            onClick={addPayrollRow}
            disabled={!selectedStaffId}
            className="flex items-center gap-2 px-3 py-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white rounded-lg text-sm font-semibold transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            Add Month
          </button>
        ) : (
          <span className="text-xs text-slate-400 font-semibold flex items-center gap-1.5">
            <Lock className="w-3.5 h-3.5" />
            Add Month Restricted
          </span>
        )}
      </div>

      {/* Dynamic Payroll Table */}
      <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm whitespace-nowrap">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <th className="p-4 font-bold" rowSpan={2}>Date (Month)</th>
                <th className="p-4 font-bold text-right" rowSpan={2}>Basic Salary</th>
                <th className="p-4 font-bold text-right" rowSpan={2}>Att. Bonus</th>
                
                {/* Dynamic KPI Columns Header Group */}
                {activeKpiCategories.length > 0 && (
                  <th className="p-4 font-bold text-center border-x border-slate-200 bg-indigo-50/50" colSpan={activeKpiCategories.length}>
                    KPI Incentives
                  </th>
                )}
                
                <th className="p-4 font-bold text-right text-rose-600" rowSpan={2}>Late Fine</th>
                <th className="p-4 font-bold text-right text-rose-600" rowSpan={2}>Absent Fine</th>
                <th className="p-4 font-bold text-right text-amber-600" rowSpan={2}>Savings Ded.</th>
                <th className="p-4 font-bold text-right text-emerald-600" rowSpan={2}>Total Salary</th>
                <th className="p-4 font-bold" rowSpan={2}>Review & Feedback</th>
                <th className="p-4 font-bold text-center" rowSpan={2}>Status</th>
                <th className="p-4 font-bold text-center" rowSpan={2}>Actions</th>
              </tr>
              {activeKpiCategories.length > 0 && (
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  {activeKpiCategories.map(cat => (
                    <th key={cat.id} className="px-4 py-2 font-bold text-right text-indigo-700 border-r border-slate-200 last:border-r-0 bg-indigo-50/50 text-[11px]">
                      {cat.label}
                    </th>
                  ))}
                </tr>
              )}
            </thead>
            <tbody className="divide-y divide-slate-100">
              {staffRecords.length === 0 && (
                <tr>
                  <td colSpan={10 + activeKpiCategories.length} className="p-8 text-center text-slate-400 font-medium">
                    No payroll records for this staff member yet. Click "Add Month" to create a draft payslip.
                  </td>
                </tr>
              )}
              {staffRecords.map(record => {
                const monthKpi = allKpiSettings[record.period] || {};
                const { totalSalary } = computeRecordTotals(record);
                const isEditable = canManagePayroll && !record.isPaid;

                return (
                  <tr key={record.id} className={`transition-colors ${record.isPaid ? 'bg-emerald-50/20' : 'hover:bg-slate-50'}`}>
                    <td className="p-3">
                      <input 
                        type="month" 
                        value={record.period}
                        disabled={!isEditable}
                        onChange={(e) => updateRecord(record.id, 'period', e.target.value)}
                        className={`border rounded-lg px-2 py-1 font-semibold text-xs ${
                          isEditable 
                            ? 'bg-transparent border-slate-200 focus:border-indigo-500 focus:outline-none text-slate-900 cursor-pointer hover:bg-white' 
                            : 'bg-slate-50 border-transparent text-slate-600 cursor-not-allowed'
                        }`}
                      />
                    </td>
                    
                    <td className="p-3 text-right">
                      {isEditable ? (
                        <input
                          type="number"
                          min={0}
                          value={record.basicSalary || ''}
                          onChange={(e) => updateRecord(record.id, 'basicSalary', Number(e.target.value))}
                          className="w-24 text-right bg-transparent border-b border-slate-200 focus:border-indigo-500 focus:outline-none font-semibold"
                        />
                      ) : (
                        <span className="font-semibold text-slate-800">{record.basicSalary.toLocaleString()}</span>
                      )}
                    </td>
                    <td className="p-3 text-right">
                      {isEditable ? (
                        <input
                          type="number"
                          min={0}
                          value={record.attendanceBonus || ''}
                          onChange={(e) => updateRecord(record.id, 'attendanceBonus', Number(e.target.value))}
                          className="w-20 text-right bg-transparent border-b border-slate-200 focus:border-indigo-500 focus:outline-none font-semibold text-emerald-600"
                        />
                      ) : (
                        <span className="font-semibold text-emerald-600">{(record.attendanceBonus || 0).toLocaleString()}</span>
                      )}
                    </td>

                    {/* Dynamic KPI earnings cells */}
                    {activeKpiCategories.map(cat => {
                      const isActiveInMonth = monthKpi[cat.id]?.isSelected;
                      const rate = isActiveInMonth ? (monthKpi[cat.id].incentiveRate || 0) : 0;
                      const isAchieved = record.kpiAchieved?.[cat.id] || false;
                      const earned = isAchieved ? rate : 0;
                      
                      return (
                        <td key={cat.id} className={`p-3 text-right border-x border-slate-100 ${isActiveInMonth ? 'bg-indigo-50/20' : 'bg-slate-50/50'}`}>
                          {isActiveInMonth ? (
                            <div className="flex flex-col items-end gap-1">
                              <span className="font-bold text-indigo-700">{earned.toLocaleString()}</span>
                              <label className={`flex items-center gap-1.5 px-2 py-0.5 rounded transition-colors text-[10px] mt-1 ${isEditable ? 'cursor-pointer hover:bg-white/50' : 'cursor-not-allowed opacity-80'}`}>
                                <input 
                                  type="checkbox"
                                  checked={isAchieved}
                                  disabled={!isEditable}
                                  onChange={(e) => toggleKpiAchieved(record.id, cat.id, e.target.checked)}
                                  className="w-3.5 h-3.5 text-indigo-600 rounded border-slate-300 focus:ring-indigo-500"
                                />
                                <span className="font-semibold text-slate-500 uppercase tracking-wider">Met Target</span>
                              </label>
                            </div>
                          ) : (
                            <span className="text-xs text-slate-400 italic">Not set</span>
                          )}
                        </td>
                      );
                    })}

                    <td className="p-3 text-right">
                      {isEditable ? (
                        <input
                          type="number"
                          min={0}
                          value={record.fineLate || ''}
                          onChange={(e) => updateRecord(record.id, 'fineLate', Number(e.target.value))}
                          className="w-20 text-right bg-transparent border-b border-slate-200 focus:border-rose-500 focus:outline-none font-semibold text-rose-600"
                        />
                      ) : (
                        <span className="font-semibold text-rose-600">{(record.fineLate || 0).toLocaleString()}</span>
                      )}
                    </td>
                    <td className="p-3 text-right">
                      {isEditable ? (
                        <input
                          type="number"
                          min={0}
                          value={record.fineAbsent || ''}
                          onChange={(e) => updateRecord(record.id, 'fineAbsent', Number(e.target.value))}
                          className="w-20 text-right bg-transparent border-b border-slate-200 focus:border-rose-500 focus:outline-none font-semibold text-rose-600"
                        />
                      ) : (
                        <span className="font-semibold text-rose-600">{(record.fineAbsent || 0).toLocaleString()}</span>
                      )}
                    </td>
                    <td className="p-3 text-right">
                      {isEditable ? (
                        <input
                          type="number"
                          min={0}
                          value={record.savingsDeduction || ''}
                          onChange={(e) => updateRecord(record.id, 'savingsDeduction', Number(e.target.value))}
                          className="w-20 text-right bg-transparent border-b border-slate-200 focus:border-amber-500 focus:outline-none font-semibold text-amber-600"
                        />
                      ) : (
                        <span className="font-semibold text-amber-600">{(record.savingsDeduction || 0).toLocaleString()}</span>
                      )}
                    </td>
                    <td className="p-3 text-right">
                      <span className="font-black text-emerald-600 text-base">{totalSalary.toLocaleString()}</span>
                    </td>
                    <td className="p-3">
                      {isEditable ? (
                        <input
                          type="text"
                          placeholder="Add notes..."
                          value={record.reviewFeedback || ''}
                          onChange={(e) => updateRecord(record.id, 'reviewFeedback', e.target.value)}
                          className="w-48 bg-transparent border-b border-slate-200 focus:border-indigo-500 focus:outline-none text-xs text-slate-600 placeholder:text-slate-300"
                        />
                      ) : (
                        <span className="text-xs text-slate-600 italic">{record.reviewFeedback || '—'}</span>
                      )}
                    </td>
                    <td className="p-3 text-center">
                      {record.isPaid ? (
                        <div className="inline-flex items-center gap-1.5">
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                            <Lock className="w-3 h-3" />
                            Paid
                          </span>
                          {isOwner && (
                            <button
                              type="button"
                              onClick={() => setPendingAction({ type: 'reopen_paid', record })}
                              className="p-1 text-slate-400 hover:text-amber-600 hover:bg-amber-50 rounded-lg transition-colors cursor-pointer"
                              title="Owner Override: Unlock Paid Payslip to Draft"
                            >
                              <Unlock className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      ) : canManagePayroll ? (
                        <button
                          type="button"
                          onClick={() => setPendingAction({ type: 'mark_paid', record, netSalary: totalSalary })}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-50 hover:bg-emerald-600 text-amber-800 hover:text-white border border-amber-200 hover:border-emerald-600 transition-colors cursor-pointer"
                          title="Confirm disbursement and lock payslip"
                        >
                          <span>Draft → Pay</span>
                        </button>
                      ) : (
                        <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-bold bg-amber-100 text-amber-800">
                          Draft
                        </span>
                      )}
                    </td>
                    <td className="p-3 text-center">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleExportPayslipPdf(record)}
                          className="text-slate-500 hover:text-indigo-600 p-1.5 rounded-lg hover:bg-indigo-50 transition-colors cursor-pointer"
                          title="Download Official PDF Payslip"
                        >
                          <FileText className="w-4 h-4" />
                        </button>
                        {canManagePayroll && (
                          <button
                            type="button"
                            onClick={() => requestDeletePayrollRow(record)}
                            disabled={record.isPaid}
                            className={`p-1.5 rounded-lg transition-colors ${
                              record.isPaid
                                ? 'text-slate-300 cursor-not-allowed'
                                : 'text-slate-400 hover:text-rose-500 hover:bg-rose-50 cursor-pointer'
                            }`}
                            title={record.isPaid ? 'Paid payslips are locked and cannot be deleted' : 'Delete draft payslip'}
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Confirmation Modal for Payroll State & Delete Guards */}
      {pendingAction && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl max-w-md w-full p-6 space-y-4 border border-slate-200 animate-in fade-in zoom-in-95 duration-200">
            <div className="flex items-start gap-3">
              <div className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 ${
                pendingAction.type === 'mark_paid'
                  ? 'bg-emerald-100 text-emerald-700'
                  : 'bg-rose-100 text-rose-600'
              }`}>
                {pendingAction.type === 'mark_paid' ? <CheckCircle2 className="w-5 h-5" /> : <AlertCircle className="w-5 h-5" />}
              </div>
              <div>
                <h3 className="text-base font-black text-slate-900">
                  {pendingAction.type === 'delete'
                    ? `Delete Draft Payslip (${pendingAction.record.period})?`
                    : pendingAction.type === 'mark_paid'
                      ? `Confirm Payroll Disbursement (${pendingAction.record.period})?`
                      : `Reopen Paid Payslip (${pendingAction.record.period})?`}
                </h3>
                <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                  {pendingAction.type === 'delete'
                    ? `This draft payslip for ${selectedStaff?.name || 'staff'} will be permanently removed.`
                    : pendingAction.type === 'mark_paid'
                      ? `Confirm net take-home payout of ${formatCurrency(pendingAction.netSalary, currencySymbol)} for ${selectedStaff?.name || 'staff'}. Once marked Paid, the payslip is locked against edits and deletion.`
                      : `Owner override: Reopening this Paid payslip back to Draft will allow salary adjustments${pendingAction.record.linkedExpenseId ? ' and reverse the linked Operating Expense voucher' : ''}.`}
                </p>
              </div>
            </div>

            {pendingAction.type === 'mark_paid' && pendingAction.netSalary > 0 && (
              <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-2xl space-y-3 text-xs">
                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={postExpenseOnPay}
                    onChange={(e) => setPostExpenseOnPay(e.target.checked)}
                    className="mt-0.5 w-4 h-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer"
                  />
                  <div>
                    <span className="font-bold text-slate-900 block">
                      Post to Operating Expenses &amp; P&amp;L (Staff Salary)
                    </span>
                    <span className="text-[11px] text-slate-500">
                      Automatically logs a Staff Salary voucher so Monthly/Annual Net Profit and Running Capital stay accurate.
                    </span>
                  </div>
                </label>

                {postExpenseOnPay && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-slate-200">
                    <div>
                      <label className="block text-[11px] font-bold text-slate-700 mb-1">Funding Source</label>
                      <select
                        value={payoutFundingSource}
                        onChange={(e) => {
                          const src = e.target.value as ExpenseFundingSource;
                          setPayoutFundingSource(src);
                          if (src === 'cash_drawer') setPayoutMethod('cash');
                        }}
                        className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-xl text-xs font-semibold text-slate-800"
                      >
                        <option value="revenue_cash">Revenue Cash / Bank Wallet</option>
                        <option value="cash_drawer">Counter Cash Drawer</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-[11px] font-bold text-slate-700 mb-1">Payment Channel</label>
                      <select
                        value={payoutFundingSource === 'cash_drawer' ? 'cash' : payoutMethod}
                        disabled={payoutFundingSource === 'cash_drawer'}
                        onChange={(e) => setPayoutMethod(e.target.value as PaymentMethod)}
                        className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-xl text-xs font-semibold text-slate-800 disabled:bg-slate-100 disabled:text-slate-500"
                      >
                        <option value="cash">Cash</option>
                        <option value="kpay">KBZPay (KPay)</option>
                        <option value="wave">Wave Money</option>
                        <option value="kbz">KBZ Direct</option>
                        <option value="aya">AYA Pay / Bank</option>
                        <option value="cb">CB Pay</option>
                        <option value="yoma">Yoma Bank</option>
                      </select>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setPendingAction(null)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmPendingAction}
                className={`px-4 py-2 text-white text-xs font-bold rounded-xl shadow-xs cursor-pointer ${
                  pendingAction.type === 'mark_paid'
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-rose-600 hover:bg-rose-700'
                }`}
              >
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}

      {/* KPI Incentive Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl max-w-lg w-full overflow-hidden border border-slate-200 animate-in fade-in zoom-in-95 duration-200">
            <div className="px-6 py-5 bg-gradient-to-r from-slate-900 to-indigo-950 text-white flex items-center justify-between">
              <div>
                <h3 className="text-lg font-black tracking-tight flex items-center gap-2">
                  Configure KPI Incentives
                  {!canManageKpi && (
                    <span className="text-[10px] bg-amber-400/20 text-amber-300 border border-amber-300/30 px-2 py-0.5 rounded-full font-bold">
                      View Only
                    </span>
                  )}
                </h3>
                <p className="text-xs text-indigo-200 mt-1">Set a fixed flat bonus for achieving target in a specific month.</p>
              </div>
              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                className="w-8 h-8 rounded-xl bg-white/10 hover:bg-white/20 flex items-center justify-center transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            
            <div className="p-6 space-y-5 max-h-[70vh] overflow-y-auto">
              {!canManageKpi && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl flex items-center gap-2 text-xs text-amber-900 font-medium">
                  <Lock className="w-4 h-4 text-amber-600 shrink-0" />
                  <span>
                    You have view-only access to KPI settings. Configuring incentive rates requires <strong>Configure Monthly Category KPIs</strong> permission.
                  </span>
                </div>
              )}

              {/* Date Picker Header */}
              <div className="flex items-center justify-between bg-indigo-50 p-4 rounded-2xl border border-indigo-100">
                <div className="flex items-center gap-2">
                  <Calendar className="w-5 h-5 text-indigo-600" />
                  <span className="font-bold text-indigo-900 text-sm">Target Month</span>
                </div>
                <input 
                  type="month"
                  value={kpiModalMonth}
                  onChange={handleModalMonthChange}
                  className="bg-white border border-indigo-200 text-indigo-900 font-bold px-3 py-1.5 rounded-xl shadow-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 text-sm cursor-pointer"
                />
              </div>

              <div className="space-y-3">
                {PRODUCT_CATEGORIES.map(cat => {
                  const isSelected = draftKpiSettings[cat.id]?.isSelected || false;
                  const rate = draftKpiSettings[cat.id]?.incentiveRate || 0;
                  
                  return (
                    <div key={cat.id} className={`p-4 rounded-2xl border transition-colors ${isSelected ? 'border-indigo-200 bg-indigo-50/50' : 'border-slate-200 bg-slate-50'}`}>
                      <div className="flex items-center justify-between">
                        <label className={`flex items-center gap-3 select-none flex-1 ${canManageKpi ? 'cursor-pointer' : 'cursor-not-allowed'}`}>
                          <input
                            type="checkbox"
                            checked={isSelected}
                            disabled={!canManageKpi}
                            onChange={() => toggleCategory(cat.id)}
                            className="w-5 h-5 text-indigo-600 rounded border-slate-300 focus:ring-indigo-500"
                          />
                          <span className={`font-bold text-sm ${isSelected ? 'text-indigo-900' : 'text-slate-700'}`}>
                            {cat.label}
                          </span>
                        </label>
                        
                        {isSelected && (
                          <div className="flex items-center gap-2 animate-in fade-in duration-200">
                            <span className="text-xs font-bold text-slate-500">Rate:</span>
                            <div className="relative">
                              <input
                                type="number"
                                min={0}
                                value={rate || ''}
                                disabled={!canManageKpi}
                                onChange={(e) => updateIncentiveRate(cat.id, Number(e.target.value))}
                                placeholder="0"
                                className={`w-[151px] pl-3 pr-8 py-1.5 text-sm font-black text-slate-900 bg-white border border-indigo-200 rounded-xl focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 focus:outline-none shadow-sm ${
                                  !canManageKpi ? 'bg-slate-100 cursor-not-allowed' : ''
                                }`}
                              />
                              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-slate-400 pointer-events-none">
                                {currencySymbol}
                              </span>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
            
            <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                className="px-4 py-2 font-bold text-sm text-slate-600 hover:bg-slate-200 rounded-xl transition-colors cursor-pointer"
              >
                Close
              </button>
              {canManageKpi && (
                <button
                  type="button"
                  onClick={handleSaveKpiSettings}
                  className="px-5 py-2 font-bold text-sm text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-xs flex items-center gap-2 transition-colors cursor-pointer"
                >
                  <Save className="w-4 h-4" />
                  Save Settings for {new Date(kpiModalMonth + '-01').toLocaleDateString('default', { month: 'short', year: 'numeric' })}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
