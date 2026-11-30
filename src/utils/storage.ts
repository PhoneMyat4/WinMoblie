import { 
  Product, 
  ImeiPair,
  Sale, 
  PurchaseRecord, 
  PurchaseItem,
  ExpenseRecord, 
  ExpenseCategoryItem,
  StockAdjustment, 
  StockAuditSession,
  PriceChangeRecord,
  PriceChangeReason,
  Customer, 
  Supplier, 
  CashDrawerRecord, 
  ShopSettings, 
  StaffUser,
  RefundRecord,
  RefundItem,
  PaymentMethod,
  StaffRole,
  RolePermissions,
  PreOrder,
  PreOrderStatus,
  Announcement,
  ChatChannel,
  ChatMessage,
  FirebaseSyncConfig,
  CreditSaleRecord,
  CreditRepaymentRecord,
  CreditSaleStatus,
  DamageLog,
  SystemHealthReport,
  CleanupResult,
  PersonalWallet,
  PersonalTransaction,
  PersonalBudget,
  PersonalSavingsGoal,
  PersonalDebtIOU,
  SocialMarketingState,
  FacebookAdPostRecord,
  AuditLogEntry,
  AuditActionType,
  AuditCategory,
  AuditSeverity,
  MonthlyCapitalSnapshot,
  CapitalCashTransfer,
  StoreLocation,
  BranchInventory,
  StockTransfer,
  StockTransferItem,
  TransferStatus,
  FocDistributionRecord
} from '../types';
import { toMmtDateString } from './formatters';
import {
  hasLegacySecretsInSettings,
  stripSensitiveSecretsFromSettings,
} from './secretSanitizer';
import { 
  initialSettings, 
  initialProducts, 
  initialSales, 
  initialPurchases, 
  initialExpenses, 
  initialExpenseCategories,
  initialStockAdjustments, 
  initialStockAudits,
  initialPriceChanges,
  initialStaffUsers, 
  initialCustomers, 
  initialSuppliers, 
  initialCashDrawer,
  initialPreOrders,
  initialAnnouncements,
  initialChatChannels,
  initialChatMessages,
  initialCreditSales,
  initialDamageLogs,
  initialAuditLogs
} from '../data/initialData';
import {
  initialPersonalWallets,
  initialPersonalTransactions,
  initialPersonalBudgets,
  initialPersonalSavingsGoals,
  initialPersonalDebts
} from '../data/initialPersonalFinance';
import { DEFAULT_ROLE_PERMISSIONS } from './permissionUtils';
import {
  isSameProductVariant,
  findExactVariantMatch,
  normalizeVariantText,
  getProductVariantKey,
  buildStructuredSkuBase,
  abbreviateSubCategory,
  extractNormalizedRam,
  extractNormalizedRom,
  StructuredSkuSpecs,
} from './variantUtils';
import { canonicalCategory, isPhoneCategory } from '../data/categoryTaxonomy';

export const STORAGE_KEYS = {
  SETTINGS: 'mobileshop_settings_v2',
  PRODUCTS: 'mobileshop_products_v2',
  SALES: 'mobileshop_sales_v2',
  CREDIT_SALES: 'mobileshop_credit_sales_v2',
  PURCHASES: 'mobileshop_purchases_v2',
  EXPENSES: 'mobileshop_expenses_v2',
  EXPENSE_CATEGORIES: 'mobileshop_expense_categories_v2',
  STOCK_ADJUSTMENTS: 'mobileshop_adjustments_v2',
  PRICE_CHANGES: 'mobileshop_price_changes_v2',
  STOCK_AUDITS: 'mobileshop_stock_audits_v2',
  STAFF_USERS: 'mobileshop_staff_v2',
  ROLE_PERMISSIONS: 'mobileshop_role_permissions_v2',
  CUSTOMERS: 'mobileshop_customers_v2',
  SUPPLIERS: 'mobileshop_suppliers_v2',
  CASH_DRAWER: 'mobileshop_cash_drawer_v2',
  CASH_DRAWER_SHIFTS: 'mobileshop_cash_drawer_shifts_v2',
  PRE_ORDERS: 'mobileshop_preorders_v2',
  ANNOUNCEMENTS: 'mobileshop_announcements_v2',
  CHAT_CHANNELS: 'mobileshop_chat_channels_v2',
  CHAT_MESSAGES: 'mobileshop_chat_messages_v2',
  DAMAGE_LOGS: 'mobileshop_damage_logs_v2',
  FIREBASE_SYNC_CONFIG: 'mobileshop_firebase_sync_config_v2',
  PERSONAL_WALLETS: 'mobileshop_personal_wallets_v2',
  PERSONAL_TRANSACTIONS: 'mobileshop_personal_transactions_v2',
  PERSONAL_BUDGETS: 'mobileshop_personal_budgets_v2',
  PERSONAL_GOALS: 'mobileshop_personal_goals_v2',
  PERSONAL_DEBTS: 'mobileshop_personal_debts_v2',
  SOCIAL_MARKETING_STATE: 'mobileshop_social_marketing_state_v2',
  FACEBOOK_POSTS: 'mobileshop_facebook_posts_v2',
  AUDIT_LOGS: 'mobileshop_audit_logs_v2',
  IS_FRESH_DATABASE: 'mobileshop_fresh_db_initialized_v2',
  LAST_UPDATED: 'mobileshop_last_updated_v2',
  BRANDING_BACKUP: 'mobileshop_branding_backup_v2',
  MONTHLY_CAPITAL_SNAPSHOTS: 'mobileshop_monthly_capital_snapshots_v2',
  CASH_TRANSFERS: 'mobileshop_cash_transfers_v2',
  HIDE_FINANCIAL_DIGITS: 'mobileshop_hide_financial_digits_v2',
  LOCATIONS: 'mobileshop_locations_v2',
  ACTIVE_LOCATION_ID: 'mobileshop_active_location_id_v2',
  BRANCH_INVENTORY: 'mobileshop_branch_inventory_v2',
  STOCK_TRANSFERS: 'mobileshop_stock_transfers_v2',
  DELETED_LOCATION_IDS: 'mobileshop_deleted_location_ids_v2',
  DELETED_PRODUCT_IDS: 'mobileshop_deleted_product_ids_v2',
  FOC_DISTRIBUTIONS: 'mobileshop_foc_distributions_v2',
  PENDING_OFFLINE_REFUNDS: 'mobileshop_pending_offline_refunds_v2',
  OFFLINE_SALE_CONFLICTS: 'mobileshop_offline_sale_conflicts_v2',
};

// Cross-tab broadcast channel for instantaneous reactive tab synchronization
let tabBroadcastChannel: BroadcastChannel | null = null;
const memoryStringCache = new Map<string, string>();

try {
  if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
    tabBroadcastChannel = new BroadcastChannel('mobileshop_tab_sync_channel');
    tabBroadcastChannel.onmessage = (event) => {
      const updatedKey = event?.data?.key;
      if (typeof updatedKey === 'string') {
        memoryStringCache.delete(updatedKey);
      } else {
        memoryStringCache.clear();
      }
    };
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (event) => {
      if (event.key) {
        memoryStringCache.delete(event.key);
      } else {
        memoryStringCache.clear();
      }
    });
  }
} catch {
  // BroadcastChannel unavailable in sandboxed context
}

// Secondary collections are already persisted in Firestore's IndexedDB persistentLocalCache.
// Cap their localStorage mirror size so browser 5MB quota is reserved for critical POS & offline data.
const LOCAL_STORAGE_MIRROR_LIMITS: Record<string, { max: number; tail?: boolean }> = {
  [STORAGE_KEYS.AUDIT_LOGS]: { max: 150 },
  [STORAGE_KEYS.CHAT_MESSAGES]: { max: 80, tail: true },
  [STORAGE_KEYS.STOCK_ADJUSTMENTS]: { max: 150 },
  [STORAGE_KEYS.PRICE_CHANGES]: { max: 150 },
  [STORAGE_KEYS.STOCK_AUDITS]: { max: 25 },
  [STORAGE_KEYS.CASH_DRAWER_SHIFTS]: { max: 45 },
  [STORAGE_KEYS.DAMAGE_LOGS]: { max: 150 },
  [STORAGE_KEYS.FOC_DISTRIBUTIONS]: { max: 150 },
  [STORAGE_KEYS.STOCK_TRANSFERS]: { max: 100 },
  [STORAGE_KEYS.ANNOUNCEMENTS]: { max: 50 },
  [STORAGE_KEYS.CASH_TRANSFERS]: { max: 150 },
};

// Eviction order when localStorage approaches browser 5MB quota (all backed by Firestore IndexedDB cache)
const EVICTABLE_MIRROR_KEYS: string[] = [
  STORAGE_KEYS.AUDIT_LOGS,
  STORAGE_KEYS.CHAT_MESSAGES,
  STORAGE_KEYS.PRICE_CHANGES,
  STORAGE_KEYS.STOCK_ADJUSTMENTS,
  STORAGE_KEYS.STOCK_AUDITS,
  STORAGE_KEYS.CASH_DRAWER_SHIFTS,
  STORAGE_KEYS.DAMAGE_LOGS,
  STORAGE_KEYS.FOC_DISTRIBUTIONS,
  STORAGE_KEYS.STOCK_TRANSFERS,
  STORAGE_KEYS.ANNOUNCEMENTS,
  STORAGE_KEYS.SOCIAL_MARKETING_STATE,
  STORAGE_KEYS.FACEBOOK_POSTS,
  STORAGE_KEYS.CASH_TRANSFERS,
];

function serializeForLocalStorage<T>(key: string, value: T, fullSerialized: string): string {
  const cap = LOCAL_STORAGE_MIRROR_LIMITS[key];
  if (cap && Array.isArray(value) && value.length > cap.max) {
    const trimmed = cap.tail ? value.slice(-cap.max) : value.slice(0, cap.max);
    return JSON.stringify(trimmed);
  }
  return fullSerialized;
}

function isQuotaExceededError(err: any): boolean {
  return Boolean(
    err &&
    (err.name === 'QuotaExceededError' ||
      err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      err.code === 22 ||
      err.code === 1014)
  );
}

function isFreshDatabase(): boolean {
  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEYS.IS_FRESH_DATABASE, 'true');
    } catch {
      // ignore if quota tight
    }
  }
  return true;
}

function getItem<T>(key: string, defaultValue: T): T {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return defaultValue;
  }
  try {
    const cached = memoryStringCache.get(key);
    const saved = cached !== undefined ? cached : localStorage.getItem(key);
    if (!saved || saved === 'null' || saved === 'undefined') {
      // If the user initialized a fresh clean database, do not fall back to mock demo data arrays
      // BUT staff users, shop settings, and role permissions must NEVER be wiped to empty array!
      if (
        isFreshDatabase() && 
        Array.isArray(defaultValue) && 
        key !== STORAGE_KEYS.STAFF_USERS && 
        key !== STORAGE_KEYS.SETTINGS && 
        key !== STORAGE_KEYS.ROLE_PERMISSIONS
      ) {
        return [] as unknown as T;
      }
      return defaultValue;
    }
    if (cached === undefined) {
      memoryStringCache.set(key, saved);
    }
    const parsed = JSON.parse(saved);
    if (parsed === null || parsed === undefined) {
      if (
        isFreshDatabase() && 
        Array.isArray(defaultValue) && 
        key !== STORAGE_KEYS.STAFF_USERS && 
        key !== STORAGE_KEYS.SETTINGS && 
        key !== STORAGE_KEYS.ROLE_PERMISSIONS
      ) {
        return [] as unknown as T;
      }
      return defaultValue;
    }
    // If defaultValue is an array, ensure parsed is also an array!
    if (Array.isArray(defaultValue) && !Array.isArray(parsed)) {
      return defaultValue;
    }
    return parsed;
  } catch (err) {
    console.error(`Error reading ${key} from storage:`, err);
    return defaultValue;
  }
}

function setItem<T>(key: string, value: T, notify = true): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return;
  }
  const fullSerialized = JSON.stringify(value);
  // Always keep full active dataset in-memory so the live POS session never loses state even if localStorage is full
  memoryStringCache.set(key, fullSerialized);
  const storagePayload = serializeForLocalStorage(key, value, fullSerialized);

  const emitUpdate = () => {
    const now = Date.now();
    try {
      localStorage.setItem(STORAGE_KEYS.LAST_UPDATED, String(now));
    } catch {
      // ignore timestamp write failure under quota pressure
    }
    if (notify) {
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('mobileshop_data_updated', { detail: { key, timestamp: now } }));
      }, 0);
      if (tabBroadcastChannel) {
        tabBroadcastChannel.postMessage({ type: 'DATA_UPDATED', key, timestamp: now });
      }
    }
  };

  try {
    localStorage.setItem(key, storagePayload);
    emitUpdate();
  } catch (err: any) {
    if (isQuotaExceededError(err)) {
      console.warn(`[StorageService] QuotaExceededError while writing ${key}. Evicting Firestore-backed mirror caches and retrying...`);
      // If a low-priority mirror collection itself caused quota overflow, keep it in memory + Firestore IndexedDB only
      if (EVICTABLE_MIRROR_KEYS.includes(key)) {
        try {
          localStorage.removeItem(key);
        } catch {
          // ignore
        }
        emitUpdate();
        return;
      }

      // Progressively evict secondary mirror keys from localStorage (they re-hydrate from Firestore IndexedDB cache)
      for (const evictKey of EVICTABLE_MIRROR_KEYS) {
        if (evictKey === key) continue;
        try {
          localStorage.removeItem(evictKey);
          localStorage.setItem(key, storagePayload);
          emitUpdate();
          return;
        } catch {
          // continue evicting next low-priority mirror
        }
      }

      // Final safeguard for SALES: never lose offline pending/conflict sales even under extreme storage pressure
      if (key === STORAGE_KEYS.SALES && Array.isArray(value)) {
        const offlineCritical = (value as any[]).filter(
          (s) => s && (s.syncState === 'pending' || s.syncState === 'conflict')
        );
        const recentSynced = (value as any[])
          .filter((s) => s && s.syncState !== 'pending' && s.syncState !== 'conflict')
          .slice(0, 200);
        try {
          localStorage.setItem(key, JSON.stringify([...offlineCritical, ...recentSynced]));
          emitUpdate();
          return;
        } catch {
          try {
            localStorage.setItem(key, JSON.stringify(offlineCritical));
            emitUpdate();
            return;
          } catch {
            // fall through to quota warning
          }
        }
      }

      console.error(`[StorageService] Storage quota still exceeded for ${key}; kept in memory & Firestore IndexedDB.`);
      emitUpdate();
      window.dispatchEvent(
        new CustomEvent('mobileshop_storage_quota_warning', {
          detail: { key, message: 'Browser local storage is full. Please run System Optimization or Archive old records.' },
        })
      );
    } else {
      console.error(`Error writing ${key} to storage:`, err);
    }
  }
}

function removeItem(key: string, notify = true): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return;
  }
  memoryStringCache.delete(key);
  try {
    localStorage.removeItem(key);
    const now = Date.now();
    try {
      localStorage.setItem(STORAGE_KEYS.LAST_UPDATED, String(now));
    } catch {
      // ignore
    }
    if (notify) {
      window.dispatchEvent(new CustomEvent('mobileshop_data_updated', { detail: { key, timestamp: now } }));
      if (tabBroadcastChannel) {
        tabBroadcastChannel.postMessage({ type: 'DATA_UPDATED', key, timestamp: now });
      }
    }
  } catch (err) {
    console.error(`Error removing ${key} from storage:`, err);
  }
}

export interface StorageChangeHandler {
  onSaleUpsert?: (sale: Sale) => void;
  onSalesBatch?: (sales: Sale[]) => void;
  onSaleDelete?: (id: string) => void;
  onSalesDelete?: (ids: string[]) => void;
  onPurchaseUpsert?: (purchase: PurchaseRecord) => void;
  onPurchasesBatch?: (purchases: PurchaseRecord[]) => void;
  onPurchaseDelete?: (id: string) => void;
  onCustomerUpsert?: (customer: Customer) => void;
  onCustomersBatch?: (customers: Customer[]) => void;
  onCustomerDelete?: (id: string) => void;
  onSupplierUpsert?: (supplier: Supplier) => void;
  onSuppliersBatch?: (suppliers: Supplier[]) => void;
  onSupplierDelete?: (id: string) => void;
  onExpenseUpsert?: (expense: ExpenseRecord) => void;
  onExpensesBatch?: (expenses: ExpenseRecord[]) => void;
  onExpenseDelete?: (id: string) => void;
  onAnnouncementsBatch?: (announcements: Announcement[]) => void;
  onCashDrawerUpsert?: (drawer: CashDrawerRecord) => void;
  onProductUpsert?: (product: Product) => void;
  onProductsBatch?: (products: Product[]) => void;
  onProductDelete?: (id: string) => void;
  onSettingsUpsert?: (settings: ShopSettings) => void;
  onStaffUserUpsert?: (user: StaffUser) => void;
  onStaffUsersBatch?: (users: StaffUser[]) => void;
  onStaffUserDelete?: (id: string) => void;
  onLocationsBatch?: (locations: StoreLocation[]) => void;
  onLocationDelete?: (id: string) => void;
  onBranchInventoryBatch?: (inventory: BranchInventory[]) => void;
  onBranchInventoryUpsert?: (entry: BranchInventory) => void;
  onStockTransfersBatch?: (transfers: StockTransfer[]) => void;
  onStockAdjustmentUpsert?: (adjustment: StockAdjustment) => void;
  onStockAdjustmentsBatch?: (adjustments: StockAdjustment[]) => void;
  onStockAdjustmentDelete?: (id: string) => void;
  onStockAuditUpsert?: (audit: StockAuditSession) => void;
  onStockAuditDelete?: (id: string) => void;
  onStockAuditReconcile?: (params: {
    audit: StockAuditSession;
    adjustments: StockAdjustment[];
    productUpdates: Array<{
      product: Product;
      branchId: string;
      branchOnHand: number;
      branchReserved: number;
      deltaStock: number;
      addedImeis: string[];
      removedImeis: string[];
    }>;
  }) => void;
  onProductPriceUpdate?: (productId: string, sellingPrice: number, costPrice?: number) => void;
  onMonthlyCapitalSnapshotUpsert?: (snapshot: MonthlyCapitalSnapshot) => void;
  onCashTransfersBatch?: (transfers: CapitalCashTransfer[]) => void;
  onFocDistributionUpsert?: (record: FocDistributionRecord) => void;
  onFocDistributionDelete?: (id: string) => void;
  onStockTransferDeviceSync?: (params: {
    transferId: string;
    transferNumber: string;
    action: 'dispatch' | 'receive';
    locationId: string;
    locationName: string;
    imeiList: string[];
    missingImeis?: string[];
  }) => void;
  onAuditLogUpsert?: (entry: AuditLogEntry) => void;
  onCashDrawerShiftClosed?: (shift: CashDrawerRecord) => void;
  onCashDrawerShiftOpened?: (shift: CashDrawerRecord) => void;
  onCashDrawerEntryAdded?: (params: {
    shiftId: string;
    entry: {
      id: string;
      timestamp: string;
      type: 'in' | 'out';
      entryType: 'manual' | 'sale' | 'expense' | 'refund' | 'credit_repayment';
      description: string;
      amount: number;
      cashierId: string;
      terminalId: string;
    };
    isSaleCash?: boolean;
  }) => void;
  onCreditRepaymentRecorded?: (params: {
    repayment: CreditRepaymentRecord;
    creditSale: CreditSaleRecord;
    customer?: Customer;
    cashDrawerShiftId?: string;
    cashTxEntry?: {
      id: string;
      timestamp: string;
      type: 'in';
      entryType: 'credit_repayment';
      description: string;
      amount: number;
      cashierId: string;
      terminalId: string;
    };
  }) => void;
  onCreditSaleStatusUpdated?: (params: {
    creditSale: CreditSaleRecord;
    customer?: Customer;
  }) => void;
  onSocialMarketingStateUpsert?: (state: SocialMarketingState) => void;
}

let activeStorageSyncHandler: StorageChangeHandler | null = null;

// Known IDs of mock/sample demonstration products
export const MOCK_PRODUCT_IDS = new Set<string>([
  'prod-1', 'prod-2', 'prod-3', 'prod-4', 'prod-4b', 'prod-5', 'prod-5b', 'prod-6', 
  'prod-7', 'prod-8', 'prod-9', 'prod-10', 'prod-10b', 'prod-10c', 'prod-11', 'prod-12', 'prod-15',
  'prod-cook-1', 'prod-cook-2', 'prod-cook-3', 'prod-cook-4', 'prod-cook-5', 'prod-cook-6'
]);

export function isMockProduct(p: { id?: string; category?: string; brand?: string; name?: string } | null | undefined): boolean {
  if (!p || !p.id) return false;
  if (MOCK_PRODUCT_IDS.has(p.id) || p.id.startsWith('prod-cook-')) return true;
  return false;
}

// Known IDs and names of mock/sample demonstration staff users
export const MOCK_STAFF_IDS = new Set<string>([
  'staff-1', 'staff-2', 'staff-3', 'staff-4'
]);

export function isMockStaffUser(u: { id?: string; name?: string; username?: string; email?: string } | null | undefined): boolean {
  if (!u) return false;
  if (u.id && MOCK_STAFF_IDS.has(u.id)) return true;
  if (u.email && (
    u.email === 'aungkyaw@apexmobile.mm' ||
    u.email === 'thandar@apexmobile.mm' ||
    u.email === 'minthu@apexmobile.mm' ||
    u.email === 'zawzaw@apexmobile.mm'
  )) return true;
  if (u.name && (
    u.name.includes('Ko Aung Kyaw') ||
    u.name.includes('Ma Thandar') ||
    u.name.includes('Ko Min Thu') ||
    u.name.includes('Ko Zaw Zaw')
  )) return true;
  return false;
}

export const MOCK_PURCHASE_IDS = new Set<string>(['po-1', 'po-2', 'po-3', 'po-4', 'po-5']);
export function isMockPurchase(p: { id?: string; createdBy?: string; supplierName?: string; referenceInvoiceNo?: string; purchaseOrderNumber?: string } | null | undefined): boolean {
  if (!p || !p.id) return false;
  if (MOCK_PURCHASE_IDS.has(p.id)) return true;
  if (p.id.startsWith('po-') && !p.id.includes('-17') && !p.id.includes('-18')) return true;
  if (p.createdBy === 'Ma Su Su') return true;
  if (p.supplierName && (p.supplierName.includes('Yangon Gadget & Accessories Hub') || p.supplierName.includes('Apple Authorized'))) return true;
  if (p.referenceInvoiceNo === 'MDY-PO-771') return true;
  if (p.purchaseOrderNumber && p.purchaseOrderNumber.startsWith('PO-2026-08')) return true;
  return false;
}

export const MOCK_EXPENSE_IDS = new Set<string>(['exp-1', 'exp-2', 'exp-3', 'exp-deliv-po-1', 'exp-deliv-po-2']);
export function isMockExpense(e: { id?: string; voucherNumber?: string; paidTo?: string; recordedBy?: string; title?: string } | null | undefined): boolean {
  if (!e || !e.id) return false;
  if (MOCK_EXPENSE_IDS.has(e.id)) return true;
  if (e.paidTo === 'TrueNet Telecom Co., Ltd' || e.paidTo?.includes('Aung Mingalar Highway')) return true;
  if (e.recordedBy && (e.recordedBy.includes('Ma Thandar') || e.recordedBy.includes('Ko Aung Kyaw'))) return true;
  if (e.title && (e.title.includes('Staff Afternoon Tea & Snacks') || e.title.includes('High-speed Fiber WiFi Monthly Bill'))) return true;
  if (e.voucherNumber && (e.voucherNumber.startsWith('EXP-DELIV-PO202608') || e.voucherNumber === 'EXP-2026-001' || e.voucherNumber === 'EXP-2026-002' || e.voucherNumber === 'EXP-2026-003')) return true;
  return false;
}

export const MOCK_ANNOUNCEMENT_IDS = new Set<string>(['ann-1', 'ann-2', 'ann-3', 'ann-4']);
export function isMockAnnouncement(a: { id?: string; title?: string } | null | undefined): boolean {
  if (!a || !a.id) return false;
  return MOCK_ANNOUNCEMENT_IDS.has(a.id);
}

export const MOCK_TRANSFER_IDS = new Set<string>(['trf_demo_001']);
export function isMockStockTransfer(t: { id?: string; transferNumber?: string } | null | undefined): boolean {
  if (!t || !t.id) return false;
  return MOCK_TRANSFER_IDS.has(t.id) || t.transferNumber === 'TRF-2026-1001';
}

export const MOCK_CUSTOMER_IDS = new Set<string>(['cust-1', 'cust-2', 'cust-3', 'cust-4', 'cust-5']);
export const MOCK_CUSTOMER_NAMES = new Set<string>(['U Thura Min', 'Daw Hnin Nu Wai', 'Ko Sithu Win', 'Daw Myat Noe', 'Ko Kyaw Zayar']);
export function isMockCustomer(c: { id?: string; name?: string } | null | undefined): boolean {
  if (!c || !c.id) return false;
  return MOCK_CUSTOMER_IDS.has(c.id) || (c.name ? MOCK_CUSTOMER_NAMES.has(c.name) : false);
}

export const MOCK_SUPPLIER_IDS = new Set<string>(['sup-1', 'sup-2', 'sup-3', 'sup-4']);
export function isMockSupplier(s: { id?: string; name?: string } | null | undefined): boolean {
  if (!s || !s.id) return false;
  return MOCK_SUPPLIER_IDS.has(s.id) || (s.name ? (s.name.includes('Apple Authorized') || s.name.includes('Yangon Gadget')) : false);
}

export function isMockCashDrawer(d: CashDrawerRecord | null | undefined): boolean {
  if (!d) return false;
  if (d.openedBy === 'Ko Min Thu (Cashier)' || d.openedBy === 'Ko Min Thu') return true;
  if (d.transactions && d.transactions.some(t => ['tx-1', 'tx-2', 'tx-3', 'tx-4'].includes(t.id))) return true;
  return false;
}

export function isMockAuditLog(l: { id?: string; staffName?: string; staffId?: string } | null | undefined): boolean {
  if (!l) return false;
  if (l.id && (l.id.startsWith('audit-log-') || ['audit-log-1', 'audit-log-2', 'audit-log-3', 'audit-log-4', 'audit-log-5'].includes(l.id))) return true;
  if (l.staffName && (l.staffName.includes('Ko Aung Kyaw') || l.staffName.includes('Ko Min Thu') || l.staffName.includes('Ma Thandar'))) return true;
  if (l.staffId && ['staff-1', 'staff-2', 'staff-3', 'staff-4'].includes(l.staffId)) return true;
  return false;
}

