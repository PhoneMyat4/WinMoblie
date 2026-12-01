/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { 
  Product, 
  Sale, 
  PurchaseRecord,
  ExpenseRecord,
  ExpenseCategoryItem,
  Customer, 
  Supplier, 
  CashDrawerRecord, 
  ShopSettings, 
  StaffUser,
  StaffRole,
  RolePermissions,
  StockAdjustment,
  StockAuditSession,
  PriceChangeRecord,
  PreOrder
} from './types';
import { StorageService } from './utils/storage';
import { isTabAccessibleForUser, getEffectiveUserPermissions } from './utils/permissionUtils';
import { checkStaffWorkingHoursAccess } from './utils/workingHours';
import { Navbar } from './components/Navbar';
import { Navigation, AppTab } from './components/Navigation';
import { Dashboard } from './components/dashboard/Dashboard';
import { PointOfSale } from './components/pos/PointOfSale';
import { PreOrdersManager } from './components/preorders/PreOrdersManager';
import { InventoryManager } from './components/inventory/InventoryManager';
import { DamageQuarantineManager } from './components/inventory/DamageQuarantineManager';
import { StockCheckManager } from './components/inventory/StockCheckManager';
import { ProductHistoryModal } from './components/inventory/ProductHistoryModal';
import { PurchasesManager } from './components/purchases/PurchasesManager';
import { ExpensesManager } from './components/expenses/ExpensesManager';
import { SaleHistoryManager } from './components/sales/SaleHistoryManager';
import { CustomersSuppliers } from './components/crm/CustomersSuppliers';
import { UserRolesManager } from './components/roles/UserRolesManager';
import { InvoiceCustomizer } from './components/invoice/InvoiceCustomizer';
import { CashDrawerManager } from './components/cash/CashDrawerManager';
import { CreditSalesManager } from './components/credit/CreditSalesManager';
import { DailyGrossProfitManager } from './components/financial/DailyGrossProfitManager';
import { PersonalFinanceManager } from './components/financial/PersonalFinanceManager';
import { SettingsManager } from './components/settings/SettingsManager';
import { ReportsManager } from './components/reports/ReportsManager';
import { TeamChatAndAnnouncementsHub } from './components/chat/TeamChatAndAnnouncementsHub';
import { RestrictedAccessView } from './components/common/RestrictedAccessView';
import { CashInOutModal } from './components/modals/CashInOutModal';
import { InvoicePrintModal } from './components/modals/InvoicePrintModal';
import { BarcodeLabelModal } from './components/modals/BarcodeLabelModal';
import { LoginScreen } from './components/auth/LoginScreen';
import { AiChatWidget } from './components/ai/AiChatWidget';
import { SocialMediaMarketing } from './components/marketing/SocialMediaMarketing';
import { StaffPayrollDashboard } from './components/payroll/StaffPayrollDashboard';
import { AuditLogManager } from './components/audit/AuditLogManager';
import { AuditLogger } from './utils/auditLogger';
import { BranchManager } from './components/branches/BranchManager';
import { StoreLocation } from './types';
import { useGlobalNewTabLinks } from './hooks/useGlobalNewTabLinks';
import { usePeriodicSync } from './hooks/usePeriodicSync';
import { FirebaseAuthService } from './services/firebaseAuthService';
import { firestoreSync } from './services/firestoreSyncService';
import { updateDocumentFavicon } from './utils/favicon';
import { LanguageProvider } from './context/LanguageContext';
import { Store } from 'lucide-react';

const VALID_TABS: AppTab[] = [
  'dashboard',
  'pos',
  'pre_orders',
  'reports',
  'inventory',
  'quarantine_rma',
  'stock_check',
  'purchases',
  'branches',
  'daily_profit',
  'monthly_profit',
  'personal_finance',
  'credit_sales',
  'expenses',
  'sales_history',
  'crm',
  'team_chat',
  'roles',
  'invoice_customizer',
  'cash_drawer',
  'settings',
  'social_marketing',
  'staff_payroll',
  'audit_logs'
];

function getInitialTab(): AppTab {
  if (typeof window === 'undefined') return 'dashboard';
  const searchParams = new URLSearchParams(window.location.search);
  const tabParam = searchParams.get('tab') as AppTab | null;
  if (tabParam && VALID_TABS.includes(tabParam)) {
    return tabParam;
  }
  const hash = window.location.hash.replace('#', '') as AppTab;
  if (hash && VALID_TABS.includes(hash)) {
    return hash;
  }
  return 'dashboard';
}

