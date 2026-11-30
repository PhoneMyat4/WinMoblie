import React, { useState, useMemo, useEffect } from 'react';
import { 
  Users, 
  Truck, 
  Search, 
  Plus, 
  Phone, 
  Mail, 
  MapPin, 
  Star, 
  DollarSign, 
  Wrench, 
  CreditCard, 
  X, 
  Check,
  MessageSquare,
  Eye,
  ChevronRight,
  UserCheck,
  CalendarClock,
  Smartphone,
  Edit3,
  Trash2,
  AlertTriangle,
  CheckCircle2,
  ShieldAlert
} from 'lucide-react';
import { Customer, Supplier, ShopSettings, Sale, PreOrder, StaffUser, StaffRole, RolePermissions } from '../../types';
import { StorageService } from '../../utils/storage';
import { checkUserPermission } from '../../utils/permissionUtils';
import { formatCurrency, formatDate, toMmtDateString } from '../../utils/formatters';
import { openWhatsAppChat } from '../../utils/whatsapp';
import { CustomerDetailsView } from './CustomerDetailsView';

interface CustomersSuppliersProps {
  customers: Customer[];
  suppliers: Supplier[];
  sales?: Sale[];
  preOrders?: PreOrder[];
  settings: ShopSettings;
  currentStaffUser?: StaffUser | null;
  rolePermissions?: Record<StaffRole, RolePermissions>;
  onSaveCustomer: (customer: Customer) => void;
  onSaveSupplier: (supplier: Supplier) => void;
  onDeleteCustomer?: (id: string) => { success: boolean; error?: string };
  onDeleteSupplier?: (id: string) => { success: boolean; error?: string };
  onViewInvoice?: (sale: Sale) => void;
  initialSelectedCustomerId?: string;
}