export const DEFAULT_LOCATIONS: StoreLocation[] = [
  {
    id: 'loc_wh_central',
    code: 'WH-CENTRAL',
    name: 'Central Distribution Warehouse',
    type: 'warehouse',
    address: 'Industrial Zone 1, Yangon',
    phone: '09-450001122',
    managerName: 'Ko Kyaw Zin',
    isActive: true,
    isDefault: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'loc_br_yangon_01',
    code: 'BR-YGN-01',
    name: 'Yangon Flagship Store',
    type: 'branch',
    address: 'No. 124, Bogyoke Aung San Road, Pabedan, Yangon',
    phone: '09-798881234',
    managerName: 'Daw Thandar',
    isActive: true,
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'loc_br_mandalay_01',
    code: 'BR-MDY-01',
    name: 'Mandalay 78th Branch',
    type: 'branch',
    address: '78th Street, Between 31st & 32nd Streets, Chanayethazan, Mandalay',
    phone: '09-250009988',
    managerName: 'U Aung Ko',
    isActive: true,
    isDefault: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

export const DEFAULT_TRANSFERS: StockTransfer[] = [];

export const StorageService = {
  setSyncHandler: (handler: StorageChangeHandler | null) => {
    activeStorageSyncHandler = handler;
  },
  getSyncHandler: () => activeStorageSyncHandler,

  // Deletion Tombstones to prevent race conditions or ghost entity resurrects
  getDeletedLocationIds: (): string[] => {
    return getItem<string[]>(STORAGE_KEYS.DELETED_LOCATION_IDS, []);
  },
  recordDeletedLocationId: (id: string): void => {
    if (!id) return;
    const current = StorageService.getDeletedLocationIds();
    if (!current.includes(id)) {
      setItem(STORAGE_KEYS.DELETED_LOCATION_IDS, [...current, id], false);
    }
  },
  unrecordDeletedLocationId: (id: string): void => {
    const current = StorageService.getDeletedLocationIds();
    if (current.includes(id)) {
      setItem(STORAGE_KEYS.DELETED_LOCATION_IDS, current.filter(x => x !== id), false);
    }
  },
  getDeletedProductIds: (): string[] => {
    return getItem<string[]>(STORAGE_KEYS.DELETED_PRODUCT_IDS, []);
  },
  recordDeletedProductId: (id: string): void => {
    if (!id) return;
    const current = StorageService.getDeletedProductIds();
    if (!current.includes(id)) {
      setItem(STORAGE_KEYS.DELETED_PRODUCT_IDS, [...current, id], false);
    }
  },
  unrecordDeletedProductId: (id: string): void => {
    const current = StorageService.getDeletedProductIds();
    if (current.includes(id)) {
      setItem(STORAGE_KEYS.DELETED_PRODUCT_IDS, current.filter(x => x !== id), false);
    }
  },

  // Settings
  getSettings: (): ShopSettings => {
    let s = getItem(STORAGE_KEYS.SETTINGS, initialSettings);
    if (!s || typeof s !== 'object') {
      s = { ...initialSettings };
    }
    if (!s.shopName) {
      s.shopName = initialSettings.shopName;
    }
    // S1: Strictly strip all sensitive tokens/API keys from browser localStorage settings
    const hadLegacySecrets = hasLegacySecretsInSettings(s);
    s = stripSensitiveSecretsFromSettings(s);
    if (hadLegacySecrets) {
      setItem(STORAGE_KEYS.SETTINGS, s, false);
    }
    // Safeguard: If branding/logos are missing from settings, restore from durable branding backup
    try {
      const brandingBackup = getItem<any>(STORAGE_KEYS.BRANDING_BACKUP, null);
      if (brandingBackup && typeof brandingBackup === 'object') {
        if (!s.logoUrl && brandingBackup.logoUrl) s.logoUrl = brandingBackup.logoUrl;
        if (!s.faviconUrl && brandingBackup.faviconUrl) s.faviconUrl = brandingBackup.faviconUrl;
        if (!s.invoiceLogoUrl && brandingBackup.invoiceLogoUrl) s.invoiceLogoUrl = brandingBackup.invoiceLogoUrl;
        if (!s.shopLogoSize && brandingBackup.shopLogoSize) s.shopLogoSize = brandingBackup.shopLogoSize;
        if (!s.invoiceLogoSize && brandingBackup.invoiceLogoSize) s.invoiceLogoSize = brandingBackup.invoiceLogoSize;
        if (s.logoTransparentBg === undefined && brandingBackup.logoTransparentBg !== undefined) {
          s.logoTransparentBg = brandingBackup.logoTransparentBg;
        }
      }
    } catch {
      // ignore
    }
    // Purge mock staff identity references if still set to legacy test accounts
    if (s.currentStaffId === 'staff-1' || s.currentStaffName === 'Ko Aung Kyaw (Owner)') {
      s.currentStaffName = '';
      s.currentStaffId = '';
      s.currentStaffRole = 'Cashier';
    }
    if (s.invoiceCustomization?.qrAccountName === 'Ko Aung Kyaw (Golden Star)' || s.invoiceCustomization?.qrAccountName === 'Ko Aung Kyaw (Shop Account)' || s.invoiceCustomization?.qrAccountName === 'Shop Account (Golden Star)') {
      s.invoiceCustomization.qrAccountName = 'Shop Account (Win Mobile)';
    }

    return s;
  },
  saveSettings: (settings: ShopSettings, triggerSync = true) => {
    // S1: Never persist sensitive tokens/API keys into browser localStorage
    const cleanSettings = stripSensitiveSecretsFromSettings({ ...settings });

    // Persist branding backup whenever valid logos/branding are present
    try {
      const brandingBackup: any = getItem(STORAGE_KEYS.BRANDING_BACKUP, {});
      let changed = false;
      if (cleanSettings.logoUrl) {
        brandingBackup.logoUrl = cleanSettings.logoUrl;
        changed = true;
      }
      if (cleanSettings.faviconUrl) {
        brandingBackup.faviconUrl = cleanSettings.faviconUrl;
        changed = true;
      }
      if (cleanSettings.invoiceLogoUrl) {
        brandingBackup.invoiceLogoUrl = cleanSettings.invoiceLogoUrl;
        changed = true;
      }
      if (cleanSettings.shopLogoSize) {
        brandingBackup.shopLogoSize = cleanSettings.shopLogoSize;
        changed = true;
      }
      if (cleanSettings.invoiceLogoSize) {
        brandingBackup.invoiceLogoSize = cleanSettings.invoiceLogoSize;
        changed = true;
      }
      if (cleanSettings.logoTransparentBg !== undefined) {
        brandingBackup.logoTransparentBg = cleanSettings.logoTransparentBg;
        changed = true;
      }
      if (changed) {
        setItem(STORAGE_KEYS.BRANDING_BACKUP, brandingBackup, false);
      }
    } catch {
      // ignore
    }

    setItem(STORAGE_KEYS.SETTINGS, cleanSettings, triggerSync);
    if (triggerSync && activeStorageSyncHandler?.onSettingsUpsert) {
      activeStorageSyncHandler.onSettingsUpsert(cleanSettings);
    }
  },

  // Staff Users
  getStaffUsers: (): StaffUser[] => {
    let raw = getItem<StaffUser[]>(STORAGE_KEYS.STAFF_USERS, initialStaffUsers);
    if (!Array.isArray(raw)) {
      raw = [];
    }
    // Filter out mock staff users
    const filtered = raw.filter(u => u && !isMockStaffUser(u));
    // If mock users existed in storage, immediately persist the clean list without emitting events
    if (filtered.length !== raw.length) {
      setItem(STORAGE_KEYS.STAFF_USERS, filtered, false);
    }
    return filtered.map((u, idx) => {
      const sanitized: StaffUser = {
        ...u,
        username: u.username || (
          u.role === 'Owner' ? 'owner' :
          u.role === 'Manager' ? 'manager' :
          u.role === 'Inventory_Staff' ? 'stock' :
          `cashier${idx + 1}`
        ),
        restrictWorkingHours: u.role === 'Owner' ? false : Boolean(u.restrictWorkingHours),
        workStartTime: u.workStartTime || (u.restrictWorkingHours ? '07:30' : undefined),
        workEndTime: u.workEndTime || (u.restrictWorkingHours ? '19:00' : undefined),
      };
      if (sanitized.credentialHash) {
        delete sanitized.pin;
        delete sanitized.password;
      }
      return sanitized;
    });
  },
  purgeMockStaffUsers: (): StaffUser[] => {
    const raw = getItem<StaffUser[]>(STORAGE_KEYS.STAFF_USERS, []);
    const clean = (Array.isArray(raw) ? raw : []).filter(u => u && !isMockStaffUser(u));
    StorageService.saveStaffUsers(clean, true);
    return clean;
  },
  clearAllStaffUsers: (): void => {
    StorageService.saveStaffUsers([], true);
  },
  saveStaffUsers: (users: StaffUser[], triggerSync = true) => {
    const sanitizedUsers = users.map(u => {
      const copy = { ...u };
      if (copy.credentialHash) {
        delete copy.pin;
        delete copy.password;
      }
      return copy;
    });
    setItem(STORAGE_KEYS.STAFF_USERS, sanitizedUsers, triggerSync);
    if (triggerSync && activeStorageSyncHandler?.onStaffUsersBatch) {
      activeStorageSyncHandler.onStaffUsersBatch(users);
    }
  },
  saveStaffUser: (user: StaffUser, triggerSync = true) => {
    const users = StorageService.getStaffUsers();
    const sanitizedUser = { ...user };
    if (sanitizedUser.credentialHash) {
      delete sanitizedUser.pin;
      delete sanitizedUser.password;
    }
    const index = users.findIndex(u => u.id === user.id);
    if (index >= 0) {
      users[index] = sanitizedUser;
    } else {
      users.push(sanitizedUser);
    }
    StorageService.saveStaffUsers(users, false);
    if (triggerSync && activeStorageSyncHandler?.onStaffUserUpsert) {
      activeStorageSyncHandler.onStaffUserUpsert(user);
    }
  },
  deleteStaffUser: (
    id: string,
    triggerSync = true,
    currentStaffId?: string
  ): { success: boolean; error?: string } => {
    const existingUsers = StorageService.getStaffUsers();
    const target = existingUsers.find(u => u.id === id);
    if (!target) {
      return { success: false, error: 'Staff account not found.' };
    }

    const activeId = currentStaffId || StorageService.getSettings().currentStaffId;
    if (activeId && target.id === activeId) {
      return {
        success: false,
        error: 'Cannot delete the currently logged-in terminal operator. Switch to another Owner account first.',
      };
    }

    if (target.role === 'Owner' && target.active !== false) {
      const otherActiveOwners = existingUsers.filter(
        u => u.id !== id && u.role === 'Owner' && u.active !== false
      );
      if (otherActiveOwners.length === 0) {
        return {
          success: false,
          error: 'Cannot delete the last remaining active Owner account. At least one active Owner is required.',
        };
      }
    }

    const users = existingUsers.filter(u => u.id !== id);
    StorageService.saveStaffUsers(users, false);
    if (triggerSync && activeStorageSyncHandler?.onStaffUserDelete) {
      activeStorageSyncHandler.onStaffUserDelete(id);
    }
    return { success: true };
  },

  // Role Permissions
  getRolePermissions: (): Record<StaffRole, RolePermissions> => {
    const raw = getItem<Record<StaffRole, RolePermissions> | null>(STORAGE_KEYS.ROLE_PERMISSIONS, null);
    if (!raw) {
      return { ...DEFAULT_ROLE_PERMISSIONS };
    }
    // Deep merge to ensure newly added permission keys exist
    return {
      Owner: { ...DEFAULT_ROLE_PERMISSIONS.Owner, ...(raw.Owner || {}) },
      Manager: { ...DEFAULT_ROLE_PERMISSIONS.Manager, ...(raw.Manager || {}) },
      Cashier: { ...DEFAULT_ROLE_PERMISSIONS.Cashier, ...(raw.Cashier || {}) },
      Inventory_Staff: { ...DEFAULT_ROLE_PERMISSIONS.Inventory_Staff, ...(raw.Inventory_Staff || {}) },
    };
  },
  saveRolePermissions: (permissions: Record<StaffRole, RolePermissions>, triggerSync = true) => {
    setItem(STORAGE_KEYS.ROLE_PERMISSIONS, permissions, triggerSync);
  },
  resetRolePermissions: (role?: StaffRole): Record<StaffRole, RolePermissions> => {
    const current = StorageService.getRolePermissions();
    if (role) {
      current[role] = { ...DEFAULT_ROLE_PERMISSIONS[role] };
    } else {
      Object.assign(current, {
        Owner: { ...DEFAULT_ROLE_PERMISSIONS.Owner },
        Manager: { ...DEFAULT_ROLE_PERMISSIONS.Manager },
        Cashier: { ...DEFAULT_ROLE_PERMISSIONS.Cashier },
        Inventory_Staff: { ...DEFAULT_ROLE_PERMISSIONS.Inventory_Staff },
      });
    }
    StorageService.saveRolePermissions(current);
    return current;
  },

  // Products & Inventory
  getProducts: (): Product[] => {
    const rawProds = getItem(STORAGE_KEYS.PRODUCTS, initialProducts);
    const prods = Array.isArray(rawProds) ? rawProds.filter(p => p && typeof p === 'object' && p.id) : [];
    
    // Automatically purge mock products so store has clean, real inventory
    let list = prods.filter(p => !isMockProduct(p));
    if (list.length !== prods.length) {
      setItem(STORAGE_KEYS.PRODUCTS, list, false);
    }

    // Merge any duplicate products created from legacy repurchasing glitches
    const deduplicated: Product[] = [];
    const seenMap = new Map<string, number>();
    list.forEach(p => {
      if (!p || typeof p !== 'object') return;

      // Never auto-merge non-phone products if either product has empty child category/variant
      // Items without an explicit child category must remain distinct and independent
      const pChildCat = normalizeVariantText(p.childCategory || p.variant);
      if (!isPhoneCategory(p.category) && !pChildCat) {
        deduplicated.push({ ...p });
        return;
      }

      const key = getProductVariantKey(p) || p.id;
      if (seenMap.has(key)) {
        const existingIdx = seenMap.get(key)!;
        const existing = deduplicated[existingIdx];
        // Merge stock and IMEIs into the existing primary product
        existing.stock = (Number(existing.stock) || 0) + (Number(p.stock) || 0);
        if (p.costPrice && p.costPrice > 0) existing.costPrice = p.costPrice;
        if (p.sellingPrice && p.sellingPrice > 0) existing.sellingPrice = p.sellingPrice;
        if (p.imeiPairs && p.imeiPairs.length > 0) {
          const set = new Set((existing.imeiPairs || []).map(x => x.imei1));
          const add = p.imeiPairs.filter(x => !set.has(x.imei1));
          existing.imeiPairs = [...(existing.imeiPairs || []), ...add];
        }
        if (p.imeiList && p.imeiList.length > 0) {
          const set = new Set(existing.imeiList || []);
          p.imeiList.forEach(x => set.add(x));
          existing.imeiList = Array.from(set);
        }
        if (isPhoneCategory(existing.category) && (existing.imeiPairs?.length || existing.imeiList?.length)) {
          const count = existing.imeiPairs?.length || existing.imeiList?.length || 0;
          existing.stock = Math.max(existing.stock, count);
        }
      } else {
        seenMap.set(key, deduplicated.length);
        deduplicated.push({ ...p });
      }
    });
    if (deduplicated.length !== list.length) {
      setItem(STORAGE_KEYS.PRODUCTS, deduplicated, false);
      list = deduplicated;
    }

    let finalProducts = list.filter(Boolean).map(p => ({
      ...p,
      stock: typeof p.stock === 'number' && !isNaN(p.stock) ? p.stock : 0,
      costPrice: typeof p.costPrice === 'number' && !isNaN(p.costPrice) ? Math.round(p.costPrice) : 0,
      sellingPrice: typeof p.sellingPrice === 'number' && !isNaN(p.sellingPrice) ? Math.round(p.sellingPrice) : 0,
      minStockAlert: typeof p.minStockAlert === 'number' && !isNaN(p.minStockAlert) ? p.minStockAlert : 0,
      category: canonicalCategory(p.category),
      model: p.model || p.name || '',
      rom: p.rom || p.storage || '',
      storage: p.storage || p.rom || '',
      childCategory: p.childCategory || p.variant || '',
      variant: p.variant || p.childCategory || '',
      imeiList: Array.isArray(p.imeiList) ? p.imeiList : [],
      imeiPairs: Array.isArray(p.imeiPairs) ? p.imeiPairs : [],
    })).filter(p => !(p as any).archived);

    // Filter out any locally deleted product tombstones so remote snapshots or stale cache never resurrect them
    const deletedProductIds = new Set(StorageService.getDeletedProductIds());
    if (deletedProductIds.size > 0) {
      finalProducts = finalProducts.filter(p => !deletedProductIds.has(p.id));
    }

    return finalProducts;
  },
  saveProducts: (products: Product[], triggerSync = true) => {
    const deletedProductIds = new Set(StorageService.getDeletedProductIds());
    const filtered = (products || []).filter(p => p && p.id && !deletedProductIds.has(p.id) && !(p as any).archived);
    setItem(STORAGE_KEYS.PRODUCTS, filtered, triggerSync);
    if (triggerSync && activeStorageSyncHandler?.onProductsBatch) {
      activeStorageSyncHandler.onProductsBatch(filtered);
    }
  },
  findDuplicateSkuOrBarcode: (
    sku?: string,
    barcode?: string,
    excludeProductId?: string,
    productPool?: Product[]
  ): { field: 'sku' | 'barcode'; value: string; product: Product } | null => {
    const cleanSku = String(sku || '').trim();
    const normSku = cleanSku && cleanSku !== '-' ? cleanSku.toLowerCase() : '';
    const cleanBarcode = String(barcode || '').trim();
    const normBarcode = cleanBarcode && cleanBarcode !== '-' ? cleanBarcode.toLowerCase() : '';

    if (!normSku && !normBarcode) return null;

    const pool = productPool ?? StorageService.getProducts();
    for (const p of pool) {
      if (!p || (excludeProductId && p.id === excludeProductId)) continue;
      if (normSku) {
        const pSku = String(p.sku || '').trim().toLowerCase();
        if (pSku && pSku === normSku) {
          return { field: 'sku', value: cleanSku, product: p };
        }
      }
      if (normBarcode) {
        const pBarcode = String(p.barcode || '').trim().toLowerCase();
        if (pBarcode && pBarcode === normBarcode) {
          return { field: 'barcode', value: cleanBarcode, product: p };
        }
      }
    }
    return null;
  },
  generateUniqueBarcode: (productPool?: Product[]): string => {
    const pool = productPool ?? StorageService.getProducts();
    const existingBarcodes = new Set(
      pool.map(p => String(p?.barcode || '').trim().toLowerCase()).filter(Boolean)
    );
    for (let attempt = 0; attempt < 40; attempt++) {
      const candidate = `${Math.floor(100000000000 + Math.random() * 900000000000)}`;
      if (!existingBarcodes.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
    return `${Date.now()}${Math.floor(10 + Math.random() * 90)}`.slice(-12);
  },
  generateUniqueSku: (
    baseOrSpecs?: string | StructuredSkuSpecs,
    productPool?: Product[],
    excludeProductId?: string
  ): string => {
    const pool = productPool ?? StorageService.getProducts();
    const existingSkus = new Set(
      pool
        .filter((p) => p && (!excludeProductId || p.id !== excludeProductId))
        .map((p) => String(p?.sku || '').trim().toLowerCase())
        .filter(Boolean)
    );

    const isSpecs = Boolean(baseOrSpecs && typeof baseOrSpecs === 'object');
    const specs = isSpecs ? (baseOrSpecs as StructuredSkuSpecs) : undefined;
    const rawBase = isSpecs
      ? buildStructuredSkuBase(specs!)
      : String(baseOrSpecs || '').trim();

    if (rawBase && rawBase !== '-') {
      if (!existingSkus.has(rawBase.toLowerCase())) {
        return rawBase;
      }

      // If a phone SKU collides (e.g. same model + color, different RAM/ROM), disambiguate cleanly with RAM/ROM first
      if (specs && isPhoneCategory(specs.category)) {
        const ram = extractNormalizedRam(specs.ram, specs.storage);
        const rom = extractNormalizedRom(specs.rom, specs.storage);
        const storageTag = [ram, rom]
          .filter(Boolean)
          .map((t) => t.replace(/GB$/i, 'G'))
          .join('');
        if (storageTag) {
          const withStorage = `${rawBase}-${storageTag}`;
          if (!existingSkus.has(withStorage.toLowerCase())) {
            return withStorage;
          }
          for (let seq = 2; seq <= 99; seq++) {
            const candidate = `${withStorage}-${seq}`;
            if (!existingSkus.has(candidate.toLowerCase())) {
              return candidate;
            }
          }
        }
      }

      // Clean sequential suffix (-2, -3, ...) before falling back to random digits
      const cleanRoot = rawBase.replace(/-\d{1,6}$/, '');
      for (let seq = 2; seq <= 99; seq++) {
        const candidate = `${cleanRoot}-${seq}`;
        if (!existingSkus.has(candidate.toLowerCase())) {
          return candidate;
        }
      }
    }

    const prefix = specs
      ? abbreviateSubCategory(specs.subCategory, specs.category)
      : rawBase && rawBase !== '-'
        ? rawBase.replace(/-\d{2,6}$/, '')
        : 'SKU';

    for (let attempt = 0; attempt < 40; attempt++) {
      const suffix = `${Date.now().toString().slice(-4)}${Math.floor(10 + Math.random() * 90)}`;
      const candidate = `${prefix}-${suffix}`;
      if (!existingSkus.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
    return `${prefix}-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
  },
  scanDuplicateProductCodes: (
    productPool?: Product[]
  ): {
    skuGroups: Array<{ code: string; products: Product[] }>;
    barcodeGroups: Array<{ code: string; products: Product[] }>;
    affectedProductIds: string[];
    totalDuplicateProducts: number;
  } => {
    const pool = (productPool ?? StorageService.getProducts()).filter(p => p && p.id && !(p as any).archived);
    const skuMap = new Map<string, { displayCode: string; items: Product[] }>();
    const barcodeMap = new Map<string, { displayCode: string; items: Product[] }>();

    for (const p of pool) {
      const cleanSku = String(p.sku || '').trim();
      if (cleanSku && cleanSku !== '-') {
        const key = cleanSku.toLowerCase();
        const existing = skuMap.get(key);
        if (existing) {
          existing.items.push(p);
        } else {
          skuMap.set(key, { displayCode: cleanSku, items: [p] });
        }
      }
      const cleanBarcode = String(p.barcode || '').trim();
      if (cleanBarcode && cleanBarcode !== '-') {
        const key = cleanBarcode.toLowerCase();
        const existing = barcodeMap.get(key);
        if (existing) {
          existing.items.push(p);
        } else {
          barcodeMap.set(key, { displayCode: cleanBarcode, items: [p] });
        }
      }
    }

    // Put the item most likely to be the original/primary item first (highest stock, then earliest created)
    const sortKeepFirst = (items: Product[]) =>
      [...items].sort((a, b) => {
        const stockDiff = (Number(b.stock) || 0) - (Number(a.stock) || 0);
        if (stockDiff !== 0) return stockDiff;
        const aTime = a.lastRestockedAt ? Date.parse(a.lastRestockedAt) : 0;
        const bTime = b.lastRestockedAt ? Date.parse(b.lastRestockedAt) : 0;
        if (aTime !== bTime) return aTime - bTime;
        return String(a.id).localeCompare(String(b.id));
      });

    const skuGroups: Array<{ code: string; products: Product[] }> = [];
    const barcodeGroups: Array<{ code: string; products: Product[] }> = [];
    const affectedSet = new Set<string>();

    skuMap.forEach(({ displayCode, items }) => {
      if (items.length > 1) {
        const sorted = sortKeepFirst(items);
        skuGroups.push({ code: displayCode, products: sorted });
        sorted.forEach(item => affectedSet.add(item.id));
      }
    });

    barcodeMap.forEach(({ displayCode, items }) => {
      if (items.length > 1) {
        const sorted = sortKeepFirst(items);
        barcodeGroups.push({ code: displayCode, products: sorted });
        sorted.forEach(item => affectedSet.add(item.id));
      }
    });

    skuGroups.sort((a, b) => b.products.length - a.products.length || a.code.localeCompare(b.code));
    barcodeGroups.sort((a, b) => b.products.length - a.products.length || a.code.localeCompare(b.code));

    return {
      skuGroups,
      barcodeGroups,
      affectedProductIds: Array.from(affectedSet),
      totalDuplicateProducts: affectedSet.size,
    };
  },
  applyProductCodeFixes: (
    fixes: Array<{ productId: string; sku: string; barcode: string }>,
    triggerSync = true
  ): { success: boolean; error?: string; updatedProducts: Product[]; changedCount: number } => {
    const currentProducts = StorageService.getProducts();
    const fixMap = new Map<string, { sku: string; barcode: string }>();
    fixes.forEach(f => {
      if (f && f.productId) {
        fixMap.set(f.productId, {
          sku: String(f.sku || '').trim(),
          barcode: String(f.barcode || '').trim(),
        });
      }
    });

    if (fixMap.size === 0) {
      return { success: true, updatedProducts: currentProducts, changedCount: 0 };
    }

    const nowIso = new Date().toISOString();
    const changedProducts: Product[] = [];
    const nextProducts = currentProducts.map(p => {
      const fix = fixMap.get(p.id);
      if (!fix) return p;
      const nextSku = fix.sku || p.sku;
      const nextBarcode = fix.barcode || p.barcode;
      if (nextSku === p.sku && nextBarcode === p.barcode) {
        return p;
      }
      const updated: Product = {
        ...p,
        sku: nextSku,
        barcode: nextBarcode,
        updatedAt: nowIso,
      };
      changedProducts.push(updated);
      return updated;
    });

    // Verify none of the changed items collide with any other product in nextProducts
    for (const updated of changedProducts) {
      const dup = StorageService.findDuplicateSkuOrBarcode(
        updated.sku,
        updated.barcode,
        updated.id,
        nextProducts
      );
      if (dup) {
        const label = dup.field === 'sku' ? 'SKU' : 'Barcode';
        return {
          success: false,
          error: `Cannot apply: ${label} "${dup.value}" on "${updated.name}" still conflicts with "${dup.product.name}".`,
          updatedProducts: currentProducts,
          changedCount: 0,
        };
      }
    }

    StorageService.saveProducts(nextProducts, false);

    // Sync each changed product via R5-safe catalog upsert so cloud stock & IMEIs are never overwritten
    if (triggerSync && activeStorageSyncHandler?.onProductUpsert) {
      changedProducts.forEach(prod => {
        activeStorageSyncHandler?.onProductUpsert?.(prod);
      });
    }

    // Also update open (non-received, non-cancelled) Purchase Orders referencing repaired products
    if (changedProducts.length > 0) {
      const updatedById = new Map(changedProducts.map(p => [p.id, p]));
      const purchases = StorageService.getPurchases();
      let purchasesChanged = false;
      const updatedPurchasesList: PurchaseRecord[] = [];
      const nextPurchases = purchases.map(po => {
        if (!po || po.status === 'received' || po.status === 'cancelled' || !Array.isArray(po.items)) {
          return po;
        }
        let poModified = false;
        const nextItems = po.items.map(item => {
          const rep = item.productId ? updatedById.get(item.productId) : undefined;
          if (!rep) return item;
          if (item.sku === rep.sku && item.barcode === rep.barcode) return item;
          poModified = true;
          return {
            ...item,
            sku: rep.sku,
            barcode: rep.barcode,
          };
        });
        if (!poModified) return po;
        purchasesChanged = true;
        const updatedPo = { ...po, items: nextItems };
        updatedPurchasesList.push(updatedPo);
        return updatedPo;
      });
      if (purchasesChanged) {
        StorageService.savePurchases(nextPurchases, false);
        if (triggerSync && activeStorageSyncHandler?.onPurchaseUpsert) {
          updatedPurchasesList.forEach(po => activeStorageSyncHandler?.onPurchaseUpsert?.(po));
        }
      }
    }

    return {
      success: true,
      updatedProducts: nextProducts,
      changedCount: changedProducts.length,
    };
  },
  saveProduct: (
    product: Product,
    changedByStaff?: string,
    triggerSync = true
  ): { success: boolean; error?: string; conflict?: { field: 'sku' | 'barcode'; value: string; product: Product } } => {
    const products = StorageService.getProducts();
    const trimmedSku = String(product.sku || '').trim();
    const trimmedBarcode = String(product.barcode || '').trim();

    const duplicate = StorageService.findDuplicateSkuOrBarcode(
      trimmedSku,
      trimmedBarcode,
      product.id,
      products
    );
    if (duplicate) {
      const label = duplicate.field === 'sku' ? 'SKU' : 'Barcode';
      const errorMsg = `Duplicate ${label} "${duplicate.value}" is already used by "${duplicate.product.name}".`;
      console.warn(`[StorageService.saveProduct] Blocked duplicate ${duplicate.field}:`, errorMsg);
      return { success: false, error: errorMsg, conflict: duplicate };
    }

    StorageService.unrecordDeletedProductId(product.id);
    const activeLocId = StorageService.getActiveLocationId();
    const activeLocName = StorageService.getLocations().find(l => l.id === activeLocId)?.name || 'Main Store';
    const nowIso = product.updatedAt || new Date().toISOString();

    const stampedPairs = Array.isArray(product.imeiPairs)
      ? product.imeiPairs.map(pair => ({
          ...pair,
          status: pair.status || 'In Stock',
          locationId: pair.locationId || activeLocId,
          locationName: pair.locationName || activeLocName,
        }))
      : product.imeiPairs;

    const stampedProduct: Product = {
      ...product,
      sku: trimmedSku,
      barcode: trimmedBarcode,
      costPrice: Math.round(Number(product.costPrice) || 0),
      sellingPrice: Math.round(Number(product.sellingPrice) || 0),
      rom: product.rom || product.storage || '',
      storage: product.storage || product.rom || '',
      childCategory: product.childCategory || product.variant || '',
      variant: product.variant || product.childCategory || '',
      ...(stampedPairs !== undefined ? { imeiPairs: stampedPairs } : {}),
      updatedAt: nowIso,
    };
    const index = products.findIndex(p => p.id === stampedProduct.id);
    let pendingBranchEntry: BranchInventory | null = null;

    if (index >= 0) {
      const existing = products[index];

      // Automatically capture price revisions if sellingPrice or costPrice changed
      if (existing.sellingPrice !== stampedProduct.sellingPrice || (stampedProduct.costPrice !== undefined && existing.costPrice !== stampedProduct.costPrice)) {
        const oldSelling = existing.sellingPrice;
        const newSelling = stampedProduct.sellingPrice;
        const oldCost = existing.costPrice || 0;
        const newCost = stampedProduct.costPrice !== undefined ? stampedProduct.costPrice : oldCost;
        const priceDelta = newSelling - oldSelling;
        const pctChange = oldSelling > 0 ? Number(((priceDelta / oldSelling) * 100).toFixed(1)) : 0;
        const oldMargin = oldSelling > 0 ? Number((((oldSelling - oldCost) / oldSelling) * 100).toFixed(1)) : 0;
        const newMargin = newSelling > 0 ? Number((((newSelling - newCost) / newSelling) * 100).toFixed(1)) : 0;

        const priceRecord: PriceChangeRecord = {
          id: `pc-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          productId: stampedProduct.id,
          productName: stampedProduct.name,
          timestamp: new Date().toISOString(),
          oldSellingPrice: oldSelling,
          newSellingPrice: newSelling,
          oldCostPrice: oldCost,
          newCostPrice: newCost,
          priceDelta,
          percentageChange: pctChange,
          oldMarginPercent: oldMargin,
          newMarginPercent: newMargin,
          reason: priceDelta < 0 ? 'promo_discount' : 'market_adjustment',
          reasonNotes: `Price updated via product catalog editor (${priceDelta >= 0 ? '+' : ''}${priceDelta.toLocaleString()} Ks)`,
          changedBy: changedByStaff || 'Authorized Staff',
          effectiveDate: toMmtDateString(),
        };
        StorageService.recordPriceChange(priceRecord);
      }

      // Automatically capture stock adjustments & compute branch_inventory delta BEFORE overwriting products[]
      if (existing.stock !== stampedProduct.stock) {
        const diff = stampedProduct.stock - existing.stock;
        const oldImeiSet = new Set((existing.imeiList || []).map(im => String(im).trim()));
        const newImeiSet = new Set((stampedProduct.imeiList || []).map(im => String(im).trim()));
        const changedImeis = diff > 0
          ? Array.from(newImeiSet).filter(im => !oldImeiSet.has(im))
          : Array.from(oldImeiSet).filter(im => !newImeiSet.has(im));
        const adjRecord: StockAdjustment = {
          id: `adj-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          productId: stampedProduct.id,
          productName: stampedProduct.name,
          type: diff > 0 ? 'add' : 'reduce',
          quantityChange: diff,
          previousStock: existing.stock,
          newStock: stampedProduct.stock,
          reason: diff > 0 ? 'restock' : 'correction',
          reasonNotes: `Direct inventory level adjustment via product editor (${diff > 0 ? '+' : ''}${diff} units)`,
          timestamp: new Date().toISOString(),
          adjustedBy: changedByStaff || 'Authorized Staff',
          ...(changedImeis.length > 0 ? { imeiList: changedImeis } : {}),
        };
        StorageService.recordStockAdjustment(adjRecord);

        // Read current branch stock BEFORE mutating products[] so legacy fallback does not double-count
        const currentBranch = StorageService.getBranchProductStock(stampedProduct.id, activeLocId);
        const nextOnHand = Math.max(0, (currentBranch.onHandStock || 0) + diff);
        pendingBranchEntry = {
          ...currentBranch,
          onHandStock: nextOnHand,
          availableStock: Math.max(0, nextOnHand - (currentBranch.reservedStock || 0)),
          minThreshold: stampedProduct.minStockAlert ?? currentBranch.minThreshold,
          localSellingPrice: stampedProduct.sellingPrice ?? currentBranch.localSellingPrice,
          updatedAt: nowIso,
        };
      }

      products[index] = stampedProduct;
    } else {
      products.unshift(stampedProduct);
      const initialQty = Math.max(0, Number(stampedProduct.stock) || 0);
      pendingBranchEntry = {
        id: `${stampedProduct.id}_${activeLocId}`,
        productId: stampedProduct.id,
        locationId: activeLocId,
        onHandStock: initialQty,
        reservedStock: 0,
        availableStock: initialQty,
        minThreshold: stampedProduct.minStockAlert || 2,
        localSellingPrice: stampedProduct.sellingPrice,
        updatedAt: nowIso,
      };
    }
    StorageService.saveProducts(products, false);

    if (pendingBranchEntry) {
      StorageService.saveBranchInventory(pendingBranchEntry, triggerSync);
    }

    if (triggerSync && activeStorageSyncHandler?.onProductUpsert) {
      activeStorageSyncHandler.onProductUpsert(stampedProduct);
    }
    return { success: true };
  },
  bulkSaveProducts: (newProducts: Product[], mergeDuplicates: boolean = true, triggerSync: boolean = true) => {
    if (!newProducts || !Array.isArray(newProducts) || newProducts.length === 0) return;
    const existing = StorageService.getProducts();
    const currentList = [...existing];
    const activeLocId = StorageService.getActiveLocationId();
    const activeLocName = StorageService.getLocations().find(l => l.id === activeLocId)?.name || 'Main Store';
    const nowIso = new Date().toISOString();

    // Track exact branch inventory changes BEFORE saving currentList so legacy fallbacks stay accurate
    const branchUpdates = new Map<string, BranchInventory>();

    newProducts.filter(p => p && typeof p === 'object' && p.id).forEach(rawProd => {
      const stampedNewPairs = Array.isArray(rawProd.imeiPairs)
        ? rawProd.imeiPairs.map(pair => ({
            ...pair,
            status: pair.status || 'In Stock',
            locationId: pair.locationId || activeLocId,
            locationName: pair.locationName || activeLocName,
          }))
        : rawProd.imeiPairs;
      const newProd: Product = {
        ...rawProd,
        sku: String(rawProd.sku || '').trim(),
        barcode: String(rawProd.barcode || '').trim(),
        ...(stampedNewPairs !== undefined ? { imeiPairs: stampedNewPairs } : {}),
      };

      if (mergeDuplicates) {
        // Match exact variant only (or same product by SKU/barcode when it's the same variant)
        const exactMatchIndex = currentList.findIndex(p =>
          p && isSameProductVariant(p, newProd)
        );

        if (exactMatchIndex >= 0) {
          const match = currentList[exactMatchIndex];
          const isPhone = isPhoneCategory(match.category);
          const prevStock = Number(match.stock) || 0;

          // Merge IMEIs
          const mergedPairs = [...(match.imeiPairs || [])];
          (newProd.imeiPairs || []).forEach(p => {
            if (p && p.imei1 && !mergedPairs.some(ep => ep.imei1 === p.imei1)) {
              mergedPairs.push(p);
            }
          });

          const mergedFlatList = new Set(match.imeiList || []);
          (newProd.imeiList || []).forEach(im => {
            if (im) mergedFlatList.add(im);
          });

          const nextStock = isPhone && mergedPairs.length > 0
            ? mergedPairs.length
            : (typeof newProd.stock === 'number' ? newProd.stock : match.stock);

          const updatedMatch: Product = {
            ...match,
            costPrice: newProd.costPrice > 0 ? newProd.costPrice : match.costPrice,
            sellingPrice: newProd.sellingPrice > 0 ? newProd.sellingPrice : match.sellingPrice,
            stock: nextStock,
            imeiPairs: isPhone && mergedPairs.length > 0 ? mergedPairs : match.imeiPairs,
            imeiList: isPhone && mergedFlatList.size > 0 ? Array.from(mergedFlatList) : match.imeiList,
            lastRestockedAt: newProd.lastRestockedAt || match.lastRestockedAt || nowIso,
            isGiftItem: newProd.isGiftItem !== undefined ? newProd.isGiftItem : match.isGiftItem,
            focType: newProd.focType || match.focType,
          };
          currentList[exactMatchIndex] = updatedMatch;

          const stockDelta = nextStock - prevStock;
          const prevBranch = branchUpdates.get(match.id) || StorageService.getBranchProductStock(match.id, activeLocId);
          const nextOnHand = Math.max(0, (prevBranch.onHandStock || 0) + stockDelta);
          branchUpdates.set(match.id, {
            ...prevBranch,
            onHandStock: nextOnHand,
            availableStock: Math.max(0, nextOnHand - (prevBranch.reservedStock || 0)),
            localSellingPrice: updatedMatch.sellingPrice,
            updatedAt: nowIso,
          });
          return;
        }
      }

      // Block duplicate SKU or Barcode belonging to a different catalog item
      const duplicateCode = StorageService.findDuplicateSkuOrBarcode(
        newProd.sku,
        newProd.barcode,
        newProd.id,
        currentList
      );
      if (duplicateCode) {
        console.warn(
          `[StorageService.bulkSaveProducts] Skipped "${newProd.name}": duplicate ${duplicateCode.field} "${duplicateCode.value}" already used by "${duplicateCode.product.name}".`
        );
        return;
      }

      // Check if product with identical ID exists
      const idIndex = currentList.findIndex(p => p && p.id === newProd.id);
      if (idIndex >= 0) {
        const prevStock = Number(currentList[idIndex].stock) || 0;
        const nextStock = Math.max(0, Number(newProd.stock) || 0);
        const stockDelta = nextStock - prevStock;
        const prevBranch = branchUpdates.get(newProd.id) || StorageService.getBranchProductStock(newProd.id, activeLocId);
        const nextOnHand = Math.max(0, (prevBranch.onHandStock || 0) + stockDelta);
        branchUpdates.set(newProd.id, {
          ...prevBranch,
          onHandStock: nextOnHand,
          availableStock: Math.max(0, nextOnHand - (prevBranch.reservedStock || 0)),
          localSellingPrice: newProd.sellingPrice,
          updatedAt: nowIso,
        });
        currentList[idIndex] = newProd;
      } else {
        const initialQty = Math.max(0, Number(newProd.stock) || 0);
        branchUpdates.set(newProd.id, {
          id: `${newProd.id}_${activeLocId}`,
          productId: newProd.id,
          locationId: activeLocId,
          onHandStock: initialQty,
          reservedStock: 0,
          availableStock: initialQty,
          minThreshold: newProd.minStockAlert || 2,
          localSellingPrice: newProd.sellingPrice,
          updatedAt: nowIso,
        });
        currentList.unshift(newProd);
      }
    });

    StorageService.saveProducts(currentList, false);

    // Apply all tracked branch_inventory updates atomically to local list & optionally sync
    if (branchUpdates.size > 0) {
      const branchList = [...StorageService.getBranchInventoryList()];
      branchUpdates.forEach((entry) => {
        const idx = branchList.findIndex(
          i => i.id === entry.id || (i.productId === entry.productId && i.locationId === entry.locationId)
        );
        if (idx >= 0) {
          branchList[idx] = entry;
        } else {
          branchList.push(entry);
        }
      });
      StorageService.saveBranchInventoryList(branchList, triggerSync);
    }

    if (triggerSync) {
      if (activeStorageSyncHandler?.onProductsBatch) {
        activeStorageSyncHandler.onProductsBatch(currentList);
      } else if (activeStorageSyncHandler?.onProductUpsert) {
        newProducts.forEach(np => activeStorageSyncHandler?.onProductUpsert?.(np));
      }
    }
  },
  deleteProduct: (id: string, triggerSync = true) => {
    StorageService.recordDeletedProductId(id);
    const products = StorageService.getProducts().filter(p => p.id !== id);
    StorageService.saveProducts(products, false);
    if (triggerSync && activeStorageSyncHandler?.onProductDelete) {
      activeStorageSyncHandler.onProductDelete(id);
    }
    // Also clean up any localized branch_inventory entries for the deleted product
    const branchInv = StorageService.getBranchInventoryList().filter(b => b.productId !== id);
    StorageService.saveBranchInventoryList(branchInv, triggerSync);
  },
  clearAllProducts: (triggerSync = true) => {
    const existing = StorageService.getProducts();
    existing.forEach(p => StorageService.recordDeletedProductId(p.id));
    StorageService.saveProducts([], false);
    if (triggerSync && activeStorageSyncHandler?.onProductDelete) {
      existing.forEach(p => activeStorageSyncHandler?.onProductDelete?.(p.id));
    }
  },
  purgeMockProducts: (triggerSync = true) => {
    const current = StorageService.getProducts();
    const filtered = current.filter(p => !isMockProduct(p));
    StorageService.saveProducts(filtered);
    if (triggerSync && activeStorageSyncHandler?.onProductDelete) {
      current.forEach(p => {
        if (isMockProduct(p)) {
          activeStorageSyncHandler?.onProductDelete?.(p.id);
        }
      });
    }
    return filtered;
  },

  // Damage Logs (3-Phase Quarantine, Assessment & Disposition System)
  getDamageLogs: (): DamageLog[] => getItem(STORAGE_KEYS.DAMAGE_LOGS, initialDamageLogs),
  saveDamageLogs: (logs: DamageLog[], triggerSync = true) => setItem(STORAGE_KEYS.DAMAGE_LOGS, logs, triggerSync),
  addDamageLog: (log: DamageLog) => {
    const logs = StorageService.getDamageLogs();
    logs.unshift(log);
    StorageService.saveDamageLogs(logs);
  },
  updateDamageLog: (updatedLog: DamageLog) => {
    const logs = StorageService.getDamageLogs();
    const idx = logs.findIndex(l => l.id === updatedLog.id);
    if (idx !== -1) {
      logs[idx] = updatedLog;
    } else {
      logs.unshift(updatedLog);
    }
    StorageService.saveDamageLogs(logs);
  },
  deleteDamageLog: (id: string) => {
    const logs = StorageService.getDamageLogs().filter(l => l.id !== id);
    StorageService.saveDamageLogs(logs);
  },

  // User Activity & Audit Log History
  getAuditLogs: (): AuditLogEntry[] => {
    const raw = getItem<AuditLogEntry[]>(STORAGE_KEYS.AUDIT_LOGS, []);
    const list = (Array.isArray(raw) ? raw : []).filter(l => l && !isMockAuditLog(l));
    list.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    return list;
  },
  saveAuditLogs: (logs: AuditLogEntry[], triggerSync = true) => setItem(STORAGE_KEYS.AUDIT_LOGS, logs, triggerSync),
  addAuditLog: (entry: AuditLogEntry | (Partial<AuditLogEntry> & { actionType: AuditActionType; category: AuditCategory; severity: AuditSeverity; summary: string }), triggerSync = true): AuditLogEntry => {
    const currentSettings = StorageService.getSettings();
    const staffUsers = StorageService.getStaffUsers();
    let resolvedStaffId = entry.staffId || currentSettings?.currentStaffId || 'staff-admin';
    let resolvedStaffName = entry.staffName || currentSettings?.currentStaffName || 'System Admin';
    let resolvedStaffRole = entry.staffRole || currentSettings?.currentStaffRole || 'Owner';

    // If caller passed a staff name into staffId without staffName, resolve against staffUsers
    if (entry.staffId && !entry.staffName) {
      const matchedById = staffUsers.find(u => u.id === entry.staffId);
      const matchedByName = !matchedById
        ? staffUsers.find(u => u.name.toLowerCase() === entry.staffId!.toLowerCase())
        : undefined;
      const matched = matchedById || matchedByName;
      if (matched) {
        resolvedStaffId = matched.id;
        resolvedStaffName = matched.name;
        resolvedStaffRole = matched.role;
      } else if (entry.staffId !== 'admin' && entry.staffId !== 'staff-admin') {
        resolvedStaffName = entry.staffId;
      }
    }

    const fullEntry: AuditLogEntry = {
      id: entry.id || `audit-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      timestamp: entry.timestamp || new Date().toISOString(),
      staffId: resolvedStaffId,
      staffName: resolvedStaffName,
      staffRole: resolvedStaffRole,
      actionType: entry.actionType,
      category: entry.category,
      severity: entry.severity,
      summary: entry.summary,
      details: entry.details,
      clientDevice: entry.clientDevice || 'Terminal (POS)',
      ipAddress: entry.ipAddress,
      expireAt: entry.expireAt || new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString()
    };
    const logs = StorageService.getAuditLogs().filter(l => l.id !== fullEntry.id);
    logs.unshift(fullEntry);
    if (logs.length > 1500) {
      logs.length = 1500;
    }
    StorageService.saveAuditLogs(logs, false);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mobileshop_audit_logged', { detail: fullEntry }));
      window.dispatchEvent(new CustomEvent('mobileshop_data_updated', { detail: { key: 'AUDIT_LOGS' } }));
    }
    if (triggerSync && activeStorageSyncHandler?.onAuditLogUpsert) {
      activeStorageSyncHandler.onAuditLogUpsert(fullEntry);
    }
    return fullEntry;
  },
  clearAuditLogs: () => {
    StorageService.saveAuditLogs([]);
  },

  // Stock Adjustments (Flexible Quantity Adjust logging)
  getStockAdjustments: (): StockAdjustment[] => getItem(STORAGE_KEYS.STOCK_ADJUSTMENTS, initialStockAdjustments),
  saveStockAdjustments: (adjustments: StockAdjustment[], triggerSync = true) => {
    setItem(STORAGE_KEYS.STOCK_ADJUSTMENTS, adjustments, true);
    if (triggerSync && activeStorageSyncHandler?.onStockAdjustmentsBatch) {
      activeStorageSyncHandler.onStockAdjustmentsBatch(adjustments);
    }
  },
  recordStockAdjustment: (adjustment: StockAdjustment, triggerSync = true) => {
    const adjustments = StorageService.getStockAdjustments();
    const existingIdx = adjustments.findIndex(a => a.id === adjustment.id);
    if (existingIdx >= 0) {
      adjustments[existingIdx] = adjustment;
    } else {
      adjustments.unshift(adjustment);
    }
    if (adjustments.length > 1000) {
      adjustments.length = 1000;
    }
    StorageService.saveStockAdjustments(adjustments, false);
    if (triggerSync && activeStorageSyncHandler?.onStockAdjustmentUpsert) {
      activeStorageSyncHandler.onStockAdjustmentUpsert(adjustment);
    }
  },
  adjustStock: (adjustment: StockAdjustment, triggerSync = true) => {
    const activeLocId = adjustment.locationId || StorageService.getActiveLocationId();
    const activeLocName = adjustment.locationName || StorageService.getLocations().find(l => l.id === activeLocId)?.name || 'Main Store';
    const nowIso = new Date().toISOString();

    const products = StorageService.getProducts();
    const prod = products.find(p => p.id === adjustment.productId);
    const currentBranch = prod ? StorageService.getBranchProductStock(prod.id, activeLocId) : null;

    const rawDelta = Number(adjustment.quantityChange || 0);
    const curBranchOnHand = Math.max(0, Number(currentBranch?.onHandStock) || 0);
    const curBranchReserved = Math.max(0, Number(currentBranch?.reservedStock) || 0);
    const nextOnHand = Math.max(curBranchReserved, curBranchOnHand + rawDelta);
    const appliedDelta = currentBranch ? (nextOnHand - curBranchOnHand) : rawDelta;

    const stampedAdjustment: StockAdjustment = {
      ...adjustment,
      quantityChange: appliedDelta,
      locationId: activeLocId,
      locationName: activeLocName,
    };

    StorageService.recordStockAdjustment(stampedAdjustment, triggerSync);

    if (prod && currentBranch) {
      prod.stock = Math.max(0, (Number(prod.stock) || 0) + appliedDelta);
      prod.updatedAt = nowIso;

      // Maintain serialized device IMEIs (both imeiList and imeiPairs strictly in sync)
      if (stampedAdjustment.imeiList && stampedAdjustment.imeiList.length > 0) {
        const cleanedImeis = Array.from(new Set(stampedAdjustment.imeiList.map(im => String(im || '').trim()).filter(Boolean)));
        const isReduction =
          appliedDelta < 0 ||
          stampedAdjustment.type === 'reduce' ||
          stampedAdjustment.reason === 'damaged' ||
          stampedAdjustment.reason === 'return_supplier' ||
          stampedAdjustment.reason === 'sample';

        if (isReduction) {
          const removedSet = new Set(cleanedImeis);
          if (prod.imeiList) {
            prod.imeiList = prod.imeiList.filter(im => !removedSet.has(String(im).trim()));
          }
          if (prod.imeiPairs) {
            prod.imeiPairs = prod.imeiPairs.filter(
              pair => !removedSet.has(String(pair.imei1).trim()) && (!pair.imei2 || !removedSet.has(String(pair.imei2).trim()))
            );
          }
        } else if (appliedDelta > 0 || stampedAdjustment.type === 'add' || stampedAdjustment.reason === 'restock') {
          const existingImeis = new Set((prod.imeiList || []).map(im => String(im).trim()));
          const toAdd = cleanedImeis.filter(im => !existingImeis.has(im));
          if (!prod.imeiList) prod.imeiList = [];
          prod.imeiList.push(...toAdd);

          const existingPairs = Array.isArray(prod.imeiPairs) ? [...prod.imeiPairs] : [];
          const existingPairKeys = new Set<string>();
          existingPairs.forEach(p => {
            if (p.imei1) existingPairKeys.add(String(p.imei1).trim());
            if (p.imei2) existingPairKeys.add(String(p.imei2).trim());
          });
          toAdd.forEach(im => {
            if (!existingPairKeys.has(im)) {
              existingPairs.push({
                imei1: im,
                status: 'In Stock',
                costPrice: prod.costPrice,
                sellingPrice: prod.sellingPrice,
                receivedDate: nowIso,
                locationId: activeLocId,
                locationName: activeLocName,
              });
              existingPairKeys.add(im);
            }
          });
          prod.imeiPairs = existingPairs;
        }
      }

      StorageService.saveProducts(products, false);

      // Update localized branch inventory for this product at the target branch (cloud sync handled atomically by syncStockAdjustment)
      StorageService.saveBranchInventory(
        {
          ...currentBranch,
          onHandStock: nextOnHand,
          availableStock: Math.max(0, nextOnHand - curBranchReserved),
          updatedAt: nowIso,
        },
        false
      );
      StorageService.touchLastUpdated();
    }
  },

  // Product Price Change History & Activity Tracking
  getPriceChanges: (): PriceChangeRecord[] => getItem(STORAGE_KEYS.PRICE_CHANGES, initialPriceChanges),
  savePriceChanges: (records: PriceChangeRecord[], triggerSync = true) => setItem(STORAGE_KEYS.PRICE_CHANGES, records, triggerSync),
  recordPriceChange: (record: PriceChangeRecord) => {
    const records = StorageService.getPriceChanges();
    records.unshift(record);
    if (records.length > 1000) {
      records.length = 1000;
    }
    StorageService.savePriceChanges(records);
  },
  getPriceChangesForProduct: (productId: string): PriceChangeRecord[] => {
    return StorageService.getPriceChanges().filter(p => p.productId === productId);
  },
  updateProductPrice: (
    productId: string,
    newSellingPrice: number,
    newCostPrice?: number,
    reason: PriceChangeReason = 'market_adjustment',
    reasonNotes?: string,
    changedBy: string = 'Authorized Staff'
  ): { success: boolean; product?: Product; priceRecord?: PriceChangeRecord } => {
    const products = StorageService.getProducts();
    const prod = products.find(p => p.id === productId);
    if (!prod) return { success: false };

    const oldSelling = prod.sellingPrice;
    const oldCost = prod.costPrice || 0;
    const newCost = newCostPrice !== undefined ? newCostPrice : oldCost;
    const priceDelta = newSellingPrice - oldSelling;
    const pctChange = oldSelling > 0 ? Number(((priceDelta / oldSelling) * 100).toFixed(1)) : 0;
    const oldMargin = oldSelling > 0 ? Number((((oldSelling - oldCost) / oldSelling) * 100).toFixed(1)) : 0;
    const newMargin = newSellingPrice > 0 ? Number((((newSellingPrice - newCost) / newSellingPrice) * 100).toFixed(1)) : 0;

    const priceRecord: PriceChangeRecord = {
      id: `pc-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      productId: prod.id,
      productName: prod.name,
      timestamp: new Date().toISOString(),
      oldSellingPrice: oldSelling,
      newSellingPrice: newSellingPrice,
      oldCostPrice: oldCost,
      newCostPrice: newCost,
      priceDelta,
      percentageChange: pctChange,
      oldMarginPercent: oldMargin,
      newMarginPercent: newMargin,
      reason,
      reasonNotes: reasonNotes || `Price revised: ${priceDelta >= 0 ? '+' : ''}${priceDelta.toLocaleString()} Ks`,
      changedBy,
      effectiveDate: toMmtDateString(),
    };

    StorageService.recordPriceChange(priceRecord);

    prod.sellingPrice = Math.round(Number(newSellingPrice) || 0);
    if (newCostPrice !== undefined) {
      prod.costPrice = Math.round(Number(newCostPrice) || 0);
    }
    prod.updatedAt = new Date().toISOString();
    StorageService.saveProducts(products, false);

    if (activeStorageSyncHandler?.onProductPriceUpdate) {
      activeStorageSyncHandler.onProductPriceUpdate(prod.id, prod.sellingPrice, prod.costPrice);
    } else if (activeStorageSyncHandler?.onProductUpsert) {
      activeStorageSyncHandler.onProductUpsert(prod);
    }

    return { success: true, product: prod, priceRecord };
  },

  // Physical Stock Audits & Stock Taking Sessions
  getStockAudits: (): StockAuditSession[] => getItem(STORAGE_KEYS.STOCK_AUDITS, initialStockAudits),
  saveStockAudits: (audits: StockAuditSession[], triggerSync = true) => setItem(STORAGE_KEYS.STOCK_AUDITS, audits, triggerSync),
  saveStockAudit: (audit: StockAuditSession, triggerSync = true) => {
    const activeLocId = audit.locationId || StorageService.getActiveLocationId();
    const activeLocName = audit.locationName || StorageService.getLocations().find(l => l.id === activeLocId)?.name || 'Main Store';
    const stampedAudit: StockAuditSession = {
      ...audit,
      locationId: activeLocId,
      locationName: activeLocName,
    };
    const audits = StorageService.getStockAudits();
    const index = audits.findIndex(a => a.id === stampedAudit.id);
    if (index >= 0) {
      audits[index] = stampedAudit;
    } else {
      audits.unshift(stampedAudit);
    }
    StorageService.saveStockAudits(audits, true);
    if (triggerSync && activeStorageSyncHandler?.onStockAuditUpsert) {
      activeStorageSyncHandler.onStockAuditUpsert(stampedAudit);
    }
  },
  deleteStockAudit: (id: string, triggerSync = true): { success: boolean; error?: string } => {
    const allAudits = StorageService.getStockAudits();
    const target = allAudits.find(a => a.id === id);
    if (!target) {
      return { success: false, error: 'Stock audit record not found.' };
    }
    // Odoo @api.ondelete guard: never delete validated/reconciled inventory audit documents
    if (target.reconciled || target.status === 'completed') {
      return {
        success: false,
        error: `Cannot delete reconciled audit ${target.auditNumber}. Reconciled audit records are locked for financial & stock traceability.`,
      };
    }
    const audits = allAudits.filter(a => a.id !== id);
    StorageService.saveStockAudits(audits, true);
    if (triggerSync && activeStorageSyncHandler?.onStockAuditDelete) {
      activeStorageSyncHandler.onStockAuditDelete(id);
    }
    return { success: true };
  },
  reconcileStockAudit: (
    auditId: string,
    staffName: string = 'Admin',
    options?: { includeUncounted?: boolean }
  ): { success: boolean; error?: string; adjustedCount?: number } => {
    const audits = StorageService.getStockAudits();
    const auditIndex = audits.findIndex(a => a.id === auditId);
    if (auditIndex === -1) {
      return { success: false, error: 'Audit session not found.' };
    }

    const audit = audits[auditIndex];
    // Idempotency lock: prevent double-reconciliation of already completed/reconciled/cancelled audits
    if (audit.reconciled || audit.status === 'completed' || audit.status === 'cancelled') {
      return {
        success: false,
        error: `Audit ${audit.auditNumber} is already ${audit.reconciled ? 'reconciled' : audit.status} and cannot be applied again.`,
      };
    }

    const includeUncounted = Boolean(options?.includeUncounted);
    const products = StorageService.getProducts();
    const adjustments = StorageService.getStockAdjustments();
    const now = new Date().toISOString();

    const auditLocId = audit.locationId || StorageService.getActiveLocationId();
    const auditLocName = audit.locationName || StorageService.getLocations().find(l => l.id === auditLocId)?.name || 'Main Store';
    const pendingBranchUpdates: BranchInventory[] = [];
    const newAdjustments: StockAdjustment[] = [];
    const productUpdates: Array<{
      product: Product;
      branchId: string;
      branchOnHand: number;
      branchReserved: number;
      deltaStock: number;
      addedImeis: string[];
      removedImeis: string[];
    }> = [];

    const NON_SELLABLE_STATUSES = new Set([
      'Quarantined',
      'Pending RMA',
      'Written-Off',
      'In Transit',
      'Reserved',
      'Sold',
      'RMA Resolved',
    ]);

    audit.items.forEach(item => {
      if (!includeUncounted && item.status === 'uncounted') {
        return;
      }

      const prod = products.find(p => p.id === item.productId);
      if (!prod) return;

      const currentBranch = StorageService.getBranchProductStock(prod.id, auditLocId);
      const curReserved = Math.max(0, Number(currentBranch.reservedStock) || 0);
      const curOnHand = Math.max(0, Number(currentBranch.onHandStock) || 0);
      const curAvailable = Math.max(0, curOnHand - curReserved);

      const targetCounted = Math.max(0, Number(item.countedStock) || 0);
      const rawDelta = targetCounted - curAvailable;
      const nextOnHand = Math.max(curReserved, curOnHand + rawDelta);
      const appliedDelta = nextOnHand - curOnHand;

      const addedImeis: string[] = [];
      const removedImeis: string[] = [];

      const hasTrackedImeis =
        (item.systemImeis && item.systemImeis.length > 0) ||
        (item.scannedImeis && item.scannedImeis.length > 0) ||
        (item.extraImeis && item.extraImeis.length > 0);
      const shouldReconcileImeis =
        hasTrackedImeis &&
        ((item.scannedImeis && item.scannedImeis.length > 0) ||
          (item.extraImeis && item.extraImeis.length > 0) ||
          targetCounted === 0);

      if (shouldReconcileImeis) {
        const cleanedScanned = Array.from(
          new Set(
            [...(item.scannedImeis || []), ...(item.extraImeis || [])]
              .map(im => String(im || '').trim())
              .filter(Boolean)
          )
        );
        const scannedSet = new Set(cleanedScanned);
        const quarantinedSet = new Set(
          (prod.quarantinedImeis || []).map(im => String(im || '').trim()).filter(Boolean)
        );

        const existingPairs = Array.isArray(prod.imeiPairs) ? prod.imeiPairs : [];
        const preservedPairs: ImeiPair[] = [];
        const branchSellablePairs: ImeiPair[] = [];

        existingPairs.forEach(pair => {
          if (!pair || !pair.imei1) return;
          const im1 = String(pair.imei1).trim();
          const im2 = pair.imei2 ? String(pair.imei2).trim() : '';
          const isOtherBranch = Boolean(pair.locationId && pair.locationId !== auditLocId);
          const isNonSellable =
            Boolean(pair.status && NON_SELLABLE_STATUSES.has(pair.status)) ||
            quarantinedSet.has(im1) ||
            Boolean(im2 && quarantinedSet.has(im2));

          if (isOtherBranch || isNonSellable) {
            preservedPairs.push(pair);
          } else {
            branchSellablePairs.push(pair);
          }
        });

        const branchPairByImei = new Map<string, ImeiPair>();
        branchSellablePairs.forEach(pair => {
          if (pair.imei1) branchPairByImei.set(String(pair.imei1).trim(), pair);
          if (pair.imei2) branchPairByImei.set(String(pair.imei2).trim(), pair);
        });

        const preservedImeiKeys = new Set<string>();
        preservedPairs.forEach(p => {
          if (p.imei1) preservedImeiKeys.add(String(p.imei1).trim());
          if (p.imei2) preservedImeiKeys.add(String(p.imei2).trim());
        });

        const syncedScannedPairs: ImeiPair[] = [];
        const seenScannedPrimary = new Set<string>();
        const activeScannedKeys = new Set<string>();

        cleanedScanned.forEach(im => {
          const existingMatch = branchPairByImei.get(im);
          if (existingMatch) {
            const prim = String(existingMatch.imei1).trim();
            if (!seenScannedPrimary.has(prim)) {
              syncedScannedPairs.push({
                ...existingMatch,
                status: 'In Stock',
                locationId: existingMatch.locationId || auditLocId,
                locationName: existingMatch.locationName || auditLocName,
              });
              seenScannedPrimary.add(prim);
              activeScannedKeys.add(prim);
              if (existingMatch.imei2) activeScannedKeys.add(String(existingMatch.imei2).trim());
            }
          } else if (!seenScannedPrimary.has(im) && !preservedImeiKeys.has(im)) {
            syncedScannedPairs.push({
              imei1: im,
              status: 'In Stock',
              costPrice: prod.costPrice,
              sellingPrice: prod.sellingPrice,
              receivedDate: now,
              locationId: auditLocId,
              locationName: auditLocName,
            });
            seenScannedPrimary.add(im);
            activeScannedKeys.add(im);
            addedImeis.push(im);
          }
        });

        // Any branch-sellable pair not verified in scannedSet is a missing unit from this branch
        branchSellablePairs.forEach(pair => {
          const im1 = String(pair.imei1).trim();
          const im2 = pair.imei2 ? String(pair.imei2).trim() : '';
          if (!activeScannedKeys.has(im1) && (!im2 || !activeScannedKeys.has(im2))) {
            removedImeis.push(im1);
            if (im2) removedImeis.push(im2);
          }
        });

        // Also handle legacy products that had imeiList without imeiPairs
        if (existingPairs.length === 0 && Array.isArray(prod.imeiList)) {
          const prevBranchLegacy = (item.systemImeis || []).map(s => String(s).trim()).filter(Boolean);
          prevBranchLegacy.forEach(im => {
            if (!scannedSet.has(im) && !quarantinedSet.has(im)) {
              removedImeis.push(im);
            }
          });
          cleanedScanned.forEach(im => {
            if (!prevBranchLegacy.includes(im) && !quarantinedSet.has(im)) {
              addedImeis.push(im);
            }
          });
        }

        prod.imeiPairs = [...preservedPairs, ...syncedScannedPairs];

        // Keep imeiList synchronized with all active/available/reserved/in-transit pairs (excluding quarantined/written-off/sold)
        const activeListImeis = new Set<string>();
        prod.imeiPairs.forEach(p => {
          const st = p.status || 'In Stock';
          if (st !== 'Quarantined' && st !== 'Pending RMA' && st !== 'Written-Off' && st !== 'Sold' && st !== 'RMA Resolved') {
            if (p.imei1) activeListImeis.add(String(p.imei1).trim());
            if (p.imei2) activeListImeis.add(String(p.imei2).trim());
          }
        });
        prod.imeiList = Array.from(activeListImeis);
        prod.updatedAt = now;
      }

      if (appliedDelta !== 0) {
        const adjImeis = appliedDelta < 0 ? removedImeis : addedImeis;
        const adj: StockAdjustment = {
          id: `adj-aud-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          productId: prod.id,
          productName: prod.name,
          type: appliedDelta > 0 ? 'add' : 'reduce',
          quantityChange: appliedDelta,
          previousStock: curAvailable,
          newStock: Math.max(0, curAvailable + appliedDelta),
          reason: 'physical_audit',
          reasonNotes:
            item.notes ||
            `Stock reconciled via Physical Audit #${audit.auditNumber} [${auditLocName}] (Counted: ${targetCounted}, Book: ${curAvailable})`,
          timestamp: now,
          adjustedBy: staffName,
          auditSessionId: audit.id,
          locationId: auditLocId,
          locationName: auditLocName,
          ...(adjImeis.length > 0 ? { imeiList: adjImeis } : {}),
        };
        adjustments.unshift(adj);
        newAdjustments.push(adj);
        prod.stock = Math.max(0, (Number(prod.stock) || 0) + appliedDelta);
        prod.updatedAt = now;
      }

      if (appliedDelta !== 0 || shouldReconcileImeis) {
        pendingBranchUpdates.push({
          ...currentBranch,
          onHandStock: nextOnHand,
          reservedStock: curReserved,
          availableStock: Math.max(0, nextOnHand - curReserved),
          updatedAt: now,
        });
        productUpdates.push({
          product: { ...prod },
          branchId: auditLocId,
          branchOnHand: nextOnHand,
          branchReserved: curReserved,
          deltaStock: appliedDelta,
          addedImeis: Array.from(new Set(addedImeis)),
          removedImeis: Array.from(new Set(removedImeis)),
        });
      }
    });

    pendingBranchUpdates.forEach(entry => StorageService.saveBranchInventory(entry, false));

    const finalizedAudit: StockAuditSession = {
      ...audit,
      locationId: auditLocId,
      locationName: auditLocName,
      reconciled: true,
      reconciledAt: now,
      reconciledBy: staffName,
      status: 'completed',
      completedAt: audit.completedAt || now,
    };

    audits[auditIndex] = finalizedAudit;

    StorageService.saveProducts(products, false);
    StorageService.saveStockAdjustments(adjustments, false);
    StorageService.saveStockAudits(audits, true);

    if (activeStorageSyncHandler?.onStockAuditReconcile) {
      activeStorageSyncHandler.onStockAuditReconcile({
        audit: finalizedAudit,
        adjustments: newAdjustments,
        productUpdates,
      });
    } else if (activeStorageSyncHandler?.onStockAuditUpsert) {
      activeStorageSyncHandler.onStockAuditUpsert(finalizedAudit);
    }

    return { success: true, adjustedCount: newAdjustments.length };
  },

  // Sales
  getSales: (): Sale[] => {
    const list = getItem<Sale[]>(STORAGE_KEYS.SALES, []);
    if (!Array.isArray(list) || list.length === 0) return [];
    // Ensure mock demo sales (sale-1 to sale-6) never appear in real store sales
    const MOCK_IDS = new Set(['sale-1', 'sale-2', 'sale-3', 'sale-4', 'sale-5', 'sale-6']);
    return list.filter(s => !MOCK_IDS.has(s.id) && !s.soldBy?.includes('Ko Min Thu'));
  },

  purgeMockSales: (triggerSync = true): string[] => {
    const raw = getItem<Sale[]>(STORAGE_KEYS.SALES, []);
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const MOCK_IDS = new Set(['sale-1', 'sale-2', 'sale-3', 'sale-4', 'sale-5', 'sale-6']);
    const MOCK_INVOICE_NUMS = new Set(['INV-2026-001', 'INV-2026-002', 'INV-2026-003', 'INV-2026-004', 'INV-2026-005', 'INV-2026-006']);
    
    const purgedIds: string[] = [];
    const cleanList = raw.filter(s => {
      const isMock = MOCK_IDS.has(s.id) ||
        MOCK_INVOICE_NUMS.has(s.invoiceNumber) ||
        (s.soldBy && s.soldBy.includes('Ko Min Thu') && (s.id.startsWith('sale-') || s.invoiceNumber.startsWith('INV-2026-00')));
      if (isMock) {
        purgedIds.push(s.id);
        return false;
      }
      return true;
    });

    if (purgedIds.length > 0) {
      setItem(STORAGE_KEYS.SALES, cleanList);
      if (triggerSync) {
        if (activeStorageSyncHandler?.onSalesDelete) {
          activeStorageSyncHandler.onSalesDelete(purgedIds);
        } else if (activeStorageSyncHandler?.onSaleDelete) {
          purgedIds.forEach(id => activeStorageSyncHandler?.onSaleDelete?.(id));
        }
      }
    }
    return purgedIds;
  },

  purgeAllMockData: (triggerSync = true) => {
    // 1. Sales
    const MOCK_SALE_IDS = new Set(['sale-1', 'sale-2', 'sale-3', 'sale-4', 'sale-5', 'sale-6']);
    const rawSales = getItem<Sale[]>(STORAGE_KEYS.SALES, []);
    const cleanSales = (rawSales || []).filter(s => s && !MOCK_SALE_IDS.has(s.id) && !s.soldBy?.includes('Ko Min Thu'));
    setItem(STORAGE_KEYS.SALES, cleanSales);
    if (triggerSync && activeStorageSyncHandler?.onSalesBatch) {
      activeStorageSyncHandler.onSalesBatch(cleanSales);
    }

    // 2. Purchases
    const rawPurchases = getItem<PurchaseRecord[]>(STORAGE_KEYS.PURCHASES, []);
    const cleanPurchases = (rawPurchases || []).filter(p => p && !isMockPurchase(p));
    setItem(STORAGE_KEYS.PURCHASES, cleanPurchases);
    if (triggerSync && activeStorageSyncHandler?.onPurchasesBatch) {
      activeStorageSyncHandler.onPurchasesBatch(cleanPurchases);
    }

    // 3. Customers
    const rawCustomers = getItem<Customer[]>(STORAGE_KEYS.CUSTOMERS, []);
    const cleanCustomers = (rawCustomers || []).filter(c => c && !isMockCustomer(c));
    setItem(STORAGE_KEYS.CUSTOMERS, cleanCustomers);
    if (triggerSync && activeStorageSyncHandler?.onCustomersBatch) {
      activeStorageSyncHandler.onCustomersBatch(cleanCustomers);
    }

    // 4. Suppliers
    const rawSuppliers = getItem<Supplier[]>(STORAGE_KEYS.SUPPLIERS, []);
    const cleanSuppliers = (rawSuppliers || []).filter(s => s && !isMockSupplier(s));
    setItem(STORAGE_KEYS.SUPPLIERS, cleanSuppliers);
    if (triggerSync && activeStorageSyncHandler?.onSuppliersBatch) {
      activeStorageSyncHandler.onSuppliersBatch(cleanSuppliers);
    }

    // 5. Expenses
    const rawExpenses = getItem<ExpenseRecord[]>(STORAGE_KEYS.EXPENSES, []);
    const cleanExpenses = (rawExpenses || []).filter(e => e && !isMockExpense(e));
    setItem(STORAGE_KEYS.EXPENSES, cleanExpenses);
    if (triggerSync && activeStorageSyncHandler?.onExpensesBatch) {
      activeStorageSyncHandler.onExpensesBatch(cleanExpenses);
    }

    // 6. Adjustments
    const MOCK_ADJ_IDS = new Set(['adj-1', 'adj-2', 'adj-3']);
    const rawAdj = getItem<StockAdjustment[]>(STORAGE_KEYS.STOCK_ADJUSTMENTS, []);
    const cleanAdj = (rawAdj || []).filter(a => a && !MOCK_ADJ_IDS.has(a.id));
    setItem(STORAGE_KEYS.STOCK_ADJUSTMENTS, cleanAdj);

    // 7. Price Changes
    const MOCK_PC_IDS = new Set(['pc-1', 'pc-2', 'pc-3', 'pc-4', 'pc-5']);
    const rawPc = getItem<PriceChangeRecord[]>(STORAGE_KEYS.PRICE_CHANGES, []);
    const cleanPc = (rawPc || []).filter(p => p && !MOCK_PC_IDS.has(p.id));
    setItem(STORAGE_KEYS.PRICE_CHANGES, cleanPc);

    // 8. Audits
    const MOCK_AUDIT_IDS = new Set(['audit-1']);
    const rawAudits = getItem<StockAuditSession[]>(STORAGE_KEYS.STOCK_AUDITS, []);
    const cleanAudits = (rawAudits || []).filter(a => a && !MOCK_AUDIT_IDS.has(a.id));
    setItem(STORAGE_KEYS.STOCK_AUDITS, cleanAudits);

    // 9. Pre-orders
    const MOCK_PRE_IDS = new Set(['pre-1725100010001', 'pre-1725100020002']);
    const rawPre = getItem<PreOrder[]>(STORAGE_KEYS.PRE_ORDERS, []);
    const cleanPre = (rawPre || []).filter(p => p && !MOCK_PRE_IDS.has(p.id) && !p.preOrderNumber?.startsWith('PRE-20260831'));
    setItem(STORAGE_KEYS.PRE_ORDERS, cleanPre);

    // 10. Announcements
    const rawAnn = getItem<Announcement[]>(STORAGE_KEYS.ANNOUNCEMENTS, []);
    const cleanAnn = (rawAnn || []).filter(a => a && !isMockAnnouncement(a));
    setItem(STORAGE_KEYS.ANNOUNCEMENTS, cleanAnn);
    if (triggerSync && activeStorageSyncHandler?.onAnnouncementsBatch) {
      activeStorageSyncHandler.onAnnouncementsBatch(cleanAnn);
    }

    // 11. Chat Messages
    const MOCK_MSG_IDS = new Set(['msg-1', 'msg-2', 'msg-3', 'msg-4', 'msg-5', 'msg-6']);
    const rawMsg = getItem<ChatMessage[]>(STORAGE_KEYS.CHAT_MESSAGES, []);
    const cleanMsg = (rawMsg || []).filter(m => m && !MOCK_MSG_IDS.has(m.id));
    setItem(STORAGE_KEYS.CHAT_MESSAGES, cleanMsg);

    // 12. Credit Sales
    const MOCK_CR_IDS = new Set(['credit-1', 'credit-2', 'credit-3', 'credit-4']);
    const rawCr = getItem<CreditSaleRecord[]>(STORAGE_KEYS.CREDIT_SALES, []);
    const cleanCr = (rawCr || []).filter(c => c && !MOCK_CR_IDS.has(c.id));
    setItem(STORAGE_KEYS.CREDIT_SALES, cleanCr);

    // 13. Damage Logs
    const MOCK_DMG_IDS = new Set(['dmg-1', 'dmg-2', 'dmg-3']);
    const rawDmg = getItem<DamageLog[]>(STORAGE_KEYS.DAMAGE_LOGS, []);
    const cleanDmg = (rawDmg || []).filter(d => d && !MOCK_DMG_IDS.has(d.id));
    setItem(STORAGE_KEYS.DAMAGE_LOGS, cleanDmg);

    // 14. Audit Logs
    const rawLogs = getItem<AuditLogEntry[]>(STORAGE_KEYS.AUDIT_LOGS, []);
    const cleanLogs = (rawLogs || []).filter(l => l && !isMockAuditLog(l));
    setItem(STORAGE_KEYS.AUDIT_LOGS, cleanLogs);

    // 15. Stock Transfers
    const rawTransfers = getItem<StockTransfer[]>(STORAGE_KEYS.STOCK_TRANSFERS, []);
    const cleanTransfers = (rawTransfers || []).filter(t => t && !isMockStockTransfer(t));
    setItem(STORAGE_KEYS.STOCK_TRANSFERS, cleanTransfers);
    if (triggerSync && activeStorageSyncHandler?.onStockTransfersBatch) {
      activeStorageSyncHandler.onStockTransfersBatch(cleanTransfers);
    }

    // 16. Personal Transactions
    const rawPtx = getItem<PersonalTransaction[]>(STORAGE_KEYS.PERSONAL_TRANSACTIONS, []);
    const cleanPtx = (rawPtx || []).filter(p => p && !p.id?.startsWith('ptx-20260'));
    setItem(STORAGE_KEYS.PERSONAL_TRANSACTIONS, cleanPtx);

    // 17. Personal Budgets
    const MOCK_BG_IDS = new Set(['bg-p-1', 'bg-p-2', 'bg-p-3', 'bg-p-4']);
    const rawBg = getItem<PersonalBudget[]>(STORAGE_KEYS.PERSONAL_BUDGETS, []);
    const cleanBg = (rawBg || []).filter(b => b && !MOCK_BG_IDS.has(b.id));
    setItem(STORAGE_KEYS.PERSONAL_BUDGETS, cleanBg);

    // 18. Personal Goals
    const MOCK_GOAL_IDS = new Set(['goal-p-1', 'goal-p-2']);
    const rawGoal = getItem<PersonalSavingsGoal[]>(STORAGE_KEYS.PERSONAL_GOALS, []);
    const cleanGoal = (rawGoal || []).filter(g => g && !MOCK_GOAL_IDS.has(g.id));
    setItem(STORAGE_KEYS.PERSONAL_GOALS, cleanGoal);

    // 19. Personal Debts
    const MOCK_DEBT_IDS = new Set(['debt-p-1', 'debt-p-2']);
    const rawDebt = getItem<PersonalDebtIOU[]>(STORAGE_KEYS.PERSONAL_DEBTS, []);
    const cleanDebt = (rawDebt || []).filter(d => d && !MOCK_DEBT_IDS.has(d.id));
    setItem(STORAGE_KEYS.PERSONAL_DEBTS, cleanDebt);

    // 20. Cash Drawer
    const rawDrawer = getItem<CashDrawerRecord>(STORAGE_KEYS.CASH_DRAWER, initialCashDrawer);
    if (isMockCashDrawer(rawDrawer)) {
      setItem(STORAGE_KEYS.CASH_DRAWER, initialCashDrawer);
      if (triggerSync && activeStorageSyncHandler?.onCashDrawerUpsert) {
        activeStorageSyncHandler.onCashDrawerUpsert(initialCashDrawer);
      }
    }

    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEYS.IS_FRESH_DATABASE, 'true');
    }
  },

  getMyanmarDateCompact: (dateObj: Date = new Date()): string => {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Yangon' })
        .format(dateObj)
        .replace(/-/g, '');
    } catch {
      const y = dateObj.getFullYear();
      const m = String(dateObj.getMonth() + 1).padStart(2, '0');
      const d = String(dateObj.getDate()).padStart(2, '0');
      return `${y}${m}${d}`;
    }
  },

  getBranchCode: (locationId?: string): string => {
    const locId = locationId || StorageService.getActiveLocationId();
    const loc = StorageService.getLocations().find(l => l.id === locId);
    const code = (loc?.code || locId || 'MAIN').replace(/[^A-Za-z0-9]/g, '');
    return (code || 'MAIN').toUpperCase();
  },

  getTerminalId: (): string => {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
      return 'TERM-SERVER';
    }
    let termId = localStorage.getItem('mobileshop_terminal_id_v2');
    if (!termId) {
      termId = `TERM-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
      try {
        localStorage.setItem('mobileshop_terminal_id_v2', termId);
      } catch {}
    }
    return termId;
  },

  generateNextInvoiceNumber: (prefix?: string): string => {
    const existingSales = StorageService.getSales();
    const existingNumbers = new Set(existingSales.map(s => (s.invoiceNumber || '').trim().toUpperCase()));
    
    const yyyymmdd = StorageService.getMyanmarDateCompact(new Date());
    const locCode = StorageService.getBranchCode();
    const cleanPrefix = ((prefix && prefix.trim()) || 'INV').replace(/-+$/, '');

    let candidate = '';
    let attempts = 0;
    do {
      const rand = Math.floor(1000 + Math.random() * 9000);
      candidate = `${cleanPrefix}-${locCode}-${yyyymmdd}-${rand}`;
      attempts++;
      if (attempts > 50) {
        candidate = `${cleanPrefix}-${locCode}-${yyyymmdd}-${Date.now().toString().slice(-4)}-${Math.random().toString(36).substring(2, 5).toUpperCase()}`;
        break;
      }
    } while (existingNumbers.has(candidate.toUpperCase()));

    return candidate;
  },

  generateNextCreditNumber: (): string => {
    const existingCredits = StorageService.getCreditSales();
    const existingNumbers = new Set(existingCredits.map(c => (c.creditNumber || '').trim().toUpperCase()));
    
    const yyyymmdd = StorageService.getMyanmarDateCompact(new Date());
    const locCode = StorageService.getBranchCode();

    let candidate = '';
    let attempts = 0;
    do {
      const rand = Math.floor(1000 + Math.random() * 9000);
      candidate = `CRD-${locCode}-${yyyymmdd}-${rand}`;
      attempts++;
      if (attempts > 50) {
        candidate = `CRD-${locCode}-${yyyymmdd}-${Date.now().toString().slice(-5)}`;
        break;
      }
    } while (existingNumbers.has(candidate.toUpperCase()));

    return candidate;
  },

  generateNextCreditReceiptNumber: (): string => {
    const existingCredits = StorageService.getCreditSales();
    const existingReceipts = new Set<string>();
    existingCredits.forEach(c => {
      (c.repayments || []).forEach(r => {
        if (r.receiptVoucherNumber) existingReceipts.add(r.receiptVoucherNumber.trim().toUpperCase());
      });
    });

    const yyyymmdd = StorageService.getMyanmarDateCompact(new Date());
    const locCode = StorageService.getBranchCode();
    let candidate = '';
    let attempts = 0;
    do {
      const rand = Math.floor(1000 + Math.random() * 9000);
      candidate = `CR-REC-${locCode}-${yyyymmdd}-${rand}`;
      attempts++;
      if (attempts > 50) {
        candidate = `CR-REC-${locCode}-${yyyymmdd}-${Date.now().toString().slice(-5)}`;
        break;
      }
    } while (existingReceipts.has(candidate.toUpperCase()));
    return candidate;
  },

  deductStockForSale: (
    cartItems: Array<{
      product: Product;
      quantity: number;
      selectedImei?: string;
      selectedImei2?: string;
    }>,
    locationIdOverride?: string,
    commitBranchUpdate = false
  ): { success: boolean; error?: string; updatedProducts: Product[] } => {
    // 1. Fetch FRESH current products directly from storage to eliminate stale React component state
    const currentProducts = StorageService.getProducts();
    const updatedProducts = [...currentProducts];
    const targetLocId = locationIdOverride || StorageService.getActiveLocationId();

    // 2. Validate availability across all cart items before making any modifications
    for (const item of cartItems) {
      const productIndex = updatedProducts.findIndex(p => p.id === item.product.id);
      if (productIndex === -1) {
        return {
          success: false,
          error: `Product "${item.product.name}" is no longer available in store inventory.`,
          updatedProducts: currentProducts,
        };
      }

      const currentProd = updatedProducts[productIndex];
      const totalQtyNeeded = cartItems
        .filter(c => c.product.id === item.product.id)
        .reduce((sum, c) => sum + c.quantity, 0);

      const quarantined = currentProd.quarantinedStock || 0;
      // Note: quarantineItem and processCustomerDefectiveReturn already deduct quarantined units from currentProd.stock.
      // Therefore currentProd.stock represents active sellable stock unless the entire item is marked non-sellable.
      const isBlockedStatus =
        currentProd.itemStatus === 'Quarantined' ||
        currentProd.itemStatus === 'Pending RMA' ||
        currentProd.itemStatus === 'Written-Off';
      const sellableStock = isBlockedStatus ? 0 : Math.max(0, currentProd.stock);

      if (totalQtyNeeded > sellableStock) {
        return {
          success: false,
          error: `Stock conflict: Only ${sellableStock} sellable unit(s) available for "${currentProd.name}". (Total required: ${totalQtyNeeded}, Quarantined: ${quarantined}). Another terminal may have just sold units.`,
          updatedProducts: currentProducts,
        };
      }

      // Check serialized IMEIs (status + branch isolation)
      if (item.selectedImei) {
        if (currentProd.quarantinedImeis?.includes(item.selectedImei)) {
          return {
            success: false,
            error: `IMEI Conflict: IMEI "${item.selectedImei}" for "${currentProd.name}" is currently Quarantined and cannot be sold!`,
            updatedProducts: currentProducts,
          };
        }
        const matchedPair1 = currentProd.imeiPairs?.find(p => p.imei1 === item.selectedImei);
        if (matchedPair1) {
          if (
            matchedPair1.status === 'In Transit' ||
            matchedPair1.status === 'Quarantined' ||
            matchedPair1.status === 'Pending RMA' ||
            matchedPair1.status === 'Written-Off' ||
            matchedPair1.status === 'Sold'
          ) {
            return {
              success: false,
              error: `IMEI Conflict: IMEI "${item.selectedImei}" for "${currentProd.name}" is currently "${matchedPair1.status}" and cannot be sold!`,
              updatedProducts: currentProducts,
            };
          }
          if (matchedPair1.locationId && targetLocId && matchedPair1.locationId !== targetLocId) {
            return {
              success: false,
              error: `Branch Conflict: IMEI "${item.selectedImei}" belongs to ${matchedPair1.locationName || matchedPair1.locationId}, not the active branch.`,
              updatedProducts: currentProducts,
            };
          }
        }
        const hasImei1 = currentProd.imeiList?.includes(item.selectedImei) || Boolean(matchedPair1);
        if (!hasImei1) {
          return {
            success: false,
            error: `IMEI Conflict: IMEI "${item.selectedImei}" for "${currentProd.name}" was already sold or removed on another terminal!`,
            updatedProducts: currentProducts,
          };
        }
      }

      if (item.selectedImei2) {
        const matchedPair2 = currentProd.imeiPairs?.find(p => p.imei2 === item.selectedImei2);
        if (matchedPair2 && (
          matchedPair2.status === 'In Transit' ||
          matchedPair2.status === 'Quarantined' ||
          matchedPair2.status === 'Pending RMA' ||
          matchedPair2.status === 'Written-Off' ||
          matchedPair2.status === 'Sold' ||
          (matchedPair2.locationId && targetLocId && matchedPair2.locationId !== targetLocId)
        )) {
          return {
            success: false,
            error: `IMEI Conflict: Secondary IMEI "${item.selectedImei2}" is unavailable at this branch (${matchedPair2.status || matchedPair2.locationName}).`,
            updatedProducts: currentProducts,
          };
        }
        const hasImei2 = currentProd.imeiList?.includes(item.selectedImei2) || Boolean(matchedPair2);
        if (!hasImei2) {
          return {
            success: false,
            error: `IMEI Conflict: Secondary IMEI "${item.selectedImei2}" for "${currentProd.name}" was already sold or removed on another terminal!`,
            updatedProducts: currentProducts,
          };
        }
      }
    }

    // 3. Apply deductions cleanly to updatedProducts (grouped by distinct product ID to prevent double deduction)
    const distinctProductIds = Array.from(new Set(cartItems.map(c => c.product.id)));

    for (const productId of distinctProductIds) {
      const prodIndex = updatedProducts.findIndex(p => p.id === productId);
      if (prodIndex === -1) continue;

      const prod = updatedProducts[prodIndex];
      const soldItemsOfProd = cartItems.filter(c => c.product.id === productId);
      const totalQtySold = soldItemsOfProd.reduce((s, i) => s + i.quantity, 0);
      const usedImeis = soldItemsOfProd.map(i => i.selectedImei).filter(Boolean) as string[];
      const usedImei2s = soldItemsOfProd.map(i => i.selectedImei2).filter(Boolean) as string[];
      const allUsedImeis = [...usedImeis, ...usedImei2s];

      const updatedImeiList = prod.imeiList ? prod.imeiList.filter(im => !allUsedImeis.includes(im)) : undefined;
      const updatedImeiPairs = prod.imeiPairs
        ? prod.imeiPairs.filter(p => !usedImeis.includes(p.imei1) && (!p.imei2 || !usedImei2s.includes(p.imei2)))
        : undefined;
      const latestRemainingPair =
        updatedImeiPairs && updatedImeiPairs.length > 0
          ? [...updatedImeiPairs].reverse().find(p => p.costPrice !== undefined && Number(p.costPrice) >= 0)
          : undefined;

      updatedProducts[prodIndex] = {
        ...prod,
        stock: Math.max(0, prod.stock - totalQtySold),
        ...(latestRemainingPair?.costPrice !== undefined
          ? { costPrice: Math.round(Number(latestRemainingPair.costPrice)) }
          : {}),
        imeiList: updatedImeiList,
        imeiPairs: updatedImeiPairs,
        updatedAt: new Date().toISOString(),
      };

      // 4. Only decrement localized branch_inventory ledger if commitBranchUpdate is explicitly requested
      if (commitBranchUpdate) {
        try {
          StorageService.updateBranchStock(prod.id, targetLocId, -totalQtySold, 0, true);
        } catch (branchStockErr) {
          console.warn('Failed to update local branch stock:', branchStockErr);
        }
      }
    }

    return {
      success: true,
      updatedProducts,
    };
  },
  saveSales: (sales: Sale[], triggerSync = false) => {
    setItem(STORAGE_KEYS.SALES, sales);
    if (triggerSync && activeStorageSyncHandler?.onSalesBatch) {
      activeStorageSyncHandler.onSalesBatch(sales);
    }
  },
  saveSale: (sale: Sale, triggerSync = true) => {
    const settings = StorageService.getSettings();
    let resolvedCustomerId = sale.customerId;
    if (!resolvedCustomerId && sale.customerPhone) {
      const matchedCust = StorageService.getCustomers().find(c => c.phone === sale.customerPhone);
      if (matchedCust) resolvedCustomerId = matchedCust.id;
    }
    const normalizedSale: Sale = {
      ...sale,
      subtotal: Math.round(Number(sale.subtotal) || 0),
      discountTotal: Math.round(Number(sale.discountTotal) || 0),
      taxTotal: Math.round(Number(sale.taxTotal) || 0),
      grandTotal: Math.round(Number(sale.grandTotal) || 0),
      amountPaid: Math.round(Number(sale.amountPaid) || 0),
      balanceDue: Math.round(Number(sale.balanceDue) || 0),
      ...(resolvedCustomerId ? { customerId: resolvedCustomerId } : {}),
      ...(settings.currentStaffId && !sale.soldById ? { soldById: settings.currentStaffId } : {}),
    };
    Object.assign(sale, normalizedSale);
    const sales = StorageService.getSales();
    sales.unshift(sale);
    StorageService.saveSales(sales, false);

    // If cash paid (including credit down payments in cash, protected by idempotency key tx-sale-{sale.id}), auto-record in cash drawer
    let cashAmt = 0;
    if (sale.paymentMethod === 'cash') {
      cashAmt = sale.amountPaid || sale.grandTotal || 0;
    } else if (sale.paymentMethod === 'credit' && sale.paymentDetails?.downPaymentMethod === 'cash' && sale.paymentDetails?.downPayment) {
      cashAmt = sale.paymentDetails.downPayment;
    } else if (sale.paymentMethod !== 'credit' && sale.paymentDetails?.cashAmount) {
      cashAmt = sale.paymentDetails.cashAmount;
    }

    if (cashAmt > 0) {
      StorageService.recordCashTransaction(
        'sale_cash',
        cashAmt,
        `POS Invoice #${sale.invoiceNumber} (${sale.customerName})`,
        triggerSync,
        `tx-sale-${sale.id}`
      );
    }

    if (triggerSync && activeStorageSyncHandler?.onSaleUpsert) {
      activeStorageSyncHandler.onSaleUpsert(sale);
    }
  },
  bulkSaveSales: (remoteSales: Sale[], triggerSync = false) => {
    if (!remoteSales || remoteSales.length === 0) return;
    const currentSales = StorageService.getSales();
    const map = new Map<string, Sale>();
    currentSales.forEach(s => map.set(s.id, s));
    remoteSales.forEach(s => map.set(s.id, s));
    const merged = Array.from(map.values()).sort((a, b) => {
      const timeA = new Date(a.date || (a as any).createdAt || 0).getTime();
      const timeB = new Date(b.date || (b as any).createdAt || 0).getTime();
      return timeB - timeA;
    });
    setItem(STORAGE_KEYS.SALES, merged);
    if (triggerSync && activeStorageSyncHandler?.onSalesBatch) {
      activeStorageSyncHandler.onSalesBatch(merged);
    }
  },
  processItemRefund: (params: {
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
  }) => {
    const sales = StorageService.getSales();
    const saleIndex = sales.findIndex(s => s.id === params.saleId);
    if (saleIndex === -1) return;

    const sale = sales[saleIndex];
    const products = StorageService.getProducts();

    const refundItemsList: RefundItem[] = [];

    const targetLocId = sale.locationId || StorageService.getActiveLocationId();
    let computedRefundTotal = 0;

    params.itemsToRefund.forEach(refundReq => {
      if (refundReq.quantity <= 0) return;

      // Find matching item in sale
      const targetSaleItem = sale.items.find(i => 
        i.productId === refundReq.productId && 
        (!refundReq.imei || i.imei === refundReq.imei)
      ) || sale.items.find(i => i.productId === refundReq.productId);

      if (targetSaleItem) {
        const remainingQty = (targetSaleItem.quantity || 1) - (targetSaleItem.refundedQuantity || 0);
        if (remainingQty <= 0) return;
        const actualRefundQty = Math.min(refundReq.quantity, remainingQty);

        targetSaleItem.refundedQuantity = (targetSaleItem.refundedQuantity || 0) + actualRefundQty;
        if (refundReq.imei) {
          targetSaleItem.refundedImeis = targetSaleItem.refundedImeis || [];
          if (!targetSaleItem.refundedImeis.includes(refundReq.imei)) {
            targetSaleItem.refundedImeis.push(refundReq.imei);
          }
        }

        const maxLineRefund = Math.round(
          ((targetSaleItem.finalPrice || (targetSaleItem.unitPrice * targetSaleItem.quantity)) / (targetSaleItem.quantity || 1)) * actualRefundQty
        );
        const lineRefundAmount = refundReq.refundAmount > 0 
          ? Math.min(Math.round(refundReq.refundAmount), maxLineRefund)
          : maxLineRefund;
        computedRefundTotal += lineRefundAmount;

        refundItemsList.push({
          productId: refundReq.productId,
          name: refundReq.name,
          quantity: actualRefundQty,
          unitPrice: refundReq.unitPrice,
          finalPrice: refundReq.finalPrice,
          refundAmount: lineRefundAmount,
          imei: refundReq.imei,
          imei2: refundReq.imei2,
          restocked: params.restockItems,
        });

        // If restock items is enabled, return goods to both catalog and branch inventory
        if (params.restockItems) {
          const prod = products.find(p => p.id === refundReq.productId);
          if (prod) {
            prod.stock += actualRefundQty;
            
            // Re-insert IMEI to available pool
            if (refundReq.imei) {
              prod.imeiList = prod.imeiList || [];
              if (!prod.imeiList.includes(refundReq.imei)) {
                prod.imeiList.push(refundReq.imei);
              }

              // Update serialized item status if exists
              if (prod.serializedItems) {
                const serialItem = prod.serializedItems.find(si => si.imei === refundReq.imei);
                if (serialItem) {
                  serialItem.status = 'In Stock';
                  serialItem.soldInvoiceNumber = undefined;
                  serialItem.soldDate = undefined;
                  serialItem.history.push({
                    id: `hist-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
                    timestamp: new Date().toISOString(),
                    action: 'refunded',
                    details: `Returned from invoice #${sale.invoiceNumber} (${params.reason}). Restocked.`,
                    performedBy: params.staffName,
                    referenceDoc: sale.invoiceNumber,
                  });
                }
              }

              // Restore or reconstruct imeiPairs entry with original Hybrid Cost & branch location
              const cleanImei = String(refundReq.imei).trim();
              const cleanImei2 = String(refundReq.imei2 || targetSaleItem.imei2 || '').trim() || undefined;
              const unitCostFromSale =
                Number((targetSaleItem as any).unitCost) > 0
                  ? Number((targetSaleItem as any).unitCost)
                  : Number((targetSaleItem as any).costPrice) > 0
                    ? Number((targetSaleItem as any).costPrice)
                    : prod.costPrice;
              prod.imeiPairs = prod.imeiPairs || [];
              const existingPair = prod.imeiPairs.find(p => p.imei1 === cleanImei || p.imei2 === cleanImei);
              if (existingPair) {
                existingPair.status = 'Available';
                existingPair.locationId = targetLocId;
                if (!existingPair.costPrice && unitCostFromSale > 0) {
                  existingPair.costPrice = unitCostFromSale;
                }
              } else {
                prod.imeiPairs.push({
                  imei1: cleanImei,
                  ...(cleanImei2 ? { imei2: cleanImei2 } : {}),
                  status: 'Available',
                  locationId: targetLocId,
                  costPrice: unitCostFromSale,
                  receivedDate: new Date().toISOString(),
                });
              }
              if (prod.quarantinedImeis) {
                prod.quarantinedImeis = prod.quarantinedImeis.filter(
                  im => im !== cleanImei && (!cleanImei2 || im !== cleanImei2)
                );
              }
            }
          }

          // Also increment branch inventory ledger
          try {
            StorageService.updateBranchStock(refundReq.productId, targetLocId, actualRefundQty, 0, true);
          } catch (branchRestockErr) {
            console.warn('Failed to restock branch inventory on refund:', branchRestockErr);
          }
        } else if (params.quarantineDefectiveItems) {
          // Odoo Defective Refund -> Route returned unit directly into Damage Quarantine instead of sellable POS stock
          const prod = products.find(p => p.id === refundReq.productId);
          if (prod) {
            prod.quarantinedStock = (prod.quarantinedStock || 0) + actualRefundQty;
            const cleanImei = refundReq.imei ? String(refundReq.imei).trim() : undefined;
            const cleanImei2 = String(refundReq.imei2 || targetSaleItem.imei2 || '').trim() || undefined;
            if (cleanImei) {
              const qSet = new Set(prod.quarantinedImeis || []);
              qSet.add(cleanImei);
              if (cleanImei2) qSet.add(cleanImei2);
              prod.quarantinedImeis = Array.from(qSet);
            }
            const unitCostFromSale =
              Number((targetSaleItem as any).unitCost) > 0
                ? Number((targetSaleItem as any).unitCost)
                : Number((targetSaleItem as any).costPrice) > 0
                  ? Number((targetSaleItem as any).costPrice)
                  : prod.costPrice;
            const nowIso = new Date().toISOString();
            const dmgLog: DamageLog = {
              id: `dmg-ref-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
              logNumber: `DMG-${new Date().getFullYear()}-${String(StorageService.getDamageLogs().length + 1).padStart(4, '0')}`,
              productId: prod.id,
              productName: prod.name,
              brand: prod.brand || '',
              category: prod.category,
              subCategory: prod.subCategory,
              sku: prod.sku || '',
              barcode: prod.barcode || '',
              serialOrImei: cleanImei,
              imei2: cleanImei2,
              costImpact: Math.round(unitCostFromSale * actualRefundQty),
              originalSellingPrice: Math.round((targetSaleItem.unitPrice || prod.sellingPrice) * actualRefundQty),
              quarantinedQuantity: actualRefundQty,
              locationId: targetLocId,
              status: 'Quarantined',
              phase: 'quarantine',
              damageReason: 'Customer return defect',
              reportedAt: nowIso,
              reportedBy: params.staffName || 'Cashier',
              quarantineNotes: `Auto-quarantined from Sales Refund #${sale.invoiceNumber}. Reason: ${params.reason}${params.notes ? ` — ${params.notes}` : ''}`,
              isCustomerReturn: true,
              customerId: sale.customerId,
              customerName: sale.customerName,
              customerPhone: sale.customerPhone,
              originalInvoiceNumber: sale.invoiceNumber,
              sourceRefundSaleId: sale.id,
            };
            StorageService.addDamageLog(dmgLog);
          }
        }
      }
    });

    if (params.restockItems || params.quarantineDefectiveItems) {
      StorageService.saveProducts(products);
    }

    if (refundItemsList.length === 0) return;

    // Determine overall status
    const totalSoldQty = sale.items.reduce((sum, item) => sum + item.quantity, 0);
    const totalRefundedQty = sale.items.reduce((sum, item) => sum + (item.refundedQuantity || 0), 0);

    const isFullyRefunded = totalRefundedQty >= totalSoldQty;
    sale.status = isFullyRefunded ? 'refunded' : 'partially_refunded';
    sale.refundReason = params.reason;
    sale.refundedAt = new Date().toISOString();
    sale.refundedBy = params.staffName;

    // Enforce capped refund amount against grandTotal
    const currentRefundedSum = (sale.refundHistory || []).reduce((acc, r) => acc + (r.totalRefundAmount || 0), 0);
    const maxRefundableAmount = Math.max(0, (sale.grandTotal || 0) - currentRefundedSum);
    const effectiveRefundAmount = Math.min(
      params.totalRefundAmount > 0 ? params.totalRefundAmount : computedRefundTotal,
      maxRefundableAmount
    );

    sale.totalRefundedAmount = currentRefundedSum + effectiveRefundAmount;

    const fundingSource = params.refundFundingSource || 
      (params.refundMethod && params.refundMethod.toLowerCase().includes('cash') && !params.refundMethod.toLowerCase().includes('kpay') ? 'cash_drawer' : 'digital_cash_pool');

    const isCreditSale = Boolean(sale.paymentMethod === 'credit' || sale.creditSaleId || sale.paymentDetails?.creditSaleId);
    const creditSales = isCreditSale ? StorageService.getCreditSales() : [];
    // R8: Match credit sale strictly by ID (never by invoiceNumber across branches)
    const targetCredit = isCreditSale
      ? creditSales.find(
          cs =>
            (sale.creditSaleId && cs.id === sale.creditSaleId) ||
            (sale.paymentDetails?.creditSaleId && cs.id === sale.paymentDetails.creditSaleId) ||
            cs.saleId === sale.id
        )
      : undefined;

    let cashBack = effectiveRefundAmount;
    let debtCancel = 0;
    if (isCreditSale) {
      const paidSoFar = targetCredit
        ? Math.max(0, Number(targetCredit.totalPaid || 0))
        : Math.max(0, Number(sale.paymentDetails?.downPayment || 0));
      cashBack = Math.min(effectiveRefundAmount, paidSoFar);
      debtCancel = Math.max(0, effectiveRefundAmount - cashBack);
    }

    // Record in refund history
    const refundRecord: RefundRecord = {
      id: `ref-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      saleId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      date: new Date().toISOString(),
      items: refundItemsList,
      reason: params.reason,
      refundMethod: params.refundMethod,
      refundFundingSource: fundingSource,
      digitalChannel: params.digitalChannel || (fundingSource === 'digital_cash_pool' ? params.refundMethod : undefined),
      restockItems: params.restockItems,
      totalRefundAmount: effectiveRefundAmount,
      cashPayoutAmount: cashBack,
      debtCancelledAmount: debtCancel,
      refundedBy: params.staffName,
      notes: params.notes,
    };

    sale.refundHistory = sale.refundHistory || [];
    sale.refundHistory.unshift(refundRecord);

    // If credit sale, deduct customer outstanding credit balance by debtCancel AND update creditSales record (R7)
    if (isCreditSale && effectiveRefundAmount > 0) {
      if (targetCredit) {
        targetCredit.remainingBalance = Math.max(0, Math.round((targetCredit.remainingBalance || 0) - debtCancel));
        targetCredit.totalPaid = Math.max(0, Math.round((targetCredit.totalPaid || 0) - cashBack));
        targetCredit.totalPayable = Math.max(0, Math.round((targetCredit.totalPayable || 0) - effectiveRefundAmount));
        if (targetCredit.remainingBalance <= 0) {
          targetCredit.status = 'paid';
        }
        StorageService.saveCreditSale(targetCredit);
      }

      if (debtCancel > 0) {
        const customers = StorageService.getCustomers();
        const cust = customers.find(c => c.id === sale.customerId || c.phone === sale.customerPhone);
        if (cust && cust.outstandingCreditBalance) {
          cust.outstandingCreditBalance = Math.max(0, cust.outstandingCreditBalance - debtCancel);
          StorageService.saveCustomer(cust);
        }
      }
    }

    sales[saleIndex] = sale;
    StorageService.saveSales(sales, false);
    if (activeStorageSyncHandler?.onSaleUpsert) {
      activeStorageSyncHandler.onSaleUpsert(sale);
    }

    // If funding source is Cash Drawer, only deduct actual cashBack (never unpaid credit debtCancel)
    if (fundingSource === 'cash_drawer' && cashBack > 0) {
      StorageService.recordCashTransaction(
        'out', 
        cashBack, 
        `Refund Invoice #${sale.invoiceNumber} (${params.reason}) - ${refundItemsList.length} item(s) [Physical Cash Drawer]`,
        true,
        `tx-ref-${refundRecord.id}`,
        'refund'
      );
    }

    // Log in Audit Trail
    StorageService.addAuditLog({
      actionType: 'SALE_REFUNDED',
      category: 'sales',
      severity: 'warning',
      summary: `Refunded ${effectiveRefundAmount.toLocaleString()} Ks (Cash out: ${cashBack.toLocaleString()} Ks, Debt cancelled: ${debtCancel.toLocaleString()} Ks) for #${sale.invoiceNumber} via ${fundingSource === 'cash_drawer' ? 'Daily Cash Drawer' : `Digital Pool [${params.refundMethod}]`}`,
      details: {
        targetId: sale.id,
        invoiceNumber: sale.invoiceNumber,
        amount: effectiveRefundAmount,
        paymentMethod: params.refundMethod,
        metadata: {
          fundingSource,
          cashPayoutAmount: cashBack,
          debtCancelledAmount: debtCancel,
          itemsCount: params.itemsToRefund.length
        }
      },
      staffId: params.staffName || 'admin'
    });
  },
  getPendingOfflineRefunds: (): any[] => {
    const raw = getItem<any[]>(STORAGE_KEYS.PENDING_OFFLINE_REFUNDS, []);
    return Array.isArray(raw) ? raw : [];
  },
  enqueuePendingOfflineRefund: (params: any) => {
    const queue = StorageService.getPendingOfflineRefunds().filter(item => item?.saleId !== params?.saleId);
    queue.push({ ...params, queuedAt: new Date().toISOString() });
    setItem(STORAGE_KEYS.PENDING_OFFLINE_REFUNDS, queue, false);
  },
  dequeuePendingOfflineRefund: (saleId: string) => {
    const queue = StorageService.getPendingOfflineRefunds().filter(item => item?.saleId !== saleId);
    setItem(STORAGE_KEYS.PENDING_OFFLINE_REFUNDS, queue, false);
  },
  refundSale: (saleId: string, refundReason: string, staffName: string) => {
    const sales = StorageService.getSales();
    const sale = sales.find(s => s.id === saleId);
    if (!sale) return;

    // Default full refund of remaining returnable items
    const itemsToRefund = sale.items.map(item => {
      const returnableQty = item.quantity - (item.refundedQuantity || 0);
      const unitFinal = item.quantity > 0 ? item.finalPrice / item.quantity : item.unitPrice;
      return {
        productId: item.productId,
        name: item.name,
        quantity: Math.max(0, returnableQty),
        unitPrice: item.unitPrice,
        finalPrice: item.finalPrice,
        refundAmount: Math.max(0, returnableQty) * unitFinal,
        imei: item.imei,
        imei2: item.imei2,
      };
    }).filter(i => i.quantity > 0);

    const totalRefundAmount = itemsToRefund.reduce((sum, i) => sum + i.refundAmount, 0);

    StorageService.processItemRefund({
      saleId,
      itemsToRefund,
      reason: refundReason,
      refundMethod: sale.paymentMethod || 'cash',
      restockItems: true,
      totalRefundAmount,
      staffName,
    });
  },

  isSaleDeletable: (sale: Sale): boolean => {
    const MOCK_IDS = new Set(['sale-1', 'sale-2', 'sale-3', 'sale-4', 'sale-5', 'sale-6']);
    if (MOCK_IDS.has(sale.id) || sale.soldBy?.includes('Ko Min Thu')) return true;
    return (
      sale.status === 'refunded' ||
      sale.status === 'voided' ||
      sale.syncState === 'conflict'
    );
  },

  deleteSale: (
    saleId: string,
    options?: { restockItems?: boolean; staffName?: string; forceBypassGuard?: boolean },
    triggerSync = true
  ): { success: boolean; deletedIds: string[]; blockedInvoices: string[]; error?: string } => {
    const sales = StorageService.getSales();
    const target = sales.find(s => s.id === saleId);
    if (!target) return { success: false, deletedIds: [], blockedInvoices: [], error: 'Sale record not found.' };

    // Odoo @api.ondelete guard: Never allow hard-deleting active posted invoices (must be refunded/voided first)
    if (!options?.forceBypassGuard && !StorageService.isSaleDeletable(target)) {
      return {
        success: false,
        deletedIds: [],
        blockedInvoices: [target.invoiceNumber],
        error: `Cannot delete active posted invoice #${target.invoiceNumber} (${target.status}). Please process a full Refund first to preserve inventory & cash/credit reconciliation.`,
      };
    }

    // Never double-restock already refunded/voided sales; only restock un-refunded remainder if explicitly requested on a non-refunded record
    if (options?.restockItems && target.items && target.status !== 'refunded' && target.status !== 'voided') {
      const allProducts = StorageService.getProducts();
      const targetLocId = target.locationId || StorageService.getActiveLocationId();
      target.items.forEach(item => {
        const remainingQty = Math.max(0, (item.quantity || 1) - (item.refundedQuantity || 0));
        if (item.productId && remainingQty > 0) {
          const product = allProducts.find(p => p.id === item.productId);
          if (product) {
            product.stock += remainingQty;
            if (item.imei && !(item.refundedImeis || []).includes(item.imei)) {
              product.imeiList = product.imeiList || [];
              if (!product.imeiList.includes(item.imei)) {
                product.imeiList.push(item.imei);
              }
              product.imeiPairs = product.imeiPairs || [];
              if (!product.imeiPairs.some(p => p.imei1 === item.imei || p.imei2 === item.imei)) {
                product.imeiPairs.push({
                  imei1: item.imei,
                  ...(item.imei2 ? { imei2: item.imei2 } : {}),
                  status: 'Available',
                  locationId: targetLocId,
                  costPrice: Number((item as any).unitCost) || product.costPrice,
                  receivedDate: new Date().toISOString(),
                });
              }
            }
            StorageService.saveProduct(product, options?.staffName || 'System', false);
            try {
              StorageService.updateBranchStock(product.id, targetLocId, remainingQty, 0, true);
            } catch {
              // ignore branch stock fallback error
            }
          }
        }
      });
    }

    const filtered = sales.filter(s => s.id !== saleId);
    setItem(STORAGE_KEYS.SALES, filtered);

    if (triggerSync) {
      if (activeStorageSyncHandler?.onSaleDelete) {
        activeStorageSyncHandler.onSaleDelete(saleId);
      }
      if (activeStorageSyncHandler?.onSalesDelete) {
        activeStorageSyncHandler.onSalesDelete([saleId]);
      }
    }
    return { success: true, deletedIds: [saleId], blockedInvoices: [] };
  },

  // Standalone FOC Gifts / Promotions Distribution
  getFocDistributions: (): FocDistributionRecord[] => getItem(STORAGE_KEYS.FOC_DISTRIBUTIONS, []),
  saveFocDistributions: (records: FocDistributionRecord[], triggerSync = false) => {
    setItem(STORAGE_KEYS.FOC_DISTRIBUTIONS, records, triggerSync);
  },
  saveFocDistribution: (record: FocDistributionRecord, triggerSync = true) => {
    const list = StorageService.getFocDistributions();
    const existingIndex = list.findIndex(r => r.id === record.id);
    let updated: FocDistributionRecord[];
    if (existingIndex >= 0) {
      updated = [...list];
      updated[existingIndex] = record;
    } else {
      updated = [record, ...list];
    }
    setItem(STORAGE_KEYS.FOC_DISTRIBUTIONS, updated, triggerSync);
    if (triggerSync && activeStorageSyncHandler?.onFocDistributionUpsert) {
      activeStorageSyncHandler.onFocDistributionUpsert(record);
    }
  },
  deleteFocDistribution: (id: string, triggerSync = true) => {
    const list = StorageService.getFocDistributions().filter(r => r.id !== id);
    setItem(STORAGE_KEYS.FOC_DISTRIBUTIONS, list, triggerSync);
    if (triggerSync && activeStorageSyncHandler?.onFocDistributionDelete) {
      activeStorageSyncHandler.onFocDistributionDelete(id);
    }
  },
  generateNextGiftVoucherNumber: (prefix = 'GIFT'): string => {
    const records = StorageService.getFocDistributions();
    const existingNums = new Set(records.map(r => (r.voucherNumber || '').toUpperCase()));
    let nextNum = records.length + 1;
    let candidate = `${prefix}-${String(nextNum).padStart(4, '0')}`;
    while (existingNums.has(candidate)) {
      nextNum++;
      candidate = `${prefix}-${String(nextNum).padStart(4, '0')}`;
    }
    return candidate;
  },

  deleteSales: (
    saleIds: string[],
    options?: { restockItems?: boolean; staffName?: string; forceBypassGuard?: boolean },
    triggerSync = true
  ): { success: boolean; deletedIds: string[]; blockedInvoices: string[]; error?: string } => {
    if (!saleIds || saleIds.length === 0) {
      return { success: true, deletedIds: [], blockedInvoices: [] };
    }
    const idSet = new Set(saleIds);
    const sales = StorageService.getSales();

    const allowedIds: string[] = [];
    const blockedInvoices: string[] = [];
    sales.forEach(sale => {
      if (!idSet.has(sale.id)) return;
      if (options?.forceBypassGuard || StorageService.isSaleDeletable(sale)) {
        allowedIds.push(sale.id);
      } else {
        blockedInvoices.push(sale.invoiceNumber);
      }
    });

    if (allowedIds.length === 0) {
      return {
        success: false,
        deletedIds: [],
        blockedInvoices,
        error: `Blocked deletion of ${blockedInvoices.length} active posted invoice(s) (${blockedInvoices.slice(0, 3).join(', ')}). Process Refunds first before purging records.`,
      };
    }

    const allowedSet = new Set(allowedIds);
    if (options?.restockItems) {
      const allProducts = StorageService.getProducts();
      sales.forEach(sale => {
        if (allowedSet.has(sale.id) && sale.items && sale.status !== 'refunded' && sale.status !== 'voided') {
          const targetLocId = sale.locationId || StorageService.getActiveLocationId();
          sale.items.forEach(item => {
            const remainingQty = Math.max(0, (item.quantity || 1) - (item.refundedQuantity || 0));
            if (item.productId && remainingQty > 0) {
              const product = allProducts.find(p => p.id === item.productId);
              if (product) {
                product.stock += remainingQty;
                if (item.imei && !(item.refundedImeis || []).includes(item.imei)) {
                  product.imeiList = product.imeiList || [];
                  if (!product.imeiList.includes(item.imei)) {
                    product.imeiList.push(item.imei);
                  }
                  product.imeiPairs = product.imeiPairs || [];
                  if (!product.imeiPairs.some(p => p.imei1 === item.imei || p.imei2 === item.imei)) {
                    product.imeiPairs.push({
                      imei1: item.imei,
                      ...(item.imei2 ? { imei2: item.imei2 } : {}),
                      status: 'Available',
                      locationId: targetLocId,
                      costPrice: Number((item as any).unitCost) || product.costPrice,
                      receivedDate: new Date().toISOString(),
                    });
                  }
                }
                StorageService.saveProduct(product, options?.staffName || 'System', false);
                try {
                  StorageService.updateBranchStock(product.id, targetLocId, remainingQty, 0, true);
                } catch {
                  // ignore branch stock fallback error
                }
              }
            }
          });
        }
      });
    }

    const filtered = sales.filter(s => !allowedSet.has(s.id));
    setItem(STORAGE_KEYS.SALES, filtered);

    if (triggerSync) {
      if (activeStorageSyncHandler?.onSalesDelete) {
        activeStorageSyncHandler.onSalesDelete(allowedIds);
      } else if (activeStorageSyncHandler?.onSaleDelete) {
        allowedIds.forEach(id => activeStorageSyncHandler?.onSaleDelete?.(id));
      }
    }

    return {
      success: true,
      deletedIds: allowedIds,
      blockedInvoices,
      error:
        blockedInvoices.length > 0
          ? `Deleted ${allowedIds.length} record(s). Skipped ${blockedInvoices.length} active posted invoice(s) — refund them first.`
          : undefined,
    };
  },

  // Purchases (Supplier Orders & Stock In)
  getPurchases: (): PurchaseRecord[] => {
    const raw = getItem<PurchaseRecord[]>(STORAGE_KEYS.PURCHASES, []);
    return (Array.isArray(raw) ? raw : []).filter(p => p && !isMockPurchase(p));
  },
  savePurchases: (purchases: PurchaseRecord[], triggerSync = false) => {
    setItem(STORAGE_KEYS.PURCHASES, purchases);
    if (triggerSync && activeStorageSyncHandler?.onPurchasesBatch) {
      activeStorageSyncHandler.onPurchasesBatch(purchases);
    }
  },
  bulkSavePurchases: (remotePurchases: PurchaseRecord[], triggerSync = false) => {
    if (!remotePurchases || remotePurchases.length === 0) return;
    const currentPurchases = StorageService.getPurchases();
    const map = new Map<string, PurchaseRecord>();
    currentPurchases.forEach(p => map.set(p.id, p));
    remotePurchases.forEach(p => map.set(p.id, p));
    const merged = Array.from(map.values()).sort((a, b) => {
      const timeA = new Date(a.date || (a as any).createdAt || 0).getTime();
      const timeB = new Date(b.date || (b as any).createdAt || 0).getTime();
      return timeB - timeA;
    });
    setItem(STORAGE_KEYS.PURCHASES, merged);
    if (triggerSync && activeStorageSyncHandler?.onPurchasesBatch) {
      activeStorageSyncHandler.onPurchasesBatch(merged);
    }
  },
  savePurchase: (purchase: PurchaseRecord, triggerSync = true) => {
    let resolvedSupplierId = purchase.supplierId;
    if (!resolvedSupplierId && purchase.supplierName) {
      const matchedSupplier = StorageService.getSuppliers().find(
        s => s.name.trim().toLowerCase() === purchase.supplierName.trim().toLowerCase()
      );
      if (matchedSupplier) resolvedSupplierId = matchedSupplier.id;
    }
    purchase.supplierId = resolvedSupplierId || purchase.supplierId;
    purchase.subtotal = Math.round(Number(purchase.subtotal) || 0);
    purchase.grandTotal = Math.round(Number(purchase.grandTotal) || 0);
    purchase.amountPaid = Math.round(Number(purchase.amountPaid) || 0);
    purchase.balanceDue = Math.round(Number(purchase.balanceDue) || 0);
    if (purchase.deliveryCharges !== undefined) purchase.deliveryCharges = Math.round(Number(purchase.deliveryCharges) || 0);
    if (purchase.shippingFee !== undefined) purchase.shippingFee = Math.round(Number(purchase.shippingFee) || 0);

    const purchases = StorageService.getPurchases();
    const existingIndex = purchases.findIndex(p => p.id === purchase.id);
    // R10: Capture the stored purchase BEFORE overwriting it so we can compute exact cash delta
    const prevPurchase = existingIndex >= 0 ? { ...purchases[existingIndex] } : null;
    
    if (existingIndex >= 0) {
      purchases[existingIndex] = purchase;
    } else {
      purchases.unshift(purchase);
    }
    StorageService.savePurchases(purchases, false);

    // Automatically sync delivery charges to Shop Expenses > Transport & Stock Delivery
    StorageService.syncPurchaseDeliveryExpense(purchase);

    // ONLY auto-update or restock products in inventory when the goods are physically RECEIVED
    if (purchase.status === 'received' && !purchase.inventoryUpdated) {
      const products = StorageService.getProducts();
      const totalDeliveryFee = (purchase.deliveryCharges !== undefined ? purchase.deliveryCharges : purchase.shippingFee) || 0;
      const totalUnits = purchase.items.reduce((sum, item) => sum + (item.quantity || 1), 0);
      const deliveryPerUnit = totalUnits > 0 ? Math.round(totalDeliveryFee / totalUnits) : 0;

      const affectedProducts: Product[] = [];
      purchase.items.forEach(item => {
        // Record apportioned landed unit cost on the PO line item while keeping supplier unitCost for product/IMEI costPrice
        item.landedUnitCost = Math.round((Number(item.unitCost) || 0) + deliveryPerUnit);

        // Locate matching product in catalog
        let targetProduct: Product | undefined;

        // 1. Direct match by productId if bound to an existing catalog product
        if (item.productId && !item.productId.startsWith('prod-draft-')) {
          targetProduct = products.find(p => p.id === item.productId);
        }

        // 2. Exact variant match across catalog
        if (!targetProduct) {
          targetProduct = findExactVariantMatch(products, item);
        }

        // 3. Match by canonical category, brand, and name/model
        if (!targetProduct) {
          const cleanBrand = normalizeVariantText(item.brand);
          const cleanName = normalizeVariantText(item.name);
          const cleanCat = canonicalCategory(item.category);
          const itemChild = normalizeVariantText(item.childCategory || item.variant);
          targetProduct = products.find(p => {
            if (canonicalCategory(p.category) !== cleanCat) return false;
            if (cleanBrand && normalizeVariantText(p.brand) !== cleanBrand) return false;
            const pChild = normalizeVariantText(p.childCategory || p.variant);
            if (itemChild !== pChild) return false;
            const pName = normalizeVariantText(p.name);
            const pModel = p.model ? normalizeVariantText(p.model) : '';
            return pName === cleanName || pModel === cleanName ||
                   (cleanBrand && pName === `${cleanBrand} ${cleanName}`.trim());
          });
        }

        if (targetProduct) {
          item.productId = targetProduct.id;
          const oldCost = targetProduct.costPrice || 0;
          const oldSelling = targetProduct.sellingPrice || 0;

          // Restock existing variant: Specific Identification (per-IMEI cost) for phones, Moving Weighted Average Cost (AVCO) for bulk accessories
          const previousStock = Math.max(0, Number(targetProduct.stock) || 0);
          const itemQty = Math.max(0, Number(item.quantity) || 0);
          const incomingUnitCost =
            item.isFoc && (item.focType === 'supplier_bonus' || item.focType === 'shop_funded_expensed' || item.unitCost === 0)
              ? 0
              : Math.max(0, Number(item.unitCost) || 0);
          const isSerializedItem =
            isPhoneCategory(targetProduct.category) ||
            (Array.isArray(item.imeiPairs) && item.imeiPairs.length > 0) ||
            (Array.isArray(targetProduct.imeiPairs) && targetProduct.imeiPairs.length > 0);

          targetProduct.stock = previousStock + itemQty;
          if (itemQty > 0) {
            if (isSerializedItem) {
              // Serialized phones track exact unit cost on each imeiPair; keep catalog costPrice at the latest received paid unit cost
              if (incomingUnitCost > 0 || previousStock === 0) {
                targetProduct.costPrice = Math.round(incomingUnitCost);
              }
            } else if (previousStock > 0 && oldCost >= 0) {
              targetProduct.costPrice = Math.round(
                (previousStock * oldCost + itemQty * incomingUnitCost) / (previousStock + itemQty)
              );
            } else {
              targetProduct.costPrice = Math.round(incomingUnitCost);
            }
          }
          if (item.sellingPrice > 0) {
            targetProduct.sellingPrice = item.sellingPrice;
          }
          targetProduct.lastRestockedAt = purchase.date;
          if (item.subCategory) targetProduct.subCategory = item.subCategory;
          if (item.childCategory || item.variant) {
            targetProduct.childCategory = item.childCategory || item.variant;
            targetProduct.variant = item.variant || item.childCategory;
          }
          if (item.condition) targetProduct.condition = item.condition;
          if (item.ram && (!targetProduct.ram || targetProduct.ram === '-')) targetProduct.ram = item.ram;
          if (item.rom && !targetProduct.rom) targetProduct.rom = item.rom;
          if (item.color && !targetProduct.color) targetProduct.color = item.color;
          if (item.warrantyMonths !== undefined) targetProduct.warrantyMonths = item.warrantyMonths;
          if (item.description) targetProduct.description = item.description;
          if (item.minStockAlert !== undefined) targetProduct.minStockAlert = item.minStockAlert;
          
          // Merge IMEIs without duplicates and stamp per-IMEI exact costPrice
          if (item.imeiPairs && item.imeiPairs.length > 0) {
            const existingPairs = targetProduct.imeiPairs || [];
            const existingImei1Set = new Set(existingPairs.map(p => p.imei1));
            const newPairsToAdd = item.imeiPairs
              .filter(p => !existingImei1Set.has(p.imei1))
              .map(p => ({
                ...p,
                costPrice: p.costPrice ?? incomingUnitCost,
                ...(item.sellingPrice > 0 ? { sellingPrice: p.sellingPrice ?? item.sellingPrice } : {}),
                receivedDate: p.receivedDate || purchase.receivedAt || purchase.date,
                status: p.status || ('In Stock' as const),
              }));
            targetProduct.imeiPairs = [...existingPairs, ...newPairsToAdd];
          }
          if (item.imeiList && item.imeiList.length > 0) {
            const existingList = new Set(targetProduct.imeiList || []);
            item.imeiList.forEach(im => existingList.add(im));
            targetProduct.imeiList = Array.from(existingList);
          }

          // Record price change history if cost or selling price was revised
          if ((item.sellingPrice > 0 && item.sellingPrice !== oldSelling) || (targetProduct.costPrice !== oldCost)) {
            const newSelling = item.sellingPrice > 0 ? item.sellingPrice : oldSelling;
            const newCost = targetProduct.costPrice;
            const priceDelta = newSelling - oldSelling;
            const pctChange = oldSelling > 0 ? Number(((priceDelta / oldSelling) * 100).toFixed(1)) : 0;
            const oldMargin = oldSelling > 0 ? Number((((oldSelling - oldCost) / oldSelling) * 100).toFixed(1)) : 0;
            const newMargin = newSelling > 0 ? Number((((newSelling - newCost) / newSelling) * 100).toFixed(1)) : 0;

            StorageService.recordPriceChange({
              id: `pc-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
              productId: targetProduct.id,
              productName: targetProduct.name,
              timestamp: new Date().toISOString(),
              oldSellingPrice: oldSelling,
              newSellingPrice: newSelling,
              oldCostPrice: oldCost,
              newCostPrice: newCost,
              priceDelta,
              percentageChange: pctChange,
              oldMarginPercent: oldMargin,
              newMarginPercent: newMargin,
              reason: 'supplier_cost_change',
              reasonNotes: `Price revised from Purchase Invoice #${purchase.purchaseOrderNumber}`,
              changedBy: purchase.receivedBy || purchase.createdBy || 'Authorized Staff',
              effectiveDate: toMmtDateString(),
            });
          }
          affectedProducts.push(targetProduct);
        } else {
          // Create new distinct variant in inventory with exact supplier unit cost and selling price
          // Guarantee unique SKU and Barcode against current catalog
          const desiredSku = String(item.sku || '').trim();
          const desiredBarcode = String(item.barcode || '').trim();
          const safeSku = desiredSku && !StorageService.findDuplicateSkuOrBarcode(desiredSku, undefined, undefined, products)
            ? desiredSku
            : StorageService.generateUniqueSku(
                {
                  category: item.category,
                  subCategory: item.subCategory,
                  brand: item.brand,
                  model: item.name,
                  name: item.name,
                  childCategory: item.childCategory || item.variant,
                  variant: item.variant || item.childCategory,
                  color: item.color,
                  ram: item.ram,
                  rom: item.rom,
                  storage: item.storage,
                },
                products
              );
          const safeBarcode = desiredBarcode && !StorageService.findDuplicateSkuOrBarcode(undefined, desiredBarcode, undefined, products)
            ? desiredBarcode
            : StorageService.generateUniqueBarcode(products);

          const newProduct: Product = {
            id: item.productId && !products.some(p => p.id === item.productId)
              ? item.productId
              : `prod-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
            name: item.name,
            brand: item.brand,
            model: item.name,
            category: item.category,
            subCategory: item.subCategory,
            childCategory: item.childCategory || item.variant,
            variant: item.variant || item.childCategory,
            condition: item.condition || 'brand_new',
            sku: safeSku,
            barcode: safeBarcode,
            costPrice: item.unitCost,
            sellingPrice: item.sellingPrice,
            stock: item.quantity,
            minStockAlert: item.minStockAlert !== undefined ? item.minStockAlert : 0,
            warrantyMonths: item.warrantyMonths !== undefined ? item.warrantyMonths : 12,
            description: item.description || '',
            ram: item.ram,
            rom: item.rom,
            storage: item.storage,
            color: item.color,
            batteryHealth: item.batteryHealth,
            imeiPairs: (item.imeiPairs || []).map(p => ({
              ...p,
              costPrice:
                p.costPrice ??
                (item.isFoc && (item.focType === 'supplier_bonus' || item.focType === 'shop_funded_expensed')
                  ? 0
                  : item.unitCost),
              ...(item.sellingPrice > 0 ? { sellingPrice: p.sellingPrice ?? item.sellingPrice } : {}),
              receivedDate: p.receivedDate || purchase.receivedAt || purchase.date,
              status: p.status || ('In Stock' as const),
            })),
            dualImei: item.dualImei ?? true,
            imeiList: item.imeiList || [],
            supplierId: purchase.supplierId,
            supplierName: purchase.supplierName,
            lastRestockedAt: purchase.date,
            isGiftItem: item.isGiftItem || item.isFoc,
            focType: item.focType,
          };
          item.productId = newProduct.id;
          products.unshift(newProduct);
          affectedProducts.push(newProduct);
        }
      });
      StorageService.saveProducts(products, false);
      if (activeStorageSyncHandler?.onProductUpsert) {
        affectedProducts.forEach(p => activeStorageSyncHandler?.onProductUpsert?.(p));
      }
      const receivingLocId = (purchase as any).locationId || StorageService.getActiveLocationId();
      purchase.items.forEach(item => {
        if (item.productId && item.quantity > 0) {
          StorageService.updateBranchStock(item.productId, receivingLocId, item.quantity);
        }
      });

      // Auto-bind allocated Pre-Orders to arriving inventory (Late-Linking Stage 2)
      const preOrders = StorageService.getPreOrders();
      let preOrdersUpdated = false;

      purchase.items.forEach(item => {
        const matchingProduct = products.find(p => p.id === item.productId) || findExactVariantMatch(products, item);
        
        // Check per-unit IMEI allocations
        if (item.imeiPairs && item.imeiPairs.length > 0) {
          item.imeiPairs.forEach(pair => {
            if (pair.allocatedPreOrderId) {
              const orderIdx = preOrders.findIndex(o => o.id === pair.allocatedPreOrderId);
              if (orderIdx >= 0) {
                preOrders[orderIdx] = {
                  ...preOrders[orderIdx],
                  status: 'Stock Arrived',
                  productId: matchingProduct?.id || item.productId,
                  productName: matchingProduct?.name || item.name,
                  allocatedImei: pair.imei1,
                  allocatedImei2: pair.imei2,
                  allocatedBarcode: matchingProduct?.barcode || item.barcode,
                  allocatedSku: matchingProduct?.sku || item.sku,
                  allocatedCostPrice: item.unitCost,
                  allocatedPurchaseOrderId: purchase.id,
                  allocatedPurchaseOrderNumber: purchase.purchaseOrderNumber,
                  allocatedAt: purchase.receivedAt || new Date().toISOString(),
                  allocatedBy: purchase.receivedBy || 'Storekeeper',
                };
                preOrdersUpdated = true;
              }
            }
          });
        }

        // Check line-item level allocation
        if (item.allocatedPreOrderId) {
          const orderIdx = preOrders.findIndex(o => o.id === item.allocatedPreOrderId);
          if (orderIdx >= 0) {
            const firstImei = item.imeiPairs?.[0]?.imei1 || item.imeiList?.[0];
            const secondImei = item.imeiPairs?.[0]?.imei2;
            preOrders[orderIdx] = {
              ...preOrders[orderIdx],
              status: 'Stock Arrived',
              productId: matchingProduct?.id || item.productId,
              productName: matchingProduct?.name || item.name,
              allocatedImei: preOrders[orderIdx].allocatedImei || firstImei,
              allocatedImei2: preOrders[orderIdx].allocatedImei2 || secondImei,
              allocatedBarcode: matchingProduct?.barcode || item.barcode,
              allocatedSku: matchingProduct?.sku || item.sku,
              allocatedCostPrice: item.unitCost,
              allocatedPurchaseOrderId: purchase.id,
              allocatedPurchaseOrderNumber: purchase.purchaseOrderNumber,
              allocatedAt: purchase.receivedAt || new Date().toISOString(),
              allocatedBy: purchase.receivedBy || 'Storekeeper',
            };
            preOrdersUpdated = true;
          }
        }
      });

      if (preOrdersUpdated) {
        StorageService.savePreOrders(preOrders);
      }

      purchase.inventoryUpdated = true;
      StorageService.savePurchases(purchases);
    }

    // R10: Book the cash delta between the new and previous purchase on every save (draft->submitted, payment method change, or amountPaid edit)
    const cashOfPurchase = (p?: PurchaseRecord | null): number =>
      p && p.paymentMethod === 'cash' && p.status !== 'draft' && p.status !== 'cancelled'
        ? Math.round(Number(p.amountPaid) || 0)
        : 0;
    const cashDelta = cashOfPurchase(purchase) - cashOfPurchase(prevPurchase);
    if (cashDelta !== 0) {
      StorageService.recordCashTransaction(
        cashDelta > 0 ? 'out' : 'in',
        Math.abs(cashDelta),
        `Purchase Order #${purchase.purchaseOrderNumber} to ${purchase.supplierName}`,
        triggerSync,
        `tx-po-${purchase.id}-${Date.now()}`,
        'expense'
      );
    }

    if (triggerSync && activeStorageSyncHandler?.onPurchaseUpsert) {
      activeStorageSyncHandler.onPurchaseUpsert(purchase);
    }
  },
  submitPurchaseForApproval: (purchaseId: string, submitterName: string) => {
    const purchases = StorageService.getPurchases();
    const target = purchases.find(p => p.id === purchaseId);
    if (target && target.status === 'draft') {
      target.status = 'pending_approval';
      target.submittedForApprovalAt = new Date().toISOString();
      target.submittedBy = submitterName;
      StorageService.savePurchase(target);
    }
  },
  confirmPurchaseOrder: (
    purchaseId: string, 
    data: {
      paymentMethod: PaymentMethod;
      isFullyPaid: boolean;
      amountPaid: number;
      paymentProofUrl?: string;
      paymentProofFileName?: string;
      approvalNotes?: string;
      confirmedBy: string;
      confirmedByRole: StaffRole;
    }
  ) => {
    const purchases = StorageService.getPurchases();
    const target = purchases.find(p => p.id === purchaseId);
    if (!target) return;

    const supplierGoodsTotal = Math.round(target.subtotal + (target.otherCosts || 0));
    const paidAmt = Math.round(Number(data.amountPaid) || 0);

    target.status = 'confirmed';
    target.paymentMethod = data.paymentMethod;
    target.isFullyPaid = data.isFullyPaid;
    target.amountPaid = paidAmt;
    target.balanceDue = Math.max(0, supplierGoodsTotal - paidAmt);
    target.paymentStatus = target.balanceDue <= 0 ? 'paid' : paidAmt > 0 ? 'partial' : 'unpaid';
    target.paymentProofUrl = data.paymentProofUrl;
    target.paymentProofFileName = data.paymentProofFileName;
    target.approvalNotes = data.approvalNotes;
    target.confirmedBy = data.confirmedBy;
    target.confirmedByRole = data.confirmedByRole;
    target.confirmedAt = new Date().toISOString();

    // R10: Single booking point — delegate persistence & cash delta booking to savePurchase(target) so confirm + subsequent save never double-book
    StorageService.savePurchase(target);

    if (data.amountPaid > 0) {
      StorageService.addAuditLog({
        actionType: 'PURCHASE_CONFIRMED',
        category: 'purchases',
        severity: 'info',
        summary: `PO #${target.purchaseOrderNumber} settled ${data.amountPaid.toLocaleString()} Ks via ${data.paymentMethod.toUpperCase()} (${data.paymentMethod === 'cash' ? 'Cash Drawer' : 'Digital Cash Pool'}) to ${target.supplierName}`,
        details: {
          targetId: target.id,
          targetName: target.purchaseOrderNumber,
          amount: data.amountPaid,
          notes: `Settled via ${data.paymentMethod.toUpperCase()} from ${data.paymentMethod === 'cash' ? 'Cash Drawer' : 'Digital Cash Pool'}`
        },
        staffId: data.confirmedBy || 'admin'
      });
    }
  },
  receivePurchaseOrder: (
    purchaseId: string,
    data: {
      deliveryCharges: number;
      receivedBy: string;
      receivingNotes?: string;
      receivedDate?: string;
      updatedItems?: PurchaseItem[];
    }
  ) => {
    const purchases = StorageService.getPurchases();
    const target = purchases.find(p => p.id === purchaseId);
    if (!target) return;

    if (data.updatedItems && data.updatedItems.length > 0) {
      target.items = data.updatedItems;
      target.subtotal = data.updatedItems.reduce((acc, item) => acc + item.totalCost, 0);
    }

    target.status = 'received';
    target.deliveryCharges = data.deliveryCharges;
    target.shippingFee = data.deliveryCharges;
    target.grandTotal = target.subtotal + target.otherCosts + data.deliveryCharges;
    target.totalLandedCost = target.grandTotal;
    target.receivedBy = data.receivedBy;
    target.receivedAt = data.receivedDate || new Date().toISOString();
    target.receivingNotes = data.receivingNotes;

    // Preserve actual supplier payment recorded at Stage 2 confirmation; delivery charges are booked separately via syncPurchaseDeliveryExpense
    const supplierGoodsTotal = Math.round(target.subtotal + (target.otherCosts || 0));
    if (target.isFullyPaid && (!target.amountPaid || target.amountPaid < supplierGoodsTotal)) {
      target.amountPaid = supplierGoodsTotal;
    }
    target.balanceDue = Math.max(0, supplierGoodsTotal - Math.round(target.amountPaid || 0));
    target.paymentStatus = target.balanceDue <= 0 ? 'paid' : (target.amountPaid || 0) > 0 ? 'partial' : 'unpaid';

    StorageService.savePurchase(target);
  },
  revertPurchaseToDraft: (purchaseId: string) => {
    const purchases = StorageService.getPurchases();
    const target = purchases.find(p => p.id === purchaseId);
    if (!target) return;

    // If was received and inventory was updated, rollback stock first
    if (target.status === 'received' && target.inventoryUpdated) {
      StorageService.rollbackPurchaseInventory(target);
    }

    target.status = 'draft';
    target.submittedForApprovalAt = undefined;
    target.submittedBy = undefined;
    target.confirmedAt = undefined;
    target.confirmedBy = undefined;
    target.confirmedByRole = undefined;
    target.paymentProofUrl = undefined;
    target.paymentProofFileName = undefined;
    target.receivedAt = undefined;
    target.receivedBy = undefined;
    target.receivingNotes = undefined;
    target.inventoryUpdated = false;
    target.paymentStatus = 'unpaid';
    target.amountPaid = 0;
    target.balanceDue = target.grandTotal;

    StorageService.savePurchase(target);
  },
  revertPurchaseToPendingApproval: (purchaseId: string) => {
    const purchases = StorageService.getPurchases();
    const target = purchases.find(p => p.id === purchaseId);
    if (!target) return;

    if (target.status === 'received' && target.inventoryUpdated) {
      StorageService.rollbackPurchaseInventory(target);
    }

    target.status = 'pending_approval';
    target.confirmedAt = undefined;
    target.confirmedBy = undefined;
    target.confirmedByRole = undefined;
    target.paymentProofUrl = undefined;
    target.paymentProofFileName = undefined;
    target.receivedAt = undefined;
    target.receivedBy = undefined;
    target.receivingNotes = undefined;
    target.inventoryUpdated = false;

    StorageService.savePurchases(purchases);
    if (activeStorageSyncHandler?.onPurchaseUpsert) {
      activeStorageSyncHandler.onPurchaseUpsert(target);
    }
  },
  revertPurchaseToConfirmed: (purchaseId: string) => {
    const purchases = StorageService.getPurchases();
    const target = purchases.find(p => p.id === purchaseId);
    if (!target) return;

    if (target.status === 'received' && target.inventoryUpdated) {
      StorageService.rollbackPurchaseInventory(target);
    }

    target.status = 'confirmed';
    target.receivedAt = undefined;
    target.receivedBy = undefined;
    target.receivingNotes = undefined;
    target.inventoryUpdated = false;

    StorageService.savePurchases(purchases);
    if (activeStorageSyncHandler?.onPurchaseUpsert) {
      activeStorageSyncHandler.onPurchaseUpsert(target);
    }
  },
  rollbackPurchaseInventory: (purchase: PurchaseRecord) => {
    const products = StorageService.getProducts();
    
    purchase.items.forEach(item => {
      // Find matching product
      let targetProduct: Product | undefined;
      if (item.productId && !item.productId.startsWith('prod-draft-')) {
        targetProduct = products.find(p => p.id === item.productId);
      }
      if (!targetProduct) {
        targetProduct = findExactVariantMatch(products, item);
      }
      if (!targetProduct) {
        const cleanBrand = normalizeVariantText(item.brand);
        const cleanName = normalizeVariantText(item.name);
        const cleanCat = canonicalCategory(item.category);
        const itemChild = normalizeVariantText(item.childCategory || item.variant);
        targetProduct = products.find(p => {
          if (canonicalCategory(p.category) !== cleanCat) return false;
          if (cleanBrand && normalizeVariantText(p.brand) !== cleanBrand) return false;
          const pChild = normalizeVariantText(p.childCategory || p.variant);
          if (itemChild !== pChild) return false;
          const pName = normalizeVariantText(p.name);
          const pModel = p.model ? normalizeVariantText(p.model) : '';
          return pName === cleanName || pModel === cleanName ||
                 (cleanBrand && pName === `${cleanBrand} ${cleanName}`.trim());
        });
      }

      if (targetProduct) {
        // Guard against rolling back units or IMEIs that have already been sold
        const requiredQty = Number(item.quantity) || 0;
        if ((targetProduct.stock || 0) < requiredQty) {
          throw new Error(
            `Cannot rollback PO #${purchase.purchaseOrderNumber}: "${targetProduct.name}" only has ${targetProduct.stock || 0} unit(s) in stock, but PO added ${requiredQty}. Some units were already sold.`
          );
        }
        const expectedImeis = [
          ...(item.imeiList || []),
          ...(item.imeiPairs || []).map(p => p.imei1).filter(Boolean),
        ];
        if (expectedImeis.length > 0) {
          const currentImeis = new Set([
            ...(targetProduct.imeiList || []),
            ...(targetProduct.imeiPairs || []).map(p => p.imei1).filter(Boolean),
          ]);
          const missingSoldImei = expectedImeis.find(im => !currentImeis.has(im));
          if (missingSoldImei) {
            throw new Error(
              `Cannot rollback PO #${purchase.purchaseOrderNumber}: IMEI "${missingSoldImei}" for "${targetProduct.name}" is no longer in stock (already sold or transferred).`
            );
          }
        }

        // Decrease stock
        targetProduct.stock = targetProduct.stock - requiredQty;

        // Remove item's IMEIs from product
        if (item.imeiPairs && item.imeiPairs.length > 0) {
          const itemImei1Set = new Set(item.imeiPairs.map(p => p.imei1));
          targetProduct.imeiPairs = (targetProduct.imeiPairs || []).filter(p => !itemImei1Set.has(p.imei1));
          const latestRemainingPair = [...(targetProduct.imeiPairs || [])]
            .reverse()
            .find(p => p.costPrice !== undefined && Number(p.costPrice) >= 0);
          if (latestRemainingPair && latestRemainingPair.costPrice !== undefined) {
            targetProduct.costPrice = Math.round(Number(latestRemainingPair.costPrice));
          }
        }
        if (item.imeiList && item.imeiList.length > 0) {
          const itemImeiSet = new Set(item.imeiList);
          targetProduct.imeiList = (targetProduct.imeiList || []).filter(im => !itemImeiSet.has(im));
        }
      }
    });

    StorageService.saveProducts(products);

    // Also remove any auto-generated delivery expense linked to this purchase
    const expenses = StorageService.getExpenses().filter(
      e => e.purchaseId !== purchase.id && e.id !== `exp-deliv-${purchase.id}`
    );
    StorageService.saveExpenses(expenses);

    // Also revert any Pre-Orders linked to this rolled-back PO back to 'Pending'
    const preOrders = StorageService.getPreOrders();
    let preOrdersChanged = false;
    const updatedPreOrders = preOrders.map(po => {
      if (po.allocatedPurchaseOrderId === purchase.id && po.status === 'Stock Arrived') {
        preOrdersChanged = true;
        return {
          ...po,
          status: 'Pending' as const,
          allocatedImei: undefined,
          allocatedImei2: undefined,
          allocatedCostPrice: undefined,
          allocatedPurchaseOrderId: undefined,
          allocatedPurchaseOrderNumber: undefined,
          allocatedAt: undefined,
          allocatedBy: undefined,
        };
      }
      return po;
    });
    if (preOrdersChanged) {
      StorageService.savePreOrders(updatedPreOrders);
    }
  },
  updatePurchaseRecord: (updatedPurchase: PurchaseRecord) => {
    const purchases = StorageService.getPurchases();
    const index = purchases.findIndex(p => p.id === updatedPurchase.id);
    if (index !== -1) {
      purchases[index] = updatedPurchase;
      StorageService.savePurchases(purchases);
      StorageService.syncPurchaseDeliveryExpense(updatedPurchase);
      if (activeStorageSyncHandler?.onPurchaseUpsert) {
        activeStorageSyncHandler.onPurchaseUpsert(updatedPurchase);
      }
    }
  },
  deletePurchase: (id: string) => {
    const purchases = StorageService.getPurchases().filter(p => p.id !== id);
    StorageService.savePurchases(purchases);
    if (activeStorageSyncHandler?.onPurchaseDelete) {
      activeStorageSyncHandler.onPurchaseDelete(id);
    }
    // Also remove any auto-generated delivery expense linked to this purchase
    const expenses = StorageService.getExpenses().filter(
      e => e.purchaseId !== id && e.id !== `exp-deliv-${id}`
    );
    StorageService.saveExpenses(expenses);
  },

  // Helper to sync delivery charges from a Purchase Invoice directly to Shop Expenses under "Transport & Stock Delivery"
  syncPurchaseDeliveryExpense: (purchase: PurchaseRecord) => {
    const deliveryFee = Number(
      purchase.deliveryCharges !== undefined ? purchase.deliveryCharges : (purchase.shippingFee || 0)
    );
    const currentExpenses = getItem<ExpenseRecord[]>(STORAGE_KEYS.EXPENSES, initialExpenses);
    
    // Find if an expense for this purchase already exists
    const existingIndex = currentExpenses.findIndex(
      e => e.purchaseId === purchase.id || e.id === `exp-deliv-${purchase.id}`
    );

    const expenseDate = purchase.receivedAt || purchase.date || new Date().toISOString();
    const poNumber = purchase.purchaseOrderNumber || purchase.id;

    if (purchase.status === 'received' && deliveryFee > 0) {
      const deliveryExpense: ExpenseRecord = {
        id: `exp-deliv-${purchase.id}`,
        voucherNumber: `EXP-DELIV-${poNumber.replace(/[^A-Za-z0-9]/g, '')}`,
        date: expenseDate,
        title: `Stock Delivery Fee: PO #${poNumber} (${purchase.supplierName})`,
        category: 'transport_delivery',
        amount: deliveryFee,
        paymentMethod: purchase.paymentMethod || 'cash',
        paymentRef: `PO #${poNumber}${purchase.referenceInvoiceNo ? ` (Ref: ${purchase.referenceInvoiceNo})` : ''}`,
        paidTo: `${purchase.supplierName} (Cargo / Delivery Gate)`,
        recordedBy: purchase.receivedBy || purchase.createdBy || 'Purchase ERP Sync',
        deductFromCashDrawer: purchase.paymentMethod === 'cash',
        notes: `Auto-saved delivery charge from Purchase Invoice #${poNumber} dated ${expenseDate.split('T')[0]}.`,
        purchaseId: purchase.id,
        purchaseOrderNumber: poNumber,
        isAutoGenerated: true,
        sourceType: 'purchase_delivery',
      };

      if (existingIndex >= 0) {
        currentExpenses[existingIndex] = {
          ...currentExpenses[existingIndex],
          ...deliveryExpense,
        };
      } else {
        currentExpenses.unshift(deliveryExpense);
      }
      setItem(STORAGE_KEYS.EXPENSES, currentExpenses);
    } else {
      // If delivery fee was removed or set to 0, remove the auto-synced voucher
      if (existingIndex >= 0) {
        currentExpenses.splice(existingIndex, 1);
        setItem(STORAGE_KEYS.EXPENSES, currentExpenses);
      }
    }
  },

  // Expenses
  getExpenses: (): ExpenseRecord[] => {
    const expenses = getItem<ExpenseRecord[]>(STORAGE_KEYS.EXPENSES, []);
    return (Array.isArray(expenses) ? expenses : []).filter(e => e && !isMockExpense(e));
  },
  saveExpenses: (expenses: ExpenseRecord[], triggerSync = true) => setItem(STORAGE_KEYS.EXPENSES, expenses, triggerSync),
  saveExpense: (expense: ExpenseRecord, triggerSync = true) => {
    const settings = StorageService.getSettings();
    expense.amount = Math.round(Number(expense.amount) || 0);
    if (!expense.recordedById && settings.currentStaffId) {
      expense.recordedById = settings.currentStaffId;
    }
    const expenses = StorageService.getExpenses();
    const index = expenses.findIndex(e => e.id === expense.id);
    const prevExpense = index >= 0 ? { ...expenses[index] } : null;

    if (index >= 0) {
      expenses[index] = expense;
    } else {
      expenses.unshift(expense);
    }
    StorageService.saveExpenses(expenses);

    // Determine whether the expense deducts from the physical Cash Drawer
    const isNewExpense = index === -1;
    const isCashDrawerDeduction = expense.fundingSource === 'cash_drawer' || 
      (expense.fundingSource !== 'revenue_cash' && expense.deductFromCashDrawer);

    if (isCashDrawerDeduction && isNewExpense) {
      StorageService.recordCashTransaction(
        'out',
        expense.amount,
        `[Daily Sales Cash Deduction] Expense #${expense.voucherNumber}: ${expense.title}`,
        triggerSync,
        `tx-exp-${expense.id}`,
        'expense'
      );
    } else if (!isNewExpense && prevExpense) {
      // Item M-c: If an existing expense's amount or fundingSource was edited, record the cash drawer delta
      const wasCashDrawerDeduction = prevExpense.fundingSource === 'cash_drawer' ||
        (prevExpense.fundingSource !== 'revenue_cash' && prevExpense.deductFromCashDrawer);
      const prevDrawerAmount = wasCashDrawerDeduction ? Math.round(Number(prevExpense.amount) || 0) : 0;
      const nextDrawerAmount = isCashDrawerDeduction ? Math.round(Number(expense.amount) || 0) : 0;
      const delta = nextDrawerAmount - prevDrawerAmount;
      if (delta !== 0) {
        StorageService.recordCashTransaction(
          delta > 0 ? 'out' : 'in',
          Math.abs(delta),
          `[Daily Sales Cash Deduction] Expense #${expense.voucherNumber} (Edited Delta): ${expense.title}`,
          triggerSync,
          `tx-exp-edit-${expense.id}-${Date.now()}`,
          'expense'
        );
      }
    }

    if (triggerSync && activeStorageSyncHandler?.onExpenseUpsert) {
      activeStorageSyncHandler.onExpenseUpsert(expense);
    }
  },
  bulkSaveExpenses: (remoteExpenses: ExpenseRecord[], triggerSync = false) => {
    if (!remoteExpenses || remoteExpenses.length === 0) return;
    const currentExpenses = StorageService.getExpenses();
    const map = new Map<string, ExpenseRecord>();
    currentExpenses.forEach(e => map.set(e.id, e));
    remoteExpenses.forEach(e => map.set(e.id, e));
    const merged = Array.from(map.values()).sort((a, b) => {
      const timeA = new Date(a.date || (a as any).createdAt || 0).getTime();
      const timeB = new Date(b.date || (b as any).createdAt || 0).getTime();
      return timeB - timeA;
    });
    setItem(STORAGE_KEYS.EXPENSES, merged);
  },
  deleteExpense: (id: string, triggerSync = true): { success: boolean; error?: string } => {
    const allExpenses = StorageService.getExpenses();
    const target = allExpenses.find(e => e.id === id);
    if (!target) {
      return { success: false, error: 'Expense voucher not found.' };
    }

    const wasCashDrawerDeduction =
      target.fundingSource === 'cash_drawer' ||
      (target.fundingSource !== 'revenue_cash' && target.deductFromCashDrawer);

    if (wasCashDrawerDeduction && target.amount > 0) {
      const drawer = StorageService.getCashDrawer();
      const recordedInCurrentDrawer =
        drawer.status !== 'closed' &&
        (Boolean(drawer.transactions?.some(t => t.id === `tx-exp-${target.id}`)) ||
          (target.date || '').slice(0, 10) === drawer.date);
      if (recordedInCurrentDrawer) {
        StorageService.recordCashTransaction(
          'in',
          target.amount,
          `[Expense Reversal] Deleted Voucher #${target.voucherNumber}: ${target.title}`,
          triggerSync,
          `tx-exp-rev-${target.id}-${Date.now()}`,
          'expense'
        );
      }
    }

    const expenses = allExpenses.filter(e => e.id !== id);
    StorageService.saveExpenses(expenses, false);
    if (triggerSync && activeStorageSyncHandler?.onExpenseDelete) {
      activeStorageSyncHandler.onExpenseDelete(id);
    }
    return { success: true };
  },

  // Expense Categories (Customizable, with "Transport & Stock Delivery" Protected & Permanent)
  getExpenseCategories: (): ExpenseCategoryItem[] => {
    const categories = getItem<ExpenseCategoryItem[]>(STORAGE_KEYS.EXPENSE_CATEGORIES, initialExpenseCategories);
    const hasTransport = categories.some(c => c.id === 'transport_delivery');
    if (!hasTransport) {
      const defaultTransport: ExpenseCategoryItem = {
        id: 'transport_delivery',
        name: 'Transport & Stock Delivery',
        icon: 'Truck',
        badgeColor: 'teal',
        description: 'Highway bus gate fees, cargo shipping & messenger (System Protected)',
        isDefault: true,
        isPermanent: true,
        isSystem: true,
      };
      categories.push(defaultTransport);
      setItem(STORAGE_KEYS.EXPENSE_CATEGORIES, categories);
    }
    return categories.map(c => 
      c.id === 'transport_delivery' 
        ? { ...c, isPermanent: true, isSystem: true, name: 'Transport & Stock Delivery' } 
        : c
    );
  },
  saveExpenseCategories: (categories: ExpenseCategoryItem[], triggerSync = true) => {
    // Ensure transport_delivery is always preserved and permanent
    const hasTransport = categories.some(c => c.id === 'transport_delivery');
    let finalCategories = categories;
    if (!hasTransport) {
      finalCategories = [
        ...categories,
        {
          id: 'transport_delivery',
          name: 'Transport & Stock Delivery',
          icon: 'Truck',
          badgeColor: 'teal',
          description: 'Highway bus gate fees, cargo shipping & messenger (System Protected)',
          isDefault: true,
          isPermanent: true,
          isSystem: true,
        }
      ];
    } else {
      finalCategories = categories.map(c => 
        c.id === 'transport_delivery' 
          ? { ...c, isPermanent: true, isSystem: true, name: 'Transport & Stock Delivery' } 
          : c
      );
    }
    setItem(STORAGE_KEYS.EXPENSE_CATEGORIES, finalCategories, triggerSync);
  },
  saveExpenseCategory: (category: ExpenseCategoryItem) => {
    const categories = StorageService.getExpenseCategories();
    // If attempting to modify protected category, ensure core attributes stay intact
    if (category.id === 'transport_delivery') {
      category.name = 'Transport & Stock Delivery';
      category.isPermanent = true;
      category.isSystem = true;
    }
    const index = categories.findIndex(c => c.id === category.id);
    if (index >= 0) {
      categories[index] = category;
    } else {
      categories.push(category);
    }
    StorageService.saveExpenseCategories(categories);
  },
  deleteExpenseCategory: (id: string) => {
    // Prevent deletion of protected transport_delivery category
    if (id === 'transport_delivery') {
      console.warn('Transport & Stock Delivery is a protected system category and cannot be deleted.');
      return;
    }
    const categories = StorageService.getExpenseCategories().filter(c => c.id !== id);
    StorageService.saveExpenseCategories(categories);
  },
  resetExpenseCategories: () => {
    StorageService.saveExpenseCategories(initialExpenseCategories);
  },

  // Customers
  getCustomers: (): Customer[] => {
    const raw = getItem<Customer[]>(STORAGE_KEYS.CUSTOMERS, []);
    return (Array.isArray(raw) ? raw : []).filter(c => c && !isMockCustomer(c));
  },
  saveCustomers: (customers: Customer[], triggerSync = true) => setItem(STORAGE_KEYS.CUSTOMERS, customers, triggerSync),
  saveCustomer: (customer: Customer, triggerSync = true) => {
    const customers = StorageService.getCustomers();
    const index = customers.findIndex(c => c.id === customer.id);
    if (index >= 0) {
      customers[index] = customer;
    } else {
      customers.unshift(customer);
    }
    StorageService.saveCustomers(customers, false);
    if (triggerSync && activeStorageSyncHandler?.onCustomerUpsert) {
      activeStorageSyncHandler.onCustomerUpsert(customer);
    }
  },
  deleteCustomer: (id: string, triggerSync = true): { success: boolean; error?: string } => {
    const sales = StorageService.getSales().filter(s => s.customerId === id && s.status !== 'voided');
    if (sales.length > 0) {
      return {
        success: false,
        error: `Cannot delete customer: ${sales.length} linked sale invoice(s) exist. Archive or preserve customer for financial audit history.`,
      };
    }
    const credits = StorageService.getCreditSales().filter(c => c.customerId === id && c.status !== 'cancelled');
    if (credits.length > 0) {
      return {
        success: false,
        error: `Cannot delete customer: ${credits.length} credit contract(s) are linked to this profile.`,
      };
    }
    const preOrders = StorageService.getPreOrders().filter(po => po.customerId === id && po.status !== 'Cancelled');
    if (preOrders.length > 0) {
      return {
        success: false,
        error: `Cannot delete customer: ${preOrders.length} active/completed pre-order(s) are linked to this profile.`,
      };
    }
    const remaining = StorageService.getCustomers().filter(c => c.id !== id);
    StorageService.saveCustomers(remaining, false);
    if (triggerSync && activeStorageSyncHandler?.onCustomerDelete) {
      activeStorageSyncHandler.onCustomerDelete(id);
    }
    return { success: true };
  },
  bulkSaveCustomers: (remoteCustomers: Customer[], triggerSync = false) => {
    if (!remoteCustomers || remoteCustomers.length === 0) return;
    const currentCustomers = StorageService.getCustomers();
    const map = new Map<string, Customer>();
    currentCustomers.forEach(c => map.set(c.id, c));
    remoteCustomers.forEach(c => map.set(c.id, c));
    const merged = Array.from(map.values()).sort((a, b) => {
      return (b.totalSpent || 0) - (a.totalSpent || 0);
    });
    setItem(STORAGE_KEYS.CUSTOMERS, merged, triggerSync);
  },

  // Suppliers
  getSuppliers: (): Supplier[] => {
    const raw = getItem<Supplier[]>(STORAGE_KEYS.SUPPLIERS, []);
    return (Array.isArray(raw) ? raw : []).filter(s => s && !isMockSupplier(s));
  },
  saveSuppliers: (suppliers: Supplier[], triggerSync = true) => setItem(STORAGE_KEYS.SUPPLIERS, suppliers, triggerSync),
  saveSupplier: (supplier: Supplier, triggerSync = true) => {
    const suppliers = StorageService.getSuppliers();
    const index = suppliers.findIndex(s => s.id === supplier.id);
    if (index >= 0) {
      suppliers[index] = supplier;
    } else {
      suppliers.unshift(supplier);
    }
    StorageService.saveSuppliers(suppliers, false);
    if (triggerSync && activeStorageSyncHandler?.onSupplierUpsert) {
      activeStorageSyncHandler.onSupplierUpsert(supplier);
    }
  },
  deleteSupplier: (id: string, triggerSync = true): { success: boolean; error?: string } => {
    const target = StorageService.getSuppliers().find(s => s.id === id);
    const purchases = StorageService.getPurchases().filter(
      p => (p.supplierId === id || (target && p.supplierName === target.name)) && p.status !== 'cancelled'
    );
    if (purchases.length > 0) {
      return {
        success: false,
        error: `Cannot delete supplier: ${purchases.length} linked purchase order(s) exist in history.`,
      };
    }
    const bal = Number(target?.balanceDue ?? target?.balancePayable ?? 0);
    if (bal > 0) {
      return {
        success: false,
        error: `Cannot delete supplier with outstanding payable balance (${bal.toLocaleString()} Ks). Settle balance first.`,
      };
    }
    const remaining = StorageService.getSuppliers().filter(s => s.id !== id);
    StorageService.saveSuppliers(remaining, false);
    if (triggerSync && activeStorageSyncHandler?.onSupplierDelete) {
      activeStorageSyncHandler.onSupplierDelete(id);
    }
    return { success: true };
  },
  bulkSaveSuppliers: (remoteSuppliers: Supplier[], triggerSync = false) => {
    if (!remoteSuppliers || remoteSuppliers.length === 0) return;
    const currentSuppliers = StorageService.getSuppliers();
    const map = new Map<string, Supplier>();
    currentSuppliers.forEach(s => map.set(s.id, s));
    remoteSuppliers.forEach(s => map.set(s.id, s));
    const merged = Array.from(map.values());
    setItem(STORAGE_KEYS.SUPPLIERS, merged);
  },

  // Cash Drawer
  getCashDrawer: (): CashDrawerRecord => {
    const raw = getItem<CashDrawerRecord>(STORAGE_KEYS.CASH_DRAWER, initialCashDrawer);
    if (isMockCashDrawer(raw)) {
      setItem(STORAGE_KEYS.CASH_DRAWER, initialCashDrawer, false);
      return initialCashDrawer;
    }
    return raw || initialCashDrawer;
  },
  saveCashDrawer: (drawer: CashDrawerRecord, triggerSync = true) => setItem(STORAGE_KEYS.CASH_DRAWER, drawer, triggerSync),
  getCashDrawerShifts: (): CashDrawerRecord[] => {
    const raw = getItem<CashDrawerRecord[]>(STORAGE_KEYS.CASH_DRAWER_SHIFTS, []);
    return (Array.isArray(raw) ? raw : []).filter(s => s && !isMockCashDrawer(s));
  },
  saveCashDrawerShifts: (shifts: CashDrawerRecord[], triggerSync = false) => {
    setItem(STORAGE_KEYS.CASH_DRAWER_SHIFTS, shifts, triggerSync);
  },
  recordCashTransaction: (
    type: string,
    amount: number,
    description: string,
    triggerSync = true,
    customTxId?: string,
    explicitEntryType?: 'manual' | 'sale' | 'expense' | 'refund' | 'credit_repayment'
  ) => {
    const drawer = StorageService.getCashDrawer();
    if (!drawer.transactions) drawer.transactions = [];
    if (customTxId && drawer.transactions.some(t => t.id === customTxId)) {
      return;
    }
    const roundedAmount = Math.round(Number(amount) || 0);
    if (roundedAmount <= 0) return;
    const now = new Date().toISOString();
    const isIn = type === 'in' || type === 'sale_cash' || type === 'credit_repayment';
    const settings = StorageService.getSettings();
    const cashierId = settings.currentStaffId || settings.currentStaffName || 'staff';
    const terminalId = StorageService.getTerminalId();
    const activeLocId = StorageService.getActiveLocationId();
    const activeLocName = StorageService.getLocations().find(l => l.id === activeLocId)?.name || 'Main Store';
    if (!drawer.locationId) drawer.locationId = activeLocId;
    if (!drawer.locationName) drawer.locationName = activeLocName;

    const inferredEntryType: 'manual' | 'sale' | 'expense' | 'refund' | 'credit_repayment' =
      explicitEntryType ||
      (type === 'sale_cash' || customTxId?.startsWith('tx-sale-')
        ? 'sale'
        : type === 'credit_repayment' || customTxId?.startsWith('tx-cr-')
        ? 'credit_repayment'
        : customTxId?.startsWith('tx-exp-') || customTxId?.startsWith('tx-po-') || description.startsWith('[Daily Sales Cash Deduction]')
        ? 'expense'
        : customTxId?.startsWith('tx-ref-') || description.startsWith('Refund Invoice #')
        ? 'refund'
        : 'manual');

    if (isIn) {
      if (type === 'sale_cash') {
        drawer.cashSales = Math.round((drawer.cashSales || 0) + roundedAmount);
      } else {
        drawer.cashInManual.push({ reason: description, amount: roundedAmount, time: now, entryType: inferredEntryType, cashierId, terminalId });
      }
      drawer.expectedInDrawer = Math.round((drawer.expectedInDrawer || 0) + roundedAmount);
      drawer.totalCashIn = Math.round((drawer.totalCashIn || 0) + roundedAmount);
    } else {
      drawer.cashOutManual.push({ reason: description, amount: roundedAmount, time: now, entryType: inferredEntryType, cashierId, terminalId });
      drawer.expectedInDrawer = Math.round((drawer.expectedInDrawer || 0) - roundedAmount);
      drawer.totalCashOut = Math.round((drawer.totalCashOut || 0) + roundedAmount);
    }

    const txEntry = {
      id: customTxId || `tx-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      timestamp: now,
      type: (isIn ? 'in' : 'out') as 'in' | 'out',
      entryType: inferredEntryType,
      description,
      amount: roundedAmount,
      cashierId,
      terminalId,
    };

    drawer.transactions.unshift(txEntry);

    // R9: Always save local copy with triggerSync=false so no terminal ever overwrites the shared cloud drawer document
    StorageService.saveCashDrawer(drawer, false);

    if (triggerSync && activeStorageSyncHandler?.onCashDrawerEntryAdded) {
      const shiftId = drawer.id || `shift-${drawer.date || now.slice(0, 10)}`;
      activeStorageSyncHandler.onCashDrawerEntryAdded({
        shiftId,
        entry: txEntry,
        isSaleCash: type === 'sale_cash',
      });
    }
  },
  closeCashDrawerShift: (actualCounted: number, notes: string): { success: boolean; error?: string; drawer?: CashDrawerRecord } => {
    const drawer = { ...StorageService.getCashDrawer() };
    if (drawer.status === 'closed') {
      return { success: false, error: 'This cash drawer shift is already closed. Open a new shift first.' };
    }
    const roundedCounted = Math.round(Number(actualCounted) || 0);
    const settings = StorageService.getSettings();
    const activeLocId = StorageService.getActiveLocationId();
    const activeLocName = StorageService.getLocations().find(l => l.id === activeLocId)?.name || 'Main Store';
    const shiftId = drawer.id || `shift-${drawer.date || toMmtDateString()}-${Date.now()}`;
    const closedShift: CashDrawerRecord = {
      ...drawer,
      id: shiftId,
      locationId: drawer.locationId || activeLocId,
      locationName: drawer.locationName || activeLocName,
      status: 'closed',
      closedAt: new Date().toISOString(),
      closedBy: settings.currentStaffName || settings.currentStaffId || drawer.openedBy || 'Manager',
      actualCounted: roundedCounted,
      variance: Math.round(roundedCounted - Math.round(drawer.expectedInDrawer || 0)),
      closingNotes: notes,
    };

    // R9: Save local copy with triggerSync=false and let onCashDrawerShiftClosed commit the closure atomically
    StorageService.saveCashDrawer(closedShift, false);
    const shifts = StorageService.getCashDrawerShifts().filter(s => s.id !== shiftId);
    StorageService.saveCashDrawerShifts([closedShift, ...shifts], false);

    if (activeStorageSyncHandler?.onCashDrawerShiftClosed) {
      activeStorageSyncHandler.onCashDrawerShiftClosed(closedShift);
    }
    return { success: true, drawer: closedShift };
  },
  openNewCashDrawerShift: (
    openingFloat: number,
    openedBy?: string
  ): { success: boolean; error?: string; drawer?: CashDrawerRecord } => {
    const current = StorageService.getCashDrawer();
    if (current.status !== 'closed') {
      return {
        success: false,
        error: 'Current shift is still open. Please reconcile and close the current shift before opening a new one.',
      };
    }
    const roundedFloat = Math.max(0, Math.round(Number(openingFloat) || 0));
    const settings = StorageService.getSettings();
    const activeLocId = StorageService.getActiveLocationId();
    const activeLocName = StorageService.getLocations().find(l => l.id === activeLocId)?.name || 'Main Store';
    const nowIso = new Date().toISOString();
    const newShift: CashDrawerRecord = {
      id: `shift-${Date.now()}`,
      date: nowIso.slice(0, 10),
      locationId: activeLocId,
      locationName: activeLocName,
      openedAt: nowIso,
      openedBy: openedBy || settings.currentStaffName || settings.currentStaffId || 'Cashier',
      status: 'open',
      openingFloat: roundedFloat,
      openingBalance: roundedFloat,
      cashSales: 0,
      cashInManual: [],
      cashOutManual: [],
      totalCashIn: 0,
      totalCashOut: 0,
      expectedInDrawer: roundedFloat,
      transactions: [],
    };

    StorageService.saveCashDrawer(newShift, false);
    const shifts = StorageService.getCashDrawerShifts().filter(s => s.id !== newShift.id);
    StorageService.saveCashDrawerShifts([newShift, ...shifts], false);

    if (activeStorageSyncHandler?.onCashDrawerShiftOpened) {
      activeStorageSyncHandler.onCashDrawerShiftOpened(newShift);
    }
    return { success: true, drawer: newShift };
  },

  // Monthly Capital Snapshots
  getMonthlyCapitalSnapshots: (): Record<string, MonthlyCapitalSnapshot> => 
    getItem<Record<string, MonthlyCapitalSnapshot>>(STORAGE_KEYS.MONTHLY_CAPITAL_SNAPSHOTS, {}),

  getMonthlyCapitalSnapshot: (monthYM: string): MonthlyCapitalSnapshot | null => {
    const snapshots = StorageService.getMonthlyCapitalSnapshots();
    return snapshots[monthYM] || null;
  },

  saveMonthlyCapitalSnapshots: (snapshots: Record<string, MonthlyCapitalSnapshot>, triggerSync = false) => {
    setItem(STORAGE_KEYS.MONTHLY_CAPITAL_SNAPSHOTS, snapshots, triggerSync);
  },

  saveMonthlyCapitalSnapshot: (snapshot: MonthlyCapitalSnapshot, triggerSync = true) => {
    const snapshots = StorageService.getMonthlyCapitalSnapshots();
    snapshots[snapshot.monthYM] = snapshot;
    setItem(STORAGE_KEYS.MONTHLY_CAPITAL_SNAPSHOTS, snapshots, triggerSync);
    if (triggerSync && activeStorageSyncHandler?.onMonthlyCapitalSnapshotUpsert) {
      activeStorageSyncHandler.onMonthlyCapitalSnapshotUpsert(snapshot);
    }
  },

  // Capital Cash Transfers (Physical Drawer <-> Digital Cash Pool)
  getCashTransfers: (): CapitalCashTransfer[] => 
    getItem<CapitalCashTransfer[]>(STORAGE_KEYS.CASH_TRANSFERS, []),

  saveCashTransfers: (transfers: CapitalCashTransfer[], triggerSync = true) => {
    setItem(STORAGE_KEYS.CASH_TRANSFERS, transfers, triggerSync);
    if (triggerSync && activeStorageSyncHandler?.onCashTransfersBatch) {
      activeStorageSyncHandler.onCashTransfersBatch(transfers);
    }
  },

  getHideFinancialDigits: (): boolean => 
    getItem<boolean>(STORAGE_KEYS.HIDE_FINANCIAL_DIGITS, false),

  setHideFinancialDigits: (hide: boolean) => {
    setItem(STORAGE_KEYS.HIDE_FINANCIAL_DIGITS, hide);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('pos_financial_privacy_change', { detail: { hide } }));
    }
  },

  recordCapitalCashTransfer: (params: {
    from: 'cash_drawer' | 'digital_cash_pool';
    to: 'cash_drawer' | 'digital_cash_pool';
    amount: number;
    digitalChannel?: string;
    reasonNotes?: string;
    performedBy: string;
  }): CapitalCashTransfer => {
    const transfers = StorageService.getCashTransfers();
    const now = new Date().toISOString();
    const newTransfer: CapitalCashTransfer = {
      id: `xfer-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      timestamp: now,
      from: params.from,
      to: params.to,
      amount: Math.max(0, params.amount),
      digitalChannel: params.digitalChannel || 'general',
      reasonNotes: params.reasonNotes,
      performedBy: params.performedBy || 'Owner/Staff',
    };

    transfers.unshift(newTransfer);
    StorageService.saveCashTransfers(transfers);

    const channelLabel = (params.digitalChannel || 'Digital Pool').toUpperCase();
    const noteText = params.reasonNotes ? ` (${params.reasonNotes})` : '';

    if (params.from === 'cash_drawer' && params.to === 'digital_cash_pool') {
      // Cash taken out of physical drawer and deposited into digital pool (bank/kpay)
      StorageService.recordCashTransaction(
        'out',
        params.amount,
        `Transferred to Digital Cash Pool [${channelLabel}]${noteText}`
      );
    } else if (params.from === 'digital_cash_pool' && params.to === 'cash_drawer') {
      // Digital funds withdrawn or moved into physical cash drawer
      StorageService.recordCashTransaction(
        'in',
        params.amount,
        `Transferred from Digital Cash Pool [${channelLabel}] to Drawer${noteText}`
      );
    }

    StorageService.addAuditLog({
      actionType: params.from === 'cash_drawer' ? 'CASH_DRAWER_OUT' : 'CASH_DRAWER_IN',
      category: 'cash_drawer',
      severity: 'info',
      summary: `Transferred ${params.amount.toLocaleString()} Ks from ${params.from === 'cash_drawer' ? 'Cash Drawer' : 'Digital Pool'} to ${params.to === 'cash_drawer' ? 'Cash Drawer' : 'Digital Pool'} [${channelLabel}]`,
      details: {
        amount: params.amount,
        targetType: 'cash_transfer',
        notes: params.reasonNotes,
        metadata: {
          from: params.from,
          to: params.to,
          digitalChannel: params.digitalChannel
        }
      },
      staffId: params.performedBy || 'admin'
    });

    return newTransfer;
  },

  // Pre-Orders & Booking
  getPreOrders: (): PreOrder[] => getItem<PreOrder[]>(STORAGE_KEYS.PRE_ORDERS, initialPreOrders),
  getPendingPreOrders: (): PreOrder[] => {
    const orders = StorageService.getPreOrders();
    return orders.filter(o => o.status === 'Pending');
  },
  savePreOrders: (orders: PreOrder[], triggerSync = true) => setItem(STORAGE_KEYS.PRE_ORDERS, orders, triggerSync),
  savePreOrder: (order: PreOrder) => {
    const orders = StorageService.getPreOrders();
    const index = orders.findIndex(o => o.id === order.id);
    
    // Auto-sync customer to Customers & Suppliers database session
    if (order.customerName && order.customerPhone) {
      const customers = StorageService.getCustomers();
      const cleanPhone = order.customerPhone.replace(/\D/g, '');
      const trimmedName = order.customerName.trim().toLowerCase();
      
      const existingIdx = customers.findIndex(c => 
        (order.customerId && c.id === order.customerId) ||
        (cleanPhone && c.phone.replace(/\D/g, '') === cleanPhone) ||
        c.name.trim().toLowerCase() === trimmedName
      );

      if (existingIdx >= 0) {
        // Update existing customer record if missing address or to link pre-order
        const existing = customers[existingIdx];
        order.customerId = existing.id;
        
        let shouldUpdateCustomer = false;
        if (!existing.address && order.customerAddress) {
          existing.address = order.customerAddress.trim();
          shouldUpdateCustomer = true;
        }
        
        // Add note reference if not already present
        const noteTag = `Pre-Order #${order.preOrderNumber}`;
        if (!existing.notes || !existing.notes.includes(noteTag)) {
          existing.notes = existing.notes 
            ? `${existing.notes} | ${noteTag} (${order.phoneModel})`
            : `${noteTag} (${order.phoneModel})`;
          shouldUpdateCustomer = true;
        }

        if (shouldUpdateCustomer) {
          customers[existingIdx] = existing;
          StorageService.saveCustomers(customers);
        }
      } else {
        // Create new customer record in Customers & Suppliers directory
        const newCustomerId = order.customerId || `cust-${Date.now()}`;
        order.customerId = newCustomerId;

        const newCustomer: Customer = {
          id: newCustomerId,
          name: order.customerName.trim(),
          phone: order.customerPhone.trim(),
          address: order.customerAddress?.trim() || undefined,
          loyaltyPoints: 10, // Initial welcome bonus
          totalSpent: 0,
          totalVisits: 1,
          createdAt: toMmtDateString(),
          notes: `Registered via Pre-Order #${order.preOrderNumber} (${order.phoneModel})`,
        };

        customers.unshift(newCustomer);
        StorageService.saveCustomers(customers);
      }
    }

    if (index >= 0) {
      orders[index] = order;
    } else {
      orders.unshift(order);
    }
    StorageService.savePreOrders(orders);

    // If deposit was paid in Cash, log cash deposit into Cash Drawer if shift is open
    if (order.depositPaymentMethod === 'cash' && order.depositAmount > 0 && index === -1) {
      const currentDrawer = StorageService.getCashDrawer();
      if (currentDrawer.status !== 'closed') {
        StorageService.recordCashTransaction(
          'in', 
          order.depositAmount, 
          `Pre-Order Deposit #${order.preOrderNumber} - ${order.customerName} (${order.phoneModel})`
        );
      }
    }
  },
  updatePreOrderStatus: (
    id: string, 
    status: PreOrderStatus, 
    fulfillmentData?: { 
      fulfilledSaleId?: string; 
      fulfilledInvoiceNumber?: string; 
      fulfilledBy?: string;
      notes?: string;
      depositRefunded?: boolean;
      depositRefundAmount?: number;
      depositRefundedAt?: string;
      depositRefundMethod?: PaymentMethod;
      cancellationReason?: string;
      cancelledAt?: string;
      depositAmount?: number;
      remainingBalance?: number;
    },
    triggerSync = true
  ) => {
    const orders = StorageService.getPreOrders();
    const index = orders.findIndex(o => o.id === id);
    if (index >= 0) {
      orders[index] = {
        ...orders[index],
        status,
        ...(status === 'Completed' ? {
          fulfilledDate: new Date().toISOString(),
          fulfilledSaleId: fulfillmentData?.fulfilledSaleId,
          fulfilledInvoiceNumber: fulfillmentData?.fulfilledInvoiceNumber,
          fulfilledBy: fulfillmentData?.fulfilledBy || 'Cashier',
        } : {}),
        ...(fulfillmentData?.notes !== undefined ? { notes: fulfillmentData.notes } : {}),
        ...(fulfillmentData?.depositRefunded !== undefined ? { depositRefunded: fulfillmentData.depositRefunded } : {}),
        ...(fulfillmentData?.depositRefundAmount !== undefined ? { depositRefundAmount: fulfillmentData.depositRefundAmount } : {}),
        ...(fulfillmentData?.depositRefundedAt !== undefined ? { depositRefundedAt: fulfillmentData.depositRefundedAt } : {}),
        ...(fulfillmentData?.depositRefundMethod !== undefined ? { depositRefundMethod: fulfillmentData.depositRefundMethod } : {}),
        ...(fulfillmentData?.cancellationReason !== undefined ? { cancellationReason: fulfillmentData.cancellationReason } : {}),
        ...(fulfillmentData?.cancelledAt !== undefined ? { cancelledAt: fulfillmentData.cancelledAt } : {}),
        ...(fulfillmentData?.depositAmount !== undefined ? { depositAmount: fulfillmentData.depositAmount } : {}),
        ...(fulfillmentData?.remainingBalance !== undefined ? { remainingBalance: fulfillmentData.remainingBalance } : {}),
      };
      StorageService.savePreOrders(orders, triggerSync);
    }
  },
  allocatePreOrderToInventoryItem: (
    preOrderId: string,
    allocationData: {
      productId?: string;
      productName?: string;
      allocatedImei?: string;
      allocatedImei2?: string;
      allocatedBarcode?: string;
      allocatedSku?: string;
      allocatedCostPrice?: number;
      allocatedPurchaseOrderId?: string;
      allocatedPurchaseOrderNumber?: string;
      allocatedBy?: string;
    }
  ) => {
    const orders = StorageService.getPreOrders();
    const index = orders.findIndex(o => o.id === preOrderId);
    if (index >= 0) {
      orders[index] = {
        ...orders[index],
        status: 'Stock Arrived',
        productId: allocationData.productId,
        productName: allocationData.productName,
        allocatedImei: allocationData.allocatedImei,
        allocatedImei2: allocationData.allocatedImei2,
        allocatedBarcode: allocationData.allocatedBarcode,
        allocatedSku: allocationData.allocatedSku,
        allocatedCostPrice: allocationData.allocatedCostPrice,
        allocatedPurchaseOrderId: allocationData.allocatedPurchaseOrderId,
        allocatedPurchaseOrderNumber: allocationData.allocatedPurchaseOrderNumber,
        allocatedAt: new Date().toISOString(),
        allocatedBy: allocationData.allocatedBy || 'Inventory Staff',
      };
      StorageService.savePreOrders(orders);
    }
  },
  unallocatePreOrder: (preOrderId: string) => {
    const orders = StorageService.getPreOrders();
    const index = orders.findIndex(o => o.id === preOrderId);
    if (index >= 0) {
      orders[index] = {
        ...orders[index],
        status: 'Pending',
        productId: undefined,
        productName: undefined,
        allocatedImei: undefined,
        allocatedImei2: undefined,
        allocatedImeis: undefined,
        allocatedImeiPairs: undefined,
        allocatedBarcode: undefined,
        allocatedSku: undefined,
        allocatedCostPrice: undefined,
        allocatedPurchaseOrderId: undefined,
        allocatedPurchaseOrderNumber: undefined,
        allocatedAt: undefined,
        allocatedBy: undefined,
      };
      StorageService.savePreOrders(orders);
    }
  },
  canDeletePreOrder: (order: PreOrder): { allowed: boolean; reason?: string } => {
    if (order.status === 'Completed' || order.fulfilledSaleId || order.fulfilledInvoiceNumber) {
      return {
        allowed: false,
        reason: `Pre-Order #${order.preOrderNumber} is already Completed${order.fulfilledInvoiceNumber ? ` (linked to Invoice #${order.fulfilledInvoiceNumber})` : ''} and must remain in the audit trail.`,
      };
    }
    if (order.status === 'Stock Arrived' || order.allocatedImei || (order.allocatedImeis && order.allocatedImeis.length > 0)) {
      return {
        allowed: false,
        reason: `Pre-Order #${order.preOrderNumber} has allocated physical inventory (${order.allocatedImei || 'linked stock'}). Cancel the pre-order first to release the reserved IMEI.`,
      };
    }
    if (order.status === 'Pending' && (order.depositAmount || 0) > 0 && !order.depositRefunded) {
      return {
        allowed: false,
        reason: `Pre-Order #${order.preOrderNumber} holds an active customer deposit of ${(order.depositAmount || 0).toLocaleString()} Ks. Cancel the pre-order and handle the deposit refund/forfeiture first.`,
      };
    }
    return { allowed: true };
  },
  deletePreOrder: (id: string): { deleted: boolean; reason?: string } => {
    const existingOrders = StorageService.getPreOrders();
    const target = existingOrders.find(o => o.id === id);
    if (target) {
      const check = StorageService.canDeletePreOrder(target);
      if (!check.allowed) {
        return { deleted: false, reason: check.reason };
      }
    }
    const orders = existingOrders.filter(o => o.id !== id);
    StorageService.savePreOrders(orders);
    return { deleted: true };
  },

  // ==========================================
  // Notice Board Announcements
  // ==========================================
  getAnnouncements: (): Announcement[] => {
    const raw = getItem<Announcement[]>(STORAGE_KEYS.ANNOUNCEMENTS, []);
    return (Array.isArray(raw) ? raw : []).filter(a => a && !isMockAnnouncement(a));
  },
  saveAnnouncements: (announcements: Announcement[], triggerSync = true) => {
    setItem(STORAGE_KEYS.ANNOUNCEMENTS, announcements, triggerSync);
  },
  addAnnouncement: (announcement: Announcement) => {
    const list = StorageService.getAnnouncements();
    const updated = [announcement, ...list];
    StorageService.saveAnnouncements(updated);
  },
  updateAnnouncement: (announcement: Announcement) => {
    const list = StorageService.getAnnouncements();
    const updated = list.map(a => a.id === announcement.id ? announcement : a);
    StorageService.saveAnnouncements(updated);
  },
  deleteAnnouncement: (id: string) => {
    const list = StorageService.getAnnouncements().filter(a => a.id !== id);
    StorageService.saveAnnouncements(list);
  },
  togglePinAnnouncement: (id: string, staffName: string) => {
    const list = StorageService.getAnnouncements();
    const updated = list.map(a => {
      if (a.id === id) {
        const nextPin = !a.isPinned;
        return {
          ...a,
          isPinned: nextPin,
          pinnedAt: nextPin ? new Date().toISOString() : undefined,
          pinnedBy: nextPin ? staffName : undefined,
          updatedAt: new Date().toISOString()
        };
      }
      return a;
    });
    StorageService.saveAnnouncements(updated);
  },
  acknowledgeAnnouncement: (id: string, staff: { id: string; name: string; role: StaffRole }) => {
    const list = StorageService.getAnnouncements();
    const updated = list.map(a => {
      if (a.id === id) {
        const acks = a.acknowledgedBy || [];
        const alreadyAcked = acks.some(ack => ack.staffId === staff.id);
        if (alreadyAcked) return a;
        return {
          ...a,
          acknowledgedBy: [
            ...acks,
            {
              staffId: staff.id,
              staffName: staff.name,
              staffRole: staff.role,
              acknowledgedAt: new Date().toISOString()
            }
          ]
        };
      }
      return a;
    });
    StorageService.saveAnnouncements(updated);
  },
  reactToAnnouncement: (id: string, emoji: string, staffId: string) => {
    const list = StorageService.getAnnouncements();
    const updated = list.map(a => {
      if (a.id === id) {
        const reactions = a.reactions ? [...a.reactions] : [];
        const existingIdx = reactions.findIndex(r => r.emoji === emoji);
        if (existingIdx >= 0) {
          const current = reactions[existingIdx];
          const hasReacted = current.staffIds.includes(staffId);
          if (hasReacted) {
            current.staffIds = current.staffIds.filter(s => s !== staffId);
          } else {
            current.staffIds.push(staffId);
          }
          if (current.staffIds.length === 0) {
            reactions.splice(existingIdx, 1);
          }
        } else {
          reactions.push({ emoji, staffIds: [staffId] });
        }
        return { ...a, reactions };
      }
      return a;
    });
    StorageService.saveAnnouncements(updated);
  },

  // ==========================================
  // Team Chat Channels & Messages
  // ==========================================
  getChatChannels: (): ChatChannel[] => {
    return getItem(STORAGE_KEYS.CHAT_CHANNELS, initialChatChannels);
  },
  saveChatChannels: (channels: ChatChannel[], triggerSync = true) => {
    setItem(STORAGE_KEYS.CHAT_CHANNELS, channels, triggerSync);
  },
  addChatChannel: (channel: ChatChannel) => {
    const list = StorageService.getChatChannels();
    if (!list.some(c => c.id === channel.id)) {
      const updated = [...list, channel];
      StorageService.saveChatChannels(updated);
    }
  },
  getChatMessages: (channelId?: string): ChatMessage[] => {
    const all = getItem<ChatMessage[]>(STORAGE_KEYS.CHAT_MESSAGES, initialChatMessages);
    if (!channelId) return all;
    return all.filter(m => m.channelId === channelId);
  },
  saveChatMessages: (messages: ChatMessage[], triggerSync = true) => {
    setItem(STORAGE_KEYS.CHAT_MESSAGES, messages, triggerSync);
  },
  addChatMessage: (msg: ChatMessage) => {
    const all = getItem<ChatMessage[]>(STORAGE_KEYS.CHAT_MESSAGES, initialChatMessages);
    const updated = [...all, msg];
    // Keep max 1500 messages to prevent unbounded localStorage growth
    if (updated.length > 1500) {
      updated.splice(0, updated.length - 1500);
    }
    StorageService.saveChatMessages(updated);

    // Update channel lastMessage preview
    const channels = StorageService.getChatChannels();
    const updatedChannels = channels.map(c => {
      if (c.id === msg.channelId) {
        return {
          ...c,
          lastMessage: {
            content: msg.content,
            senderName: msg.senderName,
            timestamp: msg.timestamp
          }
        };
      }
      return c;
    });
    StorageService.saveChatChannels(updatedChannels);
  },
  deleteChatMessage: (id: string) => {
    const all = getItem<ChatMessage[]>(STORAGE_KEYS.CHAT_MESSAGES, initialChatMessages);
    const updated = all.filter(m => m.id !== id);
    StorageService.saveChatMessages(updated);
  },
  reactToChatMessage: (id: string, emoji: string, staffId: string) => {
    const all = getItem<ChatMessage[]>(STORAGE_KEYS.CHAT_MESSAGES, initialChatMessages);
    const updated = all.map(m => {
      if (m.id === id) {
        const reactions = { ...(m.reactions || {}) };
        const staffList = reactions[emoji] ? [...reactions[emoji]] : [];
        if (staffList.includes(staffId)) {
          reactions[emoji] = staffList.filter(s => s !== staffId);
          if (reactions[emoji].length === 0) {
            delete reactions[emoji];
          }
        } else {
          reactions[emoji] = [...staffList, staffId];
        }
        return { ...m, reactions };
      }
      return m;
    });
    StorageService.saveChatMessages(updated);
  },

  // ==========================================
  // Credit Sales & Accounts Receivable
  // ==========================================
  getCreditSales: (): CreditSaleRecord[] => getItem<CreditSaleRecord[]>(STORAGE_KEYS.CREDIT_SALES, initialCreditSales),
  saveCreditSales: (creditSales: CreditSaleRecord[], triggerSync = true) => setItem(STORAGE_KEYS.CREDIT_SALES, creditSales, triggerSync),
  saveCreditSale: (creditSale: CreditSaleRecord, triggerSync = true) => {
    const list = StorageService.getCreditSales();
    const index = list.findIndex(c => c.id === creditSale.id);
    if (index >= 0) {
      list[index] = creditSale;
    } else {
      list.unshift(creditSale);
    }
    StorageService.saveCreditSales(list, triggerSync);

    // If downpayment was paid in cash, record in cash drawer
    if (creditSale.downPayment && creditSale.downPayment > 0 && creditSale.downPaymentMethod === 'cash') {
      StorageService.recordCashTransaction(
        'sale_cash',
        creditSale.downPayment,
        `Credit Down Payment #${creditSale.creditNumber} (${creditSale.customerName})`,
        triggerSync,
        `tx-sale-${creditSale.saleId || creditSale.id}`
      );
    }

    // Auto-update customer outstanding balance & profile
    if (creditSale.customerId) {
      StorageService.recalculateCustomerCreditBalance(creditSale.customerId, triggerSync);
    }

    if (triggerSync) {
      // Record audit log
      StorageService.addAuditLog({
        actionType: index >= 0 ? 'CREDIT_SALE_UPDATED' : 'CREDIT_SALE_CREATED',
        category: 'sales',
        severity: 'info',
        summary: `${index >= 0 ? 'Updated' : 'Approved new'} credit installment plan #${creditSale.creditNumber} for ${creditSale.customerName} (${(creditSale.totalSaleAmount || creditSale.totalPayable || 0).toLocaleString()} Ks)`,
        details: {
          targetId: creditSale.id,
          invoiceNumber: creditSale.invoiceNumber,
          customerName: creditSale.customerName,
          amount: creditSale.totalSaleAmount || creditSale.totalPayable,
          notes: `Down payment: ${creditSale.downPayment || 0} Ks | Term: ${creditSale.installmentCount || 1} installments`
        },
        staffId: creditSale.createdById || 'staff-admin',
        staffName: creditSale.approvedBy || creditSale.createdBy || 'Store Manager',
        staffRole: 'Manager'
      });
    }
  },
  recordCreditRepayment: (
    repayment: CreditRepaymentRecord,
    triggerSync = true
  ): { success: boolean; error?: string; creditSale?: CreditSaleRecord; customer?: Customer } => {
    const list = StorageService.getCreditSales();
    const index = list.findIndex(c => c.id === repayment.creditSaleId);
    if (index === -1) {
      return { success: false, error: 'Credit contract record not found.' };
    }

    const creditSale = { ...list[index] };
    if (creditSale.status === 'cancelled' || creditSale.status === 'bad_debt') {
      return {
        success: false,
        error: `Cannot collect repayment while contract status is "${creditSale.status.replace(/_/g, ' ')}". Reactivate the contract first.`,
      };
    }

    if (
      (creditSale.repayments || []).some(
        r => r.id === repayment.id || (repayment.receiptVoucherNumber && r.receiptVoucherNumber === repayment.receiptVoucherNumber)
      )
    ) {
      return { success: false, error: 'Duplicate repayment receipt detected.' };
    }

    const prevBalance = Math.round(Number(creditSale.remainingBalance) || 0);
    if (prevBalance <= 0 || creditSale.status === 'paid') {
      return { success: false, error: 'This credit contract is already fully settled.' };
    }

    const repayAmt = Math.round(Number(repayment.amount) || 0);
    if (repayAmt <= 0) {
      return { success: false, error: 'Repayment amount must be greater than 0 Ks.' };
    }
    if (repayAmt > prevBalance) {
      return {
        success: false,
        error: `Repayment amount (${repayAmt.toLocaleString()} Ks) exceeds remaining balance (${prevBalance.toLocaleString()} Ks).`,
      };
    }

    // Validate open Cash Drawer shift BEFORE mutating credit contract when collecting physical cash
    if (repayment.paymentMethod === 'cash') {
      const activeDrawer = StorageService.getCashDrawer();
      if (activeDrawer.status === 'closed') {
        return {
          success: false,
          error: 'Cash drawer shift is closed. Please open a new shift in Cash Drawer Manager or select a digital payment channel (KPay / WavePay / Bank).',
        };
      }
    }

    const sanitizedRepayment: CreditRepaymentRecord = {
      ...repayment,
      amount: repayAmt,
      previousBalance: prevBalance,
      newBalance: prevBalance - repayAmt,
      recordedInCashDrawer: repayment.paymentMethod === 'cash',
    };

    const newRemaining = prevBalance - repayAmt;
    const newTotalPaid = Math.round((creditSale.totalPaid || 0) + repayAmt);

    creditSale.repayments = [sanitizedRepayment, ...(creditSale.repayments || [])];
    creditSale.remainingBalance = newRemaining;
    creditSale.totalPaid = newTotalPaid;

    // Update installments if applicable
    if (creditSale.installments && creditSale.installments.length > 0) {
      let remainingPaymentToAllocate = repayAmt;
      creditSale.installments = creditSale.installments.map(inst => {
        if (remainingPaymentToAllocate <= 0) return inst;
        const unpaidOnInst = Math.max(0, inst.amountDue - (inst.amountPaid || 0));
        if (unpaidOnInst <= 0) return inst;

        const payForThis = Math.min(unpaidOnInst, remainingPaymentToAllocate);
        remainingPaymentToAllocate -= payForThis;
        const updatedPaid = (inst.amountPaid || 0) + payForThis;
        const isSettled = updatedPaid >= inst.amountDue;

        return {
          ...inst,
          amountPaid: updatedPaid,
          status: isSettled ? 'paid' : (inst.status === 'overdue' ? 'overdue' : 'partially_paid'),
          paidDate: isSettled ? new Date().toISOString() : inst.paidDate,
          paidAmount: updatedPaid,
        };
      });
    }

    if (newRemaining <= 0) {
      creditSale.status = 'paid';
      creditSale.settledAt = new Date().toISOString();
    } else {
      creditSale.status = 'partially_paid';
    }

    list[index] = creditSale;
    StorageService.saveCreditSales(list, false);

    let cashTxEntry:
      | {
          id: string;
          timestamp: string;
          type: 'in';
          entryType: 'credit_repayment';
          description: string;
          amount: number;
          cashierId: string;
          terminalId: string;
        }
      | undefined;
    let cashDrawerShiftId: string | undefined;

    // If collected in cash, record locally in cash drawer with deterministic ID & triggerSync=false (atomic cloud sync handles drawer write)
    if (sanitizedRepayment.paymentMethod === 'cash') {
      const txId = `tx-cr-${sanitizedRepayment.id}`;
      const drawerBefore = StorageService.getCashDrawer();
      cashDrawerShiftId = drawerBefore.id || `shift-${drawerBefore.date || toMmtDateString()}`;
      StorageService.recordCashTransaction(
        'in',
        sanitizedRepayment.amount,
        `Credit Debt Collection #${sanitizedRepayment.receiptVoucherNumber} (${creditSale.customerName})`,
        false,
        txId,
        'credit_repayment'
      );
      const drawerAfter = StorageService.getCashDrawer();
      const createdTx = (drawerAfter.transactions || []).find(t => t.id === txId);
      if (createdTx) {
        cashTxEntry = {
          id: createdTx.id,
          timestamp: createdTx.timestamp,
          type: 'in',
          entryType: 'credit_repayment',
          description: createdTx.description,
          amount: createdTx.amount,
          cashierId: createdTx.cashierId || sanitizedRepayment.collectedById || sanitizedRepayment.collectedBy || 'Cashier',
          terminalId: createdTx.terminalId || StorageService.getTerminalId(),
        };
      }
    }

    // Update customer outstanding balance locally (cloud transaction updates customer atomically)
    let updatedCustomer: Customer | undefined;
    if (creditSale.customerId) {
      updatedCustomer = StorageService.recalculateCustomerCreditBalance(creditSale.customerId, false);
    }

    // Record audit log
    StorageService.addAuditLog({
      actionType: 'CREDIT_REPAYMENT_COLLECTED',
      category: 'sales',
      severity: 'success',
      summary: `Collected credit installment repayment ${sanitizedRepayment.receiptVoucherNumber}: ${sanitizedRepayment.amount.toLocaleString()} Ks from ${sanitizedRepayment.customerName}`,
      details: {
        targetId: sanitizedRepayment.creditSaleId,
        invoiceNumber: sanitizedRepayment.invoiceNumber,
        customerName: sanitizedRepayment.customerName,
        amount: sanitizedRepayment.amount,
        paymentMethod: sanitizedRepayment.paymentMethod,
        previousValue: prevBalance,
        newValue: newRemaining,
        notes: sanitizedRepayment.notes,
      },
      staffId: sanitizedRepayment.collectedById || 'staff-cashier',
      staffName: sanitizedRepayment.collectedBy || 'Cashier Staff',
      staffRole: 'Cashier',
    });

    if (triggerSync && activeStorageSyncHandler?.onCreditRepaymentRecorded) {
      activeStorageSyncHandler.onCreditRepaymentRecorded({
        repayment: sanitizedRepayment,
        creditSale,
        customer: updatedCustomer,
        cashDrawerShiftId,
        cashTxEntry,
      });
    }

    return { success: true, creditSale, customer: updatedCustomer };
  },
  updateCreditSaleStatus: (
    id: string,
    status: CreditSaleStatus,
    notes?: string,
    staffUser?: StaffUser | null,
    triggerSync = true
  ): { success: boolean; error?: string; creditSale?: CreditSaleRecord } => {
    const list = StorageService.getCreditSales();
    const index = list.findIndex(c => c.id === id);
    if (index < 0) {
      return { success: false, error: 'Credit record not found.' };
    }
    const existing = list[index];
    if (existing.status === 'paid' && status !== 'paid') {
      return { success: false, error: 'Fully paid credit contract cannot be changed.' };
    }

    const resolvedStatus: CreditSaleStatus =
      status === 'active' && (existing.totalPaid || 0) > (existing.downPayment || 0) && existing.remainingBalance > 0
        ? 'partially_paid'
        : status;

    const updatedCredit: CreditSaleRecord = {
      ...existing,
      status: resolvedStatus,
      ...(notes ? { notes: `${existing.notes ? existing.notes + ' | ' : ''}${notes}` } : {}),
    };
    list[index] = updatedCredit;
    StorageService.saveCreditSales(list, false);

    let updatedCustomer: Customer | undefined;
    if (updatedCredit.customerId) {
      updatedCustomer = StorageService.recalculateCustomerCreditBalance(updatedCredit.customerId, false);
    }

    const activeSettings = StorageService.getSettings();
    const staffName = staffUser?.name || activeSettings.currentStaffName || 'Store Manager';
    const staffId = staffUser?.id || activeSettings.currentStaffId || 'staff-admin';
    const staffRole = staffUser?.role || activeSettings.currentStaffRole || 'Manager';

    StorageService.addAuditLog({
      actionType: 'CREDIT_STATUS_CHANGED',
      category: 'sales',
      severity: resolvedStatus === 'bad_debt' || resolvedStatus === 'cancelled' ? 'danger' : 'warning',
      summary: `Credit sale #${updatedCredit.creditNumber} status updated to ${resolvedStatus.toUpperCase()}`,
      details: {
        targetId: id,
        invoiceNumber: updatedCredit.invoiceNumber,
        customerName: updatedCredit.customerName,
        previousValue: existing.status,
        newValue: resolvedStatus,
        notes,
      },
      staffId,
      staffName,
      staffRole,
    });

    if (triggerSync && activeStorageSyncHandler?.onCreditSaleStatusUpdated) {
      activeStorageSyncHandler.onCreditSaleStatusUpdated({
        creditSale: updatedCredit,
        customer: updatedCustomer,
      });
    }
    return { success: true, creditSale: updatedCredit };
  },
  recalculateCustomerCreditBalance: (customerId: string, triggerSync = true): Customer | undefined => {
    const customers = StorageService.getCustomers();
    const custIdx = customers.findIndex(c => c.id === customerId);
    if (custIdx === -1) return undefined;

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const creditSales = StorageService.getCreditSales();
    const customerCredits = creditSales.filter(
      c => c.customerId === customerId && c.status !== 'cancelled' && c.status !== 'bad_debt'
    );
    const totalOutstanding = customerCredits.reduce((sum, c) => sum + (c.remainingBalance || 0), 0);
    const hasOverdue = customerCredits.some(c => {
      if (c.status === 'overdue') return true;
      if ((c.remainingBalance || 0) <= 0 || !c.dueDate) return false;
      const due = new Date(c.dueDate);
      return due < startOfToday;
    });

    const customer = { ...customers[custIdx] };
    customer.outstandingCreditBalance = totalOutstanding;
    if (customer.creditStatus !== 'blocked') {
      if (hasOverdue) {
        customer.creditStatus = 'warning';
      } else if (customer.creditLimit && totalOutstanding >= customer.creditLimit) {
        customer.creditStatus = 'warning';
      } else {
        customer.creditStatus = 'allowed';
      }
    }

    customers[custIdx] = customer;
    StorageService.saveCustomers(customers, triggerSync);
    return customer;
  },

  // ==========================================
  // Firebase Sync Configuration
  // ==========================================
  getFirebaseSyncConfig: (): FirebaseSyncConfig => {
    return getItem(STORAGE_KEYS.FIREBASE_SYNC_CONFIG, {
      isEnabled: true,
      autoSyncIntervalSeconds: 3,
      projectId: 'mobileshop-pos-live',
      firestoreDatabaseId: '(default)',
      lastSyncedAt: new Date().toISOString()
    });
  },
  saveFirebaseSyncConfig: (config: FirebaseSyncConfig) => {
    setItem(STORAGE_KEYS.FIREBASE_SYNC_CONFIG, config);
  },

  // Reset & Backup
  isFreshDatabase: (): boolean => isFreshDatabase(),

  clearAllTestData: (): void => {
    if (typeof localStorage === 'undefined') return;

    localStorage.setItem(STORAGE_KEYS.IS_FRESH_DATABASE, 'true');
    localStorage.setItem('mobileshop_cookware_migrated_v1', 'true');
    localStorage.setItem('mobileshop_cookware_sample_seeding_done', 'true');

    // Wipe transactional & inventory demo data
    localStorage.setItem(STORAGE_KEYS.PRODUCTS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.SALES, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.CREDIT_SALES, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.PURCHASES, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.CUSTOMERS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.SUPPLIERS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.EXPENSES, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.STOCK_ADJUSTMENTS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.PRICE_CHANGES, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.STOCK_AUDITS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.DAMAGE_LOGS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.PRE_ORDERS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.ANNOUNCEMENTS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.CHAT_MESSAGES, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.PERSONAL_WALLETS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.PERSONAL_TRANSACTIONS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.PERSONAL_BUDGETS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.PERSONAL_GOALS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.PERSONAL_DEBTS, JSON.stringify([]));
    localStorage.setItem(STORAGE_KEYS.FACEBOOK_POSTS, JSON.stringify([]));
    localStorage.setItem('staff_payroll_records', JSON.stringify([]));
    localStorage.setItem('staff_monthly_kpi_settings', JSON.stringify({}));

    // Reset cash drawer to clean closed state
    const cleanDrawer: CashDrawerRecord = {
      id: `shift_${Date.now()}`,
      date: toMmtDateString(),
      openedAt: new Date().toISOString(),
      closedAt: new Date().toISOString(),
      openedBy: 'Administrator',
      closedBy: 'Administrator',
      status: 'closed',
      openingFloat: 0,
      openingBalance: 0,
      cashSales: 0,
      cashInManual: [],
      cashOutManual: [],
      expectedInDrawer: 0,
      actualCounted: 0,
      variance: 0,
      closingNotes: 'Fresh database initialized with zero balance.',
    };
    localStorage.setItem(STORAGE_KEYS.CASH_DRAWER, JSON.stringify(cleanDrawer));

    // Persist isFreshDatabase: true directly into the settings document as well
    const currentSettings = StorageService.getSettings();
    const freshSettings: ShopSettings = {
      ...currentSettings,
      isFreshDatabase: true,
    };
    StorageService.saveSettings(freshSettings, true);

    // Log initialization event in clean audit log
    const currentStaffId = freshSettings.currentStaffId || 'user-1';
    const staffUser = StorageService.getStaffUsers().find(s => s.id === currentStaffId);
    const auditEntry: AuditLogEntry = {
      id: `audit_fresh_${Date.now()}`,
      timestamp: new Date().toISOString(),
      staffId: currentStaffId,
      staffName: staffUser?.name || 'Administrator',
      staffRole: (staffUser?.role as StaffRole) || 'Owner',
      actionType: 'DATA_RESET',
      category: 'settings',
      severity: 'info',
      summary: 'Store database initialized with fresh clean state. All initial test data was removed.',
      details: {
        notes: 'Store test data wiped and fresh database initialized.',
      },
    };
    localStorage.setItem(STORAGE_KEYS.AUDIT_LOGS, JSON.stringify([auditEntry]));

    const now = Date.now();
    localStorage.setItem(STORAGE_KEYS.LAST_UPDATED, String(now));

    // Broadcast across windows/tabs
    window.dispatchEvent(new CustomEvent('mobileshop_data_updated', { detail: { key: 'ALL_RESET', timestamp: now } }));
    if (tabBroadcastChannel) {
      tabBroadcastChannel.postMessage({ type: 'DATA_UPDATED', key: 'ALL_RESET', timestamp: now });
    }
  },

  resetToInitialData: () => {
    StorageService.resetAllToDemoData();
  },
  resetAllToDemoData: () => {
    localStorage.removeItem(STORAGE_KEYS.IS_FRESH_DATABASE);
    const cleanInitialSettings = { ...initialSettings, isFreshDatabase: false };
    localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(cleanInitialSettings));
    localStorage.setItem(STORAGE_KEYS.STAFF_USERS, JSON.stringify(initialStaffUsers));
    localStorage.setItem(STORAGE_KEYS.PRODUCTS, JSON.stringify(initialProducts));
    localStorage.setItem(STORAGE_KEYS.SALES, JSON.stringify(initialSales));
    localStorage.setItem(STORAGE_KEYS.CREDIT_SALES, JSON.stringify(initialCreditSales));
    localStorage.setItem(STORAGE_KEYS.PURCHASES, JSON.stringify(initialPurchases));
    localStorage.setItem(STORAGE_KEYS.EXPENSES, JSON.stringify(initialExpenses));
    localStorage.setItem(STORAGE_KEYS.EXPENSE_CATEGORIES, JSON.stringify(initialExpenseCategories));
    localStorage.setItem(STORAGE_KEYS.STOCK_ADJUSTMENTS, JSON.stringify(initialStockAdjustments));
    localStorage.setItem(STORAGE_KEYS.PRICE_CHANGES, JSON.stringify(initialPriceChanges));
    localStorage.setItem(STORAGE_KEYS.STOCK_AUDITS, JSON.stringify(initialStockAudits));
    localStorage.setItem(STORAGE_KEYS.CUSTOMERS, JSON.stringify(initialCustomers));
    localStorage.setItem(STORAGE_KEYS.SUPPLIERS, JSON.stringify(initialSuppliers));
    localStorage.setItem(STORAGE_KEYS.CASH_DRAWER, JSON.stringify(initialCashDrawer));
    localStorage.setItem(STORAGE_KEYS.PRE_ORDERS, JSON.stringify(initialPreOrders));
    localStorage.setItem(STORAGE_KEYS.ANNOUNCEMENTS, JSON.stringify(initialAnnouncements));
    localStorage.setItem(STORAGE_KEYS.CHAT_CHANNELS, JSON.stringify(initialChatChannels));
    localStorage.setItem(STORAGE_KEYS.CHAT_MESSAGES, JSON.stringify(initialChatMessages));
    localStorage.setItem(STORAGE_KEYS.PERSONAL_WALLETS, JSON.stringify(initialPersonalWallets));
    localStorage.setItem(STORAGE_KEYS.PERSONAL_TRANSACTIONS, JSON.stringify(initialPersonalTransactions));
    localStorage.setItem(STORAGE_KEYS.PERSONAL_BUDGETS, JSON.stringify(initialPersonalBudgets));
    localStorage.setItem(STORAGE_KEYS.PERSONAL_GOALS, JSON.stringify(initialPersonalSavingsGoals));
    localStorage.setItem(STORAGE_KEYS.PERSONAL_DEBTS, JSON.stringify(initialPersonalDebts));
    localStorage.setItem(STORAGE_KEYS.AUDIT_LOGS, JSON.stringify(initialAuditLogs));
    window.dispatchEvent(new CustomEvent('mobileshop_data_updated', { detail: { key: 'ALL_RESET' } }));
  },

  exportAllData: (): string => {
    const backup = {
      settings: StorageService.getSettings(),
      staffUsers: StorageService.getStaffUsers(),
      products: StorageService.getProducts(),
      sales: StorageService.getSales(),
      creditSales: StorageService.getCreditSales(),
      purchases: StorageService.getPurchases(),
      expenses: StorageService.getExpenses(),
      expenseCategories: StorageService.getExpenseCategories(),
      stockAdjustments: StorageService.getStockAdjustments(),
      priceChanges: StorageService.getPriceChanges(),
      stockAudits: StorageService.getStockAudits(),
      customers: StorageService.getCustomers(),
      suppliers: StorageService.getSuppliers(),
      cashDrawer: StorageService.getCashDrawer(),
      preOrders: StorageService.getPreOrders(),
      announcements: StorageService.getAnnouncements(),
      chatChannels: StorageService.getChatChannels(),
      chatMessages: StorageService.getChatMessages(),
      personalWallets: StorageService.getPersonalWallets(),
      personalTransactions: StorageService.getPersonalTransactions(),
      personalBudgets: StorageService.getPersonalBudgets(),
      personalGoals: StorageService.getPersonalSavingsGoals(),
      personalDebts: StorageService.getPersonalDebts(),
      auditLogs: StorageService.getAuditLogs(),
      staffPayrollRecords: (() => {
        try {
          const raw = localStorage.getItem('staff_payroll_records');
          const parsed = raw ? JSON.parse(raw) : [];
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      })(),
      staffMonthlyKpiSettings: (() => {
        try {
          const raw = localStorage.getItem('staff_monthly_kpi_settings');
          const parsed = raw ? JSON.parse(raw) : {};
          return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
          return {};
        }
      })(),
      exportedAt: new Date().toISOString(),
    };
    return JSON.stringify(backup, null, 2);
  },

  importBackup: (jsonString: string): boolean => {
    try {
      const parsed = JSON.parse(jsonString);
      if (parsed.products) {
        if (parsed.settings) StorageService.saveSettings(parsed.settings);
        if (parsed.staffUsers) StorageService.saveStaffUsers(parsed.staffUsers);
        if (parsed.products) StorageService.saveProducts(parsed.products);
        if (parsed.sales) StorageService.saveSales(parsed.sales);
        if (parsed.creditSales) StorageService.saveCreditSales(parsed.creditSales);
        if (parsed.purchases) StorageService.savePurchases(parsed.purchases);
        if (parsed.expenses) StorageService.saveExpenses(parsed.expenses);
        if (parsed.expenseCategories) StorageService.saveExpenseCategories(parsed.expenseCategories);
        if (parsed.stockAdjustments) StorageService.saveStockAdjustments(parsed.stockAdjustments);
        if (parsed.priceChanges) StorageService.savePriceChanges(parsed.priceChanges);
        if (parsed.stockAudits) StorageService.saveStockAudits(parsed.stockAudits);
        if (parsed.customers) StorageService.saveCustomers(parsed.customers);
        if (parsed.suppliers) StorageService.saveSuppliers(parsed.suppliers);
        if (parsed.cashDrawer) StorageService.saveCashDrawer(parsed.cashDrawer);
        if (parsed.preOrders) StorageService.savePreOrders(parsed.preOrders);
        if (parsed.announcements) StorageService.saveAnnouncements(parsed.announcements);
        if (parsed.chatChannels) StorageService.saveChatChannels(parsed.chatChannels);
        if (parsed.chatMessages) StorageService.saveChatMessages(parsed.chatMessages);
        if (parsed.personalWallets) StorageService.savePersonalWallets(parsed.personalWallets);
        if (parsed.personalTransactions) StorageService.savePersonalTransactions(parsed.personalTransactions);
        if (parsed.personalBudgets) StorageService.savePersonalBudgets(parsed.personalBudgets);
        if (parsed.personalGoals) StorageService.savePersonalSavingsGoals(parsed.personalGoals);
        if (parsed.personalDebts) StorageService.savePersonalDebts(parsed.personalDebts);
        if (parsed.auditLogs) StorageService.saveAuditLogs(parsed.auditLogs);
        if (Array.isArray(parsed.staffPayrollRecords)) {
          localStorage.setItem('staff_payroll_records', JSON.stringify(parsed.staffPayrollRecords));
        }
        if (parsed.staffMonthlyKpiSettings && typeof parsed.staffMonthlyKpiSettings === 'object') {
          localStorage.setItem('staff_monthly_kpi_settings', JSON.stringify(parsed.staffMonthlyKpiSettings));
        }
        window.dispatchEvent(new CustomEvent('mobileshop_data_updated', { detail: { key: 'ALL_IMPORTED' } }));
        return true;
      }
      return false;
    } catch {
      return false;
    }
  },

  importData: (jsonString: string): boolean => {
    return StorageService.importBackup(jsonString);
  },

  // State synchronization helpers
  getLastUpdatedTimestamp: (): number => {
    try {
      const val = localStorage.getItem(STORAGE_KEYS.LAST_UPDATED);
      return val ? Number(val) : 0;
    } catch {
      return 0;
    }
  },

  getAllData: (): Record<string, any> => {
    return {
      settings: StorageService.getSettings(),
      staffUsers: StorageService.getStaffUsers(),
      rolePermissions: StorageService.getRolePermissions(),
      products: StorageService.getProducts(),
      sales: StorageService.getSales(),
      creditSales: StorageService.getCreditSales(),
      purchases: StorageService.getPurchases(),
      expenses: StorageService.getExpenses(),
      expenseCategories: StorageService.getExpenseCategories(),
      stockAdjustments: StorageService.getStockAdjustments(),
      priceChanges: StorageService.getPriceChanges(),
      stockAudits: StorageService.getStockAudits(),
      customers: StorageService.getCustomers(),
      suppliers: StorageService.getSuppliers(),
      cashDrawer: StorageService.getCashDrawer(),
      preOrders: StorageService.getPreOrders(),
      announcements: StorageService.getAnnouncements(),
      chatChannels: StorageService.getChatChannels(),
      chatMessages: StorageService.getChatMessages(),
      damageLogs: StorageService.getDamageLogs(),
      auditLogs: StorageService.getAuditLogs(),
      locations: StorageService.getLocations(),
      activeLocationId: StorageService.getActiveLocationId(),
      branchInventory: StorageService.getBranchInventoryList(),
      stockTransfers: StorageService.getStockTransfers(),
      focDistributions: StorageService.getFocDistributions(),
      staffPayrollRecords: (() => {
        try {
          const raw = localStorage.getItem('staff_payroll_records');
          const parsed = raw ? JSON.parse(raw) : [];
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      })(),
      staffMonthlyKpiSettings: (() => {
        try {
          const raw = localStorage.getItem('staff_monthly_kpi_settings');
          const parsed = raw ? JSON.parse(raw) : {};
          return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
          return {};
        }
      })(),
      deletedLocationIds: StorageService.getDeletedLocationIds(),
      deletedProductIds: StorageService.getDeletedProductIds(),
      lastUpdated: StorageService.getLastUpdatedTimestamp() || Date.now(),
    };
  },

  applyAllData: (data: Record<string, any>, remoteTimestamp?: number): void => {
    if (!data || typeof data !== 'object') return;
    try {
      const isFresh = isFreshDatabase();
      const isResetAction = Boolean(data.isReset);

      if (data.deletedLocationIds && Array.isArray(data.deletedLocationIds)) {
        data.deletedLocationIds.forEach((id: string) => StorageService.recordDeletedLocationId(id));
      }
      if (data.deletedProductIds && Array.isArray(data.deletedProductIds)) {
        data.deletedProductIds.forEach((id: string) => StorageService.recordDeletedProductId(id));
      }

      if (data.settings && typeof data.settings === 'object') {
        const currentSettings = StorageService.getSettings();
        // Safe settings merge: Never let empty remote logoUrl/invoiceLogoUrl/faviconUrl overwrite valid local branding
        const hasValidIncomingLogo = Boolean(data.settings.logoUrl && data.settings.logoUrl.trim() !== '');
        const hasValidIncomingInvoiceLogo = Boolean(data.settings.invoiceLogoUrl && data.settings.invoiceLogoUrl.trim() !== '');
        const hasValidIncomingFavicon = Boolean(data.settings.faviconUrl && data.settings.faviconUrl.trim() !== '');

        const settingsToSave = {
          ...currentSettings,
          ...data.settings,
          shopName: data.settings.shopName || currentSettings.shopName,
          logoUrl: hasValidIncomingLogo ? data.settings.logoUrl : (currentSettings.logoUrl || ''),
          invoiceLogoUrl: hasValidIncomingInvoiceLogo ? data.settings.invoiceLogoUrl : (currentSettings.invoiceLogoUrl || ''),
          faviconUrl: hasValidIncomingFavicon ? data.settings.faviconUrl : (currentSettings.faviconUrl || ''),
          isFreshDatabase: isFresh ? true : (data.settings.isFreshDatabase ?? currentSettings.isFreshDatabase),
        };
        localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(settingsToSave));
      }

      if (data.staffUsers && Array.isArray(data.staffUsers)) {
        const currentStaff = StorageService.getStaffUsers();
        if (data.staffUsers.length > 0 || currentStaff.length === 0 || isResetAction) {
          localStorage.setItem(STORAGE_KEYS.STAFF_USERS, JSON.stringify(data.staffUsers));
        }
      }
      if (data.rolePermissions && typeof data.rolePermissions === 'object' && Object.keys(data.rolePermissions).length > 0) {
        localStorage.setItem(STORAGE_KEYS.ROLE_PERMISSIONS, JSON.stringify(data.rolePermissions));
      }

      // CRITICAL DATA PRESERVATION: Never overwrite existing populated collections with empty arrays
      // unless data.isReset is explicitly true (an authorized, confirmed admin reset event).
      const currentProducts = StorageService.getProducts();
      if (data.products && Array.isArray(data.products)) {
        const deletedProdIds = new Set(StorageService.getDeletedProductIds());
        const filteredProds = data.products.filter((p: any) => p && p.id && !deletedProdIds.has(p.id) && !isMockProduct(p));
        if (filteredProds.length > 0 || currentProducts.length === 0 || isResetAction) {
          if (!isFresh || (filteredProds.length === 0 || !filteredProds[0]?.id?.startsWith('prod-'))) {
            localStorage.setItem(STORAGE_KEYS.PRODUCTS, JSON.stringify(filteredProds));
          }
        }
      }

      const currentSales = StorageService.getSales();
      if (data.sales && Array.isArray(data.sales)) {
        if (data.sales.length > 0 || currentSales.length === 0 || isResetAction) {
          if (!isFresh || (data.sales.length === 0 || !data.sales[0]?.id?.startsWith('sale-'))) {
            localStorage.setItem(STORAGE_KEYS.SALES, JSON.stringify(data.sales));
          }
        }
      }

      const currentCreditSales = StorageService.getCreditSales();
      if (data.creditSales && Array.isArray(data.creditSales)) {
        if (data.creditSales.length > 0 || currentCreditSales.length === 0 || isResetAction) {
          localStorage.setItem(STORAGE_KEYS.CREDIT_SALES, JSON.stringify(data.creditSales));
        }
      }

      const currentPurchases = StorageService.getPurchases();
      if (data.purchases && Array.isArray(data.purchases)) {
        if (data.purchases.length > 0 || currentPurchases.length === 0 || isResetAction) {
          if (!isFresh || (data.purchases.length === 0 || !data.purchases[0]?.id?.startsWith('purch-'))) {
            localStorage.setItem(STORAGE_KEYS.PURCHASES, JSON.stringify(data.purchases));
          }
        }
      }

      const currentExpenses = StorageService.getExpenses();
      if (data.expenses && Array.isArray(data.expenses)) {
        if (data.expenses.length > 0 || currentExpenses.length === 0 || isResetAction) {
          if (!isFresh || (data.expenses.length === 0 || !data.expenses[0]?.id?.startsWith('exp-'))) {
            localStorage.setItem(STORAGE_KEYS.EXPENSES, JSON.stringify(data.expenses));
          }
        }
      }

      if (data.expenseCategories && Array.isArray(data.expenseCategories) && data.expenseCategories.length > 0) {
        localStorage.setItem(STORAGE_KEYS.EXPENSE_CATEGORIES, JSON.stringify(data.expenseCategories));
      }
      if (data.stockAdjustments && Array.isArray(data.stockAdjustments)) {
        localStorage.setItem(STORAGE_KEYS.STOCK_ADJUSTMENTS, JSON.stringify(data.stockAdjustments));
      }
      if (data.priceChanges && Array.isArray(data.priceChanges)) {
        localStorage.setItem(STORAGE_KEYS.PRICE_CHANGES, JSON.stringify(data.priceChanges));
      }
      if (data.stockAudits && Array.isArray(data.stockAudits)) {
        localStorage.setItem(STORAGE_KEYS.STOCK_AUDITS, JSON.stringify(data.stockAudits));
      }

      const currentCustomers = StorageService.getCustomers();
      if (data.customers && Array.isArray(data.customers)) {
        if (data.customers.length > 0 || currentCustomers.length === 0 || isResetAction) {
          if (!isFresh || (data.customers.length === 0 || !data.customers[0]?.id?.startsWith('cust-'))) {
            localStorage.setItem(STORAGE_KEYS.CUSTOMERS, JSON.stringify(data.customers));
          }
        }
      }

      const currentSuppliers = StorageService.getSuppliers();
      if (data.suppliers && Array.isArray(data.suppliers)) {
        if (data.suppliers.length > 0 || currentSuppliers.length === 0 || isResetAction) {
          localStorage.setItem(STORAGE_KEYS.SUPPLIERS, JSON.stringify(data.suppliers));
        }
      }

      if (data.cashDrawer && (data.cashDrawer.id || isResetAction)) {
        localStorage.setItem(STORAGE_KEYS.CASH_DRAWER, JSON.stringify(data.cashDrawer));
      }

      const currentPreOrders = StorageService.getPreOrders();
      if (data.preOrders && Array.isArray(data.preOrders)) {
        if (data.preOrders.length > 0 || currentPreOrders.length === 0 || isResetAction) {
          localStorage.setItem(STORAGE_KEYS.PRE_ORDERS, JSON.stringify(data.preOrders));
        }
      }

      if (data.announcements && Array.isArray(data.announcements)) {
        if (data.announcements.length > 0 || isResetAction) {
          localStorage.setItem(STORAGE_KEYS.ANNOUNCEMENTS, JSON.stringify(data.announcements));
        }
      }
      if (data.chatChannels && Array.isArray(data.chatChannels)) {
        if (data.chatChannels.length > 0 || isResetAction) {
          localStorage.setItem(STORAGE_KEYS.CHAT_CHANNELS, JSON.stringify(data.chatChannels));
        }
      }
      if (data.chatMessages && Array.isArray(data.chatMessages)) {
        if (data.chatMessages.length > 0 || isResetAction) {
          localStorage.setItem(STORAGE_KEYS.CHAT_MESSAGES, JSON.stringify(data.chatMessages));
        }
      }
      if (data.damageLogs && Array.isArray(data.damageLogs)) {
        if (data.damageLogs.length > 0 || isResetAction) {
          localStorage.setItem(STORAGE_KEYS.DAMAGE_LOGS, JSON.stringify(data.damageLogs));
        }
      }
      if (data.auditLogs && Array.isArray(data.auditLogs)) {
        if (data.auditLogs.length > 0 || isResetAction) {
          localStorage.setItem(STORAGE_KEYS.AUDIT_LOGS, JSON.stringify(data.auditLogs));
        }
      }
      
      if (data.locations && Array.isArray(data.locations)) {
        const deletedLocIds = new Set(StorageService.getDeletedLocationIds());
        const filteredLocs = data.locations.filter((l: any) => l && l.id && !deletedLocIds.has(l.id));
        if (filteredLocs.length > 0) {
          localStorage.setItem(STORAGE_KEYS.LOCATIONS, JSON.stringify(filteredLocs));
        }
      }
      if (data.branchInventory && Array.isArray(data.branchInventory)) {
        localStorage.setItem(STORAGE_KEYS.BRANCH_INVENTORY, JSON.stringify(data.branchInventory));
      }
      if (data.stockTransfers && Array.isArray(data.stockTransfers)) {
        localStorage.setItem(STORAGE_KEYS.STOCK_TRANSFERS, JSON.stringify(data.stockTransfers));
      }
      if (data.focDistributions && Array.isArray(data.focDistributions)) {
        localStorage.setItem(STORAGE_KEYS.FOC_DISTRIBUTIONS, JSON.stringify(data.focDistributions));
      }
      if (Array.isArray(data.staffPayrollRecords) && (data.staffPayrollRecords.length > 0 || isResetAction)) {
        localStorage.setItem('staff_payroll_records', JSON.stringify(data.staffPayrollRecords));
      }
      if (data.staffMonthlyKpiSettings && typeof data.staffMonthlyKpiSettings === 'object' && (Object.keys(data.staffMonthlyKpiSettings).length > 0 || isResetAction)) {
        localStorage.setItem('staff_monthly_kpi_settings', JSON.stringify(data.staffMonthlyKpiSettings));
      }
      if (data.activeLocationId && typeof data.activeLocationId === 'string') {
        const deletedLocIds = new Set(StorageService.getDeletedLocationIds());
        if (!deletedLocIds.has(data.activeLocationId)) {
          localStorage.setItem(STORAGE_KEYS.ACTIVE_LOCATION_ID, data.activeLocationId);
        }
      }
      
      const ts = remoteTimestamp || data.lastUpdated || Date.now();
      localStorage.setItem(STORAGE_KEYS.LAST_UPDATED, String(ts));

      window.dispatchEvent(new CustomEvent('mobileshop_data_updated', { detail: { key: 'SERVER_SYNC_APPLIED', timestamp: ts } }));
    } catch (err) {
      console.error('Error applying synced data to storage:', err);
    }
  },

  getSystemHealthReport: (): SystemHealthReport => {
    let totalBytes = 0;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith('mobileshop_')) {
          const val = localStorage.getItem(key) || '';
          totalBytes += (key.length + val.length) * 2;
        }
      }
    } catch {
      // fallback
    }

    const products = StorageService.getProducts();
    const phoneVariants = products.filter(p => isPhoneCategory(p.category));
    const totalStockUnits = products.reduce((acc, p) => acc + (p.stock || 0), 0);
    const serializedImeisCount = products.reduce((acc, p) => acc + (p.imeiPairs?.length || p.imeiList?.length || 0), 0);
    const purchases = StorageService.getPurchases();
    const sales = StorageService.getSales();
    const creditSales = StorageService.getCreditSales();
    const expenses = StorageService.getExpenses();
    const customers = StorageService.getCustomers();
    const suppliers = StorageService.getSuppliers();
    const priceChanges = StorageService.getPriceChanges();
    const stockAdjustments = StorageService.getStockAdjustments();
    const chatMessages = StorageService.getChatMessages();

    // Check integrity: duplicates
    const seenVariants = new Set<string>();
    let duplicateVariantsFound = 0;
    products.forEach(p => {
      const key = (getProductVariantKey(p) || p.id).toLowerCase();
      if (seenVariants.has(key)) {
        duplicateVariantsFound++;
      } else {
        seenVariants.add(key);
      }
    });

    const seenImeis = new Set<string>();
    let duplicateImeisFound = 0;
    products.forEach(p => {
      if (p.imeiPairs && p.imeiPairs.length > 0) {
        p.imeiPairs.forEach(pr => {
          if (pr.imei1) {
            if (seenImeis.has(pr.imei1)) duplicateImeisFound++;
            else seenImeis.add(pr.imei1);
          }
          if (pr.imei2) {
            if (seenImeis.has(pr.imei2)) duplicateImeisFound++;
            else seenImeis.add(pr.imei2);
          }
        });
      } else if (p.imeiList && p.imeiList.length > 0) {
        p.imeiList.forEach(im => {
          if (seenImeis.has(im)) duplicateImeisFound++;
          else seenImeis.add(im);
        });
      }
    });

    let excessLogsCount = 0;
    if (priceChanges.length > 500) excessLogsCount += (priceChanges.length - 500);
    if (stockAdjustments.length > 500) excessLogsCount += (stockAdjustments.length - 500);
    if (chatMessages.length > 500) excessLogsCount += (chatMessages.length - 500);

    let orphanedDraftsCount = 0;
    purchases.forEach(po => {
      po.items.forEach(item => {
        if (item.productId && item.productId.startsWith('prod-draft-')) {
          orphanedDraftsCount++;
        }
      });
    });

    const storageSizeKb = Math.round((totalBytes / 1024) * 10) / 10;
    const storageLimitKb = 5120; // 5MB standard quota
    const usagePercentage = Math.round((storageSizeKb / storageLimitKb) * 1000) / 10;

    return {
      storageSizeKb,
      storageLimitKb,
      usagePercentage,
      collections: {
        productsCount: products.length,
        phoneVariantsCount: phoneVariants.length,
        totalStockUnits,
        serializedImeisCount,
        purchasesCount: purchases.length,
        salesCount: sales.length,
        creditSalesCount: creditSales.length,
        expensesCount: expenses.length,
        customersCount: customers.length,
        suppliersCount: suppliers.length,
        priceChangeLogsCount: priceChanges.length,
        stockAdjustmentLogsCount: stockAdjustments.length,
        chatMessagesCount: chatMessages.length,
      },
      integrity: {
        duplicateVariantsFound,
        duplicateImeisFound,
        excessLogsCount,
        orphanedDraftsCount,
      },
      status: (duplicateVariantsFound > 0 || duplicateImeisFound > 0 || usagePercentage > 75) ? 'attention_needed' : 'optimal'
    };
  },

  performDataOptimization: (): CleanupResult => {
    let initialBytes = 0;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith('mobileshop_')) {
          initialBytes += (key.length + (localStorage.getItem(key)?.length || 0)) * 2;
        }
      }
    } catch {
      // fallback
    }

    let variantsMerged = 0;
    let imeisDeduplicated = 0;
    let logsPruned = 0;
    let draftIdsCleaned = 0;

    // 1. Optimize products and IMEIs
    const products = StorageService.getProducts();
    const globalImeis = new Set<string>();
    const cleanedProducts = products.map(prod => {
      const p = { ...prod };
      if (p.imeiPairs && p.imeiPairs.length > 0) {
        const cleanPairs: typeof p.imeiPairs = [];
        p.imeiPairs.forEach(pr => {
          const im1 = pr.imei1?.trim();
          if (im1 && !globalImeis.has(im1)) {
            globalImeis.add(im1);
            if (pr.imei2?.trim()) globalImeis.add(pr.imei2.trim());
            cleanPairs.push(pr);
          } else {
            imeisDeduplicated++;
          }
        });
        p.imeiPairs = cleanPairs;
        p.imeiList = cleanPairs.flatMap(pr => pr.imei2 ? [pr.imei1, pr.imei2] : [pr.imei1]);
      } else if (p.imeiList && p.imeiList.length > 0) {
        const cleanList: string[] = [];
        p.imeiList.forEach(im => {
          const trimmed = im?.trim();
          if (trimmed && !globalImeis.has(trimmed)) {
            globalImeis.add(trimmed);
            cleanList.push(trimmed);
          } else {
            imeisDeduplicated++;
          }
        });
        p.imeiList = cleanList;
      }
      if (isPhoneCategory(p.category) && (p.imeiPairs?.length || p.imeiList?.length)) {
        p.stock = Math.max(p.stock, p.imeiPairs?.length || p.imeiList?.length || 0);
      }
      return p;
    });
    StorageService.saveProducts(cleanedProducts);

    // 2. Prune old log entries if over 500
    const priceChanges = StorageService.getPriceChanges();
    if (priceChanges.length > 500) {
      logsPruned += (priceChanges.length - 500);
      StorageService.savePriceChanges(priceChanges.slice(0, 500));
    }

    const stockAdjustments = StorageService.getStockAdjustments();
    if (stockAdjustments.length > 500) {
      logsPruned += (stockAdjustments.length - 500);
      StorageService.saveStockAdjustments(stockAdjustments.slice(0, 500));
    }

    const chatMessages = StorageService.getChatMessages();
    if (chatMessages.length > 500) {
      logsPruned += (chatMessages.length - 500);
      StorageService.saveChatMessages(chatMessages.slice(-500));
    }

    // 3. Resolve orphaned draft IDs in purchase records
    const purchases = StorageService.getPurchases();
    let purchaseUpdated = false;
    const updatedPurchases = purchases.map(po => {
      const updatedItems = po.items.map(it => {
        if (it.productId && it.productId.startsWith('prod-draft-')) {
          const match = cleanedProducts.find(p => {
            return normalizeVariantText(p.name) === normalizeVariantText(it.name) &&
              normalizeVariantText(p.brand) === normalizeVariantText(it.brand);
          });
          if (match) {
            draftIdsCleaned++;
            purchaseUpdated = true;
            return { ...it, productId: match.id };
          }
        }
        return it;
      });
      return { ...po, items: updatedItems };
    });
    if (purchaseUpdated) {
      StorageService.savePurchases(updatedPurchases);
    }

    let finalBytes = 0;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith('mobileshop_')) {
          finalBytes += (key.length + (localStorage.getItem(key)?.length || 0)) * 2;
        }
      }
    } catch {
      // fallback
    }

    const freedBytes = Math.max(0, initialBytes - finalBytes);
    const newStorageSizeKb = Math.round((finalBytes / 1024) * 10) / 10;

    StorageService.touchLastUpdated();

    return {
      variantsMerged,
      imeisDeduplicated,
      logsPruned,
      draftIdsCleaned,
      freedBytes,
      newStorageSizeKb,
    };
  },

  // ==========================================
  // Personal Finance Methods
  // ==========================================
  getPersonalWallets: (): PersonalWallet[] => {
    return getItem<PersonalWallet[]>(STORAGE_KEYS.PERSONAL_WALLETS, initialPersonalWallets);
  },
  savePersonalWallets: (wallets: PersonalWallet[], triggerSync = true) => {
    setItem(STORAGE_KEYS.PERSONAL_WALLETS, wallets, triggerSync);
  },
  savePersonalWallet: (wallet: PersonalWallet) => {
    const wallets = StorageService.getPersonalWallets();
    const existingIdx = wallets.findIndex(w => w.id === wallet.id);
    let updated: PersonalWallet[];
    if (existingIdx >= 0) {
      updated = wallets.map(w => w.id === wallet.id ? wallet : w);
    } else {
      updated = [...wallets, wallet];
    }
    if (wallet.isDefault) {
      updated = updated.map(w => w.id === wallet.id ? w : { ...w, isDefault: false });
    }
    StorageService.savePersonalWallets(updated);
  },
  deletePersonalWallet: (walletId: string) => {
    const wallets = StorageService.getPersonalWallets().filter(w => w.id !== walletId);
    StorageService.savePersonalWallets(wallets);
  },

  getPersonalTransactions: (): PersonalTransaction[] => {
    return getItem<PersonalTransaction[]>(STORAGE_KEYS.PERSONAL_TRANSACTIONS, initialPersonalTransactions);
  },
  savePersonalTransactions: (transactions: PersonalTransaction[], triggerSync = true) => {
    setItem(STORAGE_KEYS.PERSONAL_TRANSACTIONS, transactions, triggerSync);
  },
  savePersonalTransaction: (tx: PersonalTransaction) => {
    const transactions = StorageService.getPersonalTransactions();
    const existingIdx = transactions.findIndex(t => t.id === tx.id);
    const prevTx = existingIdx >= 0 ? { ...transactions[existingIdx] } : null;

    const nextTx: PersonalTransaction = {
      ...tx,
      amount: Math.round(Number(tx.amount) || 0),
    };

    const wallets = StorageService.getPersonalWallets();

    // Helper to apply balance changes
    const applyImpact = (t: PersonalTransaction, isReverting: boolean) => {
      const mult = isReverting ? -1 : 1;
      const src = wallets.find(w => w.id === t.walletId);
      const dest = t.toWalletId ? wallets.find(w => w.id === t.toWalletId) : null;

      if (t.type === 'expense' || t.type === 'injection_to_business') {
        if (src) {
          src.balance = Math.max(0, src.balance - (t.amount * mult));
          src.updatedAt = new Date().toISOString();
        }
      } else if (t.type === 'income' || t.type === 'drawing_from_business') {
        if (src) {
          src.balance = Math.max(0, src.balance + (t.amount * mult));
          src.updatedAt = new Date().toISOString();
        }
      } else if (t.type === 'transfer') {
        if (src) {
          src.balance = Math.max(0, src.balance - (t.amount * mult));
          src.updatedAt = new Date().toISOString();
        }
        if (dest) {
          dest.balance = Math.max(0, dest.balance + (t.amount * mult));
          dest.updatedAt = new Date().toISOString();
        }
      }
    };

    if (prevTx) {
      applyImpact(prevTx, true);
    }
    applyImpact(nextTx, false);

    // Business synchronization hook (run before saving transactions so linkedShopExpenseId & linkedCashDrawerRecord persist)
    const prevWasSyncedDrawing = Boolean(prevTx?.syncWithBusiness && prevTx.type === 'drawing_from_business' && prevTx.linkedShopExpenseId);
    const nextIsSyncedDrawing = Boolean(nextTx.syncWithBusiness && nextTx.type === 'drawing_from_business');

    if (prevWasSyncedDrawing && !nextIsSyncedDrawing && prevTx?.linkedShopExpenseId) {
      StorageService.deleteExpense(prevTx.linkedShopExpenseId);
      nextTx.linkedShopExpenseId = undefined;
    }

    const prevWasSyncedCashInjection = Boolean(
      prevTx?.syncWithBusiness &&
      prevTx.type === 'injection_to_business' &&
      (prevTx.businessFundingSource || 'cash_drawer') === 'cash_drawer'
    );
    const nextFundingSource = nextTx.businessFundingSource || 'cash_drawer';
    const nextIsSyncedCashInjection = Boolean(
      nextTx.syncWithBusiness &&
      nextTx.type === 'injection_to_business' &&
      nextFundingSource === 'cash_drawer'
    );

    if (prevWasSyncedCashInjection && !nextIsSyncedCashInjection && prevTx) {
      const prevAmt = Math.round(Number(prevTx.amount) || 0);
      const drawer = StorageService.getCashDrawer();
      const recordedInDrawer =
        drawer.status !== 'closed' &&
        (Boolean(prevTx.linkedCashDrawerRecord) ||
          Boolean(drawer.transactions?.some(t => t.id.startsWith(`tx-inj-${prevTx.id}`))) ||
          (prevTx.date || '').slice(0, 10) === drawer.date);
      if (prevAmt > 0 && recordedInDrawer) {
        StorageService.recordCashTransaction(
          'out',
          prevAmt,
          `[Owner Capital Injection Reversed] ${prevTx.title}`,
          true,
          `tx-inj-rev-${prevTx.id}-${Date.now()}`,
          'manual'
        );
      }
      nextTx.linkedCashDrawerRecord = false;
    }

    if (nextTx.syncWithBusiness) {
      const fundingSource = nextFundingSource;
      const channel = nextTx.digitalChannel || 'kpay';

      if (nextTx.type === 'drawing_from_business') {
        const expenseId = prevTx?.linkedShopExpenseId || nextTx.linkedShopExpenseId || `exp-draw-${nextTx.id}`;
        const existingExp = StorageService.getExpenses().find(e => e.id === expenseId);
        const voucherNumber = existingExp?.voucherNumber || `DRAW-${Date.now().toString().slice(-6)}`;

        if (fundingSource === 'cash_drawer') {
          const drawingExpense: ExpenseRecord = {
            id: expenseId,
            voucherNumber,
            title: `[Owner Drawing] ${nextTx.title} (Cash Drawer)`,
            category: 'other_general',
            amount: nextTx.amount,
            date: nextTx.date,
            paymentMethod: 'cash',
            fundingSource: 'cash_drawer',
            notes: `Personal Drawing withdrawn from physical cash drawer by owner: ${nextTx.notes || ''}`,
            recordedBy: 'Owner',
            deductFromCashDrawer: true,
          };
          nextTx.linkedShopExpenseId = drawingExpense.id;
          StorageService.saveExpense(drawingExpense);
        } else {
          const drawingExpense: ExpenseRecord = {
            id: expenseId,
            voucherNumber,
            title: `[Owner Drawing] ${nextTx.title} (Digital Pool [${channel.toUpperCase()}])`,
            category: 'other_general',
            amount: nextTx.amount,
            date: nextTx.date,
            paymentMethod: channel as any,
            fundingSource: 'revenue_cash',
            notes: `Personal Drawing withdrawn from Digital Cash Pool [${channel.toUpperCase()}] by owner: ${nextTx.notes || ''}`,
            recordedBy: 'Owner',
            deductFromCashDrawer: false,
          };
          nextTx.linkedShopExpenseId = drawingExpense.id;
          StorageService.saveExpense(drawingExpense);
        }
      } else if (nextTx.type === 'injection_to_business') {
        if (fundingSource === 'cash_drawer') {
          if (prevWasSyncedCashInjection && prevTx) {
            const delta = nextTx.amount - Math.round(Number(prevTx.amount) || 0);
            if (delta !== 0) {
              StorageService.recordCashTransaction(
                delta > 0 ? 'in' : 'out',
                Math.abs(delta),
                `[Owner Capital Injection - Edited Delta] ${nextTx.title} (Cash Drawer)`,
                true,
                `tx-inj-edit-${nextTx.id}-${Date.now()}`,
                'manual'
              );
            }
          } else {
            StorageService.recordCashTransaction(
              'in',
              nextTx.amount,
              `[Owner Capital Injection] ${nextTx.title} (Cash Drawer)`,
              true,
              `tx-inj-${nextTx.id}-${Date.now()}`,
              'manual'
            );
          }
          nextTx.linkedCashDrawerRecord = true;
        } else {
          nextTx.linkedCashDrawerRecord = false;
          // Capital injection directly into Digital Cash Pool (Bank/e-Wallet)
          StorageService.addAuditLog({
            actionType: 'SETTINGS_UPDATED',
            category: 'settings',
            severity: 'info',
            summary: `Owner deposited ${nextTx.amount.toLocaleString()} Ks capital injection into Digital Cash Pool [${channel.toUpperCase()}]`,
            details: {
              targetId: nextTx.id,
              amount: nextTx.amount,
              paymentMethod: channel,
              notes: nextTx.notes,
              metadata: {
                flowType: 'injection_to_business',
                fundingSource: 'digital_cash_pool',
                channel
              }
            },
            staffId: 'Owner'
          });
        }
      }
    }

    let updatedTxList: PersonalTransaction[];
    if (existingIdx >= 0) {
      updatedTxList = transactions.map(t => t.id === nextTx.id ? nextTx : t);
    } else {
      updatedTxList = [nextTx, ...transactions];
    }

    StorageService.savePersonalWallets(wallets);
    StorageService.savePersonalTransactions(updatedTxList);
  },
  deletePersonalTransaction: (id: string) => {
    const transactions = StorageService.getPersonalTransactions();
    const target = transactions.find(t => t.id === id);
    if (target) {
      const wallets = StorageService.getPersonalWallets();
      const mult = -1; // Revert
      const src = wallets.find(w => w.id === target.walletId);
      const dest = target.toWalletId ? wallets.find(w => w.id === target.toWalletId) : null;

      if (target.type === 'expense' || target.type === 'injection_to_business') {
        if (src) src.balance = src.balance - (target.amount * mult);
      } else if (target.type === 'income' || target.type === 'drawing_from_business') {
        if (src) src.balance = Math.max(0, src.balance + (target.amount * mult));
      } else if (target.type === 'transfer') {
        if (src) src.balance = src.balance - (target.amount * mult);
        if (dest) dest.balance = Math.max(0, dest.balance + (target.amount * mult));
      }
      StorageService.savePersonalWallets(wallets);

      if (target.linkedShopExpenseId) {
        StorageService.deleteExpense(target.linkedShopExpenseId);
      }

      if (
        target.syncWithBusiness &&
        target.type === 'injection_to_business' &&
        (target.businessFundingSource || 'cash_drawer') === 'cash_drawer' &&
        target.amount > 0
      ) {
        const drawer = StorageService.getCashDrawer();
        const recordedInDrawer =
          drawer.status !== 'closed' &&
          (Boolean(target.linkedCashDrawerRecord) ||
            Boolean(drawer.transactions?.some(t => t.id.startsWith(`tx-inj-${target.id}`))) ||
            (target.date || '').slice(0, 10) === drawer.date);
        if (recordedInDrawer) {
          StorageService.recordCashTransaction(
            'out',
            target.amount,
            `[Owner Capital Injection Reversal] Deleted: ${target.title}`,
            true,
            `tx-inj-del-${target.id}-${Date.now()}`,
            'manual'
          );
        }
      }
    }
    StorageService.savePersonalTransactions(transactions.filter(t => t.id !== id));
  },

  getPersonalBudgets: (): PersonalBudget[] => {
    return getItem<PersonalBudget[]>(STORAGE_KEYS.PERSONAL_BUDGETS, initialPersonalBudgets);
  },
  savePersonalBudgets: (budgets: PersonalBudget[], triggerSync = true) => {
    setItem(STORAGE_KEYS.PERSONAL_BUDGETS, budgets, triggerSync);
  },

  getPersonalSavingsGoals: (): PersonalSavingsGoal[] => {
    return getItem<PersonalSavingsGoal[]>(STORAGE_KEYS.PERSONAL_GOALS, initialPersonalSavingsGoals);
  },
  savePersonalSavingsGoals: (goals: PersonalSavingsGoal[], triggerSync = true) => {
    setItem(STORAGE_KEYS.PERSONAL_GOALS, goals, triggerSync);
  },
  savePersonalSavingsGoal: (goal: PersonalSavingsGoal) => {
    const goals = StorageService.getPersonalSavingsGoals();
    const idx = goals.findIndex(g => g.id === goal.id);
    if (idx >= 0) {
      goals[idx] = goal;
    } else {
      goals.unshift(goal);
    }
    StorageService.savePersonalSavingsGoals(goals);
  },
  deletePersonalSavingsGoal: (id: string) => {
    const goals = StorageService.getPersonalSavingsGoals().filter(g => g.id !== id);
    StorageService.savePersonalSavingsGoals(goals);
  },

  getPersonalDebts: (): PersonalDebtIOU[] => {
    return getItem<PersonalDebtIOU[]>(STORAGE_KEYS.PERSONAL_DEBTS, initialPersonalDebts);
  },
  savePersonalDebts: (debts: PersonalDebtIOU[], triggerSync = true) => {
    setItem(STORAGE_KEYS.PERSONAL_DEBTS, debts, triggerSync);
  },
  savePersonalDebt: (debt: PersonalDebtIOU) => {
    const debts = StorageService.getPersonalDebts();
    const idx = debts.findIndex(d => d.id === debt.id);
    if (idx >= 0) {
      debts[idx] = debt;
    } else {
      debts.unshift(debt);
    }
    StorageService.savePersonalDebts(debts);
  },
  deletePersonalDebt: (id: string) => {
    const debts = StorageService.getPersonalDebts().filter(d => d.id !== id);
    StorageService.savePersonalDebts(debts);
  },

  // Social Media Automated Marketing
  getSocialMarketingState: (): SocialMarketingState | null => {
    return getItem<SocialMarketingState | null>(STORAGE_KEYS.SOCIAL_MARKETING_STATE, null);
  },
  saveSocialMarketingState: (state: SocialMarketingState, triggerSync = true) => {
    setItem(STORAGE_KEYS.SOCIAL_MARKETING_STATE, state, triggerSync);
    if (triggerSync && activeStorageSyncHandler?.onSocialMarketingStateUpsert) {
      activeStorageSyncHandler.onSocialMarketingStateUpsert(state);
    }
  },
  clearSocialMarketingState: () => {
    removeItem(STORAGE_KEYS.SOCIAL_MARKETING_STATE);
  },
  getFacebookPosts: (): FacebookAdPostRecord[] => {
    return getItem<FacebookAdPostRecord[]>(STORAGE_KEYS.FACEBOOK_POSTS, []);
  },
  saveFacebookPosts: (posts: FacebookAdPostRecord[], triggerSync = true) => {
    setItem(STORAGE_KEYS.FACEBOOK_POSTS, posts, triggerSync);
  },
  saveFacebookPost: (post: FacebookAdPostRecord) => {
    const posts = StorageService.getFacebookPosts();
    const idx = posts.findIndex(p => p.id === post.id);
    if (idx >= 0) {
      posts[idx] = post;
    } else {
      posts.unshift(post);
    }
    StorageService.saveFacebookPosts(posts);
  },

  // =========================================================================
  // MULTI-BRANCH & WAREHOUSE MANAGEMENT ("GLOBAL CATALOG WITH LOCALIZED STOCK")
  // =========================================================================

  getLocations: (): StoreLocation[] => {
    let locs = getItem<StoreLocation[]>(STORAGE_KEYS.LOCATIONS, []);
    const deletedIds = new Set(StorageService.getDeletedLocationIds());
    if (!locs || locs.length === 0) {
      locs = DEFAULT_LOCATIONS.filter(l => !deletedIds.has(l.id));
      setItem(STORAGE_KEYS.LOCATIONS, locs, false);
    } else if (deletedIds.size > 0) {
      const filtered = locs.filter(l => !deletedIds.has(l.id));
      if (filtered.length !== locs.length) {
        locs = filtered;
        setItem(STORAGE_KEYS.LOCATIONS, locs, false);
      }
    }
    return locs;
  },

  saveLocations: (locations: StoreLocation[], triggerSync = true) => {
    const deletedIds = new Set(StorageService.getDeletedLocationIds());
    const cleanLocs = (locations || []).filter(l => l && l.id && !deletedIds.has(l.id));
    setItem(STORAGE_KEYS.LOCATIONS, cleanLocs, triggerSync);
    if (triggerSync && activeStorageSyncHandler?.onLocationsBatch) {
      activeStorageSyncHandler.onLocationsBatch(cleanLocs);
    }
  },

  saveLocation: (location: StoreLocation, triggerSync = true): StoreLocation[] => {
    StorageService.unrecordDeletedLocationId(location.id);
    const locs = StorageService.getLocations();
    const idx = locs.findIndex(l => l.id === location.id);
    if (idx >= 0) {
      locs[idx] = { ...locs[idx], ...location, updatedAt: new Date().toISOString() };
    } else {
      locs.push({ ...location, createdAt: location.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString() });
    }
    StorageService.saveLocations(locs, triggerSync);
    return locs;
  },

  deleteLocation: (id: string, triggerSync = true): StoreLocation[] => {
    StorageService.recordDeletedLocationId(id);
    const locs = StorageService.getLocations().filter(l => l.id !== id);
    StorageService.saveLocations(locs, triggerSync);
    if (triggerSync && activeStorageSyncHandler?.onLocationDelete) {
      activeStorageSyncHandler.onLocationDelete(id);
    }
    // Also remove any localized branch_inventory entries for the deleted location
    const branchInv = StorageService.getBranchInventoryList().filter(b => b.locationId !== id);
    StorageService.saveBranchInventoryList(branchInv, triggerSync);

    // If active location was deleted, fallback to default
    if (StorageService.getActiveLocationId() === id) {
      const defaultLoc = locs.find(l => l.isDefault) || locs[0];
      if (defaultLoc) {
        StorageService.setActiveLocationId(defaultLoc.id);
      }
    }
    return locs;
  },

  getActiveLocationId: (): string => {
    const cached = getItem<string>(STORAGE_KEYS.ACTIVE_LOCATION_ID, '');
    if (cached) return cached;
    const locs = StorageService.getLocations();
    const def = locs.find(l => l.isDefault) || locs[0] || DEFAULT_LOCATIONS[0];
    setItem(STORAGE_KEYS.ACTIVE_LOCATION_ID, def.id, false);
    return def.id;
  },

  setActiveLocationId: (locationId: string): void => {
    setItem(STORAGE_KEYS.ACTIVE_LOCATION_ID, locationId, false);
    if (typeof window !== 'undefined') {
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('mobileshop_location_changed', { detail: { locationId } }));
      }, 0);
    }
  },

  getActiveLocation: (): StoreLocation => {
    const id = StorageService.getActiveLocationId();
    const locs = StorageService.getLocations();
    return locs.find(l => l.id === id) || locs[0] || DEFAULT_LOCATIONS[0];
  },

  // Branch Localized Inventory Ledger
  getBranchInventoryList: (locationIdFilter?: string): BranchInventory[] => {
    let raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEYS.BRANCH_INVENTORY) : null;
    let list: BranchInventory[];
    
    // Auto-seed initial branch inventory from products only once if key has never been set
    if (raw === null) {
      const products = StorageService.getProducts();
      const activeLocId = StorageService.getActiveLocationId();
      list = products.map(p => ({
        id: `${p.id}_${activeLocId}`,
        productId: p.id,
        locationId: activeLocId,
        onHandStock: p.stock || 0,
        reservedStock: 0,
        availableStock: p.stock || 0,
        minThreshold: p.minStockAlert || 2,
        localSellingPrice: p.sellingPrice,
        updatedAt: new Date().toISOString(),
      }));
      setItem(STORAGE_KEYS.BRANCH_INVENTORY, list, false);
    } else {
      list = getItem<BranchInventory[]>(STORAGE_KEYS.BRANCH_INVENTORY, []);
    }

    if (locationIdFilter) {
      return list.filter(item => item.locationId === locationIdFilter);
    }
    return list;
  },

  saveBranchInventoryList: (inventoryList: BranchInventory[], triggerSync = true) => {
    setItem(STORAGE_KEYS.BRANCH_INVENTORY, inventoryList, triggerSync);
    if (triggerSync && activeStorageSyncHandler?.onBranchInventoryBatch) {
      activeStorageSyncHandler.onBranchInventoryBatch(inventoryList);
    }
  },

  getBranchProductStock: (productId: string, locationId?: string): BranchInventory => {
    const locId = locationId || StorageService.getActiveLocationId();
    const list = StorageService.getBranchInventoryList();
    const existing = list.find(item => item.productId === productId && item.locationId === locId);
    if (existing) {
      return existing;
    }

    // Default entry if not yet recorded (pure synthesized read, never write to storage during render).
    // Odoo multi-branch isolation rule: ONLY fall back to global product.stock for the primary/default branch
    // when no branch_inventory record exists for this product yet — never leak global stock into secondary branches.
    const product = StorageService.getProducts().find(p => p.id === productId);
    const locations = StorageService.getLocations();
    const primaryLoc = locations.find(l => l.isDefault) || locations[0];
    const hasAnyBranchRecordForProduct = list.some(item => item.productId === productId);
    const isPrimaryLocation =
      locId === primaryLoc?.id || locId === 'loc_br_yangon_01' || locId === 'loc_main_default';
    const fallbackStock = !hasAnyBranchRecordForProduct && isPrimaryLocation ? (product?.stock || 0) : 0;
    const newEntry: BranchInventory = {
      id: `${productId}_${locId}`,
      productId,
      locationId: locId,
      onHandStock: fallbackStock,
      reservedStock: 0,
      availableStock: fallbackStock,
      minThreshold: product?.minStockAlert || 2,
      localSellingPrice: product?.sellingPrice,
      updatedAt: new Date().toISOString(),
    };
    return newEntry;
  },

  saveBranchInventory: (entry: BranchInventory, triggerSync = true) => {
    const list = StorageService.getBranchInventoryList();
    const idx = list.findIndex(i => i.id === entry.id || (i.productId === entry.productId && i.locationId === entry.locationId));
    const sanitized = {
      ...entry,
      id: entry.id || `${entry.productId}_${entry.locationId}`,
      availableStock: Math.max(0, (entry.onHandStock || 0) - (entry.reservedStock || 0)),
      updatedAt: new Date().toISOString(),
    };

    if (idx >= 0) {
      list[idx] = sanitized;
    } else {
      list.push(sanitized);
    }
    StorageService.saveBranchInventoryList(list, triggerSync);
  },

  updateBranchStock: (productId: string, locationId: string, deltaOnHand: number, deltaReserved = 0, triggerSync = true): BranchInventory => {
    const current = StorageService.getBranchProductStock(productId, locationId);
    const newOnHand = Math.max(0, current.onHandStock + deltaOnHand);
    const newReserved = Math.max(0, current.reservedStock + deltaReserved);
    const updated: BranchInventory = {
      ...current,
      onHandStock: newOnHand,
      reservedStock: newReserved,
      availableStock: Math.max(0, newOnHand - newReserved),
      updatedAt: new Date().toISOString(),
    };
    StorageService.saveBranchInventory(updated, triggerSync);
    return updated;
  },

  syncProductToBranchInventory: (product: Product): void => {
    const activeLocId = StorageService.getActiveLocationId();
    StorageService.updateBranchStock(product.id, activeLocId, 0); // Ensures entry exists
  },

  getCrossBranchStock: (productId: string): Array<{ location: StoreLocation; onHand: number; reserved: number; available: number; localPrice?: number }> => {
    const locations = StorageService.getLocations();
    const inventoryList = StorageService.getBranchInventoryList();
    const product = StorageService.getProducts().find(p => p.id === productId);
    const primaryLoc = locations.find(l => l.isDefault) || locations[0];
    const hasAnyBranchRecordForProduct = inventoryList.some(i => i.productId === productId);

    return locations.map(loc => {
      const entry = inventoryList.find(i => i.productId === productId && i.locationId === loc.id);
      if (entry) {
        return {
          location: loc,
          onHand: entry.onHandStock,
          reserved: entry.reservedStock,
          available: entry.availableStock,
          localPrice: entry.localSellingPrice,
        };
      }
      // If no branch entry exists anywhere for this product yet, default branch owns legacy global stock; others 0
      const isDefault = loc.isDefault || loc.id === primaryLoc?.id || loc.id === 'loc_br_yangon_01';
      const onHand = !hasAnyBranchRecordForProduct && isDefault ? (product?.stock || 0) : 0;
      return {
        location: loc,
        onHand,
        reserved: 0,
        available: onHand,
        localPrice: product?.sellingPrice,
      };
    });
  },

  // Stock Transfers (3-Way Handshake)
  getStockTransfers: (): StockTransfer[] => {
    const transfers = getItem<StockTransfer[]>(STORAGE_KEYS.STOCK_TRANSFERS, []);
    return (Array.isArray(transfers) ? transfers : []).filter(t => t && !isMockStockTransfer(t));
  },

  saveStockTransfers: (transfers: StockTransfer[], triggerSync = true) => {
    setItem(STORAGE_KEYS.STOCK_TRANSFERS, transfers, triggerSync);
    if (triggerSync && activeStorageSyncHandler?.onStockTransfersBatch) {
      activeStorageSyncHandler.onStockTransfersBatch(transfers);
    }
  },

  saveStockTransfer: (transfer: StockTransfer, triggerSync = true) => {
    const transfers = StorageService.getStockTransfers();
    const idx = transfers.findIndex(t => t.id === transfer.id);
    if (idx >= 0) {
      transfers[idx] = transfer;
    } else {
      transfers.unshift(transfer);
    }
    StorageService.saveStockTransfers(transfers, triggerSync);
  },

  createStockTransfer: (payload: {
    fromLocationId: string;
    toLocationId: string;
    items: Array<{ productId: string; requestedQty: number }>;
    requestedBy: { staffId: string; name: string };
    notes?: string;
  }): StockTransfer => {
    const locations = StorageService.getLocations();
    const products = StorageService.getProducts();
    const fromLoc = locations.find(l => l.id === payload.fromLocationId) || locations[0];
    const toLoc = locations.find(l => l.id === payload.toLocationId) || locations[1];

    const transferItems: StockTransferItem[] = payload.items.map(item => {
      const prod = products.find(p => p.id === item.productId);
      return {
        productId: item.productId,
        productName: prod?.name || 'Mobile Device',
        brand: prod?.brand || 'Brand',
        model: prod?.model || 'Model',
        sku: prod?.sku || 'SKU',
        requestedQty: item.requestedQty,
        dispatchedQty: 0,
        receivedQty: 0,
        imeiList: [],
        receivedImeiList: [],
        discrepancyQty: 0,
      };
    });

    const totalRequestedQty = transferItems.reduce((sum, i) => sum + i.requestedQty, 0);
    const dateStr = new Date().toISOString();
    const randNum = Math.floor(1000 + Math.random() * 9000);
    const transferNumber = `TRF-${new Date().getFullYear()}-${randNum}`;

    const newTransfer: StockTransfer = {
      id: `trf_${Date.now()}_${randNum}`,
      transferNumber,
      fromLocationId: fromLoc.id,
      fromLocationName: fromLoc.name,
      toLocationId: toLoc.id,
      toLocationName: toLoc.name,
      status: 'requested',
      items: transferItems,
      totalRequestedQty,
      totalDispatchedQty: 0,
      totalReceivedQty: 0,
      requestedBy: { ...payload.requestedBy, date: dateStr },
      notes: payload.notes || '',
      createdAt: dateStr,
      updatedAt: dateStr,
    };

    // Atomic rule: On Request, increase origin branch reservedStock
    for (const item of transferItems) {
      StorageService.updateBranchStock(item.productId, fromLoc.id, 0, item.requestedQty);
    }

    StorageService.saveStockTransfer(newTransfer);
    return newTransfer;
  },

  approveStockTransfer: (transferId: string, staff: { staffId: string; name: string }): StockTransfer => {
    const transfers = StorageService.getStockTransfers();
    const idx = transfers.findIndex(t => t.id === transferId);
    if (idx === -1) throw new Error('Transfer record not found.');

    const transfer = transfers[idx];
    if (transfer.status !== 'requested') {
      throw new Error(`Cannot approve transfer in status: ${transfer.status}`);
    }

    const updated: StockTransfer = {
      ...transfer,
      status: 'approved',
      approvedBy: { ...staff, date: new Date().toISOString() },
      updatedAt: new Date().toISOString(),
    };
    transfers[idx] = updated;
    StorageService.saveStockTransfers(transfers);
    return updated;
  },

  rejectStockTransfer: (transferId: string, staff: { staffId: string; name: string }, reason: string): StockTransfer => {
    const transfers = StorageService.getStockTransfers();
    const idx = transfers.findIndex(t => t.id === transferId);
    if (idx === -1) throw new Error('Transfer record not found.');

    const transfer = transfers[idx];
    if (transfer.status !== 'requested' && transfer.status !== 'approved') {
      throw new Error(`Cannot reject transfer in status: ${transfer.status}`);
    }

    // Release origin branch reservedStock back to available
    for (const item of transfer.items) {
      StorageService.updateBranchStock(item.productId, transfer.fromLocationId, 0, -item.requestedQty);
    }

    const updated: StockTransfer = {
      ...transfer,
      status: 'rejected',
      rejectedBy: { ...staff, date: new Date().toISOString() },
      rejectionReason: reason || 'Transfer request declined by manager',
      updatedAt: new Date().toISOString(),
    };
    transfers[idx] = updated;
    StorageService.saveStockTransfers(transfers);
    return updated;
  },

  dispatchStockTransfer: (
    transferId: string,
    staff: { staffId: string; name: string },
    dispatchDetails: Array<{ productId: string; dispatchedQty: number; imeiList?: string[] }>
  ): StockTransfer => {
    const transfers = StorageService.getStockTransfers();
    const idx = transfers.findIndex(t => t.id === transferId);
    if (idx === -1) throw new Error('Transfer record not found.');

    const transfer = transfers[idx];
    if (transfer.status !== 'approved' && transfer.status !== 'requested') {
      throw new Error(`Cannot dispatch transfer in status: ${transfer.status}`);
    }

    const updatedItems = transfer.items.map(item => {
      const match = dispatchDetails.find(d => d.productId === item.productId);
      const dispatchedQty = match ? match.dispatchedQty : item.requestedQty;
      const imeiList = match?.imeiList || [];
      return {
        ...item,
        dispatchedQty,
        imeiList,
      };
    });

    const totalDispatchedQty = updatedItems.reduce((sum, i) => sum + i.dispatchedQty, 0);

    // Atomic rule on Dispatch:
    // Deduct onHandStock, release reservedStock from origin branch, and mark dispatched IMEI pairs as 'In Transit'
    const allDispatchedImeis: string[] = [];
    const localProductsForDispatch = StorageService.getProducts();
    let productsMutatedOnDispatch = false;
    for (const item of updatedItems) {
      StorageService.updateBranchStock(
        item.productId,
        transfer.fromLocationId,
        -item.dispatchedQty,
        -item.requestedQty
      );
      if (item.imeiList && item.imeiList.length > 0) {
        allDispatchedImeis.push(...item.imeiList);
        const prod = localProductsForDispatch.find(p => p.id === item.productId);
        if (prod && Array.isArray(prod.imeiPairs) && prod.imeiPairs.length > 0) {
          const dispSet = new Set(item.imeiList.map(im => String(im).trim()));
          prod.imeiPairs = prod.imeiPairs.map(pair =>
            dispSet.has(String(pair.imei1).trim()) || (pair.imei2 && dispSet.has(String(pair.imei2).trim()))
              ? { ...pair, status: 'In Transit' as const, activeTransferId: transfer.id }
              : pair
          );
          prod.updatedAt = new Date().toISOString();
          productsMutatedOnDispatch = true;
        }
      }
    }
    if (productsMutatedOnDispatch) {
      StorageService.saveProducts(localProductsForDispatch, true);
    }

    const dateStr = new Date().toISOString();
    const updated: StockTransfer = {
      ...transfer,
      status: 'dispatched',
      items: updatedItems,
      totalDispatchedQty,
      dispatchedBy: { ...staff, date: dateStr },
      dispatchedAt: dateStr,
      updatedAt: dateStr,
    };

    transfers[idx] = updated;
    StorageService.saveStockTransfers(transfers);

    if (allDispatchedImeis.length > 0 && activeStorageSyncHandler?.onStockTransferDeviceSync) {
      activeStorageSyncHandler.onStockTransferDeviceSync({
        transferId: updated.id,
        transferNumber: updated.transferNumber,
        action: 'dispatch',
        locationId: updated.fromLocationId,
        locationName: updated.fromLocationName,
        imeiList: allDispatchedImeis,
      });
    }

    return updated;
  },

  receiveStockTransfer: (
    transferId: string,
    staff: { staffId: string; name: string },
    receivedDetails: Array<{ productId: string; receivedQty: number; verifiedImeis?: string[] }>,
    discrepancyReason?: string
  ): { transfer: StockTransfer; damageLogCreated?: DamageLog } => {
    const transfers = StorageService.getStockTransfers();
    const idx = transfers.findIndex(t => t.id === transferId);
    if (idx === -1) throw new Error('Transfer record not found.');

    const transfer = transfers[idx];
    if (transfer.status !== 'dispatched') {
      throw new Error(`Cannot receive transfer in status: ${transfer.status}`);
    }

    const updatedItems = transfer.items.map(item => {
      const match = receivedDetails.find(r => r.productId === item.productId);
      const receivedQty = match !== undefined ? Math.max(0, Math.min(item.dispatchedQty, match.receivedQty)) : item.dispatchedQty;
      const receivedImeis = match?.verifiedImeis || item.imeiList || [];
      const discrepancyQty = Math.max(0, item.dispatchedQty - receivedQty);

      return {
        ...item,
        receivedQty,
        receivedImeiList: receivedImeis,
        discrepancyQty,
      };
    });

    const totalReceivedQty = updatedItems.reduce((sum, i) => sum + i.receivedQty, 0);

    // Atomic rule on Receive: Increment onHandStock at destination branch and relocate verified IMEI pairs
    const allReceivedImeis: string[] = [];
    const allMissingImeis: string[] = [];
    const localProductsForReceive = StorageService.getProducts();
    let receivedPairsMutated = false;

    for (const item of updatedItems) {
      StorageService.updateBranchStock(item.productId, transfer.toLocationId, item.receivedQty);
      if (item.receivedImeiList && item.receivedImeiList.length > 0) {
        allReceivedImeis.push(...item.receivedImeiList);
        const prod = localProductsForReceive.find(p => p.id === item.productId);
        if (prod && Array.isArray(prod.imeiPairs) && prod.imeiPairs.length > 0) {
          const recvSet = new Set(item.receivedImeiList.map(im => String(im).trim()));
          prod.imeiPairs = prod.imeiPairs.map(pair =>
            recvSet.has(String(pair.imei1).trim()) || (pair.imei2 && recvSet.has(String(pair.imei2).trim()))
              ? {
                  ...pair,
                  status: 'In Stock' as const,
                  locationId: transfer.toLocationId,
                  locationName: transfer.toLocationName,
                  activeTransferId: undefined,
                }
              : pair
          );
          prod.updatedAt = new Date().toISOString();
          receivedPairsMutated = true;
        }
      }
      if (item.imeiList && item.imeiList.length > 0) {
        const missing = item.imeiList.filter(im => !(item.receivedImeiList || []).includes(im));
        allMissingImeis.push(...missing);
      }
    }
    if (receivedPairsMutated) {
      StorageService.saveProducts(localProductsForReceive, true);
    }

    let damageLogCreated: DamageLog | undefined = undefined;
    const dateStr = new Date().toISOString();

    // Discrepancy handling: Deduct missing transit units from global sellable stock, isolate into quarantinedStock, and create DamageLog
    const discrepantItems = updatedItems.filter(i => (i.discrepancyQty || 0) > 0);
    if (discrepantItems.length > 0) {
      const products = StorageService.getProducts();
      const damageLogs = StorageService.getDamageLogs();

      for (const discItem of discrepantItems) {
        const discQty = discItem.discrepancyQty || 0;
        if (discQty <= 0) continue;

        const prodIdx = products.findIndex(p => p.id === discItem.productId);
        const prod = prodIdx >= 0 ? { ...products[prodIdx] } : undefined;
        const missingItemImeis = (discItem.imeiList || []).filter(
          im => !(discItem.receivedImeiList || []).includes(im)
        );

        if (prod && prodIdx >= 0) {
          prod.stock = Math.max(0, prod.stock - discQty);
          prod.quarantinedStock = (prod.quarantinedStock || 0) + discQty;
          if (missingItemImeis.length > 0) {
            prod.imeiList = (prod.imeiList || []).filter(im => !missingItemImeis.includes(im));
            const qSet = new Set(prod.quarantinedImeis || []);
            missingItemImeis.forEach(im => qSet.add(im));
            prod.quarantinedImeis = Array.from(qSet);
            if (prod.imeiPairs) {
              prod.imeiPairs = prod.imeiPairs.map(pair =>
                missingItemImeis.includes(pair.imei1) || (pair.imei2 && missingItemImeis.includes(pair.imei2))
                  ? { ...pair, status: 'Quarantined', activeTransferId: undefined }
                  : pair
              );
            }
          }
          StorageService.saveProduct(prod, staff.name, true);
        }

        const damageId = `dmg_trf_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        const dmgLog: DamageLog = {
          id: damageId,
          logNumber: `DMG-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`,
          productId: discItem.productId,
          productName: prod?.name || discItem.productName || 'Device Transit Discrepancy',
          brand: prod?.brand || discItem.brand || 'Brand',
          category: prod?.category || 'accessories_gadgets',
          sku: prod?.sku || discItem.sku || 'SKU',
          barcode: prod?.barcode || 'BARCODE',
          serialOrImei: missingItemImeis[0],
          costImpact: (prod?.costPrice || 0) * discQty,
          originalSellingPrice: (prod?.sellingPrice || 0) * discQty,
          quarantinedQuantity: discQty,
          locationId: transfer.toLocationId,
          locationName: transfer.toLocationName,
          transferId: transfer.id,
          status: 'Quarantined',
          phase: 'assessment',
          reportedAt: dateStr,
          reportedBy: staff.name,
          damageReason: 'Customer return',
          quarantineNotes: `Transit shrinkage: ${discQty} unit(s) missing on receipt for ${transfer.transferNumber}. Note: ${discrepancyReason || 'Discrepancy reported on delivery arrival'}`,
        };

        damageLogs.unshift(dmgLog);
        if (!damageLogCreated) {
          damageLogCreated = dmgLog;
        }
      }

      try {
        StorageService.saveDamageLogs(damageLogs);
      } catch (err) {
        console.warn('Failed to auto-log transit damage:', err);
      }
    }

    const updated: StockTransfer = {
      ...transfer,
      status: 'received',
      items: updatedItems,
      totalReceivedQty,
      receivedBy: { ...staff, date: dateStr },
      receivedAt: dateStr,
      discrepancyReason: discrepancyReason || undefined,
      damageLogId: damageLogCreated?.id || undefined,
      updatedAt: dateStr,
    };

    transfers[idx] = updated;
    StorageService.saveStockTransfers(transfers);

    if ((allReceivedImeis.length > 0 || allMissingImeis.length > 0) && activeStorageSyncHandler?.onStockTransferDeviceSync) {
      activeStorageSyncHandler.onStockTransferDeviceSync({
        transferId: updated.id,
        transferNumber: updated.transferNumber,
        action: 'receive',
        locationId: updated.toLocationId,
        locationName: updated.toLocationName,
        imeiList: allReceivedImeis,
        missingImeis: allMissingImeis,
      });
    }

    return { transfer: updated, damageLogCreated };
  },

  getOfflineSaleConflicts: (): Sale[] => {
    const storedConflicts = getItem<Sale[]>(STORAGE_KEYS.OFFLINE_SALE_CONFLICTS, []);
    const localConflictedSales = getItem<Sale[]>(STORAGE_KEYS.SALES, []).filter(
      s => s && s.id && s.syncState === 'conflict' && (s as any).status !== 'voided'
    );
    const map = new Map<string, Sale>();
    for (const s of storedConflicts) {
      if (s && s.id && (s as any).status !== 'voided') {
        map.set(s.id, { ...s, syncState: 'conflict' });
      }
    }
    for (const s of localConflictedSales) {
      if (s && s.id && !map.has(s.id)) {
        map.set(s.id, s);
      }
    }
    return Array.from(map.values()).sort(
      (a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime()
    );
  },

  saveOfflineSaleConflicts: (conflicts: Sale[]): void => {
    setItem(STORAGE_KEYS.OFFLINE_SALE_CONFLICTS, conflicts || []);
  },

  touchLastUpdated: (customTimestamp?: number): void => {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
    const ts = customTimestamp || Date.now();
    try {
      localStorage.setItem(STORAGE_KEYS.LAST_UPDATED, String(ts));
      window.dispatchEvent(new CustomEvent('mobileshop_data_updated', { detail: { key: 'TOUCH', timestamp: ts } }));
    } catch (err) {
      console.error('Error updating storage timestamp:', err);
    }
  }
};