export default function App() {
  // Activate global new-tab link and button delegation
  useGlobalNewTabLinks();

  // Multi-tab synchronization and online connectivity state for header badge
  const syncInfo = usePeriodicSync();

  // Application Data State
  const [products, setProducts] = useState<Product[]>(StorageService.getProducts());
  const [sales, setSales] = useState<Sale[]>(StorageService.getSales());
  const [preOrders, setPreOrders] = useState<PreOrder[]>(StorageService.getPreOrders());
  const [preOrderToFulfillInPos, setPreOrderToFulfillInPos] = useState<PreOrder | null>(null);
  const [purchases, setPurchases] = useState<PurchaseRecord[]>(StorageService.getPurchases());
  const [expenses, setExpenses] = useState<ExpenseRecord[]>(StorageService.getExpenses());
  const [expenseCategories, setExpenseCategories] = useState<ExpenseCategoryItem[]>(StorageService.getExpenseCategories());
  const [customers, setCustomers] = useState<Customer[]>(StorageService.getCustomers());
  const [suppliers, setSuppliers] = useState<Supplier[]>(StorageService.getSuppliers());
  const [staffUsers, setStaffUsers] = useState<StaffUser[]>(StorageService.getStaffUsers());
  const [cashDrawer, setCashDrawer] = useState<CashDrawerRecord>(StorageService.getCashDrawer());
  const [stockAdjustments, setStockAdjustments] = useState<StockAdjustment[]>(StorageService.getStockAdjustments());
  const [priceChanges, setPriceChanges] = useState<PriceChangeRecord[]>(StorageService.getPriceChanges());
  const [stockAudits, setStockAudits] = useState<StockAuditSession[]>(StorageService.getStockAudits());
  const [settings, setSettings] = useState<ShopSettings>(StorageService.getSettings());
  const [rolePermissions, setRolePermissions] = useState<Record<StaffRole, RolePermissions>>(StorageService.getRolePermissions());
  const [locations, setLocations] = useState<StoreLocation[]>(() => StorageService.getLocations());
  const [activeLocationId, setActiveLocationId] = useState<string>(() => StorageService.getActiveLocationId());

  // Authentication & Terminal Lock State (Check both sessionStorage & localStorage for new-tab continuity)
  const [isLocked, setIsLocked] = useState<boolean>(() => {
    const isAuth = sessionStorage.getItem('mobileshop_session_auth') === 'true' || 
                   localStorage.getItem('mobileshop_auth_active') === 'true';
    return !isAuth;
  });

  // Authoritative First-Device Startup Hydration State (Waits for first Firestore snapshots before rendering POS UI)
  const [isStoreHydrated, setIsStoreHydrated] = useState<boolean>(() => {
    const hasLocalProducts = StorageService.getProducts().length > 0;
    const isAuth = sessionStorage.getItem('mobileshop_session_auth') === 'true' || 
                   localStorage.getItem('mobileshop_auth_active') === 'true';
    if (!isAuth) return true; // LoginScreen manages its own pre-auth state
    return hasLocalProducts || firestoreSync.isInitialHydrationComplete();
  });

  useEffect(() => {
    if (!isLocked && !isStoreHydrated) {
      return firestoreSync.onHydrationComplete(() => {
        setIsStoreHydrated(true);
      });
    }
  }, [isLocked, isStoreHydrated]);

  // UI Navigation State - initialized from URL parameters & browser history
  const [activeTab, setActiveTabState] = useState<AppTab>(getInitialTab);
  
  // Navigation stack depth tracking to power browser back/forward buttons
  const [navIndex, setNavIndex] = useState<number>(() => {
    if (typeof window !== 'undefined' && window.history.state && typeof window.history.state.index === 'number') {
      return window.history.state.index;
    }
    return 0;
  });
  const [maxNavIndex, setMaxNavIndex] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      const stored = sessionStorage.getItem('mobileshop_nav_max_index');
      if (stored !== null) {
        return Math.max(0, Number(stored) || 0);
      }
      if (window.history.state && typeof window.history.state.index === 'number') {
        return window.history.state.index;
      }
    }
    return 0;
  });

  const [selectedInvoiceToView, setSelectedInvoiceToView] = useState<Sale | null>(null);
  const [selectedCrmCustomerId, setSelectedCrmCustomerId] = useState<string | undefined>(undefined);
  const [cashDrawerError, setCashDrawerError] = useState<string | null>(null);
  const [historyModalProduct, setHistoryModalProduct] = useState<Product | null>(null);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState<boolean>(false);
  const [isAiChatOpen, setIsAiChatOpen] = useState<boolean>(false);

  // Initialize and ensure initial browser history state is recorded with current tab and index 0
  useEffect(() => {
    const currentParams = new URLSearchParams(window.location.search);
    const initialParam = currentParams.get('tab') as AppTab | null;
    const initialTab = initialParam && VALID_TABS.includes(initialParam) ? initialParam : activeTab;
    
    const url = new URL(window.location.href);
    if (!url.searchParams.get('tab')) {
      url.searchParams.set('tab', initialTab);
    }
    
    const currentState = window.history.state;
    const currentIdx = currentState && typeof currentState.index === 'number' ? currentState.index : 0;
    
    window.history.replaceState({ tab: initialTab, index: currentIdx }, '', url.toString());
    setNavIndex(currentIdx);
    setMaxNavIndex((prev) => Math.max(prev, currentIdx));
  }, []);

  // Update active tab with full browser history support
  // When a user selects a tab, window.history.pushState records the navigation in the browser stack
  const setActiveTab = useCallback((nextTabOrFn: AppTab | ((prev: AppTab) => AppTab), replace: boolean = false) => {
    setActiveTabState((prevTab) => {
      const nextTab = typeof nextTabOrFn === 'function' ? nextTabOrFn(prevTab) : nextTabOrFn;
      if (nextTab === prevTab) return prevTab;
      if (!VALID_TABS.includes(nextTab)) return prevTab;

      const url = new URL(window.location.href);
      url.searchParams.set('tab', nextTab);
      url.hash = '';

      setNavIndex((prevIndex) => {
        const nextIndex = replace ? prevIndex : prevIndex + 1;
        if (replace) {
          window.history.replaceState({ tab: nextTab, index: nextIndex }, '', url.toString());
        } else {
          window.history.pushState({ tab: nextTab, index: nextIndex }, '', url.toString());
          setMaxNavIndex(nextIndex);
          try {
            sessionStorage.setItem('mobileshop_nav_max_index', String(nextIndex));
          } catch {
            // ignore
          }
        }
        return nextIndex;
      });

      return nextTab;
    });
  }, []);

  // Support native browser Back/Forward buttons and keyboard shortcuts (Alt+Left, Alt+Right, PopStateEvent)
  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      let targetTab: AppTab = 'dashboard';
      let targetIndex: number | null = null;

      if (event.state && typeof event.state.tab === 'string' && VALID_TABS.includes(event.state.tab as AppTab)) {
        targetTab = event.state.tab as AppTab;
        if (typeof event.state.index === 'number') {
          targetIndex = event.state.index;
        }
      } else {
        const params = new URLSearchParams(window.location.search);
        const tabParam = params.get('tab') as AppTab | null;
        if (tabParam && VALID_TABS.includes(tabParam)) {
          targetTab = tabParam;
        }
      }

      // Close open modal overlays on history pop to avoid floating over different tab views
      setSelectedInvoiceToView(null);
      setHistoryModalProduct(null);
      setCashInOutModalType(null);
      setBarcodeModalProduct(null);

      // Directly update tab state without calling pushState (since browser already updated its stack)
      setActiveTabState(targetTab);

      if (targetIndex !== null) {
        setNavIndex(targetIndex);
      } else {
        setNavIndex((prev) => Math.max(0, prev - 1));
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const canGoBack = navIndex > 0;
  const canGoForward = navIndex < maxNavIndex;

  useEffect(() => {
    if (activeTab !== 'crm' && selectedCrmCustomerId !== undefined) {
      setSelectedCrmCustomerId(undefined);
    }
  }, [activeTab, selectedCrmCustomerId]);

  // Security enforcement: purge any legacy client-stored AI API keys from localStorage
  useEffect(() => {
    try {
      const storedSettings = StorageService.getSettings();
      if (storedSettings?.secrets && ((storedSettings.secrets as any).openAiApiKey || (storedSettings.secrets as any).geminiApiKey)) {
        delete (storedSettings.secrets as any).openAiApiKey;
        delete (storedSettings.secrets as any).geminiApiKey;
        StorageService.saveSettings(storedSettings);
        setSettings(StorageService.getSettings());
      }
    } catch {
      // ignore
    }
  }, []);

  // Real-time browser tab favicon synchronization
  useEffect(() => {
    updateDocumentFavicon(settings.faviconUrl || settings.logoUrl);
  }, [settings.faviconUrl, settings.logoUrl]);

  // Global Quick Modal Triggers
  const [cashInOutModalType, setCashInOutModalType] = useState<'in' | 'out' | null>(null);
  const [barcodeModalProduct, setBarcodeModalProduct] = useState<{ product: Product; imei?: string } | null>(null);

  // Sync state on Storage & Cross-tab updates
  useEffect(() => {
    const handleStorageUpdate = () => {
      setProducts(StorageService.getProducts());
      setSales(StorageService.getSales());
      setPurchases(StorageService.getPurchases());
      setExpenses(StorageService.getExpenses());
      setExpenseCategories(StorageService.getExpenseCategories());
      setCustomers(StorageService.getCustomers());
      setSuppliers(StorageService.getSuppliers());
      setStaffUsers(StorageService.getStaffUsers());
      setCashDrawer(StorageService.getCashDrawer());
      setPreOrders(StorageService.getPreOrders());
      setStockAdjustments(StorageService.getStockAdjustments());
      setPriceChanges(StorageService.getPriceChanges());
      setStockAudits(StorageService.getStockAudits());
      setSettings(prev => {
        const next = StorageService.getSettings();
        return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
      });
      setRolePermissions(prev => {
        const next = StorageService.getRolePermissions();
        return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
      });
      setLocations(StorageService.getLocations());
      setActiveLocationId(StorageService.getActiveLocationId());

      // Sync auth & lock status across tabs
      const isAuth = sessionStorage.getItem('mobileshop_session_auth') === 'true' || 
                     localStorage.getItem('mobileshop_auth_active') === 'true';
      setIsLocked(!isAuth);
    };

    const handleLocationChange = () => {
      setActiveLocationId(StorageService.getActiveLocationId());
      setLocations(StorageService.getLocations());
      setProducts(StorageService.getProducts());
    };

    // Initialize Firebase Auth & Realtime synchronization if authenticated
    FirebaseAuthService.init();

    // Automatically purge ALL demonstration mock data (sales, purchases, expenses, announcements, staff, drawer, etc.)
    StorageService.purgeAllMockData(true);
    setSales(StorageService.getSales());
    setPurchases(StorageService.getPurchases());
    setExpenses(StorageService.getExpenses());
    setCustomers(StorageService.getCustomers());
    setSuppliers(StorageService.getSuppliers());
    setStaffUsers(StorageService.getStaffUsers());
    setCashDrawer(StorageService.getCashDrawer());

    const isInitiallyAuth = sessionStorage.getItem('mobileshop_session_auth') === 'true' || 
                            localStorage.getItem('mobileshop_auth_active') === 'true';
    if (isInitiallyAuth) {
      firestoreSync.startRealtimeSync();
    }

    const unsubAuth = FirebaseAuthService.onAuthChanged((fbUser) => {
      const isAuthNow =
        sessionStorage.getItem('mobileshop_session_auth') === 'true' ||
        localStorage.getItem('mobileshop_auth_active') === 'true';
      if (fbUser && isAuthNow) {
        firestoreSync.startRealtimeSync();
      }
    });

    window.addEventListener('mobileshop_data_updated', handleStorageUpdate);
    window.addEventListener('storage', handleStorageUpdate);
    window.addEventListener('mobileshop_location_changed', handleLocationChange);
    return () => {
      unsubAuth();
      window.removeEventListener('mobileshop_data_updated', handleStorageUpdate);
      window.removeEventListener('storage', handleStorageUpdate);
      window.removeEventListener('mobileshop_location_changed', handleLocationChange);
      firestoreSync.stopRealtimeSync();
    };
  }, []);

  // Compute live badges
  const lowStockCount = useMemo(() => {
    if (!Array.isArray(products)) return 0;
    return products.filter(p => {
      if (!p) return false;
      const stock = Number(p.stock) || 0;
      const min = typeof p.minStockAlert === 'number' ? p.minStockAlert : 0;
      return min > 0 ? stock <= min : stock <= 0;
    }).length;
  }, [products]);

  const quarantinedCount = useMemo(() => {
    try {
      const logs = StorageService.getDamageLogs();
      if (!Array.isArray(logs)) return 0;
      return logs.filter(l => l && l.status === 'Quarantined').length;
    } catch {
      return 0;
    }
  }, [products]);

  // Handlers for Authentication & Lock
  const handleLoginSuccess = (user: StaffUser) => {
    setIsLocked(false);
    sessionStorage.setItem('mobileshop_session_auth', 'true');
    localStorage.setItem('mobileshop_auth_active', 'true');
    const currentLatest = StorageService.getSettings();
    const updated = {
      ...currentLatest,
      currentStaffId: user.id,
      currentStaffName: user.name,
      currentStaffRole: user.role,
    };
    StorageService.saveSettings(updated, false);
    setSettings(updated);

    // Audit log login event
    AuditLogger.logAuth('AUTH_LOGIN', user, `Staff signed in: ${user.name} (${user.role})`);

    // Start real-time Firestore database synchronization
    firestoreSync.startRealtimeSync();

    // If Cashier logs in and no specific tab in URL, redirect to POS
    const params = new URLSearchParams(window.location.search);
    if (!params.get('tab')) {
      if (user.role === 'Cashier') {
        setActiveTab('pos');
      } else if (user.role === 'Inventory_Staff') {
        setActiveTab('inventory');
      }
    }

    if (!isTabAccessibleForUser(activeTab, user, rolePermissions)) {
      const fallbackTab: AppTab = isTabAccessibleForUser('dashboard', user, rolePermissions)
        ? 'dashboard'
        : isTabAccessibleForUser('pos', user, rolePermissions)
          ? 'pos'
          : isTabAccessibleForUser('inventory', user, rolePermissions)
            ? 'inventory'
            : 'sales_history';
      setActiveTab(fallbackTab);
    }
  };

  const handleLockTerminal = () => {
    AuditLogger.logAuth('TERMINAL_LOCK', currentActiveUser, `Terminal locked by ${currentActiveUser.name}`);
    setIsLocked(true);
    sessionStorage.removeItem('mobileshop_session_auth');
    localStorage.removeItem('mobileshop_auth_active');
    FirebaseAuthService.logout();
    firestoreSync.stopRealtimeSync();
  };

  const handleLogout = () => {
    AuditLogger.logAuth('AUTH_LOGOUT', currentActiveUser, `Staff logged out: ${currentActiveUser.name}`);
    setIsLocked(true);
    sessionStorage.removeItem('mobileshop_session_auth');
    localStorage.removeItem('mobileshop_auth_active');
    FirebaseAuthService.logout();
    firestoreSync.stopRealtimeSync();

    // Clear session staff identity from local settings so next session requires clean authentication
    const currentLatest = StorageService.getSettings();
    const updated = {
      ...currentLatest,
      currentStaffId: '',
      currentStaffName: '',
      currentStaffRole: 'Cashier' as const,
    };
    StorageService.saveSettings(updated, true);
    setSettings(updated);
  };

  // Handlers
  const handleClearActivePreOrder = useCallback(() => {
    setPreOrderToFulfillInPos(null);
  }, []);

  const handleCompleteSale = (newSale: Sale, updatedProducts: Product[], updatedCustomer?: Customer, cloudCommitted?: boolean) => {
    const shouldSyncFallback = !cloudCommitted;
    const saleToSave: Sale = {
      ...newSale,
      syncState: cloudCommitted ? 'synced' : 'pending',
    };
    StorageService.saveSale(saleToSave, shouldSyncFallback);
    StorageService.saveProducts(updatedProducts, false);
    if (updatedCustomer) {
      StorageService.saveCustomer(updatedCustomer, false);
    }
    if (shouldSyncFallback) {
      AuditLogger.logSale(saleToSave, currentActiveUser, false);
    }
    setSelectedInvoiceToView(saleToSave);
  };

  const handleSaveProduct = (prod: Product) => {
    const existedBefore = StorageService.getProducts().some(p => p.id === prod.id);
    const result = StorageService.saveProduct(prod);
    if (result && !result.success) {
      return;
    }
    setProducts(StorageService.getProducts());
    AuditLogger.logInventory(
      existedBefore ? 'PRODUCT_UPDATED' : 'PRODUCT_CREATED',
      `${existedBefore ? 'Updated' : 'Created'} product: ${prod.name} (SKU: ${prod.sku || '-'})`,
      currentActiveUser,
      {
        targetId: prod.id,
        targetName: prod.name,
        newValue: prod.stock,
        amount: prod.sellingPrice,
      }
    );
  };

  const handleBulkSaveProducts = (newProducts: Product[], mergeWithExisting: boolean) => {
    StorageService.bulkSaveProducts(newProducts, mergeWithExisting);
    setProducts(StorageService.getProducts());
    AuditLogger.logInventory('BULK_IMPORT', `Bulk updated ${newProducts.length} products`, currentActiveUser);
  };

  const handleDeleteProduct = (id: string) => {
    const existing = StorageService.getProducts().find(p => p.id === id);
    StorageService.deleteProduct(id);
    setProducts(StorageService.getProducts());
    AuditLogger.logInventory('PRODUCT_DELETED', `Deleted product: ${existing?.name || id}`, currentActiveUser, {
      targetId: id,
      targetName: existing?.name,
    });
  };

  const handleClearAllProducts = () => {
    StorageService.clearAllProducts();
    setProducts([]);
    AuditLogger.logInventory('PRODUCT_DELETED', 'Cleared all inventory products', currentActiveUser);
  };

  const handleStockAdjustment = (adj: StockAdjustment) => {
    StorageService.adjustStock(adj);
    setProducts(StorageService.getProducts());
    AuditLogger.logInventory(
      'STOCK_ADJUSTED',
      `Stock adjusted for ${adj.productName}: ${adj.quantityChange > 0 ? '+' : ''}${adj.quantityChange} (${adj.reason})`,
      currentActiveUser,
      {
        targetId: adj.productId,
        targetName: adj.productName,
        previousValue: adj.previousStock,
        newValue: adj.newStock,
        quantityChange: adj.quantityChange,
        reason: adj.reason
      }
    );
  };

  const handleSavePurchase = (purchase: PurchaseRecord) => {
    StorageService.savePurchase(purchase);
    AuditLogger.log({
      actionType: purchase.status === 'received' ? 'PURCHASE_RECEIVED' : 'PURCHASE_CREATED',
      category: 'purchases',
      severity: 'success',
      summary: `Supplier purchase order ${purchase.status === 'received' ? 'received' : 'saved'}: ${purchase.purchaseOrderNumber || purchase.id} from ${purchase.supplierName}`,
      details: {
        targetId: purchase.id,
        supplierName: purchase.supplierName,
        invoiceNumber: purchase.purchaseOrderNumber,
        amount: purchase.grandTotal
      },
      staffUser: currentActiveUser
    });
  };

  const handleDeletePurchase = (id: string) => {
    StorageService.deletePurchase(id);
    AuditLogger.log({
      actionType: 'PURCHASE_DELETED',
      category: 'purchases',
      severity: 'danger',
      summary: `Deleted purchase record ID: ${id}`,
      details: { targetId: id },
      staffUser: currentActiveUser
    });
  };

  const handleSaveStockAudit = (audit: StockAuditSession) => {
    StorageService.saveStockAudit(audit);
    setStockAudits(StorageService.getStockAudits());
    AuditLogger.logInventory(
      'STOCK_AUDIT_SAVED',
      `Saved stock audit session: ${audit.auditNumber || audit.title || audit.id}`,
      currentActiveUser,
      { targetId: audit.id, targetName: audit.auditNumber || audit.title }
    );
  };

  const handleReconcileStockAudit = (auditId: string, staffName?: string, options?: { includeUncounted?: boolean }) => {
    const actor = staffName || currentActiveUser?.name || settings.currentStaffName || 'Admin';
    const res = StorageService.reconcileStockAudit(auditId, actor, options);
    if (res.success) {
      setProducts(StorageService.getProducts());
      setStockAudits(StorageService.getStockAudits());
      AuditLogger.logInventory(
        'STOCK_AUDIT_RECONCILED',
        `Reconciled stock audit discrepancies for session ${auditId} (${res.adjustedCount || 0} item(s) adjusted by ${actor})`,
        currentActiveUser,
        { targetId: auditId }
      );
    }
    return res;
  };

  const handleDeleteStockAudit = (auditId: string) => {
    const res = StorageService.deleteStockAudit(auditId);
    if (res.success) {
      setStockAudits(StorageService.getStockAudits());
      AuditLogger.logInventory('STOCK_AUDIT_DELETED', `Deleted stock audit session ${auditId}`, currentActiveUser, { targetId: auditId });
    }
    return res;
  };

  const handleSaveExpense = (exp: ExpenseRecord) => {
    StorageService.saveExpense(exp);
    setExpenses(StorageService.getExpenses());
    setCashDrawer(StorageService.getCashDrawer());
    AuditLogger.logExpense('EXPENSE_RECORDED', `Logged expense: ${exp.title} (${exp.category}) - ${exp.amount.toLocaleString()} Ks`, currentActiveUser, {
      targetId: exp.id,
      invoiceNumber: exp.voucherNumber,
      amount: exp.amount
    });
  };

  const handleDeleteExpense = (id: string) => {
    const res = StorageService.deleteExpense(id);
    if (res.success) {
      setExpenses(StorageService.getExpenses());
      setCashDrawer(StorageService.getCashDrawer());
      AuditLogger.logExpense('EXPENSE_DELETED', `Deleted expense voucher ID: ${id}`, currentActiveUser, { targetId: id });
    }
  };

  const handleSaveExpenseCategory = (cat: ExpenseCategoryItem) => {
    StorageService.saveExpenseCategory(cat);
  };

  const handleDeleteExpenseCategory = (id: string, reassignToId?: string) => {
    if (reassignToId) {
      const currentExpenses = StorageService.getExpenses();
      const updated = currentExpenses.map(e => e.category === id ? { ...e, category: reassignToId } : e);
      StorageService.saveExpenses(updated);
    }
    StorageService.deleteExpenseCategory(id);
  };

  const handleResetExpenseCategories = () => {
    StorageService.resetExpenseCategories();
  };

  const handleRefundSale = async (saleId: string, reason: string, staffName: string) => {
    const activeRole = currentActiveUser?.role || settings.currentStaffRole;
    if (activeRole !== 'Owner' && activeRole !== 'Manager') {
      return { success: false, error: 'Manager or Owner approval is required to process refunds.' };
    }
    const sale = StorageService.getSales().find(s => s.id === saleId);
    if (sale) {
      const getRawLineNet = (item: any) => {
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

      const itemsToRefund = sale.items.map((item, idx) => {
        const returnableQty = item.quantity - (item.refundedQuantity || 0);
        const rawNet = getRawLineNet(item);
        const effectiveLineNet =
          sumOfLineNets > 0 && invoiceCap < sumOfLineNets
            ? Math.round((rawNet * invoiceCap) / sumOfLineNets)
            : rawNet;
        const unitFinal = item.quantity > 0 ? effectiveLineNet / item.quantity : item.unitPrice;
        return {
          lineIndex: idx,
          productId: item.productId,
          name: item.name,
          quantity: Math.max(0, returnableQty),
          unitPrice: item.unitPrice,
          finalPrice: effectiveLineNet,
          refundAmount: Math.round(Math.max(0, returnableQty) * unitFinal),
          imei: item.imei,
          imei2: item.imei2,
        };
      }).filter(i => i.quantity > 0);
      const totalRefundAmount = itemsToRefund.reduce((sum, i) => sum + i.refundAmount, 0);

      const res = await firestoreSync.executeAtomicRefundTransaction({
        saleId,
        itemsToRefund,
        reason,
        refundMethod: sale.paymentMethod || 'cash',
        restockItems: true,
        totalRefundAmount,
        staffName,
      });
      if (!res.success) {
        console.warn('[App] Refund failed:', res.error);
        return { success: false, error: res.error || 'Refund failed due to a cloud validation conflict.' };
      }
    } else {
      StorageService.refundSale(saleId, reason, staffName);
    }
    setCashDrawer(StorageService.getCashDrawer());
    setSales(StorageService.getSales());
    setProducts(StorageService.getProducts());
    return { success: true };
  };

  const handleProcessItemRefund = async (params: {
    saleId: string;
    itemsToRefund: {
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
    refundFundingSource?: 'cash_drawer' | 'digital_cash_pool';
    refundMethod: string;
    digitalChannel?: string;
    restockItems: boolean;
    quarantineDefectiveItems?: boolean;
    totalRefundAmount: number;
    staffName: string;
    notes?: string;
  }): Promise<{ success: boolean; error?: string }> => {
    const activeRole = currentActiveUser?.role || settings.currentStaffRole;
    if (activeRole !== 'Owner' && activeRole !== 'Manager') {
      return { success: false, error: 'Manager or Owner approval is required to process refunds.' };
    }
    const res = await firestoreSync.executeAtomicRefundTransaction(params);
    if (!res.success) {
      return { success: false, error: res.error || 'Refund failed due to a cloud validation conflict.' };
    }
    // Refresh live cash drawer state so UI reacts immediately
    setCashDrawer(StorageService.getCashDrawer());
    setSales(StorageService.getSales());
    setProducts(StorageService.getProducts());
    const updatedInvoice = StorageService.getSales().find(s => s.id === params.saleId);
    if (updatedInvoice && selectedInvoiceToView?.id === params.saleId) {
      setSelectedInvoiceToView(updatedInvoice);
    }
    return { success: true };
  };

  const handleDeleteSale = (saleId: string, options?: { restockItems?: boolean }) => {
    const activeRole = currentActiveUser?.role || settings.currentStaffRole;
    if (activeRole !== 'Owner' && activeRole !== 'Manager') {
      return { success: false, deletedIds: [], blockedInvoices: [], error: 'Only a Manager or Owner can delete sale records.' };
    }
    const existingSale = StorageService.getSales().find(s => s.id === saleId);
    const result = StorageService.deleteSale(saleId, {
      restockItems: options?.restockItems,
      staffName: currentActiveUser?.name || 'Owner',
    }, true);
    if (result.deletedIds.length > 0) {
      const deletedSet = new Set(result.deletedIds);
      setSales(prev => prev.filter(s => !deletedSet.has(s.id)));
      setProducts(StorageService.getProducts());
      AuditLogger.log({
        actionType: 'SALE_DELETED',
        category: 'sales',
        severity: 'danger',
        summary: `Deleted sale record #${existingSale?.invoiceNumber || saleId}${options?.restockItems ? ' (items restocked)' : ''}`,
        details: {
          targetId: saleId,
          invoiceNumber: existingSale?.invoiceNumber,
          amount: existingSale?.grandTotal,
          customerName: existingSale?.customerName,
        },
        staffUser: currentActiveUser,
      });
    }
    return result;
  };

  const handleDeleteSales = (saleIds: string[], options?: { restockItems?: boolean }) => {
    const activeRole = currentActiveUser?.role || settings.currentStaffRole;
    if (activeRole !== 'Owner' && activeRole !== 'Manager') {
      return { success: false, deletedIds: [], blockedInvoices: [], error: 'Only a Manager or Owner can delete sale records.' };
    }
    const result = StorageService.deleteSales(saleIds, {
      restockItems: options?.restockItems,
      staffName: currentActiveUser?.name || 'Owner',
    }, true);
    if (result.deletedIds.length > 0) {
      const deletedSet = new Set(result.deletedIds);
      setSales(prev => prev.filter(s => !deletedSet.has(s.id)));
      setProducts(StorageService.getProducts());
      AuditLogger.log({
        actionType: 'SALE_DELETED',
        category: 'sales',
        severity: 'danger',
        summary: `Bulk deleted ${result.deletedIds.length} sale record(s)${options?.restockItems ? ' (items restocked)' : ''}`,
        details: {
          notes: `Deleted IDs: ${result.deletedIds.slice(0, 10).join(', ')}`,
        },
        staffUser: currentActiveUser,
      });
    }
    return result;
  };

  const handleSaveCustomer = (cust: Customer) => {
    StorageService.saveCustomer(cust);
    setCustomers(StorageService.getCustomers());
    AuditLogger.log({
      actionType: 'CUSTOMER_UPDATED',
      category: 'sales',
      severity: 'info',
      summary: `Saved customer profile: ${cust.name} (${cust.phone || 'No phone'})`,
      details: { targetId: cust.id, targetName: cust.name, customerName: cust.name },
      staffUser: currentActiveUser,
    });
  };

  const handleDeleteCustomer = (id: string): { success: boolean; error?: string } => {
    const existing = StorageService.getCustomers().find(c => c.id === id);
    const res = StorageService.deleteCustomer(id);
    if (res.success) {
      setCustomers(StorageService.getCustomers());
      AuditLogger.log({
        actionType: 'CUSTOMER_DELETED',
        category: 'sales',
        severity: 'warning',
        summary: `Deleted customer profile: ${existing?.name || id}`,
        details: { targetId: id, targetName: existing?.name },
        staffUser: currentActiveUser,
      });
    }
    return res;
  };

  const handleSaveSupplier = (sup: Supplier) => {
    StorageService.saveSupplier(sup);
    setSuppliers(StorageService.getSuppliers());
    AuditLogger.log({
      actionType: 'SUPPLIER_UPDATED',
      category: 'purchases',
      severity: 'info',
      summary: `Saved supplier profile: ${sup.name}`,
      details: { targetId: sup.id, targetName: sup.name, supplierName: sup.name },
      staffUser: currentActiveUser,
    });
  };

  const handleDeleteSupplier = (id: string): { success: boolean; error?: string } => {
    const existing = StorageService.getSuppliers().find(s => s.id === id);
    const res = StorageService.deleteSupplier(id);
    if (res.success) {
      setSuppliers(StorageService.getSuppliers());
      AuditLogger.log({
        actionType: 'SUPPLIER_DELETED',
        category: 'purchases',
        severity: 'warning',
        summary: `Deleted supplier record: ${existing?.name || id}`,
        details: { targetId: id, targetName: existing?.name },
        staffUser: currentActiveUser,
      });
    }
    return res;
  };

  const handleSaveStaffUser = (user: StaffUser) => {
    StorageService.saveStaffUser(user);
    const updated = StorageService.getStaffUsers();
    setStaffUsers(updated);
    AuditLogger.logSecurity('STAFF_UPDATED', `Updated staff account: ${user.name} (${user.role})`, currentActiveUser, {
      targetId: user.id,
      targetName: user.name
    });
  };

  const handleDeleteStaffUser = (id: string): { success: boolean; error?: string } => {
    const res = StorageService.deleteStaffUser(id, true, currentActiveUser.id);
    if (!res.success) {
      return res;
    }
    const updated = StorageService.getStaffUsers();
    setStaffUsers(updated);
    AuditLogger.logSecurity('STAFF_DELETED', `Deleted staff account ID: ${id}`, currentActiveUser, {
      targetId: id
    });
    return { success: true };
  };

  const handlePurgeMockStaffUsers = () => {
    const updated = StorageService.purgeMockStaffUsers();
    setStaffUsers(updated);
    firestoreSync.purgeMockStaffUsersFromFirestore().catch(() => {});
    AuditLogger.logSecurity('STAFF_DELETED', `Purged all mock demonstration staff user accounts`, currentActiveUser);
  };

  const handleSwitchActiveStaff = (user: StaffUser): { success: boolean; error?: string } => {
    const latestStaff = StorageService.getStaffUsers();
    const freshUser = latestStaff.find(u => u.id === user.id) || user;

    if (freshUser.active === false) {
      return { success: false, error: `Account "${freshUser.name}" is suspended and cannot log in.` };
    }

    const hoursCheck = checkStaffWorkingHoursAccess(freshUser);
    if (!hoursCheck.allowed) {
      return { success: false, error: hoursCheck.reason || 'Login restricted outside working hours.' };
    }

    const updated = {
      ...settings,
      currentStaffId: freshUser.id,
      currentStaffName: freshUser.name,
      currentStaffRole: freshUser.role,
    };
    StorageService.saveSettings(updated);
    setSettings(updated);
    setStaffUsers(latestStaff);

    AuditLogger.logAuth('OPERATOR_SWITCH', freshUser, `Terminal operator switched to ${freshUser.name} (${freshUser.role})`);

    if (!isTabAccessibleForUser(activeTab, freshUser, rolePermissions)) {
      const fallbackTab: AppTab = isTabAccessibleForUser('dashboard', freshUser, rolePermissions)
        ? 'dashboard'
        : isTabAccessibleForUser('pos', freshUser, rolePermissions)
          ? 'pos'
          : isTabAccessibleForUser('inventory', freshUser, rolePermissions)
            ? 'inventory'
            : 'sales_history';
      setActiveTab(fallbackTab);
    }
    return { success: true };
  };

  const handleSaveRolePermissions = (newPermissions: Record<StaffRole, RolePermissions>) => {
    StorageService.saveRolePermissions(newPermissions);
    setRolePermissions(newPermissions);
    AuditLogger.logSecurity('ROLE_PERMISSIONS_UPDATED', `Updated role permissions matrix`, currentActiveUser);
  };

  const handleResetRolePermissions = (role?: StaffRole) => {
    const updated = StorageService.resetRolePermissions(role);
    setRolePermissions(updated);
    AuditLogger.logSecurity('ROLE_PERMISSIONS_UPDATED', `Reset role permissions to system defaults`, currentActiveUser);
  };

  const handleCashVoucherSubmit = (reason: string, amount: number) => {
    if (!cashInOutModalType) return;
    const latestDrawer = StorageService.getCashDrawer();
    if (latestDrawer.status === 'closed') {
      setCashDrawerError('Cannot record cash voucher: current shift is closed. Please open a new shift first.');
      setCashInOutModalType(null);
      return;
    }
    const availableCash = Math.max(0, latestDrawer.expectedInDrawer || 0);
    if (cashInOutModalType === 'out' && amount > availableCash) {
      setCashDrawerError(`Cash Out (${amount.toLocaleString()} Ks) exceeds expected drawer cash (${availableCash.toLocaleString()} Ks).`);
      setCashInOutModalType(null);
      return;
    }

    StorageService.recordCashTransaction(cashInOutModalType, amount, reason);
    setCashDrawerError(null);
    setCashDrawer(StorageService.getCashDrawer());
    AuditLogger.logCashDrawer(
      cashInOutModalType === 'in' ? 'CASH_DRAWER_IN' : 'CASH_DRAWER_OUT',
      `Cash ${cashInOutModalType === 'in' ? 'In' : 'Out'} voucher: ${amount.toLocaleString()} Ks (${reason})`,
      currentActiveUser,
      { amount, reason }
    );
    setCashInOutModalType(null);
  };

  const handleCloseShift = (actualCounted: number, notes: string): { success: boolean; error?: string } => {
    const res = StorageService.closeCashDrawerShift(actualCounted, notes);
    if (!res.success) {
      setCashDrawerError(res.error || 'Failed to close cash drawer shift.');
      return { success: false, error: res.error };
    }
    setCashDrawerError(null);
    setCashDrawer(res.drawer || StorageService.getCashDrawer());
    AuditLogger.logCashDrawer(
      'CASH_SHIFT_CLOSED',
      `Cash drawer shift closed. Counted: ${actualCounted.toLocaleString()} Ks`,
      currentActiveUser,
      { amount: actualCounted, variance: res.drawer?.variance ?? 0, notes }
    );
    return { success: true };
  };

  const handleOpenNewShift = (openingFloat: number): { success: boolean; error?: string } => {
    const res = StorageService.openNewCashDrawerShift(openingFloat, currentActiveUser.name);
    if (!res.success) {
      setCashDrawerError(res.error || 'Failed to open a new cash drawer shift.');
      return { success: false, error: res.error };
    }
    setCashDrawerError(null);
    setCashDrawer(res.drawer || StorageService.getCashDrawer());
    AuditLogger.log({
      actionType: 'CASH_SHIFT_OPENED',
      category: 'cash_drawer',
      severity: 'info',
      summary: `Opened new cash drawer shift with float ${Math.round(openingFloat).toLocaleString()} Ks`,
      details: { amount: Math.round(openingFloat), targetId: res.drawer?.id },
      staffUser: currentActiveUser,
    });
    return { success: true };
  };

  const handleUpdateSettings = (newSettings: ShopSettings) => {
    StorageService.saveSettings(newSettings);
    setSettings(newSettings);
    AuditLogger.log({
      actionType: 'SETTINGS_UPDATED',
      category: 'settings',
      severity: 'info',
      summary: `Updated store profile settings (${newSettings.shopName})`,
      staffUser: currentActiveUser
    });
  };

  const handleTriggerSearch = (query: string) => {
    // Navigate to Inventory or Sales history depending on query
    if (query.startsWith('INV-')) {
      setActiveTab('sales_history');
    } else {
      setActiveTab('inventory');
    }
  };

  // Current Active Staff and Access Authorization
  const currentActiveUser: StaffUser = useMemo(() => {
    // Unprivileged locked fallback: never default to Owner or weak credentials
    const guestUser: StaffUser = {
      id: 'staff-unauthenticated',
      username: 'unauthenticated',
      name: 'Unauthenticated User',
      role: 'Cashier',
      phone: '',
      pin: '',
      active: false
    };
    if (!Array.isArray(staffUsers) || staffUsers.length === 0) {
      return guestUser;
    }
    const matched =
      staffUsers.find(u => u && u.id === settings.currentStaffId && u.active !== false) || 
      staffUsers.find(u => u && u.name === settings.currentStaffName && u.active !== false);

    // If session staff is valid and active, use it; otherwise fall back safely to guest (never pick arbitrary user)
    return matched || guestUser;
  }, [staffUsers, settings.currentStaffId, settings.currentStaffName]);

  // If session staff is invalid or unauthenticated, automatically enforce lock screen
  useEffect(() => {
    if (currentActiveUser.id === 'staff-unauthenticated' && !isLocked) {
      setIsLocked(true);
    }
  }, [currentActiveUser.id, isLocked]);

  const effectiveUserPerms = useMemo(() => {
    return getEffectiveUserPermissions(currentActiveUser, rolePermissions);
  }, [currentActiveUser, rolePermissions]);

  const canAccessAiCopilot = Boolean(effectiveUserPerms?.canAccessAiCopilot ?? (currentActiveUser.role === 'Owner' || currentActiveUser.role === 'Manager'));
  const isCurrentTabPermitted = isTabAccessibleForUser(activeTab, currentActiveUser, rolePermissions);

  if (isLocked) {
    return (
      <LanguageProvider 
        initialLanguage={settings.systemLanguage || 'my'} 
        onLanguageChange={(newLang) => handleUpdateSettings({ ...settings, systemLanguage: newLang })}
      >
        <LoginScreen
          staffUsers={staffUsers}
          settings={settings}
          onLoginSuccess={handleLoginSuccess}
        />
      </LanguageProvider>
    );
  }

  // Section 8: Authoritative First-Device Startup Gate - Wait for Firestore snapshots before rendering POS UI
  if (!isStoreHydrated) {
    return (
      <LanguageProvider 
        initialLanguage={settings.systemLanguage || 'my'} 
        onLanguageChange={(newLang) => handleUpdateSettings({ ...settings, systemLanguage: newLang })}
      >
        <div className="min-h-screen bg-slate-900 flex flex-col items-center justify-center p-6 text-white select-none">
          <div className="flex flex-col items-center max-w-sm text-center space-y-5">
            <div className="w-16 h-16 rounded-2xl bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center shadow-lg shadow-indigo-500/10 animate-pulse">
              <Store className="w-8 h-8 text-indigo-400" />
            </div>
            <div className="space-y-1.5">
              <h2 className="text-xl font-bold tracking-tight text-white">{settings.shopName || 'Win Mobile & Gadgets'}</h2>
              <p className="text-xs text-slate-400">Connecting to cloud database & synchronizing live store catalog...</p>
            </div>
            <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-800/80 border border-slate-700/60 text-xs text-indigo-300 font-medium">
              <div className="w-3.5 h-3.5 border-2 border-indigo-400 border-t-transparent rounded-full animate-spin" />
              <span>Initializing store data...</span>
            </div>
          </div>
        </div>
      </LanguageProvider>
    );
  }

  return (
    <LanguageProvider 
      initialLanguage={settings.systemLanguage || 'my'} 
      onLanguageChange={(newLang) => handleUpdateSettings({ ...settings, systemLanguage: newLang })}
    >
      <div className="min-h-screen bg-slate-100 flex flex-row text-slate-800 antialiased selection:bg-emerald-500 selection:text-white w-full max-w-full overflow-x-clip">
        
        {/* Left Side Navigation Sidebar */}
      <Navigation
        activeTab={activeTab}
        onTabChange={(tab) => setActiveTab(tab)}
        lowStockCount={lowStockCount}
        quarantinedCount={quarantinedCount}
        settings={settings}
        currentStaffUser={currentActiveUser}
        rolePermissions={rolePermissions}
        isCollapsed={isSidebarCollapsed}
        onToggleCollapse={() => setIsSidebarCollapsed(!isSidebarCollapsed)}
        isMobileOpen={isMobileMenuOpen}
        onCloseMobile={() => setIsMobileMenuOpen(false)}
        onOpenMobile={() => setIsMobileMenuOpen(true)}
        onLockTerminal={handleLockTerminal}
        onOpenAiAssistant={canAccessAiCopilot ? () => setIsAiChatOpen(true) : undefined}
      />

      {/* Main Content Area (Right of Sidebar) */}
      <div className={`flex-1 flex flex-col min-w-0 min-h-screen w-full max-w-full transition-all duration-300 print:ml-0 ${
        isSidebarCollapsed ? 'md:ml-20' : 'md:ml-64'
      }`}>
        
        {/* Top Header Navbar */}
        <Navbar
          settings={settings}
          cashDrawer={cashDrawer}
          staffUsers={staffUsers}
          currentStaffUser={currentActiveUser}
          rolePermissions={rolePermissions}
          syncInfo={syncInfo}
          locations={locations}
          activeLocationId={activeLocationId}
          onLocationChange={(newLocId) => {
            setActiveLocationId(newLocId);
            setProducts(StorageService.getProducts());
          }}
          onOpenBranchesTab={() => setActiveTab('branches')}
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          onOpenNewSale={() => setActiveTab('pos')}
          onOpenPurchases={() => setActiveTab('purchases')}
          onOpenExpenses={() => setActiveTab('expenses')}
          onOpenCashInOut={(type) => setCashInOutModalType(type)}
          onTriggerSearch={handleTriggerSearch}
          onSwitchStaffUser={handleSwitchActiveStaff}
          onOpenRolesTab={() => setActiveTab('roles')}
          onOpenAiAssistant={canAccessAiCopilot ? () => setIsAiChatOpen(true) : undefined}
          onOpenMobileMenu={() => setIsMobileMenuOpen(true)}
          onLockTerminal={handleLockTerminal}
          onLogout={handleLogout}
        />

        {/* Primary Screen View */}
        <main className="flex-1 overflow-x-clip pb-20 md:pb-6">
          {!isCurrentTabPermitted ? (
            <RestrictedAccessView
              tab={activeTab}
              currentStaffUser={currentActiveUser}
              staffUsers={staffUsers}
              settings={settings}
              rolePermissions={rolePermissions}
              onSwitchStaffUser={handleSwitchActiveStaff}
              onNavigateToAllowedTab={(tab) => setActiveTab(tab)}
            />
          ) : (
            <>
              {activeTab === 'dashboard' && (
                <Dashboard
                  products={products}
                  sales={sales}
                  purchases={purchases}
                  expenses={expenses}
                  cashDrawer={cashDrawer}
                  settings={settings}
                  currentStaffUser={currentActiveUser}
                  rolePermissions={rolePermissions}
                  onNavigateTab={(tab) => setActiveTab(tab)}
                  onOpenNewSale={() => setActiveTab('pos')}
                  onOpenNewPurchase={() => setActiveTab('purchases')}
                  onOpenNewExpense={() => setActiveTab('expenses')}
                  onViewInvoice={(sale) => setSelectedInvoiceToView(sale)}
                />
              )}

          {activeTab === 'pos' && (
            <PointOfSale
              products={products}
              customers={customers}
              settings={settings}
              activePreOrderToFulfill={preOrderToFulfillInPos}
              onClearActivePreOrder={handleClearActivePreOrder}
              onCompleteSale={handleCompleteSale}
              onAddNewCustomer={handleSaveCustomer}
              currentStaffUser={currentActiveUser}
              rolePermissions={rolePermissions}
              cashDrawerStatus={cashDrawer.status}
              onOpenCashDrawer={() => setActiveTab('cash_drawer')}
              onProductUpdated={(updated) => {
                setProducts(StorageService.getProducts());
              }}
            />
          )}

          {activeTab === 'pre_orders' && (
            <PreOrdersManager
              preOrders={preOrders}
              customers={customers}
              products={products}
              settings={settings}
              onRefreshData={() => {
                setPreOrders(StorageService.getPreOrders());
                setProducts(StorageService.getProducts());
                setCustomers(StorageService.getCustomers());
              }}
              onSaveCustomer={handleSaveCustomer}
              onNavigateTab={(tab) => setActiveTab(tab)}
              onSelectPreOrderForPos={(order) => {
                setPreOrderToFulfillInPos(order);
                setActiveTab('pos');
              }}
            />
          )}

          {activeTab === 'inventory' && (
            <InventoryManager
              products={products}
              settings={settings}
              sales={sales}
              purchases={purchases}
              stockAdjustments={stockAdjustments}
              stockAudits={stockAudits}
              priceChanges={priceChanges}
              staffUsers={staffUsers}
              onSaveProduct={handleSaveProduct}
              onBulkSaveProducts={handleBulkSaveProducts}
              onProductsUpdated={(updated) => setProducts(updated)}
              onDeleteProduct={handleDeleteProduct}
              onClearAllProducts={handleClearAllProducts}
              onOpenProductHistory={(product) => setHistoryModalProduct(product)}
              onOpenStockCheck={() => setActiveTab('stock_check')}
              onOpenQuarantineRma={() => setActiveTab('quarantine_rma')}
            />
          )}

          {activeTab === 'quarantine_rma' && (
            <DamageQuarantineManager
              products={products}
              settings={settings}
              currentStaffUser={currentActiveUser}
              onProductsUpdated={(updated) => setProducts(updated)}
              onNavigateTab={(tab) => setActiveTab(tab)}
            />
          )}

          {activeTab === 'stock_check' && (
            <StockCheckManager
              products={products}
              stockAudits={stockAudits}
              settings={settings}
              staffUsers={staffUsers}
              onSaveAudit={handleSaveStockAudit}
              onReconcileAudit={handleReconcileStockAudit}
              onDeleteAudit={handleDeleteStockAudit}
              onOpenProductHistory={(product) => setHistoryModalProduct(product)}
            />
          )}

          {activeTab === 'purchases' && (
            <PurchasesManager
              purchases={purchases}
              products={products}
              suppliers={suppliers}
              settings={settings}
              preOrders={preOrders}
              currentStaffUser={currentActiveUser}
              staffUsers={staffUsers}
              rolePermissions={rolePermissions}
              onSavePurchase={handleSavePurchase}
              onSaveSupplier={handleSaveSupplier}
            />
          )}

          {activeTab === 'branches' && (
            <BranchManager
              products={products}
              currentStaffUser={currentActiveUser}
              settings={settings}
              staffUsers={staffUsers}
              onSaveStaffUser={handleSaveStaffUser}
              onOpenDamageQuarantine={() => setActiveTab('quarantine_rma')}
            />
          )}

          {(activeTab === 'daily_profit' || activeTab === 'monthly_profit') && (
            <DailyGrossProfitManager
              key={activeTab}
              sales={sales}
              products={products}
              expenses={expenses}
              settings={settings}
              staffUsers={staffUsers}
              currentStaffUser={currentActiveUser}
              onViewInvoice={(sale) => setSelectedInvoiceToView(sale)}
              onNavigateTab={(tab) => setActiveTab(tab)}
              initialScope={activeTab === 'monthly_profit' ? 'monthly' : 'daily'}
            />
          )}

          {activeTab === 'personal_finance' && (
            <PersonalFinanceManager
              settings={settings}
              currentStaffUser={currentActiveUser}
              cashDrawer={cashDrawer}
              sales={sales}
              expenses={expenses}
              onNavigateTab={(tab) => setActiveTab(tab)}
              onRefreshStoreData={() => {
                setCashDrawer(StorageService.getCashDrawer());
                setExpenses(StorageService.getExpenses());
              }}
            />
          )}

          {activeTab === 'credit_sales' && (
            <CreditSalesManager
              customers={customers}
              settings={settings}
              currentStaffUser={currentActiveUser}
              rolePermissions={rolePermissions}
              onNavigateTab={(tab) => setActiveTab(tab)}
              onNavigateToCustomer={(customerId) => {
                setSelectedCrmCustomerId(customerId);
                setActiveTab('crm');
              }}
              onViewInvoice={(sale) => setSelectedInvoiceToView(sale)}
            />
          )}

          {activeTab === 'expenses' && (
            <ExpensesManager
              expenses={expenses}
              settings={settings}
              categories={expenseCategories}
              currentStaffUser={currentActiveUser}
              rolePermissions={rolePermissions}
              onSaveExpense={handleSaveExpense}
              onDeleteExpense={handleDeleteExpense}
              onSaveCategory={handleSaveExpenseCategory}
              onDeleteCategory={handleDeleteExpenseCategory}
              onResetCategories={handleResetExpenseCategories}
              onNavigateToDailyProfit={() => setActiveTab('daily_profit')}
            />
          )}

          {activeTab === 'sales_history' && (
            <SaleHistoryManager
              sales={sales}
              settings={settings}
              currentUser={currentActiveUser}
              onViewInvoice={(sale) => setSelectedInvoiceToView(sale)}
              onRefundSale={handleRefundSale}
              onProcessItemRefund={handleProcessItemRefund}
              onDeleteSale={handleDeleteSale}
              onDeleteSales={handleDeleteSales}
              onArchiveSalesComplete={(deletedIds) => {
                const deletedSet = new Set(deletedIds);
                setSales((prev) => prev.filter((s) => !deletedSet.has(s.id)));
              }}
            />
          )}

          {activeTab === 'reports' && (
            <div className="p-4 sm:p-6 lg:p-8">
              <ReportsManager
                products={products}
                sales={sales}
                customers={customers}
                settings={settings}
                staffUsers={staffUsers}
                currentStaffUser={currentActiveUser}
                rolePermissions={rolePermissions}
                purchases={purchases}
                cashDrawer={cashDrawer}
                expenses={expenses}
                stockAdjustments={stockAdjustments}
                onViewInvoice={(sale) => setSelectedInvoiceToView(sale)}
                onOpenBarcodeModal={(product, imei) => setBarcodeModalProduct({ product, imei })}
              />
            </div>
          )}

          {activeTab === 'crm' && (
            <CustomersSuppliers
              customers={customers}
              suppliers={suppliers}
              sales={sales}
              preOrders={preOrders}
              settings={settings}
              currentStaffUser={currentActiveUser}
              rolePermissions={rolePermissions}
              onSaveCustomer={handleSaveCustomer}
              onSaveSupplier={handleSaveSupplier}
              onDeleteCustomer={handleDeleteCustomer}
              onDeleteSupplier={handleDeleteSupplier}
              onViewInvoice={(sale) => setSelectedInvoiceToView(sale)}
              initialSelectedCustomerId={selectedCrmCustomerId}
            />
          )}

          {activeTab === 'team_chat' && (
            <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto">
              <TeamChatAndAnnouncementsHub
                currentUser={currentActiveUser}
                canManageAnnouncements={Boolean(rolePermissions?.[currentActiveUser.role]?.canManageAnnouncements ?? (currentActiveUser.role === 'Owner' || currentActiveUser.role === 'Manager'))}
                products={products}
                staffUsers={staffUsers}
              />
            </div>
          )}

          {activeTab === 'roles' && (
            <UserRolesManager
              staffUsers={staffUsers}
              locations={locations}
              settings={settings}
              currentStaffUser={currentActiveUser}
              rolePermissions={rolePermissions}
              onSaveStaffUser={handleSaveStaffUser}
              onDeleteStaffUser={handleDeleteStaffUser}
              onPurgeMockStaffUsers={handlePurgeMockStaffUsers}
              onSwitchActiveStaff={handleSwitchActiveStaff}
              onSaveRolePermissions={handleSaveRolePermissions}
              onResetRolePermissions={handleResetRolePermissions}
            />
          )}

          {activeTab === 'audit_logs' && (
            <AuditLogManager
              settings={settings}
              currentStaffUser={currentActiveUser}
              rolePermissions={rolePermissions}
              staffUsers={staffUsers}
              onViewInvoice={(sale) => setSelectedInvoiceToView(sale)}
              onNavigateTab={(tab) => setActiveTab(tab)}
            />
          )}

          {activeTab === 'invoice_customizer' && (
            <InvoiceCustomizer
              settings={settings}
              onSaveSettings={handleUpdateSettings}
            />
          )}

          {activeTab === 'cash_drawer' && (
            <CashDrawerManager
              cashDrawer={cashDrawer}
              settings={settings}
              currentStaffUser={currentActiveUser}
              rolePermissions={rolePermissions}
              drawerError={cashDrawerError}
              onOpenCashInOut={(type) => setCashInOutModalType(type)}
              onCloseShift={handleCloseShift}
              onOpenNewShift={handleOpenNewShift}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsManager
              settings={settings}
              sales={sales}
              onUpdateSettings={handleUpdateSettings}
              onResetData={() => {
                StorageService.resetToInitialData();
              }}
              onClearTestData={() => {
                StorageService.clearAllTestData();
              }}
              onArchiveSalesComplete={(deletedIds) => {
                const deletedSet = new Set(deletedIds);
                setSales((prev) => prev.filter((s) => !deletedSet.has(s.id)));
              }}
            />
          )}

          {activeTab === 'social_marketing' && (
            <SocialMediaMarketing
              products={products}
              settings={settings}
              onNavigateTab={(tab) => setActiveTab(tab as AppTab)}
            />
          )}
          {activeTab === 'staff_payroll' && (
            <StaffPayrollDashboard
              staffUsers={staffUsers}
              currentStaffUser={currentActiveUser}
              rolePermissions={rolePermissions}
              settings={settings}
            />
          )}

          </>
          )}
        </main>

      </div>

      {/* Global Quick Cash In / Cash Out Modal */}
      {cashInOutModalType && (
        <CashInOutModal
          type={cashInOutModalType}
          settings={settings}
          expectedInDrawer={cashDrawer.expectedInDrawer}
          drawerStatus={cashDrawer.status}
          onClose={() => setCashInOutModalType(null)}
          onSubmit={handleCashVoucherSubmit}
        />
      )}

      {/* Customizable Thermal Receipt Modal */}
      {selectedInvoiceToView && (
        <InvoicePrintModal
          sale={selectedInvoiceToView}
          settings={settings}
          onClose={() => setSelectedInvoiceToView(null)}
          onProcessRefund={handleProcessItemRefund}
        />
      )}

      {/* Product Movement History & Lifecycle Modal */}
      {historyModalProduct && (
        <ProductHistoryModal
          product={historyModalProduct}
          sales={sales}
          purchases={purchases}
          stockAdjustments={stockAdjustments}
          stockAudits={stockAudits}
          priceChanges={priceChanges}
          settings={settings}
          staffUsers={staffUsers}
          currentStaffUser={currentActiveUser}
          onClose={() => setHistoryModalProduct(null)}
          onViewInvoice={(sale) => setSelectedInvoiceToView(sale)}
          onProductUpdated={(updated) => {
            setProducts(StorageService.getProducts());
            setStockAdjustments(StorageService.getStockAdjustments());
            setPriceChanges(StorageService.getPriceChanges());
            setHistoryModalProduct(updated);
          }}
        />
      )}

      {/* Barcode & Price Tag Print Modal */}
      {barcodeModalProduct && (
        <BarcodeLabelModal
          product={barcodeModalProduct.product}
          selectedImei={barcodeModalProduct.imei}
          settings={settings}
          onClose={() => setBarcodeModalProduct(null)}
        />
      )}

      {/* Interactive AI Chatbot Assistant Widget with Voice & Function Calling */}
      <AiChatWidget
        products={products}
        sales={sales}
        expenses={expenses}
        purchases={purchases}
        cashDrawer={cashDrawer}
        stockAdjustments={stockAdjustments}
        settings={settings}
        isOpen={isAiChatOpen}
        onClose={() => setIsAiChatOpen(false)}
        onNavigateToInventory={() => setActiveTab('inventory')}
        onNavigateToReports={() => setActiveTab('reports')}
        canAccess={canAccessAiCopilot}
        currentStaffUser={currentActiveUser}
        rolePermissions={rolePermissions}
      />

      </div>
    </LanguageProvider>
  );
}