export const CustomersSuppliers: React.FC<CustomersSuppliersProps> = ({
  customers,
  suppliers,
  sales = [],
  preOrders,
  settings,
  currentStaffUser,
  rolePermissions,
  onSaveCustomer,
  onSaveSupplier,
  onDeleteCustomer,
  onDeleteSupplier,
  onViewInvoice,
  initialSelectedCustomerId,
}) => {
  const [activeTab, setActiveTab] = useState<'customers' | 'suppliers'>('customers');
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(initialSelectedCustomerId || null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [customerFilter, setCustomerFilter] = useState<'all' | 'preorders' | 'loyalty' | 'credit_debt'>('all');
  const [creditDataTick, setCreditDataTick] = useState<number>(0);

  // Sync deep-link from Credit Sales or Notifications
  useEffect(() => {
    if (initialSelectedCustomerId) {
      setActiveTab('customers');
      setSelectedCustomerId(initialSelectedCustomerId);
    }
  }, [initialSelectedCustomerId]);

  useEffect(() => {
    const onDataUpdate = () => setCreditDataTick(t => t + 1);
    window.addEventListener('mobileshop_data_updated', onDataUpdate);
    return () => window.removeEventListener('mobileshop_data_updated', onDataUpdate);
  }, []);

  const canDeleteRecords = checkUserPermission(currentStaffUser, 'canDeleteRecords', rolePermissions);

  // Modals & Inline Feedback
  const [isCustomerModalOpen, setIsCustomerModalOpen] = useState<boolean>(false);
  const [isSupplierModalOpen, setIsSupplierModalOpen] = useState<boolean>(false);
  const [editingSupplier, setEditingSupplier] = useState<Supplier | null>(null);
  const [custError, setCustError] = useState<string | null>(null);
  const [supError, setSupError] = useState<string | null>(null);
  const [crmBanner, setCrmBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<{ type: 'customer' | 'supplier'; id: string; name: string } | null>(null);

  // Customer form
  const [custName, setCustName] = useState<string>('');
  const [custPhone, setCustPhone] = useState<string>('');
  const [custEmail, setCustEmail] = useState<string>('');
  const [custAddress, setCustAddress] = useState<string>('');
  const [custNrc, setCustNrc] = useState<string>('');
  const [custCreditLimit, setCustCreditLimit] = useState<number>(5000000);
  const [custGuarantorName, setCustGuarantorName] = useState<string>('');
  const [custGuarantorPhone, setCustGuarantorPhone] = useState<string>('');

  // Supplier form
  const [supName, setSupName] = useState<string>('');
  const [supContactPerson, setSupContactPerson] = useState<string>('');
  const [supPhone, setSupPhone] = useState<string>('');
  const [supEmail, setSupEmail] = useState<string>('');
  const [supAddress, setSupAddress] = useState<string>('');
  const [supBalanceDue, setSupBalanceDue] = useState<number>(0);

  const normalizePhone = (raw: string) => (raw || '').replace(/\D/g, '');

  const filteredCustomers = customers.filter(c => {
    const q = searchQuery.toLowerCase();
    return (
      c.name.toLowerCase().includes(q) ||
      c.phone.includes(q) ||
      (c.email && c.email.toLowerCase().includes(q)) ||
      (c.nrcNumber && c.nrcNumber.toLowerCase().includes(q))
    );
  });

  const filteredSuppliers = suppliers.filter(s => {
    const q = searchQuery.toLowerCase();
    const contact = s.contactPerson || s.name || '';
    return s.name.toLowerCase().includes(q) || s.phone.includes(q) || contact.toLowerCase().includes(q);
  });

  // Live Purchase Orders reconciliation for Suppliers Accounts Payable
  const allPurchases = useMemo(() => StorageService.getPurchases(), [creditDataTick]);
  const supplierApMap = useMemo(() => {
    const map = new Map<string, { poCount: number; unpaidPoCount: number; livePayable: number }>();
    suppliers.forEach(sup => {
      const supId = sup.id.toLowerCase();
      const supName = sup.name.trim().toLowerCase();
      let poCount = 0;
      let unpaidPoCount = 0;
      let livePayable = 0;

      allPurchases.forEach(po => {
        if (po.status === 'cancelled') return;
        const matches =
          (po.supplierId && po.supplierId.toLowerCase() === supId) ||
          (!po.supplierId && po.supplierName && po.supplierName.trim().toLowerCase() === supName);
        if (!matches) return;
        poCount++;
        const due = Math.max(0, Math.round(Number(po.balanceDue ?? ((po.grandTotal || 0) - (po.amountPaid || 0))) || 0));
        if (due > 0 && po.paymentStatus !== 'paid') {
          unpaidPoCount++;
          livePayable += due;
        }
      });

      map.set(sup.id, { poCount, unpaidPoCount, livePayable });
    });
    return map;
  }, [suppliers, allPurchases]);

  // Live Customer Net Spend & Visits computed from Sales (matching CustomerDetailsView)
  const customerSalesStatsMap = useMemo(() => {
    const map = new Map<string, { liveSpent: number; liveVisits: number; matchedAny: boolean }>();
    customers.forEach(cust => {
      const custId = cust.id.toLowerCase();
      const custPhone = normalizePhone(cust.phone);
      const custName = cust.name.trim().toLowerCase();
      let liveSpent = 0;
      let liveVisits = 0;
      let matchedAny = false;

      sales.forEach(s => {
        const matched = s.customerId
          ? s.customerId.toLowerCase() === custId
          : (custPhone && s.customerPhone && normalizePhone(s.customerPhone) === custPhone) ||
            (s.customerName && custName && custName !== 'walk-in customer' && s.customerName.trim().toLowerCase() === custName);

        if (!matched) return;
        matchedAny = true;
        if (s.status === 'voided' || s.status === 'refunded') return;
        const netTotal = Math.max(0, Math.round((Number(s.grandTotal) || 0) - (Number(s.totalRefundedAmount) || 0)));
        liveSpent += netTotal;
        liveVisits += 1;
      });

      map.set(cust.id, { liveSpent, liveVisits, matchedAny });
    });
    return map;
  }, [customers, sales]);

  const totalPayableToSuppliers = suppliers.reduce((sum, s) => {
    const ap = supplierApMap.get(s.id);
    const liveBalance = ap && ap.poCount > 0 ? ap.livePayable : (s.balanceDue ?? s.balancePayable ?? 0);
    return sum + liveBalance;
  }, 0);

  const totalCustomerLifetimeSpend = customers.reduce((sum, c) => {
    const stats = customerSalesStatsMap.get(c.id);
    return sum + (stats?.matchedAny ? stats.liveSpent : c.totalSpent);
  }, 0);

  // Live Credit Balance mapping to customers
  const allCreditSales = useMemo(() => StorageService.getCreditSales(), [creditDataTick]);
  const customerCreditMap = useMemo(() => {
    const map = new Map<string, number>();
    allCreditSales.forEach(c => {
      if (
        c.customerId &&
        c.status !== 'cancelled' &&
        c.status !== 'bad_debt' &&
        c.status !== 'paid' &&
        (c.remainingBalance || 0) > 0
      ) {
        map.set(c.customerId, (map.get(c.customerId) || 0) + (c.remainingBalance || 0));
      }
    });
    return map;
  }, [allCreditSales]);

  // Pre-orders mapping to customers (respect direct ID first; never match by name when another customerId is set)
  const allPreOrders = useMemo(() => preOrders || StorageService.getPreOrders(), [preOrders]);

  const customerPreOrdersMap = useMemo(() => {
    const map = new Map<string, PreOrder[]>();
    allPreOrders.forEach(po => {
      const directKey = po.customerId ? po.customerId.toLowerCase() : null;
      const phoneKey = po.customerPhone ? po.customerPhone.replace(/\D/g, '') : null;
      const nameKey = po.customerName ? po.customerName.trim().toLowerCase() : null;

      customers.forEach(cust => {
        const directMatches = Boolean(directKey && cust.id.toLowerCase() === directKey);
        const hasDifferentDirectId = Boolean(directKey && cust.id.toLowerCase() !== directKey);
        const matches =
          directMatches ||
          (!hasDifferentDirectId &&
            ((phoneKey && cust.phone && cust.phone.replace(/\D/g, '') === phoneKey) ||
              (nameKey && cust.name.trim().toLowerCase() === nameKey)));
        if (matches) {
          const existing = map.get(cust.id) || [];
          if (!existing.some(p => p.id === po.id)) {
            existing.push(po);
            map.set(cust.id, existing);
          }
        }
      });
    });
    return map;
  }, [allPreOrders, customers]);

  const totalPreOrdersCount = allPreOrders.length;
  const customersWithPreOrdersCount = customerPreOrdersMap.size;
  const customersWithDebtCount = useMemo(
    () => customers.filter(c => (customerCreditMap.get(c.id) ?? c.outstandingCreditBalance ?? 0) > 0).length,
    [customers, customerCreditMap]
  );

  const displayCustomers = useMemo(() => {
    return filteredCustomers.filter(c => {
      if (customerFilter === 'preorders') {
        const orders = customerPreOrdersMap.get(c.id);
        return orders && orders.length > 0;
      }
      if (customerFilter === 'loyalty') {
        return (c.loyaltyPoints || 0) > 0;
      }
      if (customerFilter === 'credit_debt') {
        const liveDebt = customerCreditMap.get(c.id) ?? c.outstandingCreditBalance ?? 0;
        return liveDebt > 0;
      }
      return true;
    });
  }, [filteredCustomers, customerFilter, customerPreOrdersMap, customerCreditMap]);

  const openAddCustomerModal = () => {
    setCustError(null);
    setCustName('');
    setCustPhone('');
    setCustEmail('');
    setCustAddress('');
    setCustNrc('');
    setCustCreditLimit(5000000);
    setCustGuarantorName('');
    setCustGuarantorPhone('');
    setIsCustomerModalOpen(true);
  };

  const handleSaveCustomer = (e: React.FormEvent) => {
    e.preventDefault();
    setCustError(null);
    const trimmedName = custName.trim();
    const trimmedPhone = custPhone.trim();
    if (!trimmedName || !trimmedPhone) {
      setCustError('Customer Name and Phone number are required.');
      return;
    }

    const normPhone = normalizePhone(trimmedPhone);
    if (normPhone) {
      const duplicate = customers.find(c => normalizePhone(c.phone) === normPhone);
      if (duplicate) {
        setCustError(`A customer with phone "${trimmedPhone}" already exists (${duplicate.name}). Please select or edit the existing profile.`);
        return;
      }
    }

    const newCust: Customer = {
      id: `cust-${Date.now()}`,
      name: trimmedName,
      phone: trimmedPhone,
      email: custEmail.trim() || undefined,
      address: custAddress.trim() || undefined,
      nrcNumber: custNrc.trim() || undefined,
      creditLimit: Math.max(0, Math.round(Number(custCreditLimit) || 5000000)),
      outstandingCreditBalance: 0,
      creditStatus: 'allowed',
      guarantorName: custGuarantorName.trim() || undefined,
      guarantorPhone: custGuarantorPhone.trim() || undefined,
      loyaltyPoints: 0,
      totalSpent: 0,
      totalVisits: 0,
      createdAt: toMmtDateString(new Date()),
    };

    onSaveCustomer(newCust);
    setIsCustomerModalOpen(false);
    setCrmBanner({ type: 'success', text: `Customer "${newCust.name}" registered.` });
  };

  const openAddSupplierModal = () => {
    setEditingSupplier(null);
    setSupError(null);
    setSupName('');
    setSupContactPerson('');
    setSupPhone('');
    setSupEmail('');
    setSupAddress('');
    setSupBalanceDue(0);
    setIsSupplierModalOpen(true);
  };

  const openEditSupplierModal = (sup: Supplier) => {
    setEditingSupplier(sup);
    setSupError(null);
    setSupName(sup.name);
    setSupContactPerson(sup.contactPerson || '');
    setSupPhone(sup.phone);
    setSupEmail(sup.email || '');
    setSupAddress(sup.address || '');
    setSupBalanceDue(sup.balanceDue ?? sup.balancePayable ?? 0);
    setIsSupplierModalOpen(true);
  };

  const handleSaveSupplier = (e: React.FormEvent) => {
    e.preventDefault();
    setSupError(null);
    const trimmedName = supName.trim();
    const trimmedPhone = supPhone.trim();
    if (!trimmedName || !trimmedPhone) {
      setSupError('Supplier Company Name and Phone number are required.');
      return;
    }

    const normPhone = normalizePhone(trimmedPhone);
    if (normPhone) {
      const duplicate = suppliers.find(
        s => s.id !== editingSupplier?.id && normalizePhone(s.phone) === normPhone
      );
      if (duplicate) {
        setSupError(`Another supplier (${duplicate.name}) already uses phone "${trimmedPhone}".`);
        return;
      }
    }

    const cleanBalance = Math.max(0, Math.round(Number(supBalanceDue) || 0));
    const supRecord: Supplier = {
      ...(editingSupplier || {}),
      id: editingSupplier ? editingSupplier.id : `sup-${Date.now()}`,
      name: trimmedName,
      contactPerson: supContactPerson.trim() || trimmedName,
      phone: trimmedPhone,
      email: supEmail.trim() || undefined,
      address: supAddress.trim() || undefined,
      balanceDue: cleanBalance,
      balancePayable: cleanBalance,
    };

    onSaveSupplier(supRecord);
    setIsSupplierModalOpen(false);
    setEditingSupplier(null);
    setCrmBanner({
      type: 'success',
      text: editingSupplier ? `Supplier "${supRecord.name}" updated.` : `Supplier "${supRecord.name}" added.`,
    });
  };

  const handleConfirmDelete = () => {
    if (!deleteConfirm) return;
    const result =
      deleteConfirm.type === 'customer'
        ? onDeleteCustomer
          ? onDeleteCustomer(deleteConfirm.id)
          : StorageService.deleteCustomer(deleteConfirm.id)
        : onDeleteSupplier
        ? onDeleteSupplier(deleteConfirm.id)
        : StorageService.deleteSupplier(deleteConfirm.id);

    if (!result.success) {
      setCrmBanner({ type: 'error', text: result.error || `Cannot delete ${deleteConfirm.type}.` });
    } else {
      setCrmBanner({
        type: 'success',
        text: `${deleteConfirm.type === 'customer' ? 'Customer' : 'Supplier'} "${deleteConfirm.name}" removed.`,
      });
    }
    setDeleteConfirm(null);
  };

  // Check if a customer details view is active
  if (selectedCustomerId) {
    const activeCustomer = customers.find(c => c.id === selectedCustomerId);
    if (activeCustomer) {
      return (
        <CustomerDetailsView
          customer={activeCustomer}
          customers={customers}
          sales={sales}
          preOrders={allPreOrders}
          settings={settings}
          currentStaffUser={currentStaffUser}
          rolePermissions={rolePermissions}
          onBack={() => setSelectedCustomerId(null)}
          onSelectCustomer={(id) => setSelectedCustomerId(id)}
          onSaveCustomer={onSaveCustomer}
          onViewInvoice={onViewInvoice}
        />
      );
    }
  }

  return (
    <div id="crm-screen" className="max-w-7xl mx-auto p-4 sm:p-6 lg:p-8 space-y-6">
      {crmBanner && (
        <div
          className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 text-xs ${
            crmBanner.type === 'error'
              ? 'bg-rose-50 border-rose-200 text-rose-900'
              : 'bg-emerald-50 border-emerald-200 text-emerald-900'
          }`}
        >
          <div className="flex items-center gap-2 font-semibold">
            {crmBanner.type === 'error' ? (
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            )}
            <span>{crmBanner.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setCrmBanner(null)}
            className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      
      {/* Top Banner KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs">
          <div className="flex items-center justify-between text-slate-500 text-xs font-semibold mb-1">
            <span>Registered Customers</span>
            <Users className="w-4 h-4 text-indigo-600" />
          </div>
          <p className="text-2xl font-black text-slate-900">{customers.length}</p>
          <p className="text-[11px] text-slate-500 mt-1">
            {formatCurrency(totalCustomerLifetimeSpend, settings.currencySymbol)} Lifetime Purchases
          </p>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs">
          <div className="flex items-center justify-between text-slate-500 text-xs font-semibold mb-1">
            <span>Pre-Order Bookings</span>
            <CalendarClock className="w-4 h-4 text-amber-500" />
          </div>
          <p className="text-2xl font-black text-amber-600">{totalPreOrdersCount}</p>
          <p className="text-[11px] text-slate-500 mt-1">
            {customersWithPreOrdersCount} Customer{customersWithPreOrdersCount !== 1 ? 's' : ''} with Pre-Orders
          </p>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs">
          <div className="flex items-center justify-between text-slate-500 text-xs font-semibold mb-1">
            <span>Wholesale Suppliers</span>
            <Truck className="w-4 h-4 text-blue-600" />
          </div>
          <p className="text-2xl font-black text-slate-900">{suppliers.length}</p>
          <p className="text-[11px] text-slate-500 mt-1">Phone distributors & parts vendors</p>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-2xs">
          <div className="flex items-center justify-between text-slate-500 text-xs font-semibold mb-1">
            <span>Total Accounts Payable</span>
            <DollarSign className="w-4 h-4 text-rose-600" />
          </div>
          <p className="text-2xl font-black text-rose-700">
            {formatCurrency(totalPayableToSuppliers, settings.currencySymbol)}
          </p>
          <p className="text-[11px] text-rose-600 mt-1 font-medium">Pending vendor payments</p>
        </div>
      </div>

      {/* Navigation Tabs & Search */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
        
        <div className="flex bg-slate-100 p-1 rounded-xl">
          <button
            onClick={() => setActiveTab('customers')}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer ${
              activeTab === 'customers' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Users className="w-4 h-4" />
            Customers ({customers.length})
          </button>

          <button
            onClick={() => setActiveTab('suppliers')}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer ${
              activeTab === 'suppliers' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Truck className="w-4 h-4" />
            Suppliers & Vendors ({suppliers.length})
          </button>
        </div>

        {/* Search */}
        <div className="flex items-center gap-2 w-full sm:w-auto">
          <div className="relative flex-1 sm:w-72">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={`Search ${activeTab}...`}
              className="w-full pl-9 pr-3 py-1.5 bg-white border border-slate-200 rounded-xl text-xs"
            />
          </div>

          <button
            type="button"
            onClick={() => (activeTab === 'customers' ? openAddCustomerModal() : openAddSupplierModal())}
            className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-xl shadow-xs shrink-0 cursor-pointer"
          >
            + Add {activeTab === 'customers' ? 'Customer' : 'Supplier'}
          </button>
        </div>

      </div>

      {/* CRM Filter Chips (for Customers) */}
      {activeTab === 'customers' && (
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setCustomerFilter('all')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
              customerFilter === 'all'
                ? 'bg-slate-900 text-white'
                : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
            }`}
          >
            All Customers ({customers.length})
          </button>

          <button
            type="button"
            onClick={() => setCustomerFilter('credit_debt')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
              customerFilter === 'credit_debt'
                ? 'bg-rose-600 text-white'
                : 'bg-white border border-slate-200 text-rose-700 hover:bg-rose-50'
            }`}
          >
            <CreditCard className="w-3.5 h-3.5" />
            With Credit Debt ({customersWithDebtCount})
          </button>

          <button
            type="button"
            onClick={() => setCustomerFilter('preorders')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
              customerFilter === 'preorders'
                ? 'bg-amber-600 text-white'
                : 'bg-white border border-slate-200 text-amber-700 hover:bg-amber-50'
            }`}
          >
            <CalendarClock className="w-3.5 h-3.5" />
            With Pre-Orders ({customersWithPreOrdersCount})
          </button>

          <button
            type="button"
            onClick={() => setCustomerFilter('loyalty')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
              customerFilter === 'loyalty'
                ? 'bg-indigo-600 text-white'
                : 'bg-white border border-slate-200 text-indigo-700 hover:bg-indigo-50'
            }`}
          >
            <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-500" />
            With Loyalty Points
          </button>
        </div>
      )}

      {/* Main CRM Tables */}
      {activeTab === 'customers' ? (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-2xs overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase tracking-wider">
                  <th className="py-3 px-4">Customer Name</th>
                  <th className="py-3 px-4">Phone / WhatsApp</th>
                  <th className="py-3 px-4 text-center">Pre-Orders</th>
                  <th className="py-3 px-4 text-right">Credit Debt</th>
                  <th className="py-3 px-4 text-right">Loyalty Points</th>
                  <th className="py-3 px-4 text-right">Total Spent</th>
                  <th className="py-3 px-4 text-center">Visits</th>
                  <th className="py-3 px-4 text-center">Active Repairs</th>
                  <th className="py-3 px-4 text-center">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {displayCustomers.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-8 text-center text-slate-400 font-medium">
                      No customers found matching the search / filter criteria.
                    </td>
                  </tr>
                ) : (
                  displayCustomers.map(cust => {
                    const custOrders = customerPreOrdersMap.get(cust.id) || [];
                    const hasActivePreOrder = custOrders.some(po => po.status === 'Pending' || po.status === 'Stock Arrived');
                    const liveDebt = customerCreditMap.get(cust.id) ?? cust.outstandingCreditBalance ?? 0;
                    const salesStats = customerSalesStatsMap.get(cust.id);
                    const displaySpent = salesStats?.matchedAny ? salesStats.liveSpent : cust.totalSpent;
                    const displayVisits = salesStats?.matchedAny ? salesStats.liveVisits : cust.totalVisits;

                    return (
                      <tr key={cust.id} className="hover:bg-slate-50/80 transition-colors">
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <button
                              type="button"
                              onClick={() => setSelectedCustomerId(cust.id)}
                              className="text-left font-bold text-slate-900 hover:text-indigo-600 transition-colors cursor-pointer group flex items-center gap-1.5"
                            >
                              <span className="group-hover:underline">{cust.name}</span>
                              <ChevronRight className="w-3.5 h-3.5 text-slate-400 group-hover:text-indigo-600 transition-transform group-hover:translate-x-0.5" />
                            </button>
                            {cust.creditStatus === 'blocked' && (
                              <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 text-[9px] font-black uppercase">
                                Credit Blocked
                              </span>
                            )}
                          </div>
                          {cust.email && <p className="text-[10px] text-slate-400">{cust.email}</p>}
                        </td>

                        <td className="py-3 px-4 font-mono font-medium text-slate-700">
                          {cust.phone}
                        </td>

                        <td className="py-3 px-4 text-center">
                          {custOrders.length > 0 ? (
                            <button
                              type="button"
                              onClick={() => setSelectedCustomerId(cust.id)}
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-bold cursor-pointer transition-colors ${
                                hasActivePreOrder
                                  ? 'bg-amber-50 text-amber-900 border-amber-300 hover:bg-amber-100'
                                  : 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200'
                              }`}
                            >
                              <CalendarClock className="w-3 h-3 text-amber-600" />
                              <span>{custOrders.length} Order{custOrders.length > 1 ? 's' : ''}</span>
                            </button>
                          ) : (
                            <span className="text-[11px] text-slate-300">—</span>
                          )}
                        </td>

                        <td className="py-3 px-4 text-right font-mono">
                          {liveDebt > 0 ? (
                            <span className="font-bold text-rose-600">
                              {formatCurrency(liveDebt, settings.currencySymbol)}
                            </span>
                          ) : (
                            <span className="text-[11px] text-slate-400">—</span>
                          )}
                        </td>

                        <td className="py-3 px-4 text-right">
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-bold text-[11px]">
                            <Star className="w-3 h-3 fill-amber-400 text-amber-500" />
                            {cust.loyaltyPoints} Pts
                          </span>
                        </td>

                        <td className="py-3 px-4 text-right font-black text-slate-900">
                          {formatCurrency(displaySpent, settings.currencySymbol)}
                        </td>

                        <td className="py-3 px-4 text-center font-semibold text-slate-600">
                          {displayVisits}
                        </td>

                        <td className="py-3 px-4 text-center">
                          {(cust.activeRepairsCount || 0) > 0 ? (
                            <span className="px-2 py-0.5 bg-blue-100 text-blue-800 text-[10px] font-bold rounded-full">
                              {cust.activeRepairsCount} Active
                            </span>
                          ) : (
                            <span className="text-[11px] text-slate-400">—</span>
                          )}
                        </td>

                        <td className="py-3 px-4 text-center">
                          <div className="flex items-center justify-center gap-1.5">
                            <button
                              type="button"
                              title="View Customer Details, History & Pre-Orders"
                              onClick={() => setSelectedCustomerId(cust.id)}
                              className="flex items-center gap-1 px-2.5 py-1.5 bg-indigo-50 hover:bg-indigo-600 text-indigo-700 hover:text-white rounded-lg text-[11px] font-bold transition-colors cursor-pointer"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              <span>Details</span>
                            </button>

                            <button
                              type="button"
                              title="Chat on WhatsApp"
                              onClick={() => openWhatsAppChat(cust.phone, `Hello ${cust.name}, thank you for choosing ${settings.shopName}!`)}
                              className="p-1.5 bg-emerald-50 text-emerald-700 hover:bg-emerald-600 hover:text-white rounded-lg transition-colors cursor-pointer"
                            >
                              <MessageSquare className="w-3.5 h-3.5" />
                            </button>

                            {canDeleteRecords && (
                              <button
                                type="button"
                                title="Delete Customer"
                                onClick={() => setDeleteConfirm({ type: 'customer', id: cust.id, name: cust.name })}
                                className="p-1.5 bg-rose-50 text-rose-600 hover:bg-rose-600 hover:text-white rounded-lg transition-colors cursor-pointer"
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
      ) : (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-2xs overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase tracking-wider">
                  <th className="py-3 px-4">Supplier Company</th>
                  <th className="py-3 px-4">Contact Representative</th>
                  <th className="py-3 px-4">Phone / Email</th>
                  <th className="py-3 px-4">Warehouse Address</th>
                  <th className="py-3 px-4 text-right">Account Balance Due</th>
                  <th className="py-3 px-4 text-center">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredSuppliers.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-slate-400 font-medium">
                      No suppliers match your search.
                    </td>
                  </tr>
                ) : (
                  filteredSuppliers.map(sup => {
                    const apInfo = supplierApMap.get(sup.id);
                    const displayBalance = apInfo && apInfo.poCount > 0
                      ? apInfo.livePayable
                      : (sup.balanceDue ?? sup.balancePayable ?? 0);

                    return (
                    <tr key={sup.id} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-3 px-4">
                        <p className="font-bold text-slate-900">{sup.name}</p>
                        {apInfo && apInfo.poCount > 0 && (
                          <div className="flex items-center gap-1.5 mt-0.5">
                            <span className="text-[10px] font-semibold text-slate-500">
                              {apInfo.poCount} PO{apInfo.poCount > 1 ? 's' : ''}
                            </span>
                            {apInfo.unpaidPoCount > 0 && (
                              <span className="px-1.5 py-0.2 rounded bg-rose-50 text-rose-700 border border-rose-200 text-[9px] font-bold">
                                {apInfo.unpaidPoCount} Unpaid
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 font-medium text-slate-700">
                        {sup.contactPerson || sup.name}
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-600">
                        <p>{sup.phone}</p>
                        {sup.email && <p className="text-[10px] text-slate-400">{sup.email}</p>}
                      </td>
                      <td className="py-3 px-4 text-slate-500 max-w-[200px] truncate">
                        {sup.address || '—'}
                      </td>
                      <td className="py-3 px-4 text-right font-black text-rose-700">
                        {formatCurrency(displayBalance, settings.currencySymbol)}
                      </td>
                      <td className="py-3 px-4 text-center">
                        <div className="flex items-center justify-center gap-1.5">
                          <button
                            type="button"
                            title="Edit Supplier"
                            onClick={() => openEditSupplierModal(sup)}
                            className="p-1.5 bg-slate-100 text-slate-700 hover:bg-slate-800 hover:text-white rounded-lg transition-colors cursor-pointer"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            title="Chat on WhatsApp"
                            onClick={() => openWhatsAppChat(sup.phone, `Hi ${sup.contactPerson}, regarding supply orders from ${settings.shopName}.`)}
                            className="p-1.5 bg-emerald-50 text-emerald-700 hover:bg-emerald-600 hover:text-white rounded-lg transition-colors cursor-pointer"
                          >
                            <MessageSquare className="w-3.5 h-3.5" />
                          </button>
                          {canDeleteRecords && (
                            <button
                              type="button"
                              title="Delete Supplier"
                              onClick={() => setDeleteConfirm({ type: 'supplier', id: sup.id, name: sup.name })}
                              className="p-1.5 bg-rose-50 text-rose-600 hover:bg-rose-600 hover:text-white rounded-lg transition-colors cursor-pointer"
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
      )}

      {/* Add Customer Modal */}
      {isCustomerModalOpen && (
        <div id="add-customer-modal-overlay" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-modal-backdrop overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full overflow-hidden border border-slate-200 animate-modal-content">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
              <h3 className="text-base font-bold text-slate-900">Add New Customer</h3>
              <button onClick={() => setIsCustomerModalOpen(false)} className="p-1 text-slate-400 hover:text-slate-600">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveCustomer} className="p-6 space-y-3 text-xs">
              {custError && (
                <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg text-rose-800 font-semibold flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{custError}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Customer Full Name *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. U Kyaw Zin"
                    value={custName}
                    onChange={(e) => setCustName(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">WhatsApp / Phone *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. 09-771234567"
                    value={custPhone}
                    onChange={(e) => setCustPhone(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">NRC / ID Number</label>
                  <input
                    type="text"
                    placeholder="e.g. 12/YAKANA(N)123456"
                    value={custNrc}
                    onChange={(e) => setCustNrc(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Credit Limit ({settings.currencySymbol})</label>
                  <input
                    type="number"
                    min="0"
                    value={custCreditLimit === 0 ? '' : custCreditLimit}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => setCustCreditLimit(parseFloat(e.target.value) || 0)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono font-bold"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Email Address</label>
                  <input
                    type="email"
                    placeholder="e.g. customer@example.com"
                    value={custEmail}
                    onChange={(e) => setCustEmail(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Address</label>
                  <input
                    type="text"
                    placeholder="Street, Township, City"
                    value={custAddress}
                    onChange={(e) => setCustAddress(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1 border-t border-slate-100">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Default Guarantor Name</label>
                  <input
                    type="text"
                    placeholder="Optional"
                    value={custGuarantorName}
                    onChange={(e) => setCustGuarantorName(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Guarantor Phone</label>
                  <input
                    type="text"
                    placeholder="09-xxxxxxxxx"
                    value={custGuarantorPhone}
                    onChange={(e) => setCustGuarantorPhone(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>
              </div>

              <div className="pt-3 border-t border-slate-200 flex justify-between items-center">
                <button
                  type="button"
                  onClick={() => setIsCustomerModalOpen(false)}
                  className="px-4 py-2 font-semibold text-slate-600 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl shadow-xs cursor-pointer"
                >
                  Save Customer
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Add / Edit Supplier Modal */}
      {isSupplierModalOpen && (
        <div id="add-supplier-modal-overlay" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-modal-backdrop">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full overflow-hidden border border-slate-200 animate-modal-content">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
              <h3 className="text-base font-bold text-slate-900">
                {editingSupplier ? 'Edit Supplier Profile' : 'Add Wholesale Supplier'}
              </h3>
              <button
                onClick={() => {
                  setIsSupplierModalOpen(false);
                  setEditingSupplier(null);
                }}
                className="p-1 text-slate-400 hover:text-slate-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveSupplier} className="p-6 space-y-3 text-xs">
              {supError && (
                <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg text-rose-800 font-semibold flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{supError}</span>
                </div>
              )}

              <div>
                <label className="block font-bold text-slate-700 mb-1">Company / Business Name *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Apex Mobile Wholesale Distributors"
                  value={supName}
                  onChange={(e) => setSupName(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Contact Person Name</label>
                <input
                  type="text"
                  placeholder="e.g. U Min Khant"
                  value={supContactPerson}
                  onChange={(e) => setSupContactPerson(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Phone Number *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. 09-xxxxxxxxx"
                    value={supPhone}
                    onChange={(e) => setSupPhone(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Email</label>
                  <input
                    type="email"
                    placeholder="vendor@example.com"
                    value={supEmail}
                    onChange={(e) => setSupEmail(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Warehouse / Office Address</label>
                <input
                  type="text"
                  placeholder="e.g. No. 45, Industrial Zone 2, Yangon"
                  value={supAddress}
                  onChange={(e) => setSupAddress(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  {editingSupplier ? 'Account Payable Balance' : 'Initial Balance Payable'} ({settings.currencySymbol})
                </label>
                <input
                  type="number"
                  min="0"
                  placeholder="0"
                  value={supBalanceDue === 0 ? '' : supBalanceDue}
                  onFocus={(e) => e.target.select()}
                  onClick={(e) => e.currentTarget.select()}
                  onChange={(e) => setSupBalanceDue(e.target.value === '' ? 0 : parseFloat(e.target.value) || 0)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg font-bold text-rose-700 font-mono"
                />
              </div>

              <div className="pt-3 border-t border-slate-200 flex justify-between items-center">
                <button
                  type="button"
                  onClick={() => {
                    setIsSupplierModalOpen(false);
                    setEditingSupplier(null);
                  }}
                  className="px-4 py-2 font-semibold text-slate-600 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold rounded-xl shadow-xs cursor-pointer"
                >
                  {editingSupplier ? 'Save Changes' : 'Save Supplier'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Safe Delete Confirmation Modal */}
      {deleteConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-modal-backdrop">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full overflow-hidden border border-slate-200 animate-modal-content">
            <div className="px-6 py-4 bg-rose-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldAlert className="w-5 h-5 text-rose-300" />
                <h3 className="text-sm font-bold">
                  Delete {deleteConfirm.type === 'customer' ? 'Customer' : 'Supplier'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setDeleteConfirm(null)}
                className="p-1 text-rose-200 hover:text-white rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 space-y-4 text-xs text-slate-700">
              <p>
                Are you sure you want to delete <strong>{deleteConfirm.name}</strong>? Records linked to active invoices, credit contracts, pre-orders, or purchase orders are automatically protected.
              </p>
              <div className="pt-2 border-t border-slate-200 flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setDeleteConfirm(null)}
                  className="px-4 py-2 font-bold text-slate-600 hover:text-slate-900 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmDelete}
                  className="px-5 py-2 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-xl cursor-pointer"
                >
                  Confirm Delete
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};
